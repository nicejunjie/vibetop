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
    assert _check(client, base + "/index.html", "HEAD") == 200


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


def test_a_non_admin_gets_no_ticket_and_no_pass(fv):
    mgr, client = fv
    (_, bob) = (None, "vt_session=" + mgr._sign_session("bob"))
    s, body = client.post("/api/browser/open",
                          {"url": "http://127.0.0.1/fileview/srv/site/index.html"}, cookie=bob)
    assert s == 403
    assert mgr._fileview_redeem(mgr._fileview_ticket("bob", "/srv/site/index.html")) is None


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
