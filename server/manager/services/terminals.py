"""Terminal lifecycle: start, stop, restore, inject text."""
import json
import os
import pwd
import re
import socket
import stat
import subprocess
import threading
import time

from ..core.background import _cache, _cached
from ..core.files import _atomic_write
from ..core.identity import _ctx_home, _user_home
from ..core.logs import log
from ..core.registry import _read_users_registry
from ..core.settings import BASE_PORT, MAX_INSTANCE
from ..core.units import (
    _provision_user, _resource_props, _sanitize_unit, _selinux_props, _term_helper,
    _unit_alive, _user_term_port, _wait_path, _wait_tcp, _workdir_props,
)
from ..core.user_files import _as_user, _open_user, _read_user_text
from .policies import _read_term_history_mb, _read_term_restore_mode
from .sessions import _sign_session
from .xpra import _ensure_user_x11_dbus, _user_xpra_display


def _list_running_terminals(user=None):
    # Running terminal instance numbers for `user` (per-user vibetop-uttyd-<user>-<N>
    # transient units). On the status hot path (every client polls this every few
    # seconds). A wedged systemd/D-Bus must not stall every poll behind it forever,
    # so cap the fork with a timeout and degrade to "none running" rather than raise.
    pat = ("vibetop-uttyd-%s-*" % _sanitize_unit(user)) if user else "vibetop-uttyd-*"
    try:
        out = subprocess.run(
            ["systemctl", "list-units", pat,
             "--no-pager", "--plain", "--no-legend", "--all"],
            capture_output=True, text=True, timeout=10,
        )
    except (subprocess.TimeoutExpired, OSError) as e:
        log.warning("list-units failed/timed out: %s", e)
        return []
    running = []
    who = re.escape(_sanitize_unit(user)) if user else r"[A-Za-z0-9_.-]+?"
    rx = re.compile(r"vibetop-uttyd-" + who + r"-(\d+)\.service")
    for line in out.stdout.strip().split("\n"):
        m = rx.search(line)
        if m and "running" in line:
            running.append(int(m.group(1)))
    return sorted(set(running))


# Terminal tab names, keyed by instance number. Server-side so a rename shows up
# on every device of the same user. `user` scopes it to a specific Linux user's
# home (used off the request path, e.g. clearing a name when a fresh session
# starts); default follows the current request's user.
def _tab_names_file(user=None):
    home = _user_home(user) if user else _ctx_home()
    return os.path.join(home, ".local/share/terminal-tab-names.json")


# Tab ORDER, same reasoning as the names above: terminal N is the same shared
# session on every device, so the arrangement of the strip is a property of the
# user, not of one browser's localStorage. Stored as a bare list of instance
# numbers.
def _tab_order_file(user=None):
    home = _user_home(user) if user else _ctx_home()
    return os.path.join(home, ".local/share/terminal-tab-order.json")


def _read_tab_order(user=None):
    """The saved tab order as [n, ...]; tolerant of a missing/corrupt file, and
    of junk inside it — a bad entry is dropped, never raised, or one hand-edited
    file would wedge the tab strip on every device at once."""
    try:
        d = json.loads(_read_user_text(_tab_order_file(user), user))
        if not isinstance(d, list):
            return []
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        return []
    out, seen = [], set()
    for v in d:
        try:
            n = int(v)
        except (TypeError, ValueError):
            continue
        if 1 <= n <= MAX_INSTANCE and n not in seen:
            seen.add(n)
            out.append(n)
    return out


def _write_tab_order(order, user=None):
    _atomic_write(_tab_order_file(user), json.dumps(order))


_tab_names_lock = threading.Lock()
_tab_order_lock = threading.Lock()
# The xdg-open/$BROWSER shim that routes a terminal's "open a browser" into the
# user's vibetop Browser (installed by server/install.sh). A long-lived per-user
# token exported into the terminal env lets the shim authenticate the browser-open.
XDG_OPEN_SHIM = "/usr/local/bin/xdg-open"
BROWSER_TOKEN_TTL = 3650 * 24 * 3600            # ~10y — the token lives with the terminal


def _term_instance(user, n):
    return f"{_sanitize_unit(user)}-{int(n)}"


