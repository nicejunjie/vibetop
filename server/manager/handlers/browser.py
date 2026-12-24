"""/api/browser and /api/x: Browser and X11 Launcher."""
import json
import os
import pwd
import shutil
import subprocess
import threading

from ..core.files import _atomic_write, _chown_app
from ..core.identity import _ctx_user
from ..core.logs import log
from ..services.desktop import _signal_browser_focus
from ..services.fileagent import _ensure_fileagent, _fs_call
from ..services.fileview import _fileview_local_path, _fileview_ticket
from ..services.xpra import (
    _CHROMIUM_CANDIDATES, _chromium_for_user, _ensure_user_x11_dbus, _is_snap_launch,
    _launch_prog, _redeliver_browser_handoffs, _sigterm_browser_chromium,
    _spawn_browser_handoff, _user_xpra_display, _valid_browser_url, _valid_launch_cmd,
    _valid_x_window_id,
)


class BrowserRoutes:
    def _handle_browser_open(self):
        # Open a URL in THIS user's own Browser (Chromium on their per-user xpra
        # display, as them). No longer admin-only — it acts as the request user.
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        url = data.get("url", "")
        if not _valid_browser_url(url):
            self._json(400, {"error": "invalid url"})
            return
        user = self._require_authed()
        if not user:
            return
        fv_path = _fileview_local_path(url)
        if fv_path is not None:
            url = "http://127.0.0.1/api/fileview/enter?t=" + _fileview_ticket(user, fv_path)
        try:
            uid = pwd.getpwnam(user).pw_uid
        except KeyError:
            self._json(500, {"error": f"unknown user: {user}"})
            return
        if self._ensure_user_xpra(user, "browser") is None:
            self._json(503, {"error": "browser display could not start"})
            return
        disp = _user_xpra_display(user, "browser")
        _chrome, profile = _chromium_for_user(user)
        if not _chrome:
            # Fail loudly: without this the f-string below would interpolate the
            # literal "None" and `su -c` would report a confusing command-not-found.
            log.warning("browser/open: no chromium found (looked in %s)",
                        ", ".join(_CHROMIUM_CANDIDATES))
            self._json(500, {"error": "no chromium installed on this host"})
            return
        # The URL is already validated (http(s) + no shell metacharacters incl.
        # backslash) before it reaches this `su -c` shell string. The child waits
        # for the main Chromium window on a cold start, then forwards the URL.
        # It is tracked so a reshape that restarts Chromium meanwhile can deliver
        # it again (_redeliver_browser_handoffs), and reaped in a daemon thread.
        _spawn_browser_handoff(user, uid, disp, _chrome, profile, url)
        _signal_browser_focus(user)     # nudge the user's desktop to switch to the Browser app
        self._json(200, {"ok": True, "url": data.get("url", "")})

    def _handle_browser_type(self):
        # Inject committed TEXT into THIS user's Browser (Chromium on their xpra
        # display) via `xdotool type`. This is how the mobile keyboard delivers
        # text: the phone's own IME composes (pinyin/dictation/autocorrect) and we
        # type the finished string server-side. xdotool uses X's Unicode-keysym
        # mechanism, so CJK/emoji/accents land verbatim — the key-event path can't
        # carry them (the X server drops keys with no keysym) and iOS blocks the
        # clipboard route. Text goes on STDIN (never a shell string), so there is
        # no metacharacter-injection surface at all.
        body = self._read_body(65536)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        text = data.get("text", "")
        if not isinstance(text, str) or not text:
            self._json(400, {"error": "text required"})
            return
        if len(text) > 10000:
            self._json(400, {"error": "text too long"})
            return
        user = self._require_authed()
        if not user:
            return
        self._ensure_user_xpra(user, "browser")
        disp = _user_xpra_display(user, "browser")
        try:
            # `su <user> -c` (no login shell) as the display owner; DISPLAY inline;
            # xhost si:localuser lets them reach the display with no X cookie. The
            # only interpolation is `disp` (an int) — the text is stdin.
            r = subprocess.run(
                ["su", user, "-c",
                 f"DISPLAY=:{disp} exec /usr/bin/xdotool type --clearmodifiers --file -"],
                input=text.encode("utf-8"), timeout=15,
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            )
        except Exception as e:
            log.warning("browser type failed for %s: %s", user, e)
            self._json(500, {"error": "type failed"})
            return
        if r.returncode != 0:
            log.warning("browser type xdotool rc=%s: %s", r.returncode,
                        (r.stderr or b"").decode("utf-8", "replace")[:200])
            self._json(500, {"error": "type failed"})
            return
        self._json(200, {"ok": True})

    # Committed-text keyboard: navigation/edit keys the phone IME can't send as
    # text. Allowlist only — the value is a fixed xdotool keysym (no injection).
    _XDOTOOL_KEYS = {
        "Enter": "Return", "Backspace": "BackSpace", "Tab": "Tab", "Escape": "Escape",
        "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left", "ArrowRight": "Right",
        "Home": "Home", "End": "End", "Delete": "Delete", "Space": "space",
    }

    def _handle_browser_key(self):
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        keysym = self._XDOTOOL_KEYS.get(data.get("key", ""))
        if not keysym:
            self._json(400, {"error": "invalid key"})
            return
        user = self._require_authed()
        if not user:
            return
        self._ensure_user_xpra(user, "browser")
        disp = _user_xpra_display(user, "browser")
        try:
            r = subprocess.run(
                ["su", user, "-c",
                 f"DISPLAY=:{disp} exec /usr/bin/xdotool key --clearmodifiers {keysym}"],
                timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            )
        except Exception as e:
            log.warning("browser key failed for %s: %s", user, e)
            self._json(500, {"error": "key failed"})
            return
        if r.returncode != 0:
            self._json(500, {"error": "key failed"})
            return
        self._json(200, {"ok": True})

    _BROWSER_SHAPES = ("desktop", "mobile")

    def _handle_browser_shape(self):
        # POST {shape:"mobile"|"desktop"} — reshape THIS user's Browser Chromium to
        # the claiming device. Writes the shape file browser-loop.sh reads, then
        # SIGTERMs their chromium so the loop respawns it with the matching flags
        # (mobile UA + touch + 2x DPI for a phone; desktop otherwise). Same profile
        # + --restore-last-session, so tabs/logins follow across devices. No-op when
        # already that shape. Claimed by xpra-patches on connect + the double-tap
        # re-claim gesture. Acts as the request user (per-user), like /browser/open.
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        shape = data.get("shape")
        if shape not in self._BROWSER_SHAPES:
            self._json(400, {"error": "invalid shape"})
            return
        user = self._require_authed()
        if not user:
            return
        self._ensure_user_xpra(user, "browser")
        _chrome, profile = _chromium_for_user(user)
        sf = os.path.join(profile, "vibetop-shape")
        try:
            with open(sf) as f:
                cur = f.read().strip()
        except OSError:
            cur = "desktop"
        if cur == shape:
            self._json(200, {"ok": True, "shape": shape, "changed": False})
            return
        try:
            os.makedirs(profile, exist_ok=True)
            _atomic_write(sf, shape)
            _chown_app(sf, user)            # browser-loop.sh reads it AS the user
            try:
                os.chmod(sf, 0o644)
            except OSError:
                pass
            # SIGTERM only THIS user's chromium of THIS profile (its cmdline carries
            # --user-data-dir=<profile>; browser-loop.sh's does not), so the loop
            # respawns it with the new shape.
            _sigterm_browser_chromium(user, profile)
        except Exception as e:
            log.warning("browser reshape failed for %s: %s", user, e)
            self._json(500, {"error": "reshape failed"})
            return
        # A link opened a moment ago (a terminal link on a cold Browser) may
        # still be waiting to be handed over; give it to the restarted instance.
        try:
            again = _redeliver_browser_handoffs(
                user, pwd.getpwnam(user).pw_uid, _user_xpra_display(user, "browser"),
                _chrome, profile)
            if again:
                log.info("browser shape: re-delivering %d pending URL(s) for %s", len(again), user)
        except Exception as e:
            log.warning("browser reshape: URL re-delivery failed for %s: %s", user, e)
        log.info("browser shape -> %s for %s", shape, user)
        self._json(200, {"ok": True, "shape": shape, "changed": True})

    # ---- X11 Launcher: run/list/switch GUI apps on the xpra display --------

    def _handle_x_launch(self):
        # POST {cmd} — run a GUI command on THIS user's own X11 xpra display, as
        # them (their own login shell, like opening a terminal — no escalation,
        # so no longer admin-only). No command allowlist by design (same as their
        # Terminal). Their display is started on demand if not already up.
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        cmd = (data.get("cmd") or "").strip()
        if not _valid_launch_cmd(cmd):
            self._json(400, {"error": "invalid command"})
            return
        user = self._require_authed()
        if not user:
            return
        try:
            uid = pwd.getpwnam(user).pw_uid
        except KeyError:
            self._json(500, {"error": f"unknown user: {user}"})
            return
        self._ensure_user_xpra(user, "x11")          # start their display if needed
        disp = _user_xpra_display(user, "x11")
        prog = _launch_prog(cmd)
        # D-Bus per app. Snap apps (Firefox/Chromium) need the user's REAL session
        # bus (confinement) and don't hang on the portal, so they keep it. GNOME/GTK
        # apps (evince/eog/…) get the PRIVATE, activation-free bus so they don't wait
        # out the ~25s xdg-desktop-portal/at-spi activation timeout (the "evince opens
        # slowly / launcher reacts late" bug). Falls back to the real bus if the
        # private one can't start (slow but functional).
        if _is_snap_launch(prog):
            dbus_sock = f"/run/user/{uid}/bus"
        else:
            try:
                gid = pwd.getpwnam(user).pw_gid
            except KeyError:
                gid = uid
            dbus_sock = _ensure_user_x11_dbus(user, uid, gid) or f"/run/user/{uid}/bus"
        log.info("x/launch %r for %s (display :%d)", cmd, user, disp)
        # Login shell (-) so the user's PATH resolves bare names like `gimp`.
        # Reap in a daemon thread so short-lived launchers don't linger as zombies.
        shell_cmd = (f'DISPLAY=:{disp} '
                     f'DBUS_SESSION_BUS_ADDRESS=unix:path={dbus_sock} '
                     f'XDG_RUNTIME_DIR=/run/user/{uid} '
                     f'{cmd}')
        try:
            proc = subprocess.Popen(
                ["su", "-", user, "-c", shell_cmd],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except Exception as e:
            self._json(500, {"error": str(e)})
            return
        # Briefly watch for an immediate failure: a missing/mistyped command exits
        # fast with non-zero (127 = command not found), while a real GUI app keeps
        # running. This lets the launcher say "not installed?" right away instead
        # of leaving the progress bar spinning for 25s. The window itself surfaces
        # via the /api/x/windows poll, independent of this response.
        try:
            rc = proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            rc = None
        if rc is None:
            threading.Thread(target=proc.wait, daemon=True).start()  # still running → reap later
        elif rc != 0:
            log.warning("x/launch %r exited fast (rc=%d)", prog, rc)
            if rc == 127:
                msg = f"‘{prog}’ isn’t installed (or not in PATH)."
            else:
                msg = f"‘{prog}’ exited right away (code {rc}) — it may have failed to start."
            return self._json(400, {"error": msg})
        self._json(200, {"ok": True, "cmd": cmd})

    def _run_wmctrl(self, args):
        """Run wmctrl against THIS user's own X11 xpra display, as them. Returns the
        CompletedProcess, or None if it couldn't run."""
        user = _ctx_user()
        try:
            pw = pwd.getpwnam(user)
        except KeyError:
            return None
        if not shutil.which("wmctrl"):
            return None
        env = {
            "DISPLAY": f":{_user_xpra_display(user, 'x11')}",
            "DBUS_SESSION_BUS_ADDRESS": f"unix:path=/run/user/{pw.pw_uid}/bus",
            "HOME": pw.pw_dir, "PATH": "/usr/bin:/bin",
        }
        try:
            return subprocess.run(["wmctrl"] + args, env=env, user=user,
                                  capture_output=True, text=True, timeout=5)
        except Exception:
            return None

    def _handle_x_windows(self):
        """GET -> {"windows": [{"id", "title"}]} on THIS user's X11 display.

        Answered by the user's own file agent (`xwindows`), not by forking
        `wmctrl`. The desktop polls this every 4s forever, and the fork was the
        single most expensive thing the manager did: subprocess's `user=`
        argument rules out posix_spawn, so Python falls back to fork(), and
        forking the ~1GB manager copies its page tables. Measured on z20:
        **74ms a call, 1.37% of a core**, of which the X query itself was 0.4ms.
        Through the agent it is ~1ms and does not depend on the manager's size
        at all.

        An agent that will not start is not an error here: the row answers with
        an empty list, which is what the forked wmctrl did by failing. This
        endpoint is a poll, and a poll must not raise alarms for a display that
        simply is not up yet."""
        user = _ctx_user()
        ok, _err = _ensure_fileagent(user)
        if not ok:
            return self._json(200, {"windows": []})
        r = _fs_call(user, {"op": "xwindows",
                            "display": _user_xpra_display(user, "x11")}, timeout=5)
        wins = []
        for w in (r.get("windows") or []) if isinstance(r, dict) else []:
            wid = w.get("id") if isinstance(w, dict) else None
            if isinstance(wid, str) and _valid_x_window_id(wid):
                wins.append({"id": wid, "title": str(w.get("title") or "")})
        self._json(200, {"windows": wins})

    def _x_window_action(self, flag):
        # Raise/close a window on THIS user's own X11 display (per-user).
        # Still forks wmctrl, deliberately: this runs when someone CLICKS, a
        # handful of times a session, so the fork cost that made the 4s poll
        # untenable is irrelevant here. Moving it would mean teaching the agent
        # to send ClientMessages for no measurable gain.
        body = self._read_body(4096)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        wid = (data.get("id") or "").strip()
        if not _valid_x_window_id(wid):
            return self._json(400, {"error": "invalid window id"})
        # Command execution as the user -> require an authenticated session (no
        # APP_USER fallback for a cookieless direct-to-loopback tenant call).
        if not self._require_authed():
            return
        p = self._run_wmctrl(["-i", flag, wid])
        ok = bool(p and p.returncode == 0)
        self._json(200 if ok else 500, {"ok": ok})
