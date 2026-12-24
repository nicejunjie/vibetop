"""The public share registry, folder listings and zip limits."""
import html
import json
import mimetypes
import os
import threading
import time
import urllib.parse

from ..core.files import _atomic_write, _user_can_read
from ..core.identity import APP_USER, _ctx_user, _user_home
from ..core.logs import log
from ..core.settings import REPO_DIR
from .fileagent import _ensure_fileagent, _fs_call

# Public share links (Files app): {token: {rel, name, created, expires, hits}}.
# A share is a passwordless, read-only, capability URL (/s/<token>) reachable
# WITHOUT Cloudflare Access — the random token is the only gate — so the registry
# lives server-side (not a self-signed token) to allow listing + revocation, and
# every knob below is a safety fence. See docs/design-decisions.md.
# The registry is GLOBAL (one file), not per-user: the public /s/<token> handler
# has no session cookie, so it can't know a per-user home. Each entry records its
# OWNER instead, and both creation and serving fence to that owner's home.
SHARES_FILE = os.path.expanduser(f"~{APP_USER}/.local/share/vibetop-shares.json")


def _shares_file():
    return SHARES_FILE


_shares_lock = threading.Lock()
SHARE_DEFAULT_TTL_DAYS = 7          # a new link expires in a week unless told otherwise
SHARE_MAX = 500                    # links PER OWNER, so the registry stays bounded
# A shared FOLDER is served as an on-the-fly .zip. Bound it so a huge tree can't
# exhaust disk/time (env-overridable). Dotfiles/dot-dirs and symlink-escapes are
# skipped while zipping, same fence as a file share.
SHARE_ZIP_MAX_FILES = int(os.environ.get("SHARE_ZIP_MAX_FILES", "50000"))
SHARE_ZIP_MAX_BYTES = int(os.environ.get("SHARE_ZIP_MAX_BYTES", str(10 * 1024**3)))  # 10 GiB
# ...and bound the WORK, not just one archive. /s/<token> is deliberately
# unauthenticated — possession of the capability URL is the only prerequisite —
# and the manager is a ThreadingHTTPServer shared by every user with no
# connection limit. Without a ceiling, one leaked folder link lets a recipient
# multiply compression CPU, temp-disk and manager threads until the API is
# degraded for everybody. The per-token gate is the tighter one: legitimate use
# is one person clicking Download, so a second concurrent build of the SAME
# archive is always either a double-click or an attack, and either way the right
# answer is 503 + Retry-After rather than a second walk of the same tree.
SHARE_ZIP_MAX_CONCURRENT = int(os.environ.get("SHARE_ZIP_MAX_CONCURRENT", "2"))
SHARE_ZIP_PER_TOKEN = int(os.environ.get("SHARE_ZIP_PER_TOKEN", "1"))
_zip_gate_lock = threading.Lock()
_zip_active = 0
_zip_active_token = {}


class _ZipBusy(Exception):
    pass


class _zip_slot:
    """Reserve a global + per-token archive slot, or raise _ZipBusy."""

    def __init__(self, token):
        self.token = token or "-"

    def __enter__(self):
        global _zip_active
        with _zip_gate_lock:
            if _zip_active >= SHARE_ZIP_MAX_CONCURRENT:
                raise _ZipBusy("host busy")
            if _zip_active_token.get(self.token, 0) >= SHARE_ZIP_PER_TOKEN:
                raise _ZipBusy("this share is already being built")
            _zip_active += 1
            _zip_active_token[self.token] = _zip_active_token.get(self.token, 0) + 1
        return self

    def __exit__(self, *exc):
        global _zip_active
        with _zip_gate_lock:
            _zip_active = max(0, _zip_active - 1)
            n = _zip_active_token.get(self.token, 0) - 1
            if n > 0:
                _zip_active_token[self.token] = n
            else:
                _zip_active_token.pop(self.token, None)
        return False


