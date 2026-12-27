from conftest import ANON
"""Endpoint contracts for the Browser open + X11 Launcher endpoints:
POST /api/browser/open, /api/x/launch, /api/x/activate, /api/x/close,
GET /api/x/windows. su/chromium are stubbed."""
import types
import os
import subprocess


# ---- /api/browser/open -----------------------------------------------------

def test_browser_open_valid_url(client, stubs, op_cookie):
    status, body = client.post("/api/browser/open", {"url": "https://example.com/x"},
                               cookie=op_cookie)
    assert status == 200 and body["url"] == "https://example.com/x"
    assert stubs["popen"]                      # a chromium su -c was launched


def test_browser_open_waits_for_chromium_window(mgr, tmp_path):
    """A cold xpra display must not give the URL to Chromium before it is ready."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    attempts = tmp_path / "attempts"
    opened = tmp_path / "opened"
    xdotool = bin_dir / "xdotool"
    xdotool.write_text(
        f'#!/bin/sh\nn=$(cat "{attempts}" 2>/dev/null || echo 0)\n'
        f'n=$((n+1)); echo "$n" > "{attempts}"\n'
        '[ "$n" -ge 3 ]\n'
    )
    xdotool.chmod(0o755)
    chrome = bin_dir / "chromium"
    chrome.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > "{opened}"\n')
    chrome.chmod(0o755)
    cmd = mgr._browser_url_command(1000, 200, str(chrome), str(tmp_path / "profile"),
                                   "https://example.com/cold-start")
    result = subprocess.run(["sh", "-c", cmd],
                            env={**os.environ, "PATH": str(bin_dir) + ":" + os.environ["PATH"]},
                            capture_output=True, text=True, timeout=5)
    assert result.returncode == 0, result.stderr
    assert attempts.read_text().strip() == "3"
    assert opened.read_text().splitlines()[-1] == "https://example.com/cold-start"


def test_browser_open_reports_display_start_failure(client, mgr, monkeypatch, stubs,
                                                    op_cookie):
    monkeypatch.setattr(mgr.Handler, "_ensure_user_xpra", lambda self, user, kind: None)
    status, body = client.post("/api/browser/open", {"url": "https://example.com"},
                               cookie=op_cookie)
    assert status == 503
    assert body["error"] == "browser display could not start"
    assert not stubs["popen"]


def test_browser_open_requires_session(client, stubs):
    # Cookieless (a local tenant hitting the loopback port directly) must NOT act
    # as APP_USER — command execution requires a valid login session.
    status, _ = client.post("/api/browser/open", {"url": "https://example.com/x"}, cookie=ANON)
    assert status == 401
    assert not stubs["popen"]                  # nothing launched


def test_browser_open_rejects_non_http(client):
    status, _ = client.post("/api/browser/open", {"url": "file:///etc/passwd"})
    assert status == 400


def test_browser_open_rejects_shell_metachars(client):
    status, _ = client.post("/api/browser/open",
                            {"url": "http://x/$(rm -rf ~)"})
    assert status == 400


# ---- /api/browser/type (server-side xdotool text injection) -----------------

def _runs(stubs):
    return [" ".join(a) for a in stubs["run"] if isinstance(a, list)]


def test_browser_type_injects_unicode_via_stdin(client, stubs, op_cookie):
    txt = "你好 hi 🎉 café"
    status, body = client.post("/api/browser/type", {"text": txt}, cookie=op_cookie)
    assert status == 200 and body["ok"]
    # an `xdotool type` command was run...
    assert any("xdotool type --clearmodifiers --file -" in c for c in _runs(stubs))
    # ...with the text on STDIN (input=), never interpolated into the command,
    # so CJK/emoji/metacharacters carry no injection risk.
    assert any(kw.get("input") == txt.encode("utf-8") for kw in stubs["run_kw"])
    assert all("你好" not in c for c in _runs(stubs))


def test_browser_type_rejects_empty(client):
    status, _ = client.post("/api/browser/type", {"text": ""})
    assert status == 400


def test_browser_type_rejects_too_long(client):
    status, _ = client.post("/api/browser/type", {"text": "x" * 10001})
    assert status == 400


# ---- /api/browser/key (allowlisted navigation keys) -------------------------

def test_browser_key_allowlisted(client, stubs, op_cookie):
    status, body = client.post("/api/browser/key", {"key": "Enter"}, cookie=op_cookie)
    assert status == 200 and body["ok"]
    assert any("xdotool key --clearmodifiers Return" in c for c in _runs(stubs))


def test_browser_key_rejects_unknown(client, stubs):
    status, _ = client.post("/api/browser/key", {"key": "rm -rf ~"})
    assert status == 400
    assert not any("xdotool key" in c for c in _runs(stubs))


# ---- /api/browser/shape (device shaping: mobile vs desktop) ------------------

def test_browser_shape_rejects_bad(client, stubs):
    status, _ = client.post("/api/browser/shape", {"shape": "phone"})
    assert status == 400
    assert not any("pkill" in c for c in _runs(stubs))


def test_browser_shape_toggle_and_idempotent(client, stubs, op_cookie):
    # First claim changes shape (writes the file browser-loop.sh reads).
    status, body = client.post("/api/browser/shape", {"shape": "mobile"}, cookie=op_cookie)
    assert status == 200 and body["shape"] == "mobile" and body["changed"] is True
    # Re-claiming the same shape is a no-op — proves the file was persisted + re-read.
    status, body = client.post("/api/browser/shape", {"shape": "mobile"}, cookie=op_cookie)
    assert status == 200 and body["changed"] is False
    # Toggling back to desktop changes again.
    status, body = client.post("/api/browser/shape", {"shape": "desktop"}, cookie=op_cookie)
    assert status == 200 and body["shape"] == "desktop" and body["changed"] is True


# ---- /api/x/launch ---------------------------------------------------------

def _last_popen(stubs):
    p = stubs["popen"][-1]
    return " ".join(p) if isinstance(p, list) else str(p)


def test_x_launch_valid_command(client, stubs, op_cookie):
    status, body = client.post("/api/x/launch", {"cmd": "xterm"}, cookie=op_cookie)
    assert status == 200 and body["cmd"] == "xterm"
    assert stubs["popen"]


# ---- D-Bus choice: GNOME apps must get the private, activation-free bus ------
# Regression guard for the "evince opens really slowly / X11 launcher reacts long
# after the terminal command" bug: on the user's real session bus, a GNOME/GTK app
# hangs ~25s on the xdg-desktop-portal/at-spi activation timeout. It MUST use the
# private bus instead. Snap apps keep the real bus (confinement). See
# _ensure_user_x11_dbus / docs/design-decisions.md.

def test_is_snap_launch_detection(mgr):
    assert mgr._is_snap_launch("/snap/bin/firefox") is True     # snap path prefix
    assert mgr._is_snap_launch("/usr/bin/vibetop-no-such-xyz") is False
    assert mgr._is_snap_launch("") is False


def test_x_launch_gnome_app_uses_private_activation_free_bus(client, stubs, op_cookie, mgr, monkeypatch):
    monkeypatch.setattr(mgr, "_is_snap_launch", lambda prog: False)   # GNOME/GTK path
    monkeypatch.setattr(mgr, "_ensure_user_x11_dbus",
                        lambda u, uid, gid: "/run/user/%d/vibetop-x11-bus" % uid)
    status, _ = client.post("/api/x/launch", {"cmd": "evince /tmp/x.pdf"}, cookie=op_cookie)
    assert status == 200
    cmd = _last_popen(stubs)
    assert "vibetop-x11-bus" in cmd, "GNOME app must use the private activation-free bus"


def test_x_launch_snap_app_keeps_the_real_session_bus(client, stubs, op_cookie, mgr, monkeypatch):
    monkeypatch.setattr(mgr, "_is_snap_launch", lambda prog: True)    # snap path
    status, _ = client.post("/api/x/launch", {"cmd": "firefox"}, cookie=op_cookie)
    assert status == 200
    cmd = _last_popen(stubs)
    assert "vibetop-x11-bus" not in cmd and "/bus" in cmd, "snap app must keep the real session bus"


def test_x_launch_requires_session(client, stubs):
    # Cookieless direct-to-loopback call must not run a command as APP_USER.
    status, _ = client.post("/api/x/launch", {"cmd": "xterm"}, cookie=ANON)
    assert status == 401
    assert not stubs["popen"]


def test_x_launch_rejects_empty(client):
    status, _ = client.post("/api/x/launch", {"cmd": "   "})
    assert status == 400


def test_x_launch_rejects_newline_injection(client):
    status, _ = client.post("/api/x/launch", {"cmd": "eog x\nrm -rf ~"})
    assert status == 400


def test_x_launch_reports_command_not_found(client, mgr, monkeypatch, op_cookie):
    # A fast non-zero exit (127) -> "isn't installed" 400, not a spinning launcher.
    class Proc:
        def __init__(self, *a, **k):
            pass
        def wait(self, timeout=None):
            return 127
    monkeypatch.setattr(mgr.subprocess, "Popen", lambda *a, **k: Proc())
    status, body = client.post("/api/x/launch", {"cmd": "definitelynotinstalled"},
                               cookie=op_cookie)
    assert status == 400 and "installed" in body["error"]


# ---- /api/x/windows + activate/close --------------------------------------

def test_x_windows_comes_from_the_users_own_agent(client, mgr, monkeypatch):
    """Not from a forked tool. Window titles are user data, so the read
    belongs to the process that IS the user — and the fork was 74ms a call on a
    4s poll (1.37% of a core) because `user=` rules out posix_spawn and forking
    the ~1GB manager copies its page tables."""
    seen = {}

    def fake_agent(user, req, timeout=10.0):
        seen.update(req)
        return {"ok": True, "windows": [
            {"id": "0x01400003", "title": "Firefox"},
            {"id": "not-an-id", "title": "junk"},       # must be rejected
            {"id": "0x0140000a", "title": "Text Editor"},
        ]}
    monkeypatch.setattr(mgr, "_ensure_fileagent", lambda u: (True, None))
    monkeypatch.setattr(mgr, "_fs_call", fake_agent)
    status, body = client.get("/api/x/windows")
    assert status == 200
    assert seen.get("op") == "xwindows" and isinstance(seen.get("display"), int)
    assert [w["id"] for w in body["windows"]] == ["0x01400003", "0x0140000a"]
    assert body["windows"][0]["title"] == "Firefox"


def test_x_windows_is_a_poll_so_a_dead_agent_is_not_an_error(client, mgr, monkeypatch):
    """The desktop asks every 4s. A display that is not up yet, or an agent
    that will not start, must read as "no windows" — exactly what the forked
    wmctrl produced by failing — not as a fault the page has to handle."""
    monkeypatch.setattr(mgr, "_ensure_fileagent", lambda u: (False, "nope"))
    status, body = client.get("/api/x/windows")
    assert status == 200 and body["windows"] == []

    monkeypatch.setattr(mgr, "_ensure_fileagent", lambda u: (True, None))
    monkeypatch.setattr(mgr, "_fs_call",
                        lambda u, r, timeout=10.0: {"ok": False, "code": "agent"})
    status, body = client.get("/api/x/windows")
    assert status == 200 and body["windows"] == []


def test_raise_and_close_go_through_the_users_own_agent(client, mgr, monkeypatch, op_cookie):
    seen = []
    monkeypatch.setattr(mgr, "_ensure_fileagent", lambda u: (True, None))
    monkeypatch.setattr(mgr, "_fs_call", lambda u, r, timeout=10.0: seen.append(r) or {"ok": len(seen) < 3})
    for path, do in (("activate", "raise"), ("close", "close")):
        status, body = client.post("/api/x/" + path, {"id": "0x01400003"}, cookie=op_cookie)
        assert status == 200 and body["ok"] is True
        assert (seen[-1]["op"], seen[-1]["id"], seen[-1]["do"]) == ("xwindow", "0x01400003", do)
    status, body = client.post("/api/x/close", {"id": "0x01400003"}, cookie=op_cookie)
    assert status == 500 and body["ok"] is False


def test_an_agent_from_before_the_update_is_replaced(client, mgr, monkeypatch, op_cookie):
    """The desktop's window poll keeps an old agent alive for good."""
    state = {"old": True, "stopped": 0}

    def run(args, **kw):
        assert args[:2] == ["systemctl", "stop"] and "fileagent" in args[2]
        state.update(old=False, stopped=state["stopped"] + 1)
    monkeypatch.setattr(mgr, "_ensure_fileagent", lambda u: (True, None))
    monkeypatch.setattr(mgr, "_fs_call", lambda u, r, timeout=10.0:
                        {"ok": False, "error": "unknown op", "code": "einval"} if state["old"] else {"ok": True})
    monkeypatch.setattr(mgr.subprocess, "run", run)
    status, body = client.post("/api/x/activate", {"id": "0x01400003"}, cookie=op_cookie)
    assert status == 200 and body["ok"] is True and state["stopped"] == 1


