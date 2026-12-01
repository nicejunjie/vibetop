"""Files' "Open in Browser": the embedded Chromium has no vibetop session, so
the signed-in desktop gets a one-time ticket that redeems for a pass scoped to
the file's folder. These pin what a ticket/pass may and may not reach."""
import re

import pytest
from conftest import ANON


@pytest.fixture
def fv(mgr, client, users, monkeypatch):
    monkeypatch.setattr(mgr, "_is_admin", lambda u=None: u == "alice")
    mgr._fileview_used.clear()
    return mgr, client


def _check(client, uri, method="GET", **headers):
    headers.update({"X-Original-URI": uri, "X-Original-Method": method})
    return client.get_full("/api/authcheck", headers=headers, cookie=ANON)[0]


def _pass_url(mgr, path="/srv/site/index.html", user="alice"):
    dest = mgr._fileview_redeem(mgr._fileview_ticket(user, path))
    assert dest
    return dest


def test_only_a_plain_loopback_fileview_url_is_a_local_file(mgr):
    f = mgr._fileview_local_path
    assert f("http://127.0.0.1/fileview/home/a/x%20y.html") == "/home/a/x y.html"
    assert f("http://127.0.0.1/fileview/home/a/../b/x.html") == "/home/b/x.html"
    for bad in ("https://example.com/fileview/etc/hosts",
                "http://127.0.0.1/fileview/",
                "http://127.0.0.1/fileview/home/a/.ssh/id",       # dotfile
                "http://127.0.0.1/fileview/~tok/home/a/x.html",   # already a pass
                "http://127.0.0.1/files.html", None):
        assert f(bad) is None


def test_a_ticket_redeems_once_for_a_pass_on_the_files_folder(fv):
    mgr, client = fv
    ticket = mgr._fileview_ticket("alice", "/srv/site/my page.html")
    dest = mgr._fileview_redeem(ticket)
    assert re.fullmatch(r"/fileview/~[^/]+/srv/site/my%20page\.html", dest)
    assert mgr._fileview_redeem(ticket) is None            # one use
    assert mgr._fileview_redeem("garbage") is None


def test_the_pass_opens_its_folder_without_any_session(fv):
    mgr, client = fv
    base = _pass_url(mgr).rsplit("/", 1)[0]
    assert _check(client, base + "/index.html") == 200
    # the page's own assets arrive cross-site from the sandboxed page
    assert _check(client, base + "/img/logo.png", **{"Sec-Fetch-Site": "cross-site",
                                                     "Sec-Fetch-Mode": "no-cors"}) == 200
    assert _check(client, base + "/index.html", "HEAD") == 403      # GET only


def test_the_pass_reaches_nothing_outside_its_folder(fv):
    mgr, client = fv
    dest = _pass_url(mgr)
    tok = dest.split("/")[2]
    for uri in ("/fileview/%s/srv/other/x.html" % tok,
                "/fileview/%s/srv/sitemap.xml" % tok,          # prefix, not inside
                "/fileview/%s/srv/site/../secret.txt" % tok,
                "/fileview/%s/srv/site/%%2e%%2e/secret.txt" % tok,
                "/fileview/%s/srv/site/.env" % tok,
                "/fileview/%s/etc/passwd" % tok):
        assert _check(client, uri) == 403, uri
    assert _check(client, dest, "POST") == 403
    # the pass is not a login: nothing but its own location answers to it
    assert client.get_full("/api/authcheck", cookie="vt_session=" + tok[1:],
                           headers={"X-Original-URI": "/api/me"})[0] == 401
    assert mgr._verify_session(tok[1:]) is None