def _term_units(user, n):
    tag = _term_instance(user, n)
    return f"vibetop-uterm-{tag}.service", f"vibetop-uttyd-{tag}.service"


# ---- Saved terminal state (restore after a reboot) -------------------------
# Each session daemon saves its output and cwd under the user's own home (it
# runs as them; see vibetop-session save_session_state). The manager only
# stats this tree — it never reads the saved output — and deletes it AS THE
# USER, so root never writes into a home.
TERM_STATE_REL = ".local/state/vibetop/terminals"


def _term_state_root(user):
    return os.path.join(_user_home(user), TERM_STATE_REL)


def _term_state_dir(user, n):
    return os.path.join(_term_state_root(user), str(int(n)))


def _restorable_terminals(user):
    """Terminal numbers with saved state from a session that is gone (a reboot,
    a crash, the idle reaper). Not closed ones: closing deletes the state."""
    root = _term_state_root(user)
    try:
        with _as_user(user):
            names = os.listdir(root)
    except OSError:
        return []
    out = []
    for name in names:
        # ASCII digits with no leading zero: "03" or "\u0663" would pass
        # isdigit() and name a tab that closing could never delete (it removes
        # str(int(name)), "3").
        if not re.fullmatch(r"[1-9][0-9]{0,3}", name) or int(name) > MAX_INSTANCE:
            continue
        try:
            with _as_user(user):
                st = os.lstat(os.path.join(root, name, "meta.json"))
        except OSError:
            continue
        if stat.S_ISREG(st.st_mode):
            out.append(int(name))
    return sorted(out)


def _read_term_meta(user, n):
    """A terminal's saved meta.json as a dict, or None. Read as the user, with
    a size cap."""
    path = os.path.join(_term_state_dir(user, n), "meta.json")
    try:
        with _open_user(path, user) as f:
            meta = json.loads(f.read(1 << 20))
        return meta if isinstance(meta, dict) else None
    except (OSError, ValueError):
        return None


# Terminals this manager started, by (user, n) -> monotonic time: a terminal
# opened a moment ago has not made its first save yet, and must not be called
# unprotected for it.
_term_started_at = {}
TERM_FIRST_SAVE_GRACE = 30.0


def _unprotected_terminals(user, running):
    """Running terminals that a restart would not bring back with their command:
    their session daemon predates saving the running command (no "job" in its
    saved state) or saves nothing at all. Daemons never restart, so only closing
    and reopening the tab fixes them."""
    now = time.monotonic()
    out = []
    for n in running:
        if now - _term_started_at.get((user, n), -1e9) < TERM_FIRST_SAVE_GRACE:
            continue
        meta = _read_term_meta(user, n)
        if meta is None or "job" not in meta:
            out.append(n)
    return out


# After a reboot nothing is running, and a tab's session used to come back only
# when its iframe first loaded, which terminals.html does only for the tab you
# click. A Claude Code session in a background tab stayed down until then. The
# status poll starts every terminal waiting to be restored, in the background,
# at most once per TERM_AUTOSTART_EVERY each.
TERM_AUTOSTART_EVERY = 60.0
_term_autostart_tried = {}
_term_autostart_lock = threading.Lock()


def _autostart_restorable(user, waiting):
    now = time.monotonic()
    todo = []
    with _term_autostart_lock:
        for n in waiting:
            if now - _term_autostart_tried.get((user, n), -1e9) >= TERM_AUTOSTART_EVERY:
                _term_autostart_tried[(user, n)] = now
                todo.append(n)
    if not todo:
        return

    def run():
        for n in todo:
            try:
                ok, res = _start_user_terminal(user, n)
                if not ok:
                    log.warning("terminal %s-%d restore start failed: %s", user, n, res)
                else:
                    log.info("terminal %s-%d restored after a restart", user, n)
            except Exception as e:
                log.warning("terminal %s-%d restore start failed: %s", user, n, e)
        _cache.pop("running_terminals:" + user, None)

    threading.Thread(target=run, name="term-restore-%s" % user, daemon=True).start()