# Shareable files are fenced to this root (+ no dotfiles); default = the OWNER's
# home, NOT the Files app's "/", so a public link can never publish /etc/* or a
# dot-secret. `user` = the share owner (create: the authenticated user; serve: the
# owner recorded in the entry). SHARE_ROOT env pins one shared root for the host.
def _share_root(user=None):
    return os.environ.get("SHARE_ROOT") or _user_home(user or _ctx_user())


# Extra shareable locations beyond the home fence, for data that lives outside
# it (a /data volume). An explicit per-host allowlist, colon-separated, from
# /etc/vibetop/manager.env -- never "anything the user can read", which would
# let one wrong click publish /etc. Files are still opened by the OWNER's agent.
def _share_extra_roots():
    out = []
    for raw in (os.environ.get("VIBETOP_SHARE_ROOTS") or "").split(":"):
        raw = raw.strip()
        if raw.startswith("/") and raw.rstrip("/"):
            real = os.path.realpath(raw)
            if real != "/" and real not in out:
                out.append(real)
    return out


def _share_extra_target(path, user):
    """(root, rel) when absolute `path` lies inside an allowed extra root."""
    if not isinstance(path, str) or not path.startswith("/"):
        return (None, None)
    try:
        real = os.path.realpath(path)
    except ValueError:
        return (None, None)
    for root in _share_extra_roots():
        if real.startswith(root + os.sep):
            return (root, real[len(root) + 1:])
    return (None, None)


# A shared FOLDER is a small read-only website: /s/<token>/ shows its index.html
# or a listing, /s/<token>/<path> any file inside it. Pages run, but under the
# same opaque-origin sandbox as "Open in Browser" -- they are served from the
# vibetop origin to the open internet. Everything else keeps the passive CSP.
SHARE_SITE_CSP = ("sandbox allow-scripts allow-forms allow-modals allow-popups "
                  "allow-popups-to-escape-sandbox allow-downloads")
SHARE_SITE_ACTIVE = ("text/html", "application/xhtml+xml", "image/svg+xml",
                     "text/xml", "application/xml")
SHARE_SITE_PASSIVE = ("text/css", "text/javascript", "application/javascript",
                      "application/json", "text/vtt", "text/markdown", "text/csv",
                      "font/", "application/font-woff", "application/vnd.ms-fontobject")
mimetypes.add_type("text/vtt", ".vtt")
mimetypes.add_type("font/woff2", ".woff2")


def _share_content(name, force_dl, site=False):
    """(Content-Type, inline, active) for a shared file. Outside a folder site
    only the passive allowlist renders; inside one, pages and their assets do."""
    ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"

    def within(types):
        return any(ctype == t or (t.endswith("/") and ctype.startswith(t)) for t in types)
    active = site and within(SHARE_SITE_ACTIVE)
    inline = (not force_dl) and (within(SHARE_INLINE_TYPES) or active
                                 or (site and within(SHARE_SITE_PASSIVE)))
    if not inline:
        return "application/octet-stream", False, False
    if site and (ctype.startswith("text/") or active or ctype.endswith(("javascript", "json"))):
        ctype += "; charset=utf-8"
    return ctype, True, active