def test_a_forged_expired_or_revoked_pass_is_refused(fv, monkeypatch):
    mgr, client = fv
    dest = _pass_url(mgr)
    assert _check(client, "/fileview/~not.a.token/srv/site/index.html") == 403
    # a ticket is not a pass
    ticket = mgr._fileview_ticket("alice", "/srv/site/index.html")
    assert _check(client, "/fileview/~%s/srv/site/index.html" % ticket) == 403
    # "log out everywhere" revokes it
    monkeypatch.setattr(mgr, "_user_token_epoch", lambda u: 10 ** 9)
    assert _check(client, dest) == 403
    monkeypatch.undo()
    monkeypatch.setattr(mgr, "_is_admin", lambda u=None: u == "alice")
    assert _check(client, dest) == 200
    real = mgr.time.time
    monkeypatch.setattr(mgr.time, "time", lambda: real() + mgr.FILEVIEW_PASS_TTL + 5)
    assert _check(client, dest) == 403


def _raw(client, path):
    import http.client
    import urllib.parse
    u = urllib.parse.urlsplit(client.base)
    c = http.client.HTTPConnection(u.hostname, u.port, timeout=10)
    c.request("GET", path)                                   # no cookie at all
    r = c.getresponse()
    return r.status, dict(r.getheaders()), r.read()


def test_the_file_is_read_by_the_pass_holders_own_agent(fv, monkeypatch):
    """nginx cannot enter a 0750 home, so the manager streams the bytes from the
    HOLDER's file agent -- any user, no admin gate -- and sandboxes the page."""
    mgr, client = fv
    asked = []

    class Sock:
        def recv(self, n):
            return b""

        def close(self):
            pass
    monkeypatch.setattr(mgr, "_ensure_fileagent", lambda user: (True, None))
    monkeypatch.setattr(mgr, "_fs_connect", lambda user, req: asked.append((user, req)) or Sock())
    monkeypatch.setattr(mgr, "_fs_read_header",
                        lambda s: ({"ok": True, "name": "my page.html", "size": 12}, b"<h1>hi</h1>\n\n"))
    dest = _pass_url(mgr, "/home/bob/site/my page.html", user="bob")       # bob is no admin
    status, hdrs, body = _raw(client, "/api" + dest.replace("/fileview/", "/fileview/raw/", 1))
    assert status == 200 and body.startswith(b"<h1>hi</h1>")
    assert asked == [("bob", {"op": "download", "path": "/home/bob/site/my page.html",
                              "root": "/home/bob/site"})]
    assert hdrs["Content-Type"] == "text/html; charset=utf-8"
    csp = hdrs["Content-Security-Policy"]
    assert csp.startswith("sandbox allow-scripts") and "allow-same-origin" not in csp
    assert hdrs["X-Content-Type-Options"] == "nosniff"
    assert hdrs["Referrer-Policy"] == "no-referrer"


def test_the_raw_route_checks_the_pass_itself(fv, monkeypatch):
    mgr, client = fv
    monkeypatch.setattr(mgr, "_fs_connect", lambda *a: pytest.fail("agent asked without a pass"))
    monkeypatch.setattr(mgr, "_ensure_fileagent", lambda user: (True, None))
    tok = _pass_url(mgr, "/home/bob/site/index.html", user="bob").split("/")[2]
    for path in ("/api/fileview/raw/~bogus/home/bob/site/index.html",
                 "/api/fileview/raw/%s/home/bob/other/x.html" % tok,
                 "/api/fileview/raw/%s/home/bob/site/../.ssh/id_rsa" % tok,
                 "/api/fileview/raw/%s/home/bob/site/.env" % tok,
                 "/api/fileview/raw/home/bob/site/index.html"):
        assert _raw(client, path)[0] == 403, path