def _restore_terminals_at_start(delay=20.0):
    """Background thread, once per manager start: bring back every user's
    terminals that a reboot stopped, without waiting for anyone to open the
    Terminal page (a scheduled "continue" overnight needs its Claude Code back).
    A plain manager restart finds them all still running and does nothing."""
    time.sleep(delay)
    for user in list(_read_users_registry().keys()):
        try:
            running = set(_list_running_terminals(user))
            waiting = [n for n in _restorable_terminals(user) if n not in running]
            if waiting:
                _autostart_restorable(user, waiting)
        except Exception as e:
            log.warning("terminal restore at start failed for %s: %s", user, e)


def _term_restoring_marker(user, n):
    return "/tmp/vibetop-session-%s.restoring" % _term_instance(user, n)


def _wait_terminal_restored(user, n, timeout=45.0):
    """Wait until (user, N)'s daemon is up and has finished putting back the
    command it was restored with (it holds a .restoring marker until then).
    The marker counts only when the user owns it: /tmp is shared."""
    try:
        uid = pwd.getpwnam(user).pw_uid
    except KeyError:
        return False
    sock_path = _term_socket(user, n)
    marker = _term_restoring_marker(user, n)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if os.path.exists(sock_path):
            try:
                st = os.lstat(marker)
                busy = st.st_uid == uid and stat.S_ISREG(st.st_mode)
            except OSError:
                busy = False
            if not busy:
                return True
        time.sleep(0.25)
    return False


