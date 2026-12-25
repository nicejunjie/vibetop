"""Root-safe file writes and "may this user read/write that path" checks."""
import os
import pwd
import re
import stat
import subprocess
import tempfile
import urllib.parse

from browser_proxy_deploy import sync_directory

from .identity import _ctx_user, _user_home
from .logs import log
from .user_files import _as_user, _claim_root_dirs, _make_user_dir

# Office paths are per-user (multi-user): a logged-in user views/edits files under
# THEIR home. `user=None` resolves the current request's user (_ctx_user); the
# container callbacks pass the owning user explicitly (from the signed token).
def _office_home(user=None):
    return _user_home(user or _ctx_user())


def _safe_user_dir(path, user):
    """Return `path` only if it is a REAL directory (not a symlink) owned by
    `user`, creating it safely if absent. Otherwise None.

    The manager is root, and every one of these paths sits inside a tenant's own
    home — so the tenant controls what the name points AT. `os.makedirs(...,
    exist_ok=True)` does not raise on a symlink-to-a-directory (its check is
    os.path.isdir, which follows), and the code then treated the LINK TARGET as
    the user's directory: root chowned it, listed it, and deleted files in it.
    Pointing ~/Uploads at /etc turned an ordinary upload into a root escalation.

    Checked with lstat, which is the only stat that does not follow."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        try:
            if path.startswith(_user_home(user).rstrip("/") + "/"):
                _make_user_dir(path, user)
            else:                      # UPLOAD_DIR may name a shared root-made place
                os.makedirs(path, mode=0o755, exist_ok=True)
                _chown_app(path, user)
            st = os.lstat(path)
        except OSError as e:
            log.warning("cannot create %s for %s: %s", path, user, e)
            return None
    except OSError:
        return None
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        log.warning("refusing to use %s for %s: not a real directory "
                    "(mode %o) — it is inside their home, so they control it",
                    path, user, st.st_mode)
        return None
    # The SYMLINK check above is unconditional — it is cheap and correct
    # everywhere. The OWNERSHIP check below only applies when we are root, which
    # is the only situation where acting on someone else's directory is a
    # privilege escalation rather than a plain EACCES. Unprivileged (tests, a
    # home-owned install) the kernel is already the fence, and demanding a
    # resolvable passwd entry there would refuse perfectly valid directories.
    if os.geteuid() != 0:
        return path
    try:
        want = pwd.getpwnam(user).pw_uid
    except KeyError:
        log.warning("refusing to use %s: no such user %s", path, user)
        return None
    if st.st_uid != want:
        log.warning("refusing to use %s for %s: owned by uid %d, not %d",
                    path, user, st.st_uid, want)
        return None
    return path


def _chown_app(path, user=None):
    """chown `path` to `user` (default: the current request's authenticated user)
    when running as root. Best-effort — silently ignored on failure. Multi-user:
    per-user state lands in the requesting user's home and must be owned by them;
    cookieless/loopback requests fall back to APP_USER via _ctx_user()."""
    try:
        if os.geteuid() != 0:
            return
        pw = pwd.getpwnam(user or _ctx_user())
        # lchown, NEVER chown: this runs as ROOT on paths inside a tenant's own
        # home, and os.chown FOLLOWS SYMLINKS. A tenant who replaces such a path
        # with a link to /etc has root hand them /etc — a local root escalation
        # from an ordinary, authenticated request. os.lchown acts on the link
        # itself, so the worst case becomes "the tenant owns their own symlink".
        os.lchown(path, pw.pw_uid, pw.pw_gid)
    except Exception:
        pass


# ---- Content-Disposition ---------------------------------------------------
# ONE constructor for every download header. A Linux filename may contain CR and
# LF, and BaseHTTPRequestHandler.send_header does not reject control characters —
# it latin-1 encodes whatever it is given — so interpolating a raw basename into
# a quoted filename= let a crafted name emit extra response-header lines:
#
#   Content-Disposition: attachment; filename="report<CR><LF>X-Audit: injected"
#
# Nginx may reject the upstream response or may parse the injected line as a
# header; either way the bytes are attacker-chosen. On the public /s/ share path
# an authenticated user could mint a capability URL that served that response to
# somebody else.
#
# The ASCII fallback keeps only printable non-separator characters; the RFC 5987
# filename* carries the real (percent-encoded) name, and every modern browser
# prefers it.
_CD_UNSAFE = re.compile(r'[^\x20-\x7e]|["\\;,]')


def _content_disposition(name, inline=False):
    name = os.path.basename(name or "") or "download"
    ascii_fb = _CD_UNSAFE.sub("_", name).strip() or "download"
    return '%s; filename="%s"; filename*=UTF-8\'\'%s' % (
        "inline" if inline else "attachment", ascii_fb[:255],
        urllib.parse.quote(name, safe=""))


def _atomic_write(path, text, owner=None, *, durable=False):
    """Write `text` to `path` atomically: a temp file in the same dir + os.replace.
    A crash or a concurrent reader then never sees a truncated/half-written file
    (a plain open('w')+write/json.dump can be observed mid-write — which for the
    desktop registry would reset reset_epoch and drop every instance's state).
    Durable writes also flush the file and its containing directory before
    reporting success, so an acknowledged write survives sudden power loss.

    `owner` overrides who the result is chown'd to (default: the request user).
    The default is right for PER-USER state in that user's own home, and wrong
    for anything root later trusts: the share registry shipped without it, so
    whichever tenant last touched the Share UI owned the file that tells the
    cookieless /s/ handler whose home to serve from.
    Pass owner="root" for a registry the manager ACTS ON as root — see
    _write_schedules: a file the manager reads to decide whose PTY to write to
    must not be writable by a tenant.

    Anything not owned by root is written AS its owner (see user_files), so a
    link planted anywhere on the path cannot send root's write elsewhere."""
    if owner == "root":
        return _replace_file(path, text, owner, durable)
    user = owner or _ctx_user()
    try:
        with _as_user(user):
            _replace_file(path, text, owner, durable)
    except PermissionError:
        _claim_root_dirs(os.path.dirname(path), user)
        with _as_user(user):
            _replace_file(path, text, owner, durable)


def _replace_file(path, text, owner, durable):
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-", suffix=".swp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
            if durable:
                f.flush()
                os.fsync(f.fileno())
        os.replace(tmp, path)   # atomic on the same filesystem
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    _chown_app(path, owner)     # written by root; keep it owned by the state's user
    if durable:
        sync_directory(d)


def _user_can_read(path, user):
    """True iff `user` can read `path` under REAL Unix perms — ownership, ALL of
    their supplementary groups, and ACLs. The manager runs as root, whose own
    access(2) bypasses permissions, so we must check with the *user's* credentials:
    a `test -r` child launched with their uid + primary gid + full supplementary
    group set (via getgrouplist). This is the authorization boundary that lets the
    root-served video/office viewers reach exactly what the user could open in their
    own Terminal — and nothing more (other users' files, /etc/shadow, …). When NOT
    running as root (dev/tests) we can't drop privileges, so fall back to a direct
    os.access with the current process creds (which own the test fixtures)."""
    try:
        if os.geteuid() != 0:
            return os.access(path, os.R_OK)
        pw = pwd.getpwnam(user)
        gids = os.getgrouplist(user, pw.pw_gid)
    except (KeyError, OSError, TypeError):
        return False
    try:
        r = subprocess.run(["/usr/bin/test", "-r", path],
                           user=pw.pw_uid, group=pw.pw_gid, extra_groups=gids,
                           timeout=10, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return r.returncode == 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def _stat_readable_by(st, uid, gids):
    """Standard Unix read check against an ALREADY-TAKEN stat, no fork.

    `_user_can_read` forks `/usr/bin/test` so it honours ACLs, which is right for
    a single file — but the share zip walk visits up to SHARE_ZIP_MAX_FILES
    entries, and 50k forks is not a check, it is an outage. This does the mode
    arithmetic in process instead. It therefore MISSES ACLs (an ACL-granted read
    reads as denied here, i.e. it fails CLOSED — a file is omitted from the zip
    rather than wrongly included), which is the safe direction and acceptable for
    a fence this coarse."""
    if uid == 0:
        return True
    m = st.st_mode
    if st.st_uid == uid:
        return bool(m & 0o400)
    if st.st_gid in gids:
        return bool(m & 0o040)
    return bool(m & 0o004)


def _user_can_write(path, user):
    """True iff `user` could themselves write `path`, under real Unix perms.

    The twin `_user_can_read` has always been the authorization boundary for the
    root-served viewers, and its docstring argues correctly that a read check
    "subsumes path-traversal / symlink / absolute-path escapes: any of them can
    only ever land on a file the user could already read". That reasoning holds
    for a VIEWER. Office is an EDITOR, and it had no write check at all — so a
    tenant could open any office-extension file they could merely READ, type into
    it, and have ROOT perform the save: another user's 0640 document, or a
    root-owned .csv in /usr/share. Root bypasses directory permissions, so both
    the mkstemp and the os.replace succeeded on a directory they cannot write.

    Writing needs the DIRECTORY too — `os.replace` renames into it — so both are
    checked. A missing file is writable if its directory is (that is `office/new`).
    """
    d = os.path.dirname(path) or "/"
    if not _user_can_exec_test(d, "-w", user):
        return False
    if os.path.exists(path):
        return _user_can_exec_test(path, "-w", user)
    return True


def _user_can_exec_test(path, flag, user):
    """`test <flag> <path>` with the USER's credentials — uid, primary gid and
    every supplementary group — because root's own access(2) bypasses permissions.
    Shared by _user_can_read and _user_can_write so the two can never diverge."""
    try:
        if os.geteuid() != 0:
            return os.access(path, os.W_OK if flag == "-w" else os.R_OK)
        pw = pwd.getpwnam(user)
        gids = os.getgrouplist(user, pw.pw_gid)
    except (KeyError, OSError, TypeError):
        return False
    try:
        r = subprocess.run(["/usr/bin/test", flag, path],
                           user=pw.pw_uid, group=pw.pw_gid, extra_groups=gids,
                           timeout=10, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return r.returncode == 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def _resolve_user_file(rel, user=None):
    """Resolve a Files-app path to an absolute regular file the `user` is AUTHORIZED
    to read, or None. The Files app browses from `/`, so the paths it sends are
    ABSOLUTE (e.g. `tnas/you/clip.mp4`); a home-relative interpretation is also
    accepted as a fallback (tests / `office/new` / direct callers). We do NOT fence
    to home — the file agent (running AS the user) can reach anything the user's
    Unix perms allow, so the root-served viewers must match that, no more no less.
    The fence is instead an as-the-user read check (`_user_can_read`) on the
    realpath (symlinks resolved first), which subsumes path-traversal / symlink /
    absolute-path escapes: any of them can only ever land on a file the user could
    already read. Returns an abspath or None. See docs/design-decisions.md."""
    if not rel:
        return None
    rel = rel.lstrip("/")
    u = user or _ctx_user()
    try:
        base = os.path.realpath(_office_home(u))
    except ValueError:
        return None
    for cand in ("/" + rel, os.path.join(base, rel)):
        try:
            full = os.path.realpath(cand)   # NUL/etc -> ValueError -> skip this cand
        except ValueError:
            continue
        if os.path.isfile(full) and _user_can_read(full, u):
            return full
    return None


# Office and video both resolve Files-app paths the same way now (authorize-as-user);
# kept as named aliases so their many call sites read intently.
def _resolve_under_home(rel, user=None):
    return _resolve_user_file(rel, user)


def _resolve_media_path(rel, user=None):
    return _resolve_user_file(rel, user)


def _rm_quiet(path, user=None):
    try:
        with _as_user(user):
            os.unlink(path)
    except OSError:
        pass