def test_any_signed_in_user_gets_a_ticket(fv, monkeypatch, stubs):
    mgr, client = fv
    seen = []
    monkeypatch.setattr(mgr.pwd, "getpwnam", lambda u: type("P", (), {"pw_uid": 1234})())
    monkeypatch.setattr(mgr.Handler, "_ensure_user_xpra", lambda self, u, k: 14500)
    monkeypatch.setattr(mgr, "_chromium_for_user", lambda u: ("/usr/bin/chromium", "/tmp/p"))
    monkeypatch.setattr(mgr, "_spawn_browser_handoff", lambda *a: seen.append(a[-1]))
    s, body = client.post("/api/browser/open",
                          {"url": "http://127.0.0.1/fileview/home/bob/site/index.html"},
                          cookie="vt_session=" + mgr._sign_session("bob"))
    assert s == 200
    assert seen and seen[0].startswith("http://127.0.0.1/api/fileview/enter?t=")
    assert mgr._fileview_redeem(seen[0].split("t=", 1)[1]).endswith("/home/bob/site/index.html")


def test_the_enter_endpoint_redirects_once(fv):
    mgr, client = fv
    ticket = mgr._fileview_ticket("alice", "/srv/site/index.html")
    assert _check(client, "/api/fileview/enter?t=" + ticket) == 200      # public path
    import http.client
    import urllib.parse

    def enter():
        u = urllib.parse.urlsplit(client.base)
        c = http.client.HTTPConnection(u.hostname, u.port, timeout=10)
        c.request("GET", "/api/fileview/enter?t=" + ticket)      # no cookie, no redirect-follow
        r = c.getresponse()
        r.read()
        return r.status, r.getheader("Location")
    s, loc = enter()
    assert s == 302 and loc.startswith("/fileview/~")
    assert enter()[0] == 403


def test_a_pass_or_ticket_is_useless_off_this_host(fv, monkeypatch):
    """The page a pass opens can read its own URL and send it elsewhere, so a
    pass must be worth nothing to a LAN or internet client."""
    mgr, client = fv
    dest = _pass_url(mgr)
    assert _check(client, dest) == 200                                   # the embedded browser
    assert _check(client, dest, **{"X-Real-IP": "127.0.0.1"}) == 200     # ...through nginx
    assert _check(client, dest, **{"X-Real-IP": "192.168.68.20"}) == 403  # a LAN client
    assert _check(client, dest, **{"X-Real-IP": "127.0.0.1", "Cf-Ray": "8f1"}) == 403   # the tunnel
    assert _check(client, dest, **{"Cf-Connecting-Ip": "203.0.113.9"}) == 403
    monkeypatch.setattr(mgr, "_fs_connect", lambda *a: pytest.fail("agent asked for an off-host client"))
    monkeypatch.setattr(mgr, "_ensure_fileagent", lambda user: (True, None))
    import http.client
    import urllib.parse
    u = urllib.parse.urlsplit(client.base)
    raw = "/api" + dest.replace("/fileview/", "/fileview/raw/", 1)
    ticket = mgr._fileview_ticket("alice", "/srv/site/index.html")
    for path in (raw, "/api/fileview/enter?t=" + ticket):
        c = http.client.HTTPConnection(u.hostname, u.port, timeout=10)
        c.request("GET", path, headers={"X-Real-IP": "192.168.68.20"})
        r = c.getresponse()
        r.read()
        assert r.status == 403, path
    assert mgr._fileview_redeem(ticket)                 # the refused attempt did not burn it


# ---- findings of the 2026-11-30 review ---------------------------------------

def test_a_doubled_leading_slash_is_the_same_path_nginx_serves(fv, mgr):
    """posixpath keeps "//x"; nginx merges it and routes to `location /fileview/`."""
    mgr_, client = fv
    assert mgr._norm_uri_path("//fileview/etc/hostname") == "/fileview/etc/hostname"
    assert mgr._norm_uri_path("///a//b/") == "/a/b/"
    bob = "vt_session=" + mgr._sign_session("bob")                 # signed in, not an admin
    for uri in ("/fileview/etc/hostname", "//fileview/etc/hostname", "//%66ileview/etc/hostname"):
        st = client.get_full("/api/authcheck", cookie=bob, headers={"X-Original-URI": uri})[0]
        assert st == 403, uri