def _forget_terminal_state(user, n=None):
    """Delete saved state for terminal N (or every terminal), as the user. Call
    only after the session is stopped: a live daemon would save it again."""
    path = _term_state_root(user) if n is None else _term_state_dir(user, n)
    if not os.path.lexists(path):
        return
    try:
        subprocess.run(["runuser", "-u", user, "--", "rm", "-rf", "--", path],
                       capture_output=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("terminal %s-%s: forgetting saved state failed: %s", user, n, e)


def _write_browser_token(user):
    """Persist a long-lived per-user browser-open token at
    ~/.config/vibetop/browser.token (0600, owned by the user). The xdg-open shim
    reads it so "open a browser" (OAuth logins etc.) routes into THIS user's
    Browser app from ANY of their processes — including terminals started before
    the VIBETOP_SESSION env existed. This is what makes the routing GENERAL: it no
    longer depends on a terminal having inherited the env. Best-effort."""
    try:
        home = _user_home(user)
        d = os.path.join(home, ".config", "vibetop")
        path = os.path.join(d, "browser.token")
        # 0600 comes from the temp file it is written through.
        _atomic_write(path, _sign_session(user, ttl=BROWSER_TOKEN_TTL), owner=user)
        return path
    except Exception as e:
        log.warning("browser token write failed for %s: %s", user, e)
        return None


def _user_terminal_setenvs(user):
    # Export the user's OWN X11 display so a GUI app run from their terminal shows
    # up on their X11 Launcher (once that display is open).
    envs = ["TERM=xterm-256color", "LANG=en_US.UTF-8"]
    try:
        pw = pwd.getpwnam(user)
        uid, gid = pw.pw_uid, pw.pw_gid
        # Point D-Bus at the per-user PRIVATE, activation-free bus (same one the X11
        # Launcher uses), NOT the real session bus: on the real bus a GNOME/GTK app
        # (evince, eog, …) launched from the terminal hangs ~40s on the
        # xdg-desktop-portal/at-spi activation timeout (no GNOME session here);
        # on the private bus it starts in ~0.1s. systemctl --user / gsettings are
        # unaffected (they reach the user manager via $XDG_RUNTIME_DIR, not this
        # address — verified). Snap browsers (firefox/chromium) are the one thing
        # that needs the real bus, and get it back via the /usr/local/bin real-bus
        # shims (they can't run on the activation-free bus at all). Falls back to
        # the real bus if the private bus can't be started (no worse than before).
        bus = _ensure_user_x11_dbus(user, uid, gid) or f"/run/user/{uid}/bus"
        envs += [f"DISPLAY=:{_user_xpra_display(user, 'x11')}",
                 f"DBUS_SESSION_BUS_ADDRESS=unix:path={bus}",
                 f"XDG_RUNTIME_DIR=/run/user/{uid}"]
    except KeyError:
        pass
    # Route "open a browser" (OAuth logins, xdg-open, $BROWSER) into THIS user's
    # vibetop Browser app: a long-lived per-user token the shim presents to the
    # manager's /api/browser/open (see apps/everyday/terminal/xdg-open-shim.sh). Best-effort.
    try:
        envs.append("VIBETOP_SESSION=" + _sign_session(user, ttl=BROWSER_TOKEN_TTL))
        envs.append(f"VIBETOP_MGR_PORT={BASE_PORT}")
        if os.path.exists(XDG_OPEN_SHIM):
            envs.append(f"BROWSER={XDG_OPEN_SHIM}")
        _write_browser_token(user)   # also drop the token file so old/env-less terminals route too
    except Exception as e:
        log.warning("terminal env: browser-open setup failed for %s: %s", user, e)
    # Forward the session daemon's tuning knobs from the manager's environment so a
    # host can set a low-bandwidth profile in ONE place (the manager unit /
    # /etc/vibetop/manager.env) and have it reach every user's session — systemd-run
    # doesn't inherit the manager's env, so an un-forwarded var never arrives.
    # CLAUDE_SESSION_REPLAY_RATE (bytes/sec) paces the on-connect ring replay so a
    # thin/high-latency link doesn't flood the WebSocket keepalive into a reconnect
    # loop; CLAUDE_SESSION_BUFSIZE caps the ring (less to replay). Unset -> the
    # daemon's built-in defaults (no pacing, 2 MB ring), so this is a no-op by
    # default. Only reaches sessions started AFTER a manager restart.
    # The ring size is the Config app's "Terminal history" (which falls back to
    # this same env var before its first save), so it is always sent.
    envs.append("CLAUDE_SESSION_BUFSIZE=%d" % (_read_term_history_mb() * 1024 * 1024))
    envs.append("VIBETOP_TERM_RESTORE_CMDS=" + _read_term_restore_mode())
    for k in ("CLAUDE_SESSION_REPLAY_RATE", "CLAUDE_SESSION_REPLAY_CHUNK",
              "CLAUDE_SESSION_REPLAY_ADAPTIVE", "CLAUDE_SESSION_REPLAY_BUDGET",
              "CLAUDE_SESSION_REPLAY_SNDBUF", "CLAUDE_SESSION_REPLAY_SCREEN"):
        v = os.environ.get(k)
        if v:
            envs.append(f"{k}={v}")
    return envs


_term_start_locks = {}
_term_start_locks_guard = threading.Lock()


def _term_start_lock(user, n):
    key = _term_instance(user, n)
    with _term_start_locks_guard:
        return _term_start_locks.setdefault(key, threading.Lock())


def _start_user_terminal(user, n):
    """Launch the session daemon + web server for (user, N) as that user. Returns
    (ok, port_or_error).

    A terminal is TWO units, and only both together are a terminal. The session
    daemon can die under a live web server — an OOM kill of anything the user ran in
    that shell took the daemon's whole unit down (a 42G local-LLM run, 2026-09-22)
    — and the orphan web server then spawns `vibetop-session attach`, which exits 1 at
    once, on every reconnect: the tab flashes "reconnecting" every ~3s forever.
    Nothing healed it, because "is N running?" asks only about the web server. So: a
    healthy pair is left alone (a racing second start is a no-op, not an
    "already loaded" failure), and an orphan web server is stopped and the pair
    restarted; when only the web half died, only it is started. Serialized per terminal so two cold /tN/ requests cannot both
    tear down and relaunch."""
    with _term_start_lock(user, n):
        sess_unit, ttyd_unit = _term_units(user, n)
        orphan = False
        if _unit_alive(ttyd_unit):
            if _unit_alive(sess_unit):
                return True, _user_term_port(user, n)
            log.warning("terminal %s-%d: session daemon gone under a live web server; "
                        "restarting the pair", user, n)
            try:
                subprocess.run(["systemctl", "stop", ttyd_unit, sess_unit],
                               capture_output=True, timeout=15)
            except (OSError, subprocess.SubprocessError):
                pass
            orphan = True
        _term_started_at[(user, int(n))] = time.monotonic()
        return _start_user_terminal_locked(user, n, keep_name=orphan)


def _start_user_terminal_locked(user, n, keep_name=False):
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return False, f"unknown user {user}"
    # A FRESH start (no live session for this number) must forget any tab name
    # left over from a prior session — see _forget_tab_name. Read from the ~2s
    # running-set cache so this adds no extra systemctl fork on the hot path, and
    # reflects the pre-start state (callers pop the cache only *after* starting).
    was_running = n in _cached("running_terminals:" + user, 2.0,
                               lambda: _list_running_terminals(user))
    _provision_user(user)
    inst = _term_instance(user, n)
    port = _user_term_port(user, n)
    sess_unit, ttyd_unit = _term_units(user, n)
    base = (["systemd-run", "--collect", f"--uid={user}", f"--gid={pw.pw_gid}"]
            + _resource_props() + _workdir_props(pw)      # land the shell in ~, not /
            + _selinux_props())                           # or openpty() is denied
    setenvs = []
    for e in _user_terminal_setenvs(user):
        setenvs += ["--setenv", e]
    # Only the session daemon saves/restores; the web server never needs the path.
    restorable = n in _restorable_terminals(user)
    state_env = ["--setenv", "VIBETOP_TERM_STATE=" + _term_state_dir(user, n)]
    # The web server died and the shell did not: start only the web half (a second
    # start of the session unit would fail as "already loaded").
    session_alive = _unit_alive(sess_unit)
    try:
        if not session_alive:
            # OOMPolicy=continue: when the kernel OOM-kills something the user ran
            # in this shell, kill THAT process and keep the terminal. systemd's
            # default (stop) tears the whole unit down — the session daemon, the
            # shell, every job in it — for one runaway child.
            r1 = subprocess.run(
                base + ["--property", "OOMPolicy=continue",
                        f"--unit={sess_unit}"] + setenvs + state_env +
                [_term_helper("vibetop-session"), "serve", inst],
                capture_output=True, text=True, timeout=30)
            if r1.returncode != 0:
                return False, (r1.stderr or r1.stdout or "session start failed").strip()
            # Wait for the daemon to bind its socket before starting the web server (which would
            # otherwise `attach` to a not-yet-existent socket and exit). Mirrors the
            # old unit's ExecStartPre.
            #
            # THE SAME SHAPE AS THE PRIVATE-D-BUS BUG, and reached from
            # _handle_authcheck, so nginx pays it on a cold /tN/: systemd-run above
            # returns 0 when the unit is ACCEPTED, and a session daemon that dies on
            # startup leaves this polling a socket that will never appear. Bail on a
            # dead unit instead of sleeping out all 5s and then launching a server to
            # `attach` to nothing, which produced a tab that was slow AND broken.
            sock = f"/tmp/vibetop-session-{inst}.sock"
            if not _wait_path(sock, 5.0, sess_unit):
                subprocess.run(["systemctl", "stop", sess_unit],
                               capture_output=True, timeout=15)
                return False, "session daemon never bound %s" % sock
        r2 = subprocess.run(
            base + [f"--unit={ttyd_unit}"] + setenvs +
            [_term_helper("ttyd-run.sh"), inst, str(port), str(int(n))],
            capture_output=True, text=True, timeout=30)
        # Never take a shell that was already running down with a failed web half.
        ours = [] if session_alive else [sess_unit]
        if r2.returncode != 0:
            if ours:
                subprocess.run(["systemctl", "stop", *ours],
                               capture_output=True, timeout=15)
            return False, (r2.stderr or r2.stdout or "terminal web server start failed").strip()
        # The RESULT of this wait used to be discarded, so a server that never bound
        # was reported as a successful start: the caller cached the port, nginx
        # proxied to nothing, and the user got a 502 tab with no error anywhere.
        if not _wait_tcp(port, unit=ttyd_unit):
            subprocess.run(["systemctl", "stop", ttyd_unit, *ours],
                           capture_output=True, timeout=15)
            return False, f"the terminal web server never bound port {port}"
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    # A restored session is the same terminal coming back, so it keeps its name.
    if not (was_running or keep_name or restorable or session_alive):
        _forget_tab_name(user, n)       # fresh session -> clean name
    return True, port


def _stop_user_terminal(user, n):
    sess_unit, ttyd_unit = _term_units(user, n)
    try:
        subprocess.run(["systemctl", "stop", ttyd_unit, sess_unit],
                       capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    return True, None


def _read_tab_names(user=None):
    """Terminal tab names as {str(n): name}; tolerant of a missing/corrupt file."""
    try:
        d = json.loads(_read_user_text(_tab_names_file(user), user))
        return d if isinstance(d, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        return {}


def _write_tab_names(d, user=None):
    _atomic_write(_tab_names_file(user), json.dumps(d))


def _forget_tab_name(user, n):
    """Drop the stored tab name for (user, N). Called when a genuinely FRESH
    terminal session starts, so a reused number can't inherit a name left behind
    by an abnormal close (browser crash / host reboot / manager restart) where the
    client's name-clear POST never ran. Ties the name's lifetime to the session,
    not to the browser cooperating on close."""
    with _tab_names_lock:
        names = _read_tab_names(user)
        if names.pop(str(int(n)), None) is not None:
            _write_tab_names(names, user)
INJECT_DRAIN = 0.75                 # per-connection read-to-EOF bound — see _inject_terminal
INJECT_ENTER_GAP = 0.3              # beat between the text and the Enter — see _inject_terminal


def _term_socket(user, n):
    return f"/tmp/vibetop-session-{_term_instance(user, n)}.sock"


class _TerminalRestorePending(Exception):
    """The target is recovering and no scheduled keystrokes have been sent."""


def _read_terminal_output(user, n, budget=1.5):
    """The output a new client of (user, N) would be sent: the end of what the
    terminal printed. b"" when it cannot be read within `budget` seconds."""
    out, total = [], 0
    deadline = time.monotonic() + budget
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(budget)
            s.connect(_term_socket(user, n))
            while time.monotonic() < deadline and total < (64 << 20):
                try:
                    chunk = s.recv(1 << 20)
                except socket.timeout:
                    break
                if not chunk:
                    break
                out.append(chunk)
                total += len(chunk)
                s.settimeout(0.1)              # silence after the first bytes: that was all
    except OSError:
        return b""
    return b"".join(out)


def _send_terminal_bytes(sock_path, payload):
    """One write on its own connection: connect → PRE-DRAIN the replay →
    send → SHUT_WR → read to EOF (bounded by INJECT_DRAIN) → close.

    The pre-drain is the delivery guarantee, not politeness. The daemon
    queues the ENTIRE replay ring to every new client, and its backpressure
    guard kills any client whose queue grows past MAX_OUTQ on the next
    broadcast — on old daemons (they never restart) that threshold is BELOW
    the ring cap, so a warm terminal kills fresh clients the moment any
    live byte arrives, possibly BEFORE our payload is read; from our side
    that's indistinguishable from success (EOF either way), so a retry
    can't close the hole. Reading the replay down to ~100ms of silence
    first empties our queue entirely — an empty queue is never
    length-checked, so the kill cannot hit us — and only then do we send."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(5)
        s.connect(sock_path)
        quiet_deadline = time.monotonic() + 2.0     # cap: a flooding terminal never goes quiet
        s.settimeout(0.1)
        while time.monotonic() < quiet_deadline:
            try:
                if not s.recv(1 << 20):             # EOF mid-replay: daemon already dropped us
                    break
            except socket.timeout:
                break                               # ~100ms of silence — replay fully drained
            except OSError:
                break
        s.settimeout(5)
        s.sendall(payload)
        try:
            s.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        deadline = time.monotonic() + INJECT_DRAIN
        s.settimeout(0.2)
        while time.monotonic() < deadline:
            try:
                if not s.recv(65536):   # daemon removed us after the PTY write
                    break
            except socket.timeout:
                continue
            except OSError:
                break
    finally:
        try:
            s.close()
        except OSError:
            pass


def _inject_terminal(user, n, text):
    """Type `text` + Enter into (user, N)'s PTY. Returns (ok, error).

    Raises _TerminalRestorePending before sending bytes if the target needs
    more time to restore.

    Deliberately does NOT cold-start a stopped terminal: a fresh bash has none of
    the session the message was written for, so "continue" would land as
    `command not found`. A clear failure beats a confusing one. The exception
    is a terminal waiting to be restored after a reboot: its session (a resumed
    Claude Code) is coming back, so it is started, and the message waits until
    the daemon has put the restored command back.

    Sends \\r, not \\n — the attach client clears ICRNL, so \\r is what a real
    Enter delivers.

    The Enter is a SEPARATE write, INJECT_ENTER_GAP after the text — never glued
    onto it. Text+\\r in one write reaches the foreground app as ONE stdin read,
    and a paste-detecting TUI (Claude Code — the flagship target of this feature)
    treats a rapid multi-char chunk as a paste: the \\r becomes a newline in its
    composer instead of a submit, so the message sits at the prompt unexecuted.
    bash survives either shape (readline is per-byte), which is how the glued
    form passed live verification. Same reason driving Claude Code via tmux
    needs `send-keys <text>; sleep; send-keys Enter` rather than one call.

    Each write rides its OWN SHORT-LIVED connection, half-closed (SHUT_WR)
    right after sending and then read to EOF. Two reasons, both learned from
    real failures:

    * A lingering connection gets KILLED by the daemon's backpressure guard.
      On connect the daemon queues its whole replay ring to the new client
      (`client_outq`); every burst of live PTY output then EXTENDS that queue,
      and once it passes MAX_OUTQ the daemon drops the client (`broadcast`'s
      `len(q) > MAX_OUTQ` → dead). The old drain-in-place design stayed
      connected ~1s (gap + drain), which on a busy terminal near ring capacity
      was killed mid-conversation every time — the Enter's sendall then raised
      Broken pipe and the schedule failed ("could not reach terminal N:
      [Errno 32] Broken pipe", 5/5 overnight once the target terminal's ring
      warmed up). A connection that lives only for one write + EOF is gone in
      milliseconds — the queue can't outgrow anything while we're attached.

    * The half-close + read-to-EOF (not a bare close) preserves the original
      ECONNRESET fix: closing with the replay unread RSTs the daemon's OWN
      recv(), which drops the client BEFORE writing our bytes to the PTY (the
      message vanished while the sweeper reported "sent"). SHUT_WR delivers
      our bytes and EOF in order — the daemon writes to the PTY on the data
      recv, removes us on the EOF recv — and we keep reading its replay until
      it hangs up, so nothing is ever RST'd. The paste-detection guarantee is
      unchanged: the PTY still sees text and \\r as two writes,
      INJECT_ENTER_GAP apart."""
    try:
        running = _list_running_terminals(user)
    except Exception:
        running = []
    sock_path = _term_socket(user, n)
    if int(n) not in running and int(n) in _restorable_terminals(user):
        # Waiting to be restored after a restart: the session the message was
        # written for is coming back, so start it and let it finish resuming
        # (Claude Code reopening its conversation) before typing.
        ok, res = _start_user_terminal(user, int(n))
        _cache.pop("running_terminals:" + user, None)
        if not ok:
            raise _TerminalRestorePending(f"terminal {int(n)} could not be restored: {res}")
        if not _wait_terminal_restored(user, int(n)):
            raise _TerminalRestorePending(f"terminal {int(n)} is still restoring")
        running = [int(n)]
    elif int(n) in running and os.path.lexists(_term_restoring_marker(user, int(n))) \
            and not _wait_terminal_restored(user, int(n)):
        raise _TerminalRestorePending(f"terminal {int(n)} is still restoring")
    if int(n) not in running or not os.path.exists(sock_path):
        return False, f"terminal {int(n)} is not running"

    def _sendkeys_retry(payload, attempts=3):
        """Old daemons (they never restart) keep the buggy MAX_OUTQ < ring-cap
        threshold, which can still kill even a short-lived client in the small
        race window between accept and our data being read (~5% on an idle
        terminal with a ticking TUI spinner). Retry rides it out. The rare
        ambiguous case — killed AFTER our bytes were read — can double-deliver;
        for this feature a doubled text/Enter is harmless while a LOST
        "continue" wastes the whole usage-reset window, so we err on retry."""
        last = None
        for i in range(attempts):
            try:
                _send_terminal_bytes(sock_path, payload)
                return
            except (OSError, socket.timeout) as e:
                last = e
                time.sleep(0.25 * (i + 1))
        raise last

    try:
        _sendkeys_retry(text.encode("utf-8", "replace"))
        time.sleep(INJECT_ENTER_GAP)        # a beat, so the text lands as its own chunk
        _sendkeys_retry(b"\r")              # then Enter as a distinct keypress
        return True, None
    except (OSError, socket.timeout) as e:
        return False, f"could not reach terminal {int(n)}: {e}"