def test_x_activate_rejects_bad_id(client):
    status, _ = client.post("/api/x/activate", {"id": "; rm -rf ~"})
    assert status == 400


def test_x_close_rejects_bad_id(client):
    status, _ = client.post("/api/x/close", {"id": "notahexid"})
    assert status == 400


# ---- a reshape must not lose a link that is still being handed over ---------
# Cold Browser + terminal link from a phone: /api/browser/open starts a hand-off
# that waits for Chromium's window; the phone's xpra client then claims the
# Browser's shape, which restarts Chromium. The reshape used to SIGTERM anything
# whose cmdline mentioned the profile — including the waiting hand-off — so the
# Browser opened without the link (manager log: "URL handoff ... exit 143").

def test_reshape_kill_matches_only_the_browser_itself(mgr):
    prof = "/home/u/.config/vibetop/chromium-profile"
    flag = ("--user-data-dir=" + prof).encode()
    main = b"\0".join([b"/usr/bin/chromium", b"--no-first-run", flag]) + b"\0"
    helper = b"\0".join([b"/usr/bin/chromium", b"--type=renderer", flag]) + b"\0"
    waiting_shell = b"\0".join([b"-bash", b"-c", b"i=0; while ...; exec env chromium " + flag
                                + b' "https://example.com/x"']) + b"\0"
    handoff = b"\0".join([b"/usr/bin/chromium", flag, b"https://example.com/x"]) + b"\0"
    other_profile = b"\0".join([b"/usr/bin/chromium", flag + b"-other"]) + b"\0"
    assert mgr._is_browser_main_cmdline(main, prof)
    assert mgr._is_browser_main_cmdline(helper, prof)
    assert not mgr._is_browser_main_cmdline(waiting_shell, prof)
    assert not mgr._is_browser_main_cmdline(handoff, prof)
    assert not mgr._is_browser_main_cmdline(other_profile, prof)


