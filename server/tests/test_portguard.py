"""The Browser and X11 ports have no password: only their user, the web server and root get in."""
import json
import os
import shutil
import subprocess
import sys

import pytest

from conftest import _FakeCompleted


def test_the_table_names_both_ports_of_every_user_that_has_some(mgr, monkeypatch):
    uids = {"alice": 1001, "bob": 1002, "www-data": 33}
    monkeypatch.setattr(mgr, "_uid", uids.get)
    monkeypatch.setattr(mgr, "_web_uids", lambda: {33})
    monkeypatch.setattr(mgr, "_read_users_registry",
                        lambda: {"alice": {"slot": 0}, "gone": {"slot": 1}, "old": {"token_epoch": 3}})
    monkeypatch.setattr(mgr, "_user_block_port", lambda u, off: (17000 if u == "alice" else 17100) + off)
    monkeypatch.setattr(shutil, "which", lambda n: "/usr/sbin/" + n)
    seen = []
    monkeypatch.setattr(mgr.subprocess, "run",
                        lambda a, **k: seen.append((a, k["input"])) or _FakeCompleted(a, returncode=0))
    assert mgr._guard_user_ports("bob")
    (argv, text), = seen
    assert argv == ["nft", "-f", "-"]
    b, x = mgr.USER_BROWSER_XPRA_OFFSET, mgr.USER_X11_XPRA_OFFSET
    for port, uid in ((17000 + b, 1001), (17000 + x, 1001), (17100 + b, 1002), (17100 + x, 1002)):
        assert "%d . %d" % (port, uid) in text
    assert "meta skuid { 0, 33 } accept" in text


def test_a_host_without_nft_or_with_a_failing_one_still_starts_displays(mgr, monkeypatch):
    monkeypatch.setattr(mgr, "_read_users_registry", lambda: {})
    monkeypatch.setattr(shutil, "which", lambda n: None)
    assert mgr._guard_user_ports() is False
    monkeypatch.setattr(shutil, "which", lambda n: n)

    def boom(*a, **k):
        raise OSError("no netlink")
    monkeypatch.setattr(mgr.subprocess, "run", boom)
    assert mgr._guard_user_ports() is False


LIVE = """
import socket, subprocess, sys, json, os
subprocess.run(["ip", "link", "set", "lo", "up"], check=True)
subprocess.run(["nft", "-f", "-"], input=sys.stdin.read(), text=True, check=True)
socks = []
for p in (17052, 17152, 18000):
    s = socket.socket(); s.bind(("127.0.0.1", p)); s.listen(8); socks.append(s)
def reach(uid, port):
    pid = os.fork()
    if not pid:
        os.setgid(uid); os.setuid(uid)
        try: socket.create_connection(("127.0.0.1", port), timeout=2)
        except OSError: os._exit(1)
        os._exit(0)
    return os.waitpid(pid, 0)[1] == 0
print(json.dumps({"%d:%d" % (u, p): reach(u, p) for u in (0, 33, 1001, 1002, 65534) for p in (17052, 17152, 18000)}))
"""


@pytest.mark.skipif(not (os.geteuid() == 0 and shutil.which("nft")), reason="needs root for a network namespace")
def test_the_kernel_applies_the_rules(mgr):
    text = mgr._guard_rules([(17052, 1001), (17152, 1002)], {33})
    r = subprocess.run(["unshare", "-n", sys.executable, "-c", LIVE], input=text + text,
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    got = json.loads(r.stdout)
    for uid in (0, 33, 1001, 1002, 65534):
        assert got["%d:18000" % uid], "other ports are nobody's business"
        assert got["%d:17052" % uid] == (uid in (0, 33, 1001)), uid
        assert got["%d:17152" % uid] == (uid in (0, 33, 1002)), uid
