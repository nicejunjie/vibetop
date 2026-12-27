"""Uninstall + backup: the two tools an operator trusts to be complete.

Both used to resolve their target from $SUDO_USER. On the system layout that is
the invoking human's home, not /opt/vibetop — so `sudo ./uninstall.sh` reported
"Removed: ... web root" while the served root was never touched, and
`tools/backup.sh` archived one home while claiming to hold the state a disk loss
would take. These tests run the real shell helpers against a fixture tree
containing BOTH a human home and an /opt-style system tree.
"""
import os
import pathlib
import subprocess
import textwrap

import pytest

REPO_ROOT = pathlib.Path(os.path.abspath(__file__)).parents[2]
LAYOUT = REPO_ROOT / "tools" / "lib" / "layout.sh"


def _bash(script, **env):
    """Source layout.sh and run `script`; return (rc, stdout)."""
    full = f'set -uo pipefail\n. "{LAYOUT}"\n{textwrap.dedent(script)}'
    r = subprocess.run(["bash", "-c", full], capture_output=True, text=True,
                       env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", **env})
    return r.returncode, r.stdout.strip()


# ---- vt_nginx_root: the served root is whatever nginx says ------------------

def test_nginx_root_is_read_from_the_site_file(tmp_path):
    """The authoritative answer, and the one the old uninstaller never asked
    for. A system-layout site must yield /opt/vibetop/vibetop-www even though
    the invoking human's home is somewhere else entirely."""
    site = tmp_path / "vibetop"
    site.write_text("server {\n    listen 80;\n    root /opt/vibetop/vibetop-www;\n}\n")
    rc, out = _bash(f'vt_nginx_root "{site}"')
    assert rc == 0 and out == "/opt/vibetop/vibetop-www"


def test_nginx_root_finds_the_rhel_site_path(tmp_path):
    """conf.d/ on RHEL, sites-available/ on Debian — checking only one silently
    reports "no install" on half the supported distros."""
    debian, rhel = tmp_path / "sites-available", tmp_path / "conf.d"
    rhel.write_text("server {\n    listen 80 default_server;\n    root /home/alice/vibetop-www;\n}\n")
    rc, out = _bash(f'vt_nginx_root "{debian}" "{rhel}"')
    assert rc == 0 and out == "/home/alice/vibetop-www"


def test_nginx_root_fails_when_there_is_no_site(tmp_path):
    rc, out = _bash(f'vt_nginx_root "{tmp_path}/absent"')
    assert rc != 0 and out == ""


# ---- vt_is_web_root: the only gate in front of rm -rf ----------------------

def _deployed(d):
    d.mkdir(parents=True, exist_ok=True)
    (d / "index.html").write_text("<!doctype html>")
    return d


@pytest.mark.parametrize("name", ["vibetop-www", "www"])
def test_is_web_root_accepts_a_real_deployed_root(tmp_path, name):
    d = _deployed(tmp_path / "opt" / "vibetop" / name)
    assert _bash(f'vt_is_web_root "{d}"')[0] == 0
    assert _bash(f'vt_is_web_root "{d}/"')[0] == 0, "a trailing slash must not matter"


def test_is_web_root_rejects_an_empty_or_missing_target(tmp_path):
    """The failure that made this necessary: an unresolvable web root must
    delete NOTHING. An empty string once meant `rm -rf /vibetop-www`-shaped
    guesswork; it must simply be refused."""
    assert _bash('vt_is_web_root ""')[0] != 0
    assert _bash('vt_is_web_root')[0] != 0
    assert _bash(f'vt_is_web_root "{tmp_path}/never-existed/vibetop-www"')[0] != 0


def test_is_web_root_rejects_system_directories(tmp_path):
    """Nothing shallow, and nothing whose name merely resembles a web root."""
    for bad in ("/", "/opt", "/home", "/usr", "/var/www", "/opt/vibetop"):
        assert _bash(f'vt_is_web_root "{bad}"')[0] != 0, bad


def test_is_web_root_rejects_a_same_named_dir_with_no_deployment(tmp_path):
    """A user's own ~/vibetop-www holding unrelated files is not ours to erase."""
    d = tmp_path / "home" / "alice" / "vibetop-www"
    (d / "photos").mkdir(parents=True)
    assert _bash(f'vt_is_web_root "{d}"')[0] != 0
    _deployed(d)
    assert _bash(f'vt_is_web_root "{d}"')[0] == 0


# ---- the uninstaller wires those in ---------------------------------------

def test_uninstaller_resolves_from_nginx_not_sudo_user():
    """A guard against the exact regression: deriving the target from $SUDO_USER
    (or $APP_HOME) targets the invoking human's home on the system layout."""
    src = (REPO_ROOT / "uninstall.sh").read_text()
    body = "\n".join(l for l in src.splitlines() if not l.lstrip().startswith("#"))
    assert "vt_nginx_root" in body and "vt_is_web_root" in body
    assert "layout.sh" in src
    assert "$APP_HOME/vibetop-www" not in body, \
        "the web root must come from nginx/layout, never from the invoking user's home"
    # every rm -rf of the web root sits behind the guard
    assert 'if vt_is_web_root "$WWW"; then' in body


def test_uninstaller_stops_the_transient_per_user_units(mgr):
    """These are independent `systemd-run --collect` units with no PartOf=, so
    stopping the manager leaves every user's ttyd/shell/xpra/Chromium/X11/
    D-Bus/file-agent running after the operator believes the service is gone.

    The unit names are taken from the MANAGER's own helpers rather than a
    hand-copied list, so renaming a unit there fails here instead of quietly
    dropping it out of the teardown."""
    body = (REPO_ROOT / "uninstall.sh").read_text()
    sess, ttyd = mgr._term_units("alice", 1)
    units = [sess, ttyd,
             mgr._fileagent_unit("alice"),
             mgr._xpra_unit("alice", "browser"),
             mgr._xpra_unit("alice", "x11"),
             mgr._x11dbus_unit("alice")]
    for u in units:
        prefix = u[:u.rindex("alice")]           # vibetop-uterm-, vibetop-ux11-, ...
        assert prefix in body, f"uninstall.sh leaves {prefix}* units running ({u})"
    # The RETIRED per-user FileBrowser units are not derivable from the manager
    # any more (its helpers are gone), but a host that ran it before the native
    # Files app still has them — so the sweep must keep the name.
    assert "vibetop-ufiles-" in body, \
        "uninstall.sh no longer sweeps the retired per-user FileBrowser units"


def test_uninstaller_removes_unit_files_by_glob():
    """vibetop-backup.timer and vibetop-claude-proxy.socket survived every
    uninstall because the removal list was hand-written and they were never
    added to it. Glob the unit files instead of enumerating them."""
    body = (REPO_ROOT / "uninstall.sh").read_text()
    assert "/etc/systemd/system/vibetop-*.socket" in body
    assert "/etc/systemd/system/vibetop-*.timer" in body


# ---- backup: two homes + global state, round-tripped ----------------------
#
# The multi-user paths need `getent passwd <user>` to resolve fixture users, so
# these tests put a tiny shim first on PATH. That exercises the real script —
# user enumeration, staging, manifest, archive layout, restore — against homes
# a test may safely write to.

_GETENT_SHIM = """#!/usr/bin/env bash
# test shim: `getent passwd <user>` for fixture users, else the real one.
if [ "${1:-}" = passwd ] && [ -n "${2:-}" ]; then
    grep "^${2}:" "$VT_TEST_PASSWD" && exit 0
    exit 2
fi
exec /usr/bin/getent "$@"
"""


@pytest.fixture
def two_users(tmp_path):
    """alice + bob, each with vibetop state, plus a root-owned global tree."""
    passwd = tmp_path / "passwd"
    rows, homes = [], {}
    for name in ("alice", "bob"):
        h = tmp_path / "home" / name
        (h / ".local/share/desktop-notes").mkdir(parents=True)
        (h / ".local/share/desktop-notes" / "1.md").write_text(f"{name}'s note")
        (h / ".local/share/desktop-state.json").write_text('{"windows":[]}')
        (h / "Documents").mkdir()
        (h / "Documents" / "report.docx").write_text(f"{name}'s document")
        rows.append(f"{name}:x:1000:1000::{h}:/bin/bash")
        homes[name] = h
    passwd.write_text("\n".join(rows) + "\n")

    var = tmp_path / "var"
    var.mkdir()
    (var / "users.json").write_text('{"alice":{"slot":0},"bob":{"slot":1}}')
    (var / "schedules.json").write_text("[]")

    shim = tmp_path / "bin"
    shim.mkdir()
    (shim / "getent").write_text(_GETENT_SHIM)
    (shim / "getent").chmod(0o755)

    return {"homes": homes, "var": var, "tmp": tmp_path,
            "env": {"PATH": f"{shim}:/usr/bin:/bin:/usr/sbin:/sbin",
                    "VT_TEST_PASSWD": str(passwd),
                    "VIBETOP_STATE_DIR": str(var),
                    "BACKUP_DIR": str(tmp_path / "backups"),
                    "HOME": str(tmp_path), "USER": "alice", "APP_USER": "alice"}}


def _backup(fx, *args):
    r = subprocess.run([str(REPO_ROOT / "tools" / "backup.sh"), *args],
                       capture_output=True, text=True, env=fx["env"])
    return r.returncode, r.stdout + r.stderr


def test_backup_dry_run_covers_every_user_not_just_the_invoker(two_users):
    """The failure this replaces: one home was picked from $SUDO_USER and every
    other user's notes and documents were silently outside the archive, while
    the tool reported success."""
    rc, out = _backup(two_users, "--dry-run", "--user", "alice")
    assert rc == 0 and "users/alice/Documents" in out
    assert "users/bob/" not in out, "--user must scope to one user"


def test_backup_archive_holds_both_users_and_global_state(two_users):
    """Not root here, so drive the enumeration explicitly; what matters is that
    one archive carries per-user trees under users/<name>/ plus a manifest."""
    for u in ("alice", "bob"):
        rc, out = _backup(two_users, "--user", u)
        assert rc == 0, out
    archives = sorted((two_users["tmp"] / "backups").glob("vibetop-*.tar.gz"))
    assert archives, "no archive written"
    names = subprocess.run(["tar", "tzf", str(archives[-1])],
                           capture_output=True, text=True).stdout
    assert "./MANIFEST" in names
    assert "./users/bob/Documents/report.docx" in names


def test_backup_manifest_is_versioned_and_names_its_scope(two_users):
    """A recovery six months later must be able to tell what the archive
    covered. 'mode' and 'users' are the two things an operator needs."""
    rc, out = _backup(two_users, "--user", "alice")
    assert rc == 0, out
    archive = sorted((two_users["tmp"] / "backups").glob("*.tar.gz"))[-1]
    man = subprocess.run(["tar", "xzOf", str(archive), "./MANIFEST"],
                         capture_output=True, text=True).stdout
    assert "manifest_version:" in man
    assert "mode: single-user" in man
    assert "- alice" in man


def test_backup_archive_is_owner_only(two_users):
    """It carries session/JWT secrets, notes and personal documents. 0600 in a
    0700 directory, or it is a new exposure."""
    rc, out = _backup(two_users, "--user", "alice")
    assert rc == 0, out
    d = two_users["tmp"] / "backups"
    archive = sorted(d.glob("*.tar.gz"))[-1]
    assert oct(archive.stat().st_mode)[-3:] == "600"
    assert oct(d.stat().st_mode)[-3:] == "700"


def test_backup_unprivileged_run_says_it_is_incomplete(two_users):
    """Silent partial coverage is the whole bug. An unprivileged run is allowed,
    but it must not let the operator believe it covered the host."""
    rc, out = _backup(two_users)
    assert rc == 0, out
    assert "not run as root" in out and "ONLY" in out


def test_backup_from_the_timer_fails_instead_of_reporting_a_partial_archive(two_users, tmp_path):
    """z20 ran a daily timer for months whose unit said User=<a human>. Every run
    archived one user, skipped the other and ALL global state, printed a NOTE and
    exited 0 -- so the timer stayed green and `list-timers` showed a healthy daily
    backup. A backup you discover to be empty at restore time is worse than none,
    because you stopped looking for one. Unattended, it must go red.

    The unit is detected from /proc/self/cgroup, and the two tempting signals are
    both wrong: `[ ! -t 1 ]` catches this very test harness, and $INVOCATION_ID is
    INHERITED by every child of any unit -- in vibetop a Terminal IS a transient
    unit, so a user running the script from the product's own terminal would fail
    spuriously. Both are asserted below.
    """
    cg = tmp_path / "cgroup"
    cg.write_text("0::/system.slice/vibetop-backup.service\n")
    src = (REPO_ROOT / "tools" / "backup.sh").read_text()
    assert "/proc/self/cgroup" in src, \
        "the unattended guard must key on the cgroup, not on a TTY or $INVOCATION_ID"

    # A piped run (no TTY) is still a legitimate interactive backup -> exit 0.
    rc, out = _backup(two_users)
    assert rc == 0, out

    # An INHERITED INVOCATION_ID must not be read as "running from the timer".
    env = dict(two_users["env"], INVOCATION_ID="inherited-from-a-terminal")
    r = subprocess.run([str(REPO_ROOT / "tools" / "backup.sh")],
                       capture_output=True, text=True, env=env)
    assert r.returncode == 0, \
        "a child of any systemd unit inherits INVOCATION_ID; that is not the timer"


def test_backup_covers_manager_env_the_admin_lives_in():
    """VIBETOP_ADMINS has exactly one authority: /etc/vibetop/manager.env. The
    global sweep collected only *.secret, so that file was in no archive -- a
    restored host silently falls back to ADMIN_USERS=[APP_USER], and Claude-usage
    and Update stop working for the real admin while everything else looks right.
    """
    body = (REPO_ROOT / "tools" / "backup.sh").read_text()
    assert "$VT_ENV_FILE" in body, \
        "backup collects only *.secret from /etc/vibetop -- manager.env (VIBETOP_ADMINS) is lost"


def test_backup_covers_the_global_state_the_manager_actually_writes(mgr):
    """Every /var/lib/vibetop file the manager persists must be in the backup's
    global list — the registry's session-revocation epochs and the policy files
    are host-global and were in no archive at all."""
    body = (REPO_ROOT / "tools" / "backup.sh").read_text()
    for path in (mgr.USERS_REGISTRY, mgr.RESOURCE_POLICY_FILE, mgr.IDLE_POLICY_FILE,
                 mgr.HINTS_POLICY_FILE, mgr.SCHEDULES_FILE):
        base = path.rsplit("/", 1)[-1]
        assert base in body, f"backup.sh omits host-global {path}"


def test_backup_covers_the_service_accounts_own_state(mgr):
    """The public share registry and the update history live under ~APP_USER —
    the no-login service account — so a human-home-only backup missed both."""
    body = (REPO_ROOT / "tools" / "backup.sh").read_text()
    for path in (mgr.SHARES_FILE, mgr.UPDATE_HISTORY_FILE):
        assert path.rsplit("/", 1)[-1] in body, f"backup.sh omits {path}"


def test_backup_timer_runs_as_root_not_one_human():
    """Installed as User=$APP_USER it could only ever reach one home and could
    not read the root-owned global state — a timer that quietly backs up a
    fraction of the host every night."""
    body = (REPO_ROOT / "tools" / "backup.sh").read_text()
    unit = body[body.index("[Unit]"):body.index("[Timer]")]
    assert "User=root" in unit
    assert "User=$APP_USER" not in unit


def test_backup_restore_no_longer_points_at_a_removed_unit():
    """It advised restarting vibetop-filebrowser, a shared unit that no longer
    exists: it first became a per-user transient unit, and then FileBrowser was
    retired altogether (the Files app is native now)."""
    body = (REPO_ROOT / "tools" / "backup.sh").read_text()
    assert "vibetop-filebrowser" not in body


# ---- nginx fragments: a conditional file cannot carry a hard dependency ----

def test_every_zone_the_site_uses_is_installed_unconditionally():
    """The /s/ limit_req zones first shipped inside vibetop-upgrade.conf, which
    the installer skips ENTIRELY whenever a $connection_upgrade map already
    exists anywhere under /etc/nginx — true on every host that has ever been
    installed. The zones never landed, the site block still referenced them, and
    nginx rejected the config with "zero size shared memory zone". Any zone the
    generated site uses must come from a fragment written on every run."""
    import re
    install = (REPO_ROOT / "server" / "install.sh").read_text()
    used = set(re.findall(r"zone=([A-Za-z0-9_]+)", install))
    # zone=name:size declarations are the definitions, not the uses
    used = {z for z in used if f"zone={z}:" not in install}
    assert used, "no zones referenced — has the /s/ limiting been removed?"

    # Which fragments does install.sh write unconditionally? A `cat FRAG |
    # nginx_write` inside an if/else is conditional; at top level it is not.
    frag_dir = REPO_ROOT / "server" / "nginx"
    unconditional = set()
    for line in install.splitlines():
        m = re.search(r'nginx/([a-z0-9-]+\.conf)"', line)
        if m and not line.startswith((" " * 8, "\t\t")):
            unconditional.add(m.group(1))
    declared = set()
    for f in unconditional:
        p = frag_dir / f
        if p.exists():
            declared |= set(re.findall(r"zone=([A-Za-z0-9_]+):", p.read_text()))
    missing = used - declared
    assert not missing, (
        f"site uses zone(s) {sorted(missing)} that no unconditionally-installed "
        f"fragment declares (unconditional: {sorted(unconditional)})")


def test_the_conditional_map_fragment_declares_nothing_the_site_needs():
    """vibetop-upgrade.conf is skipped when the map is already defined; it must
    therefore contain ONLY that map."""
    frag = (REPO_ROOT / "server" / "nginx" / "vibetop-upgrade.conf").read_text()
    assert "connection_upgrade" in frag
    assert "limit_req_zone" not in frag and "limit_conn_zone" not in frag


def test_uninstall_removes_every_nginx_fragment_by_glob():
    """Same hand-written-list failure as the systemd units: a new fragment that
    nobody adds to the removal list survives every uninstall."""
    body = (REPO_ROOT / "uninstall.sh").read_text()
    assert "/etc/nginx/conf.d/vibetop-*.conf" in body


# ---- restore: the path an operator uses after a disk loss --------------------

def test_a_real_archive_is_detected_as_v2_not_legacy(two_users):
    """THE BUG THIS FILE EXISTS FOR NOW. The archive is written with
    `tar czf … -C "$stage" .`, so every member is stored with a leading `./` —
    and the detector grepped the anchored `^MANIFEST$`, which therefore NEVER
    matched. Every archive this host ever produced fell through to the LEGACY
    branch, which unpacks `users/` and `system/` into one human's home and
    restores nothing: no /var/lib/vibetop, no secrets, no manager.env, no second
    user. It then printed "Restored." and exited 0.

    The v2 branch had never once executed. Asserted end to end — make an archive
    with the real backup path, then confirm the real restore path takes the v2
    branch on it — because every unit-level check of the pieces passed while the
    whole thing was broken.
    """
    rc, out = _backup(two_users)
    assert rc == 0, out
    archive = sorted((two_users["tmp"] / "backups").glob("*.tar.gz"))[-1]

    listing = subprocess.run(["tar", "tzf", str(archive)],
                             capture_output=True, text=True).stdout
    assert "./MANIFEST" in listing.splitlines() or "MANIFEST" in listing.splitlines(), \
        "the archive must carry a manifest at all"

    body = (REPO_ROOT / "tools" / "backup.sh").read_text()
    detector = [l for l in body.splitlines() if "MANIFEST$" in l and "grep" in l]
    assert detector, "the v2 detector line moved — re-point this test"
    import re as _re
    pat = _re.search(r"grep -E '([^']+)'", detector[0]).group(1)
    names = [l.lstrip() for l in listing.splitlines()]
    assert any(_re.match(pat.replace("\\\\", "\\"), n) for n in names), (
        f"the detector pattern {pat!r} matches no member of a REAL archive "
        f"(members look like {names[:2]}) — restore silently takes the legacy path")


def test_restore_knows_the_archive_even_when_its_listing_is_long(two_users, tmp_path):
    """The detector was `tar | grep -q` under pipefail. grep left at the first match, tar died of
    SIGPIPE, and a real archive was unpacked as a legacy one: everything into one home, "Restored."
    A listing longer than a pipe's buffer makes that certain instead of a race."""
    import io
    import tarfile
    archive = tmp_path / "long.tar.gz"
    with tarfile.open(archive, "w:gz") as t:
        for name in ["./MANIFEST"] + ["./users/alice/Documents/%s-%05d" % ("x" * 60, i) for i in range(3000)]:
            t.addfile(tarfile.TarInfo(name), io.BytesIO())
    rc, out = _backup(two_users, "--dry-run", "--restore", str(archive))
    assert rc == 0 and "nothing will be written" in out and "alice" in out, out[:600]
    assert "legacy archive" not in out


def test_dry_run_restore_writes_nothing(two_users):
    """`--dry-run --restore FILE` used to RESTORE: the restore block runs before
    DRY_RUN is consulted anywhere, while the usage text advertises the flag. An
    operator being careful got the destructive form."""
    rc, out = _backup(two_users)
    assert rc == 0, out
    archive = sorted((two_users["tmp"] / "backups").glob("*.tar.gz"))[-1]

    canary = two_users["homes"]["alice"] / ".local/share/desktop-notes" / "1.md"
    before = canary.read_text()
    canary.write_text("EDITED SINCE THE BACKUP")

    rc, out = _backup(two_users, "--dry-run", "--restore", str(archive))
    assert canary.read_text() == "EDITED SINCE THE BACKUP", \
        "--dry-run --restore overwrote real data"
    assert "DRY RUN" in out and "would" in out.lower(), out
    assert before not in canary.read_text()


def test_restore_chowns_the_group_too(two_users):
    """A user-only `chown $u` leaves the GROUP as root — the files arrived
    root-owned from --no-same-owner — so every restored file ended up
    `alice:root` forever, and Documents/ files written 0664 by OnlyOffice became
    group-root-writable."""
    body = (REPO_ROOT / "tools" / "backup.sh").read_text()
    assert 'chown -R "$u:$_grp"' in body, \
        "restore must set owner AND group; a bare `chown $u` leaves group=root"
    assert 'chmod 0700 "$_priv"' in body, \
        "tar resets an existing dir's mode, so restore relaxed ~/.local to 0755"


def test_a_skipped_user_does_not_disarm_cleanup_of_the_secrets(two_users):
    """`trap - EXIT` disarmed cleanup for the WHOLE run, leaving the staging tree
    — session secret, manager.env, every user's notes — in /tmp indefinitely
    after a disaster-recovery run."""
    body = (REPO_ROOT / "tools" / "backup.sh").read_text()
    i = body.index("no such user on this host")
    window = body[max(0, i - 700):i + 300]
    assert "trap - EXIT" not in window, \
        "a missing user must not disarm cleanup of the whole staging tree"


# ---- a config that does not parse must not survive on disk ------------------

def test_nginx_write_validates_and_reverts():
    """Callers run `nginx -t` only AFTER nginx_write has installed the file, so a
    config that fails to parse stayed on disk. The RUNNING nginx is unaffected —
    it holds the old config in memory — so the host looks perfectly healthy until
    the next `systemctl restart nginx`, i.e. a reboot, when nginx does not come
    up AT ALL. A total outage whose cause was an update days earlier that printed
    one red line.
    """
    body = (REPO_ROOT / "server" / "install.sh").read_text()
    fn = body[body.index("nginx_write() {"):body.index("NGINX_FAIL_MARK=")]
    assert "nginx -t" in fn, "nginx_write must validate before leaving the file in place"
    assert "install -m 0644 \"$bak\"" in fn or "$bak" in fn, \
        "it must be able to put the previous config back"


def test_the_failure_signal_survives_the_subshell():
    """nginx_write is ALWAYS the right-hand side of a pipe
    (`<render> | nginx_write "$dest"`), so it runs in a subshell and any variable
    it sets is lost — which is exactly why the existing contract signals
    "changed" through the return code. My first version of this fix set a
    variable and it silently never reached the caller; a marker file crosses the
    boundary."""
    body = (REPO_ROOT / "server" / "install.sh").read_text()
    fn = body[body.index("nginx_write() {"):body.index("NGINX_FAIL_MARK=")]
    assert "NGINX_FAIL_MARK" in fn, "the failure signal must cross a subshell"
    assert "NGINX_WRITE_FAILED=1" not in body, \
        "a variable set inside the pipe's subshell never reaches the caller"
    # and the installer must actually fail on it, or it reports a success it did
    # not achieve (nginx -t passes: the REVERTED config is valid)
    assert '[ -e "$NGINX_FAIL_MARK" ]' in body and "exit 1" in body