def test_a_file_directly_under_the_root_gets_no_pass(mgr):
    assert mgr._fileview_local_path("http://127.0.0.1/fileview/x.html") is None
    assert mgr._fileview_local_path("http://127.0.0.1/fileview/srv/x.html") == "/srv/x.html"


def test_the_raw_route_is_exempt_from_the_session_gate_for_reads_only(fv):
    mgr, client = fv
    import http.client
    import urllib.parse
    u = urllib.parse.urlsplit(client.base)
    c = http.client.HTTPConnection(u.hostname, u.port, timeout=10)
    c.request("POST", "/api/fileview/raw/~x/y", body="{}", headers={"Cookie": "vt_session=bad"})
    assert c.getresponse().status in (401, 403)


def _agent():
    import importlib.util
    import pathlib
    path = pathlib.Path(__file__).resolve().parents[2] / "apps/everyday/files/fileagent.py"
    spec = importlib.util.spec_from_file_location("vt_fileagent_t", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _agent_reply(fn, req):
    import json
    import socket
    a, b = socket.socketpair()
    try:
        fn(a, req)
        a.close()
        data = b""
        while True:
            chunk = b.recv(65536)
            if not chunk:
                break
            data += chunk
    finally:
        b.close()
    head, _, body = data.partition(b"\n")
    return json.loads(head), body


def test_the_agent_checks_the_opened_file_against_the_pass_folder(tmp_path):
    """A pass is granted on the URL's spelling; a symlink inside the folder must
    not carry it somewhere else. The agent decides, on the descriptor."""
    fa = _agent()
    site = tmp_path / "site"
    (site / "sub").mkdir(parents=True)
    (site / "page.html").write_text("ok")
    (tmp_path / "secret.txt").write_text("SECRET")
    (tmp_path / ".hidden").mkdir()
    (tmp_path / ".hidden" / "key").write_text("KEY")
    (site / "leak.txt").symlink_to(tmp_path / "secret.txt")
    (site / "dot").symlink_to(tmp_path / ".hidden")
    (site / "inside.html").symlink_to(site / "page.html")
    root = str(site)
    head, body = _agent_reply(fa.stream_download, {"path": str(site / "page.html"), "root": root})
    assert head["ok"] and body == b"ok"
    assert _agent_reply(fa.stream_download, {"path": str(site / "inside.html"), "root": root})[1] == b"ok"
    for bad in ("leak.txt", "dot/key", "sub"):
        head, body = _agent_reply(fa.stream_download, {"path": str(site / bad), "root": root})
        assert not head["ok"] and b"SECRET" not in body and b"KEY" not in body, bad
    # without a root it is the plain Files download, unchanged
    assert _agent_reply(fa.stream_download, {"path": str(site / "leak.txt")})[1] == b"SECRET"


def test_the_share_fence_root_is_taken_literally_by_the_agent(tmp_path):
    """Swapping the shared folder for a symlink must not move the fence with it."""
    import os
    fa = _agent()
    real = tmp_path / "real"
    real.mkdir()
    (real / "a.txt").write_text("a")
    other = tmp_path / "other"
    other.mkdir()
    (other / "b.txt").write_text("b")
    swapped = tmp_path / "shared"
    swapped.symlink_to(other)                     # what the owner put in its place
    fd = os.open(str(other / "b.txt"), os.O_RDONLY)
    try:
        assert fa._share_fd_inside(fd, str(swapped)) is False
        assert fa._share_fd_inside(fd, str(other)) is True
    finally:
        os.close(fd)


def test_a_fifo_in_a_shared_folder_cannot_hang_the_agent(tmp_path):
    import os
    fa = _agent()
    os.mkfifo(tmp_path / "pipe")
    head, _ = _agent_reply(fa.stream_share_download,
                           {"path": str(tmp_path / "pipe"), "root": str(tmp_path)})
    assert head["ok"] is False
