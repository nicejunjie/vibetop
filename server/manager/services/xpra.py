"""Per-user Browser and X11 displays, and their private D-Bus."""
import os
import pwd
import re
import shlex
import shutil
import signal
import subprocess
import threading
import time

from ..core.background import _note_failure, _recent_failure
from ..core.identity import _user_home
from ..core.logs import log
from ..core.registry import _user_slot
from ..core.settings import USER_BROWSER_XPRA_OFFSET, USER_X11_XPRA_OFFSET, _port_env
from ..core.units import (
    _provision_user, _resource_props, _sanitize_unit, _term_helper, _unit_age,
    _unit_alive, _user_block_port, _wait_tcp, _workdir_props,
)
from .portguard import _guard_user_ports

# The X display for the X11 desktop — a SECOND xpra session, separate from the
# Browser's Chromium display (:99), so the Browser stays its own app. The Apps
# launcher runs GUI apps here, and terminal shells export it (so X11 apps started
# from a terminal show up as Apps tabs). Matches browser/install.sh's
# X11_DISPLAY_NUM.
X11_DISPLAY = os.environ.get("X11_DISPLAY", ":98")


# ---- Per-user Browser + X11 (xpra displays, Phase 3c) ----------------------
# Each user gets their OWN Browser xpra (Chromium desktop) and X11 xpra (bare
# desktop for GUI apps), run AS them via systemd-run, on per-user displays+ports
# from their slot. nginx routes /browser/ and /x11-display/ to the user's port via
# authcheck (X-App-Port). Display numbers avoid the legacy shared :98/:99.
# xpra X DISPLAY numbers are a SEPARATE namespace from TCP ports (no overlap with
# the port blocks). Browser displays start at 200, X11 at 340 — a 140-slot gap, so
# the two display bands stay disjoint up to ~140 concurrent users (well past any
# real host; the TCP ports, the reachable collision, are fully block-isolated).
BROWSER_DISP_BASE = _port_env("BROWSER_DISP_BASE", 200)
X11_DISP_BASE = _port_env("X11_DISP_BASE", 340)


def _user_xpra_display(user, kind):
    base = BROWSER_DISP_BASE if kind == "browser" else X11_DISP_BASE
    return base + _user_slot(user)


def _user_xpra_port(user, kind):
    # The xpra HTML5 port lives in the user's own per-user block (like their
    # terminals), so it can never collide with another user's ports.
    off = USER_BROWSER_XPRA_OFFSET if kind == "browser" else USER_X11_XPRA_OFFSET
    return _user_block_port(user, off)


def _xpra_unit(user, kind):
    tag = "ubrowser" if kind == "browser" else "ux11"
    return f"vibetop-{tag}-{_sanitize_unit(user)}.service"