def _share_ls(path, root, owner, stat_only=False):
    """Kind/listing of `path` inside shared folder `root`, read by the owner's
    agent (in-process when not root: tests and single-user dev)."""
    req = {"op": "share-list", "path": path, "root": root, "stat": bool(stat_only)}
    if owner and os.geteuid() == 0:
        ok, _err = _ensure_fileagent(owner)
        return _fs_call(owner, req) if ok else {"ok": False, "code": "agent"}
    global _fileagent_mod
    if _fileagent_mod is None:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "vt_fileagent", os.path.join(REPO_DIR, "apps", "everyday", "files", "fileagent.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _fileagent_mod = mod
    return _fileagent_mod.op_share_list(req)


_fileagent_mod = None


def _human_size(n):
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return ("%d %s" % (n, unit)) if unit == "B" else ("%.1f %s" % (n, unit))
        n /= 1024.0


def _share_listing_html(name, sub, listing):
    """The page a shared folder shows when it has no index.html of its own.
    No script; every name is escaped and every link is relative."""
    esc = html.escape
    crumbs, up = [esc(name)], ""
    parts = [p for p in sub.strip("/").split("/") if p]
    if parts:
        crumbs = ['<a href="%s">%s</a>' % ("../" * len(parts), esc(name))]
        for i, part in enumerate(parts):
            back = "../" * (len(parts) - 1 - i)
            crumbs.append(esc(part) if not back else '<a href="%s">%s</a>' % (back, esc(part)))
        up = '<tr><td class="n"><a href="../">&#8592; Parent folder</a></td><td></td><td></td></tr>'
    rows = []
    for e in listing.get("entries", []):
        href = urllib.parse.quote(e["name"]) + ("/" if e["dir"] else "")
        try:
            when = time.strftime("%Y-%m-%d %H:%M", time.localtime(e.get("mtime", 0)))
        except (OverflowError, OSError, ValueError):
            when = ""
        rows.append('<tr><td class="n"><a href="%s">%s%s</a></td><td class="s">%s</td>'
                    '<td class="d">%s</td></tr>'
                    % (esc(href, quote=True), "&#128193; " if e["dir"] else "", esc(e["name"]),
                       "" if e["dir"] else _human_size(e.get("size", 0)), when))
    note = ('<p class="m">Showing the first %d items.</p>' % len(rows)
            if listing.get("truncated") else "")
    empty = "" if rows else '<p class="m">This folder is empty.</p>'
    zip_href = "../" * len(parts) + "?zip=1" if parts else "?zip=1"
    return ("""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>%s</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1c1e21;--mut:#6a7178;--line:#e4e7ea;--link:#0b61d8}
@media(prefers-color-scheme:dark){:root{--bg:#15171a;--fg:#e6e8eb;--mut:#959ca4;--line:#2a2e33;--link:#7fb2ff}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:960px;margin:0 auto;padding:20px 16px 40px}
h1{font-size:17px;font-weight:600;margin:0 0 14px;overflow-wrap:anywhere}
h1 a{color:var(--link);text-decoration:none}h1 span{color:var(--mut);margin:0 6px}
table{width:100%%;border-collapse:collapse}td{padding:9px 6px;border-top:1px solid var(--line);vertical-align:top}
td.n{overflow-wrap:anywhere}td.n a{color:var(--link);text-decoration:none}td.n a:hover{text-decoration:underline}
td.s,td.d{color:var(--mut);white-space:nowrap;text-align:right;font-variant-numeric:tabular-nums}
.m{color:var(--mut)}.z{margin-top:18px;font-size:13px}.z a{color:var(--mut)}
@media(max-width:560px){td.d{display:none}}
</style></head><body><main><h1>%s</h1><table>%s%s</table>%s%s
<p class="z"><a href="%s">Download this whole share as a .zip</a></p></main></body></html>"""
            % (esc(parts[-1] if parts else name), '<span>/</span>'.join(crumbs), up,
               "".join(rows), empty, note, esc(zip_href, quote=True))).encode("utf-8")
# Optional public base (e.g. https://service.example.com); else derived from the
# request Host + X-Forwarded-Proto so the link matches how you reached the app.
SHARE_PUBLIC_BASE = os.environ.get("SHARE_PUBLIC_BASE", "").rstrip("/")
# Content-Types served INLINE (viewable in-browser). Everything else — notably
# text/html and image/svg+xml — is forced to an attachment download, so a shared
# file can never run JavaScript in the app's own origin (same-origin XSS guard).
SHARE_INLINE_TYPES = (
    "application/pdf", "text/plain",
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/x-icon",
    "audio/", "video/",
)


def _safe_share_target(rel, user=None, root=None):
    """Map a home-relative path to an absolute file OR directory under `user`'s
    share root (default: the current request's user) for public sharing, refusing
    anything unsafe. Stricter than _resolve_under_home: fenced to _share_root(user)
    AND rejects any dotfile / dot-directory component (~/.ssh, ~/.config/*, secrets)
    — those must never become a public link. Symlinks are resolved on both ends, so
    a symlink out of the fence is caught. Returns (abspath, kind) with kind in
    {"file","dir"}, or (None, None)."""
    if not rel:
        return (None, None)
    rel = rel.lstrip("/")
    # Reject a leading-dot in ANY segment of the requested path (pre-realpath, on
    # the user-supplied relative path — catches ".ssh/id_rsa", "a/.env", "..").
    for part in rel.replace("\\", "/").split("/"):
        if part.startswith("."):
            return (None, None)
    try:
        if root is not None and os.path.realpath(root) not in _share_extra_roots():
            return (None, None)             # an allowlisted root that was since removed
        base = os.path.realpath(root or _share_root(user))
        full = os.path.realpath(os.path.join(base, rel))
    except ValueError:
        return (None, None)
    if full != base and not full.startswith(base + os.sep):
        return (None, None)
    # Also reject if realpath landed on any dot component (e.g. the target was a
    # symlink into a hidden dir).
    inside = full[len(base):].lstrip(os.sep)
    if any(p.startswith(".") for p in inside.split(os.sep) if p):
        return (None, None)
    if os.path.isfile(full):
        # The fence proves the path is INSIDE the owner's home; it does not prove
        # the owner can READ it. This is the one root-served path that skipped the
        # as-the-user check that _resolve_user_file's docstring names as THE
        # authorization boundary — so a 0600 file someone else dropped into a
        # world-writable directory in the owner's home was served to the public
        # over a cookieless /s/ URL. Cross-tenant, no race, no crafted request.
        if not _user_can_read(full, user or _ctx_user()):
            log.warning("share: %s cannot read %s — refusing to serve it",
                        user or _ctx_user(), full)
            return (None, None)
        return (full, "file")
    if os.path.isdir(full):
        return (full, "dir")
    return (None, None)


class _ShareTooBig(Exception):
    """Raised while zipping a shared folder that exceeds SHARE_ZIP_MAX_* caps."""


def _read_shares():
    """Load the share registry, tolerating a missing/old-format/corrupt file."""
    try:
        with open(_shares_file()) as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        data = {}
    return data


def _write_shares(data):
    """Persist the share registry as root-owned 0600 — NOT _atomic_write's
    default chown-to-the-request-user. Same trust shape as _write_schedules, and
    the reason is the stronger one here.

    `/s/<token>` is deliberately cookieless (that is the point of a share link),
    so _handle_share_serve reads the entry's `owner` field to decide WHOSE home
    to serve from, and _serve_share_file then opens that path AS ROOT. The file
    is therefore a root-trusted authorization input.

    The default chown handed ownership of it to whichever tenant last touched the
    Share feature — and every share endpoint rewrites it, including `list`, so
    merely opening the share UI once was enough. A tenant owning a 0600 file can
    rewrite it in place, and an entry naming another user (or root) as `owner`
    would then be served over an unauthenticated URL. The containing directory is
    0755 root-owned, so a root-owned file here can be replaced by nobody but us.

    The registry being global IS correct: the cookieless handler cannot resolve a
    per-user home, so there is one registry, fenced per entry by `owner`. Its
    ownership is what had to change, not its location."""
    _atomic_write(_shares_file(), json.dumps(data), owner="root")
    try:
        os.chmod(_shares_file(), 0o600)
    except OSError:
        pass


def _share_prune(reg, now=None):
    """Drop entries whose expiry has passed (expires==0 means never). Mutates and
    returns the registry. Any malformed entry is dropped too."""
    if now is None:
        now = time.time()
    for tok in list(reg.keys()):
        ent = reg.get(tok)
        if not isinstance(ent, dict) or "rel" not in ent:
            del reg[tok]
            continue
        exp = ent.get("expires", 0) or 0
        if exp and now >= exp:
            del reg[tok]
    return reg