def test_reshape_sigterm_spares_a_waiting_handoff(mgr, tmp_path):
    """Real processes: the Browser dies, the hand-off waiting for it does not."""
    import getpass, sys, time
    prof = str(tmp_path / "profile")
    flag = "--user-data-dir=" + prof
    browser = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)", flag])
    waiting = subprocess.Popen(["sh", "-c", f'sleep 30; echo {flag} "https://example.com/x"'])
    try:
        time.sleep(0.3)
        mgr._sigterm_browser_chromium(getpass.getuser(), prof)
        assert browser.wait(timeout=5) == -15
        time.sleep(0.3)
        assert waiting.poll() is None, "the waiting hand-off was killed by the reshape"
    finally:
        for p in (browser, waiting):
            if p.poll() is None:
                p.kill()


class _PendingProc:
    """A hand-off that is still waiting for the Browser's window."""
    def __init__(self, args, log):
        import threading
        self.args, self._done, self.terminated = args, threading.Event(), False
        log.append(self)

    def poll(self):
        return None if not self._done.is_set() else -15

    def wait(self, timeout=None):
        self._done.wait()
        return -15

    def terminate(self):
        self.terminated = True
        self._done.set()


def _other_shape(client, op_cookie):
    """Claim whichever shape the Browser is not in, so Chromium restarts."""
    status, body = client.post("/api/browser/shape", {"shape": "mobile"}, cookie=op_cookie)
    if not body.get("changed"):
        status, body = client.post("/api/browser/shape", {"shape": "desktop"}, cookie=op_cookie)
    assert status == 200 and body["changed"] is True