def _start_user_xpra(user, kind):
    """Ensure the user's `kind` (browser|x11) xpra display is running; return
    (ok, port_or_error). Launched AS the user; snap Chromium (browser) lives in
    their own ~/snap profile."""
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return False, f"unknown user {user}"
    disp, port = _user_xpra_display(user, kind), _user_xpra_port(user, kind)
    unit = _xpra_unit(user, kind)
    try:
        st = subprocess.run(["systemctl", "is-active", unit],
                            capture_output=True, text=True, timeout=10)
        if st.stdout.strip() == "active":
            # Active AND actually listening on the EXPECTED port → reuse it. But an
            # active unit can be bound to a STALE port: its port is baked into the
            # transient unit's ExecStart at creation, so after a port-scheme change
            # (or a wedged xpra) the unit stays "active" on the OLD port while nginx
            # routes to the new one → every /browser//x11-display/ request 502s.
            # Verify the expected port answers; if not, tear the unit down and fall
            # through to recreate it on the correct port (self-heals the migration).
            if _wait_tcp(port, 3):
                return True, port
            # DO NOT TEAR DOWN A UNIT THAT IS STILL STARTING. `systemctl is-active`
            # reports "active" the moment systemd ACCEPTS a transient unit, but a
            # real cold xpra (Xorg + WM + Chromium) takes ~9s to bind here — so
            # this 3s probe always times out on a genuinely young unit, and the
            # teardown below then kills a start that was going to succeed.
            #
            # Measured, not assumed: this warning fired 3 times in 86 days of log,
            # and the one destructive occurrence (2026-08-19) came seconds after a
            # MANUAL `systemctl restart vibetop-ubrowser-junjie` — two authcheck
            # threads both blew the 3s probe and both stopped a healthy starting
            # unit. It self-healed in one cycle. (It is NOT the cause of the
            # two-device Browser "loading loop": that was documented 2026-06-28
            # against the legacy shared unit, three weeks before this branch
            # existed.) The self-heal this was written for targets a unit left on a
            # stale port by a port-scheme change — always an OLD unit, never a
            # young one — so age separates the two cases exactly.
            if _unit_age(unit) < XPRA_YOUNG_SEC:
                log.info("xpra %s for %s not listening on :%d yet, but its unit is "
                         "only %.0fs old — waiting instead of recreating",
                         kind, user, port, _unit_age(unit))
                if _wait_tcp(port, 20, unit=unit):
                    return True, port
                return True, port          # still starting; the client retries
            log.warning("xpra %s for %s is active but not listening on :%d "
                        "(stale/wrong port) — recreating", kind, user, port)
            subprocess.run(["systemctl", "stop", unit], capture_output=True, text=True)
            subprocess.run(["systemctl", "reset-failed", unit], capture_output=True, text=True)
    except (OSError, subprocess.SubprocessError):
        pass
    _provision_user(user)               # linger -> /run/user/<uid> for snap + xpra
    _guard_user_ports(user)             # before the port opens: it has no password of its own
    helper = _term_helper("xpra-app.sh")
    setenvs = ["--setenv", f"HOME={pw.pw_dir}",
               "--setenv", f"XDG_RUNTIME_DIR=/run/user/{pw.pw_uid}",
               "--setenv", "XPRA_PING_TIMEOUT=45"]
    r = subprocess.run(
        ["systemd-run", "--collect", f"--uid={user}", f"--gid={pw.pw_gid}"]
        + _resource_props() + _workdir_props(pw) + [f"--unit={unit}"] + setenvs +
        [helper, kind, str(disp), str(port)],
        capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        return False, (r.stderr or r.stdout or "xpra start failed").strip()
    # xpra (Xorg + WM + child) is slower to bind, hence the long wait — but a unit
    # that has already died must not cost the full 20s on a path nginx runs for
    # EVERY /browser/ asset. `unit=` ends the wait as soon as it is gone.
    #
    # Deliberately still reports success on a timeout, unlike the terminal path
    # above: xpra legitimately exceeds 20s on a cold or loaded host, and the
    # client's retry does get there. The warning is so a genuinely dead display
    # leaves a trace instead of only a 502.
    if not _wait_tcp(port, timeout=20, unit=unit):
        log.warning("xpra %s for %s did not bind port %s within 20s (unit %s) — "
                    "serving anyway; a 502 here means it never came up",
                    kind, user, port, _unit_alive(unit) and "still starting" or "DEAD")
    return True, port


def _stop_user_xpra(user, kind):
    try:
        subprocess.run(["systemctl", "stop", _xpra_unit(user, kind)],
                       capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        pass


# ---- Per-user private D-Bus bus for X11 GUI apps (evince/eog/…) --------------
# GNOME/GTK apps launched onto the X11 display try to activate org.freedesktop.
# portal.Desktop / at-spi over the SESSION bus; in this sessionless desktop that
# activation has nothing to answer and blocks ~25s per app ("evince opens really
# slowly / the launcher reacts long after the terminal command"). The fix: give
# them a PRIVATE session bus whose config has NO <servicedir>, so the activation
# request fails instantly instead of timing out — ~0.2s startup. Snap apps
# (Firefox/Chromium) keep the REAL user bus (confinement needs it; they don't hang
# on the portal). This restores the single-user optimization the multi-user
# conversion dropped, now per-user. The private dbus-daemon is the "thing pinned in
# the background" — started on demand per user, like the xpra displays.
X11_DBUS_CONF = os.environ.get("X11_DBUS_CONF", "/etc/vibetop/x11-dbus.conf")


def _is_snap_launch(prog):
    """True for a snap-packaged GUI (needs the REAL user session bus; doesn't hang
    on the portal). Everything else (GNOME/GTK/X apps) gets the private bus."""
    if not prog:
        return False
    return prog.startswith("/snap/") or os.path.exists("/snap/bin/" + os.path.basename(prog))


# Chromium is snap-packaged on Ubuntu but an ordinary RPM on RHEL/Fedora, where
# snap does not exist at all. Resolve BOTH the binary and its profile directory
# in one place: the profile path is not cosmetic — /api/browser/open must reuse
# the exact --user-data-dir the xpra session's Chromium was started with, or the
# URL opens in a different instance (or silently nowhere).
_CHROMIUM_CANDIDATES = ("/snap/bin/chromium", "/usr/bin/chromium",
                        "/usr/bin/chromium-browser", "/usr/bin/chrome")


def _chromium_for_user(user):
    """(binary, profile_dir) for this user's Browser Chromium, or (None, None).

    Snap keeps its profile under ~/snap/chromium/common (snap confinement can't
    write elsewhere); a distro Chromium has no such restriction, so it gets a
    profile under ~/.config/vibetop to keep the two from colliding on a host
    that somehow has both."""
    home = _user_home(user)
    binary = next((c for c in _CHROMIUM_CANDIDATES if os.access(c, os.X_OK)), None)
    if binary is None:
        return None, None
    if binary.startswith("/snap/"):
        return binary, os.path.join(home, "snap", "chromium", "common", "xpra-profile")
    return binary, os.path.join(home, ".config", "vibetop", "chromium-profile")


def _browser_url_command(uid, disp, chrome, profile, url, settle=0):
    """Wait for the Browser's main Chromium window before forwarding a URL.

    xpra binds its HTTP port before browser-loop.sh has finished launching
    Chromium. A second Chromium invocation during that gap can take the profile
    lock first, then exit when the loop starts; the URL is lost. The window is a
    useful readiness signal because Chromium's singleton is already listening
    by the time it maps one. Run this wait in the short-lived su child, not in
    the manager's HTTP handler.
    """
    env = (f"DISPLAY=:{disp} "
           f"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus")
    # `settle`: a re-delivery after the Browser was told to restart must not hand
    # the URL to the instance that is on its way out (its window is still mapped
    # for a moment). browser-loop.sh sleeps 2s before respawning, so 3s is past
    # the old window and before the new one.
    pre = f"sleep {int(settle)}; " if settle else ""
    return (pre + "i=0; while [ \"$i\" -lt 120 ]; do "
            f"if {env} xdotool search --onlyvisible --class '[Cc]hrom(e|ium)' "
            ">/dev/null 2>&1; then "
            f'exec env {env} {chrome} --user-data-dir={profile} "{url}"; '
            "fi; sleep 0.25; i=$((i+1)); done; exit 75")


def _x11dbus_unit(user):
    return f"vibetop-ux11dbus-{_sanitize_unit(user)}.service"


X11DBUS_DIR = "/run/vibetop/x11bus"

# How long a failed private-bus start is remembered, so it cannot re-tax every
# terminal start. Long enough that a persistently broken bus is free, short
# enough that a fix (a redeploy, a repaired dir) takes effect without a restart.
X11_DBUS_FAIL_TTL = _port_env("X11_DBUS_FAIL_TTL", 300)


def _x11dbus_socket(uid):
    """Where the per-user private X11 bus socket lives.

    NOT /run/user/<uid>: that tree is labelled user_tmp_t, and dbus-daemon runs
    as system_dbusd_t, which SELinux does not allow to create a sock_file there:
        avc: denied { create } comm="dbus-daemon" name="vibetop-x11-bus"
             scontext=system_dbusd_t tcontext=user_tmp_t tclass=sock_file
    The daemon then exits with 'Failed to bind socket ... Permission denied',
    the bus is silently absent, and GNOME/GTK apps fall back to the real bus —
    bringing back the ~25-40s xdg-desktop-portal hang with nothing in the logs.
    (Relabelling only the CONFIG file fixed an earlier { open } denial and merely
    exposed this one a step later.)

    /run/vibetop/x11bus is ours, so we can create it once with a label dbus is
    allowed to write, and it survives being a per-user path via the filename.

    The socket sits one level down, in a per-user directory. dbus-daemon runs AS
    the user (systemd-run --uid), so it must CREATE the sock_file — which needs
    WRITE on the containing directory, not merely traverse. The flat layout put
    the socket straight into a 0755 root-owned dir, so every bind died with
    'Failed to bind socket ... Permission denied' on ordinary DAC, long before
    SELinux was reached. Sticky-1777 would fix the bind and reintroduce the
    /tmp socket-squatting break documented for the file agent (another user
    pre-binds your path and serves your session bus), so this mirrors the fix
    used there: a root-owned base dir holding one 0700 dir per user, owned by
    that user."""
    return f"{_x11dbus_user_dir(uid)}/bus"


def _x11dbus_user_dir(uid):
    return f"{X11DBUS_DIR}/{uid}"


def _ensure_x11dbus_dir(uid=None, gid=None):
    """Create the shared socket directory with a dbus-writable SELinux label,
    plus this user's own 0700 subdirectory (owned by them) to bind inside."""
    try:
        os.makedirs(X11DBUS_DIR, mode=0o755, exist_ok=True)
        os.chmod(X11DBUS_DIR, 0o755)
    except OSError as e:
        log.warning("x11 private dbus: cannot create %s: %s", X11DBUS_DIR, e)
        return False
    if uid is not None:
        d = _x11dbus_user_dir(uid)
        try:
            # A host upgraded from the flat layout has the OLD socket sitting at
            # exactly this path as a sock_file. makedirs would then fail forever
            # (FileExistsError on a non-directory) and the bus would stay broken
            # across every restart. The old socket is dead by definition — the
            # daemon that owned it is gone — so clear it.
            if os.path.exists(d) and not os.path.isdir(d):
                os.unlink(d)
            os.makedirs(d, mode=0o700, exist_ok=True)
            os.chmod(d, 0o700)
            if os.geteuid() == 0:
                os.chown(d, int(uid), int(gid if gid is not None else -1))
        except OSError as e:
            log.warning("x11 private dbus: cannot create %s: %s", d, e)
            return False
        if shutil.which("chcon") and os.path.isdir("/run/dbus"):
            subprocess.run(["chcon", "--reference=/run/dbus", d],
                           capture_output=True, text=True)
    # Give it the label dbus uses for its own runtime sockets, so system_dbusd_t
    # may create one here. No-op where SELinux isn't in use.
    if shutil.which("chcon") and os.path.isdir("/run/dbus"):
        subprocess.run(["chcon", "--reference=/run/dbus", X11DBUS_DIR],
                       capture_output=True, text=True)
    return True


def _ensure_user_x11_dbus(user, uid, gid):
    """Ensure the user's private, activation-free D-Bus session bus is running and
    return its socket path — or None if it can't be started (caller then falls back
    to the real user bus, i.e. the slow-but-works path).

    NEVER let a broken bus tax the hot path. Starting a terminal calls this, and
    a failing daemon (systemd-run returns 0, the daemon then dies) used to be
    paid for with the FULL socket wait on EVERY new tab — a dead 3s before the
    shell's own units were even launched, which is what made "+ tab" feel slow.
    A failure is now remembered for X11_DBUS_FAIL_TTL so it costs that once."""
    if _recent_failure("x11dbus:" + user):
        return None
    _ensure_x11dbus_dir(uid, gid)
    sock = _x11dbus_socket(uid)
    unit = _x11dbus_unit(user)
    try:
        st = subprocess.run(["systemctl", "is-active", unit],
                            capture_output=True, text=True, timeout=10)
        if st.stdout.strip() == "active" and os.path.exists(sock):
            return sock
    except (OSError, subprocess.SubprocessError):
        pass
    if not os.path.exists(X11_DBUS_CONF):
        return None                      # config not deployed (e.g. --no-browser) -> real bus
    _provision_user(user)                # linger -> /run/user/<uid> exists
    # dbus-daemon (1.16) IGNORES --address when --config-file is given: it requires a
    # <listen> element INSIDE the config ("Configuration file needs one or more
    # <listen> elements"). The socket path is per-user, so render a per-user config =
    # the shared policy template with <listen> injected, and point --config-file at it
    # (no --address). Ephemeral, co-located with the socket in the tmpfs runtime dir.
    try:
        tpl = open(X11_DBUS_CONF, "r", encoding="utf-8").read()
    except OSError as e:
        log.warning("x11 private dbus: cannot read %s: %s", X11_DBUS_CONF, e)
        return None
    if "<busconfig>" not in tpl:
        log.warning("x11 private dbus: %s missing <busconfig>", X11_DBUS_CONF)
        return None
    # In OUR directory, not /run/user/<uid>: the user owns that one, so a link
    # they planted there had root overwrite and chmod whatever it pointed at.
    per_user_conf = f"{X11DBUS_DIR}/{uid}.conf"
    rendered = tpl.replace("<busconfig>",
                           f"<busconfig>\n  <listen>unix:path={sock}</listen>", 1)
    try:
        with open(per_user_conf, "w", encoding="utf-8") as f:
            f.write(rendered)
        os.chmod(per_user_conf, 0o644)   # dbus-daemon runs as the user and reads it
    except OSError as e:
        log.warning("x11 private dbus: cannot write %s: %s", per_user_conf, e)
        return None
    # SELinux: dbus-daemon runs as system_dbusd_t, which could not open this file
    # with the label it had in /run/user/<uid> (user_tmp_t):
    #   avc: denied { open } comm="dbus-daemon" path=".../vibetop-x11-dbus.conf"
    #        scontext=system_dbusd_t tcontext=user_tmp_t
    # The unit then dies and the private activation-free bus is silently absent —
    # so GNOME/GTK apps fall back to the real bus and the ~25-40s
    # xdg-desktop-portal hang returns, with nothing in the logs to explain why.
    # Relabel to match dbus's own config so it can read it. DAC is already fine
    # (root:root 0644); this is purely the MAC label.
    if shutil.which("chcon"):
        subprocess.run(["chcon", "--reference=/etc/dbus-1/system.conf", per_user_conf],
                       capture_output=True, text=True)
    # We reach here only when the unit isn't healthy (not active, or active but the
    # socket is gone — a stale/broken daemon holding the name). systemd-run can't reuse
    # the name of an ACTIVE unit and reset-failed only clears FAILED ones, so stop first
    # (covers the orphaned-daemon case), then reset-failed (covers the failed-config case).
    subprocess.run(["systemctl", "stop", unit], capture_output=True, text=True)
    subprocess.run(["systemctl", "reset-failed", unit], capture_output=True, text=True)
    try:
        r = subprocess.run(
            ["systemd-run", "--collect", f"--uid={user}", f"--gid={gid}", f"--unit={unit}",
             "--setenv", f"XDG_RUNTIME_DIR=/run/user/{uid}",
             "/usr/bin/dbus-daemon", "--nofork", "--nopidfile",
             f"--config-file={per_user_conf}"],
            capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("x11 private dbus start failed for %s: %s", user, e)
        _note_failure("x11dbus:" + user, X11_DBUS_FAIL_TTL)
        return None
    if r.returncode != 0:
        log.warning("x11 private dbus rc=%s for %s: %s", r.returncode, user,
                    (r.stderr or r.stdout or "").strip()[:200])
        _note_failure("x11dbus:" + user, X11_DBUS_FAIL_TTL)
        return None
    # Wait for the socket (~0-1s) — but STOP the moment the unit is gone. A
    # dbus-daemon that cannot bind exits in milliseconds, so polling a path that
    # will never exist for the full window is pure dead time on the terminal-start
    # path. systemd has already reaped it; ask, rather than sleep out the clock.
    for i in range(30):
        if os.path.exists(sock):
            return sock
        if i and i % 3 == 0 and not _unit_alive(unit):
            break
        time.sleep(0.1)
    if os.path.exists(sock):
        return sock
    log.warning("x11 private dbus for %s never bound %s — falling back to the real "
                "user bus (GUI apps from a terminal may hang on portal activation)",
                user, sock)
    _note_failure("x11dbus:" + user, X11_DBUS_FAIL_TTL)
    return None


XPRA_YOUNG_SEC = 40.0   # a cold xpra binds in ~9s here; well clear of it


def _is_browser_main_cmdline(raw, profile):
    """True for the Browser's own Chromium processes, false for a URL hand-off.

    `raw` is /proc/<pid>/cmdline. The Browser (and its helpers) carry
    `--user-data-dir=<profile>` as a WHOLE argument. Two other things mention the
    same text and must survive a reshape, or the link they carry is lost:
      - the hand-off's waiting shell (`sh -c "...--user-data-dir=<profile> URL"`),
        where the marker is only part of the one long -c argument;
      - the hand-off's own Chromium invocation, which has the URL as an argument.
    Matching the raw bytes killed both: on a cold start the phone claims the
    Browser's shape a moment after a terminal link asks for it, the reshape
    SIGTERMed the waiting hand-off (exit 143) and the Browser opened empty."""
    marker = ("--user-data-dir=" + profile).encode()
    args = raw.split(b"\0")
    if marker not in args:
        return False
    return not any(a.startswith((b"http://", b"https://")) for a in args)


def _sigterm_browser_chromium(user, profile):
    """SIGTERM the user's Browser chromium — identified by a whole
    `--user-data-dir=<profile>` argument — so browser-loop.sh respawns it in the
    newly-written shape. A /proc scan (exact argument + owner check) rather than
    `pkill -f <regex>`: a profile path can contain regex metacharacters,
    `re.escape` emits `\\-`/`\\.` that pgrep's ERE mishandles (the reshape
    silently no-ops), and a pattern that literally appears in the pkill argv
    risks self-matching. Manager runs as root, so os.kill reaches the user's
    processes."""
    try:
        uid = pwd.getpwnam(user).pw_uid
    except KeyError:
        return
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        p = "/proc/" + pid
        try:
            if os.stat(p).st_uid != uid:
                continue
            with open(p + "/cmdline", "rb") as f:
                if _is_browser_main_cmdline(f.read(), profile):
                    os.kill(int(pid), signal.SIGTERM)
        except (OSError, ProcessLookupError, ValueError):
            continue


# URL hand-offs still waiting for the Browser, per user: [(Popen, url)]. A
# reshape restarts Chromium; a hand-off that has not delivered yet would then
# give its URL to the instance that is shutting down. _handle_browser_shape
# stops those and delivers them again to the new instance.
_browser_handoffs = {}
_browser_handoffs_lock = threading.Lock()


def _spawn_browser_handoff(user, uid, disp, chrome, profile, url, settle=0):
    proc = subprocess.Popen(
        ["su", "-", user, "-c",
         _browser_url_command(uid, disp, chrome, profile, url, settle=settle)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    entry = (proc, url)
    with _browser_handoffs_lock:
        _browser_handoffs.setdefault(user, []).append(entry)

    def _reap():
        rc = proc.wait()
        with _browser_handoffs_lock:
            cur = _browser_handoffs.get(user, [])
            superseded = entry not in cur     # a reshape took it over
            if not superseded:
                cur.remove(entry)
        if rc and not superseded:
            log.warning("browser/open: URL handoff for %s failed (exit %s)", user, rc)
    threading.Thread(target=_reap, daemon=True).start()
    return proc


def _redeliver_browser_handoffs(user, uid, disp, chrome, profile):
    """After a reshape SIGTERMed the Browser: stop every hand-off that has not
    delivered yet and start it again for the new instance. Returns the URLs."""
    with _browser_handoffs_lock:
        pending = [e for e in _browser_handoffs.pop(user, []) if e[0].poll() is None]
    for proc, _url in pending:
        try:
            proc.terminate()
        except OSError:
            pass
    urls = [u for _p, u in pending]
    for url in urls:
        _spawn_browser_handoff(user, uid, disp, chrome, profile, url, settle=3)
    return urls


_URL_BAD_CHARS = ('"', "'", ";", "`", "$", "(", ")", "\n", "\\")


def _valid_browser_url(url):
    """True if `url` is safe to hand to `chromium <url>` via a shell. Rejects
    anything that isn't http(s) or contains shell metacharacters — the command
    is built into an `su -c` string, so an unsanitized URL is a shell-injection
    vector. Kept as a pure function so it can be unit-tested in isolation."""
    if not url or not url.startswith(("http://", "https://")):
        return False
    return not any(c in url for c in _URL_BAD_CHARS)


_WIN_ID_RE = re.compile(r"^0x[0-9a-fA-F]{1,16}$")


def _valid_x_window_id(wid):
    """True if `wid` is a wmctrl window id (0x-prefixed hex). The id is passed
    to `wmctrl -i -a/-c <id>` as a subprocess argv element (not a shell string),
    but validating it keeps a malformed value from reaching wmctrl at all. Pure
    function so it can be unit-tested in isolation."""
    return bool(wid and _WIN_ID_RE.match(wid))


def _valid_launch_cmd(cmd):
    """True if `cmd` is acceptable to run on the xpra display. The command is the
    user's own shell command (they already have a terminal as this user, so this
    is no privilege escalation) — we only reject empty, over-long, or commands
    with NUL / newlines that would split the `su -c` string into extra commands."""
    if not cmd or len(cmd) > 1024:
        return False
    return "\n" not in cmd and "\r" not in cmd and "\x00" not in cmd


def _launch_prog(cmd):
    """The program token of a shell command, skipping a leading `env` and any
    VAR=val assignments (e.g. 'env FOO=1 eog x.jpg' -> 'eog', 'A=b /snap/bin/x'
    -> '/snap/bin/x'). Pure function — used to decide which D-Bus session a
    launched app gets (snap apps need the real user bus; others get the private
    apps bus)."""
    try:
        toks = shlex.split(cmd)
    except ValueError:
        toks = cmd.split()
    i = 0
    while i < len(toks):
        t = toks[i]
        if os.path.basename(t) == "env" or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", t):
            i += 1
            continue
        break
    return toks[i] if i < len(toks) else ""
