"""The file agent's own X11 client, against a real X server and the window manager we ship with."""
import importlib.util
import os
import re
import shutil
import subprocess
import time

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NEEDS = ("Xvfb", "matchbox-window-manager", "xterm")
pytestmark = pytest.mark.skipif(not all(map(shutil.which, NEEDS)), reason="needs " + ", ".join(NEEDS))


def until(check, seconds=8):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        got = check()
        if got:
            return got
        time.sleep(0.03)
    raise AssertionError("never happened")


@pytest.fixture
def fa():
    spec = importlib.util.spec_from_file_location(
        "fa_x11", os.path.join(ROOT, "apps", "everyday", "files", "fileagent.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def display(tmp_path):
    r, w = os.pipe()
    procs = [subprocess.Popen(["Xvfb", "-displayfd", str(w), "-screen", "0", "800x600x24", "-nolisten", "tcp"],
                              pass_fds=(w,), stderr=subprocess.DEVNULL)]
    os.close(w)
    n = int(os.read(r, 16))
    os.close(r)
    env = {**os.environ, "DISPLAY": ":%d" % n, "HOME": str(tmp_path)}

    def start(*cmd):
        procs.append(subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        return procs[-1]
    start("matchbox-window-manager", "-use_titlebar", "no")
    yield n, start
    for p in reversed(procs):
        p.kill()
        p.wait()


def test_list_raise_and_close_real_windows(fa, display):
    n, start = display

    def windows():
        return {w["title"]: w["id"] for w in fa.op_xwindows({"display": n})["windows"]}

    def active():
        with fa._X(n) as x:
            return "0x%08x" % x.number(x.root, x.atom(b"_NET_ACTIVE_WINDOW"))
    one = start("xterm", "-T", "one \u4e2d", "-e", "sleep", "60")
    until(lambda: len(windows()) == 1)
    start("xterm", "-T", "two", "-e", "sleep", "60")
    until(lambda: len(windows()) == 2 and active() == windows()["two"])
    first = next(i for t, i in windows().items() if t.startswith("one"))
    assert re.fullmatch("0x[0-9a-f]{8}", first)
    pid, width, height = fa.x_sizes(n)[int(first, 16)]
    assert pid == one.pid and width > 100 and height > 100

    assert fa.op_xwindow({"display": n, "id": first, "do": "raise"}) == {"ok": True}
    until(lambda: active() == first)
    assert fa.op_xwindow({"display": n, "id": first, "do": "close"}) == {"ok": True}
    until(lambda: list(windows()) == ["two"])
    until(lambda: one.poll() is not None)

    assert fa.op_xwindow({"display": n, "id": first, "do": "close"})["code"] == "enoent"
    assert fa.op_xwindow({"display": n, "id": first, "do": "kill"})["code"] == "arg"


def test_no_display_is_an_empty_list_but_a_failed_action(fa):
    assert fa.op_xwindows({"display": 64999}) == {"ok": True, "windows": []}
    assert fa.op_xwindow({"display": 64999, "id": "0x1", "do": "close"})["ok"] is False