def test_reshape_redelivers_a_pending_link(client, mgr, stubs, op_cookie, monkeypatch):
    mgr._browser_handoffs.clear()
    procs = []
    monkeypatch.setattr(mgr.subprocess, "Popen", lambda args, **kw: _PendingProc(args, procs))
    status, _ = client.post("/api/browser/open", {"url": "https://example.com/cold"},
                            cookie=op_cookie)
    assert status == 200 and len(procs) == 1
    _other_shape(client, op_cookie)
    assert procs[0].terminated, "the stale hand-off would deliver to the instance shutting down"
    assert len(procs) == 2, "the pending link was not handed to the restarted Browser"
    again = " ".join(map(str, procs[1].args))
    assert "https://example.com/cold" in again
    assert "sleep 3; " in again, "the re-delivery must wait out the old instance"
    for p in procs:
        p.terminate()


def test_reshape_does_not_resend_a_delivered_link(client, mgr, stubs, op_cookie):
    import time
    mgr._browser_handoffs.clear()
    # The stub Popen's wait() returns 0 at once: the link was delivered.
    client.post("/api/browser/open", {"url": "https://example.com/done"}, cookie=op_cookie)
    for _ in range(50):
        if not any(mgr._browser_handoffs.values()):
            break
        time.sleep(0.02)
    _other_shape(client, op_cookie)
    sent = [c for c in stubs["popen"] if "https://example.com/done" in " ".join(map(str, c))]
    assert len(sent) == 1
