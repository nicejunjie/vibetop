"""Endpoint contracts for the public file-share feature (/api/share* + /s/<token>).

Exercises the real handlers over the in-process HTTP harness (conftest `client`),
with SHARE_ROOT fenced to a tmp HOME. Covers the security-critical bits: the
path/dotfile/traversal fence, the same-origin XSS serving guard (attachment for
.html, inline for images), expiry + revocation, Range, and folder->zip.
"""
import io
import json
import time
import urllib.error
import urllib.request
import zipfile

import pytest


def _raw(client, path, headers=None):
    """GET returning (status, headers-dict, body-bytes), with optional request
    headers (the shared `client` has no header-passing raw GET)."""
    req = urllib.request.Request(client.base + path, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()


def _mkfile(home, rel, content=b"hello world"):
    p = home / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(content if isinstance(content, bytes) else content.encode())
    return p


def _create(client, path, ttl=None):
    body = {"path": path}
    if ttl is not None:
        body["ttl"] = ttl
    return client.post("/api/share", body)


# --- create / serve round-trip -------------------------------------------------

def test_create_and_serve_text_inline(client, home):
    _mkfile(home, "Documents/note.txt", b"the quick brown fox")
    st, resp = _create(client, "Documents/note.txt")
    assert st == 200
    tok = resp["token"]
    assert resp["kind"] == "file"
    assert resp["url"].endswith("/s/" + tok)
    assert len(tok) >= 16                       # high-entropy capability

    st, hdrs, body = _raw(client, "/s/" + tok)
    assert st == 200
    assert body == b"the quick brown fox"
    assert hdrs["content-type"] == "text/plain"
    assert hdrs["content-disposition"].startswith("inline")
    # same-origin XSS guards, always present
    assert hdrs["x-content-type-options"] == "nosniff"
    assert "sandbox" in hdrs["content-security-policy"]


def test_image_served_inline(client, home):
    _mkfile(home, "pic.png", b"\x89PNG\r\n\x1a\nfakebody")
    _, resp = _create(client, "pic.png")
    _, hdrs, _ = _raw(client, "/s/" + resp["token"])
    assert hdrs["content-type"] == "image/png"
    assert hdrs["content-disposition"].startswith("inline")


def test_html_forced_to_attachment_not_executable(client, home):
    """A shared .html must download as octet-stream, never render as text/html in
    the app's own origin (the same-origin XSS guard)."""
    _mkfile(home, "evil.html", b"<script>alert(document.cookie)</script>")
    _, resp = _create(client, "evil.html")
    _, hdrs, _ = _raw(client, "/s/" + resp["token"])
    assert hdrs["content-type"] == "application/octet-stream"
    assert hdrs["content-disposition"].startswith("attachment")


def test_dl_forces_download(client, home):
    _mkfile(home, "pic.png", b"img")
    _, resp = _create(client, "pic.png")
    _, hdrs, _ = _raw(client, "/s/" + resp["token"] + "?dl=1")
    assert hdrs["content-disposition"].startswith("attachment")
    assert hdrs["content-type"] == "application/octet-stream"


# --- security fences -----------------------------------------------------------

def test_traversal_rejected(client, home):
    st, resp = _create(client, "../../etc/passwd")
    assert st == 400
    assert "error" in resp


def test_dotfile_rejected(client, home):
    _mkfile(home, ".env", b"SECRET=1")
    st, resp = _create(client, ".env")
    assert st == 400
    _mkfile(home, ".ssh/id_rsa", b"KEY")
    st2, _ = _create(client, ".ssh/id_rsa")
    assert st2 == 400


def test_missing_file_rejected(client, home):
    st, _ = _create(client, "Documents/nope.txt")
    assert st == 400


def test_unknown_token_404(client, home):
    st, _, _ = _raw(client, "/s/definitelyNotARealToken123")
    assert st == 404


# --- list / revoke -------------------------------------------------------------

def test_list_and_revoke(client, home):
    _mkfile(home, "a.txt", b"a")
    _, resp = _create(client, "a.txt")
    tok = resp["token"]

    st, listing = client.get("/api/share/list")
    assert st == 200
    assert any(s["token"] == tok and s["name"] == "a.txt" for s in listing["shares"])

    st, rv = client.post("/api/share/revoke", {"token": tok})
    assert st == 200 and rv["removed"] is True

    st, _, _ = _raw(client, "/s/" + tok)
    assert st == 404
    _, listing2 = client.get("/api/share/list")
    assert all(s["token"] != tok for s in listing2["shares"])


def test_expired_share_404_and_pruned(client, home):
    """Write a registry entry already past its expiry -> serve 404 + pruned."""
    _mkfile(home, "old.txt", b"old")
    reg = {"expiredTokenAAAA": {"rel": "old.txt", "name": "old.txt", "kind": "file",
                                "created": time.time() - 1000,
                                "expires": time.time() - 100, "hits": 0}}
    (home / ".local" / "share" / "vibetop-shares.json").write_text(json.dumps(reg))
    st, _, _ = _raw(client, "/s/expiredTokenAAAA")
    assert st == 404
    _, listing = client.get("/api/share/list")
    assert listing["shares"] == []


# --- range ---------------------------------------------------------------------

def test_range_request(client, home):
    _mkfile(home, "seek.bin", b"0123456789")
    _, resp = _create(client, "seek.bin")
    st, hdrs, body = _raw(client, "/s/" + resp["token"],
                          headers={"Range": "bytes=2-5"})
    assert st == 206
    assert body == b"2345"
    assert hdrs["content-range"] == "bytes 2-5/10"
    assert hdrs["accept-ranges"] == "bytes"


# --- folder -> zip -------------------------------------------------------------

def test_folder_served_as_zip_excludes_dotfiles(client, home):
    _mkfile(home, "proj/a.txt", b"aaa")
    _mkfile(home, "proj/sub/b.txt", b"bbb")
    _mkfile(home, "proj/.secret", b"nope")          # dotfile -> excluded
    _mkfile(home, "proj/.hidden/c.txt", b"nope")    # dot-dir -> excluded
    st, resp = _create(client, "proj")
    assert st == 200 and resp["kind"] == "dir"

    st, hdrs, body = _raw(client, "/s/" + resp["token"] + "?zip=1")
    assert st == 200
    assert hdrs["content-type"] == "application/zip"
    assert hdrs["content-disposition"].startswith("attachment")
    assert "proj.zip" in hdrs["content-disposition"]

    names = set(zipfile.ZipFile(io.BytesIO(body)).namelist())
    assert "proj/a.txt" in names
    assert "proj/sub/b.txt" in names
    assert not any(".secret" in n or ".hidden" in n for n in names)


def test_folder_traversal_still_fenced(client, home):
    # A dir path escaping the fence is rejected at create time.
    st, _ = _create(client, "../..")
    assert st == 400


def test_share_serves_from_a_validated_descriptor_not_a_re_resolved_path(mgr):
    """TOCTOU. `_safe_share_target` fences the path correctly, but it returns a
    PATH — and the serve path then resolved that path twice MORE (getsize, open),
    as root, with every component under the OWNER's control. Between the check
    and the open the owner can swap a directory component for a symlink and root
    opens whatever it then points at. The `limit_req` on /s/ is no bound at all:
    a local user reaches 127.0.0.1:7680 directly, which is exactly the threat
    model here (a Terminal is SSH as that user).

    An fd cannot be swapped underneath us, so the fix opens ONCE and validates
    THAT descriptor: /proc/self/fd/N gives the true path of the file actually
    opened, after every symlink.
    """
    import inspect
    src = inspect.getsource(mgr.Handler._serve_share_file)
    assert "os.open(" in src and "O_NOFOLLOW" in src, \
        "the share must open once, not re-resolve the path"
    assert 'os.readlink("/proc/self/fd/' in src, \
        "the DESCRIPTOR's true path is what must be validated against the fence"
    assert "os.fstat(fd)" in src, "size must come from the same fd, not getsize()"
    assert "os.path.getsize(path)" not in src, \
        "a second path resolution reopens the window this closes"
    # Anchor the ORDER on the call forms, not on prose: the first literal
    # "/proc/self/fd/" in this function is in its explanatory comment, which sits
    # above os.open() — so indexing on the bare string measured the comment and
    # failed. Exactly the fragility that makes source-text assertions a last
    # resort rather than a default.
    i_open = src.index("os.open(")
    i_check = src.index('os.readlink("/proc/self/fd/')
    i_serve = src.index("os.fdopen(fd")
    assert i_open < i_check < i_serve, \
        "validate the descriptor AFTER opening and BEFORE streaming from it"


def test_the_video_range_server_was_not_collaterally_changed(mgr):
    """`_serve_file_range` is a near-copy of the share streaming loop, and a
    naive search-and-replace patched IT instead — the video tests caught it as a
    truncated body. It must keep its own plain path-based open."""
    import inspect
    src = inspect.getsource(mgr.Handler._serve_file_range)
    assert "os.fdopen(fd" not in src and "os.close(fd)" not in src, \
        "the video streamer has no fd of its own; it was patched by mistake once"
    assert 'with open(path, "rb") as f:' in src


# --- a shared folder is a browsable site ---------------------------------------

def _site(client, home, tmp_path=None):
    _mkfile(home, "site/readme.txt", b"hello")
    _mkfile(home, "site/talks/one/index.html", b"<h1>one</h1><video src='v.mp4'></video>")
    _mkfile(home, "site/talks/one/v.mp4", b"0123456789")
    _mkfile(home, "site/talks/one/subs.vtt", b"WEBVTT")
    _mkfile(home, "site/talks/a b&c <x>.txt", b"odd name")
    _mkfile(home, "site/.env", b"SECRET")
    _mkfile(home, "site/.git/config", b"SECRET")
    _mkfile(home, "outside.txt", b"OUTSIDE")
    st, resp = _create(client, "site")
    assert st == 200 and resp["kind"] == "dir"
    return "/s/" + resp["token"]


def _noredirect(client, path):
    import http.client
    import urllib.parse
    u = urllib.parse.urlsplit(client.base)
    c = http.client.HTTPConnection(u.hostname, u.port, timeout=10)
    c.request("GET", path)
    r = c.getresponse()
    r.read()
    return r.status, r.getheader("Location")


def test_a_folder_link_lists_its_files_instead_of_zipping(client, home):
    base = _site(client, home)
    assert _noredirect(client, base) == (302, base + "/")          # relative links need the slash
    st, hdrs, body = _raw(client, base + "/")
    page = body.decode()
    assert st == 200 and hdrs["content-type"].startswith("text/html")
    assert 'href="readme.txt"' in page and 'href="talks/"' in page
    assert ".env" not in page and ".git" not in page
    assert "<script" not in page and "sandbox" in hdrs["content-security-policy"]
    assert "allow-scripts" not in hdrs["content-security-policy"]


def test_every_file_in_the_folder_opens_by_its_path(client, home):
    base = _site(client, home)
    st, hdrs, body = _raw(client, base + "/readme.txt")
    assert (st, body) == (200, b"hello") and hdrs["content-type"].startswith("text/plain")
    st, hdrs, body = _raw(client, base + "/talks/one/v.mp4", headers={"Range": "bytes=2-5"})
    assert (st, body) == (206, b"2345") and hdrs["content-type"] == "video/mp4"
    assert hdrs["content-range"] == "bytes 2-5/10"
    st, hdrs, _ = _raw(client, base + "/talks/one/subs.vtt")
    assert st == 200 and hdrs["content-type"].startswith("text/vtt")
    assert hdrs["access-control-allow-origin"] == "*"
    st, _, body = _raw(client, base + "/talks/a%20b%26c%20%3Cx%3E.txt")
    assert (st, body) == (200, b"odd name")


def test_a_folder_with_an_index_page_shows_it_sandboxed(client, home):
    base = _site(client, home)
    assert _noredirect(client, base + "/talks/one") == (302, "one/")
    st, hdrs, body = _raw(client, base + "/talks/one/")
    assert st == 200 and body.startswith(b"<h1>one</h1>")
    assert hdrs["content-type"] == "text/html; charset=utf-8"
    csp = hdrs["content-security-policy"]
    assert csp.startswith("sandbox allow-scripts") and "allow-same-origin" not in csp
    assert hdrs["x-content-type-options"] == "nosniff"
    assert hdrs["referrer-policy"] == "no-referrer"


def test_odd_names_are_escaped_in_the_listing(client, home):
    base = _site(client, home)
    page = _raw(client, base + "/talks/")[2].decode()
    assert "a b&amp;c &lt;x&gt;.txt" in page and "<x>" not in page
    assert 'href="a%20b%26c%20%3Cx%3E.txt"' in page
    assert 'href="../"' in page                       # a way back up


def test_nothing_outside_the_folder_or_hidden_is_reachable(client, home):
    base = _site(client, home)
    (home / "site" / "leak").symlink_to(home / "outside.txt")
    (home / "site" / "updir").symlink_to(home)
    for path in ("/.env", "/.git/config", "/.git/", "/../outside.txt", "/%2e%2e/outside.txt",
                 "/talks/../../outside.txt", "/leak", "/updir/", "/updir/outside.txt",
                 "/nope.txt", "/talks/one/v.mp4/extra"):
        assert _raw(client, base + path)[0] == 404, path
    page = _raw(client, base + "/")[2].decode()
    assert "leak" not in page and "updir" not in page


def test_a_single_file_link_has_nothing_beneath_it(client, home):
    _mkfile(home, "solo.txt", b"x")
    _, resp = _create(client, "solo.txt")
    assert _raw(client, "/s/" + resp["token"])[0] == 200
    assert _raw(client, "/s/" + resp["token"] + "/")[0] == 404
    assert _raw(client, "/s/" + resp["token"] + "/etc/passwd")[0] == 404


def test_only_the_first_visit_counts_as_a_hit(client, home, mgr):
    base = _site(client, home)
    for path in ("/", "/readme.txt", "/talks/one/v.mp4"):
        _raw(client, base + path)
    assert mgr._read_shares()[base[3:]]["hits"] == 1


def test_a_location_outside_home_needs_the_allowlist(client, home, tmp_path, monkeypatch, mgr):
    data = tmp_path / "data"
    _mkfile(data, "sc/recordings/index.html", b"<h1>idx</h1>")
    _mkfile(data, "sc/tools/cookies.txt", b"COOKIE")
    st, _ = _create(client, str(data / "sc" / "recordings"))
    assert st == 400                                   # not allowlisted
    monkeypatch.setenv("VIBETOP_SHARE_ROOTS", str(data))
    st, resp = _create(client, str(data / "sc" / "recordings"))
    assert st == 200 and resp["kind"] == "dir"
    base = "/s/" + resp["token"]
    assert _raw(client, base + "/")[2] == b"<h1>idx</h1>"
    assert _raw(client, base + "/../tools/cookies.txt")[0] == 404
    assert _create(client, str(data))[0] == 400        # never the root itself... 
    assert _create(client, "/etc")[0] == 400
    monkeypatch.setenv("VIBETOP_SHARE_ROOTS", "")       # allowlist withdrawn -> link dies
    assert _raw(client, base + "/")[0] == 404


# --- changing a link's lifetime -------------------------------------------------

def test_a_links_lifetime_can_be_changed_without_changing_the_link(client, home, mgr):
    _mkfile(home, "keep.txt", b"x")
    _, resp = _create(client, "keep.txt", ttl=7)
    tok = resp["token"]
    st, upd = client.post("/api/share/update", {"token": tok, "ttl": 1 / 24})
    assert st == 200 and upd["token"] == tok
    assert 3500 < upd["expires"] - time.time() < 3700          # an hour from NOW
    assert _raw(client, "/s/" + tok)[0] == 200                  # same URL still serves
    st, upd = client.post("/api/share/update", {"token": tok, "ttl": 30})
    assert 29.9 * 86400 < upd["expires"] - time.time() < 30.1 * 86400
    listed = [s for s in client.get("/api/share/list")[1]["shares"] if s["token"] == tok]
    assert listed and listed[0]["expires"] == upd["expires"]


def test_lifetime_update_refuses_bad_input_and_unknown_links(client, home):
    _mkfile(home, "keep.txt", b"x")
    _, resp = _create(client, "keep.txt")
    for body in ({"token": resp["token"]}, {"token": resp["token"], "ttl": "soon"},
                 {"token": resp["token"], "ttl": 99999}):
        assert client.post("/api/share/update", body)[0] == 400
    assert client.post("/api/share/update", {"token": "nope-nope-nope", "ttl": 1})[0] == 404


def test_only_the_owner_can_change_a_links_lifetime(client, home, mgr, users):
    (_, alice), (_, bob) = users["alice"], users["bob"]
    p = users["alice"][0] / "Documents" / "a.txt"
    p.write_bytes(b"x")
    st, resp = client.post("/api/share", {"path": "Documents/a.txt"}, cookie=alice)
    assert st == 200
    before = mgr._read_shares()[resp["token"]]["expires"]
    assert client.post("/api/share/update", {"token": resp["token"], "ttl": 30}, cookie=bob)[0] == 404
    assert mgr._read_shares()[resp["token"]]["expires"] == before
    assert client.post("/api/share/update", {"token": resp["token"], "ttl": 30}, cookie=alice)[0] == 200


def test_a_single_file_outside_home_serves_once_allowlisted(client, home, tmp_path, monkeypatch):
    data = tmp_path / "vol"
    _mkfile(data, "set/talk.mp4", b"0123456789")
    monkeypatch.setenv("VIBETOP_SHARE_ROOTS", str(data))
    st, resp = _create(client, str(data / "set" / "talk.mp4"))
    assert st == 200 and resp["kind"] == "file"
    st, hdrs, body = _raw(client, "/s/" + resp["token"], headers={"Range": "bytes=0-3"})
    assert (st, body) == (206, b"0123")
    st, resp = _create(client, str(data / "set"))
    st, _, body = _raw(client, "/s/" + resp["token"] + "?zip=1")
    assert st == 200 and zipfile.ZipFile(io.BytesIO(body)).namelist() == ["set/talk.mp4"]


# ---- findings of the 2026-11-30 review ---------------------------------------

def test_an_absolute_path_is_never_reread_as_home_relative(client, home):
    """Sharing /etc/hosts used to publish ~/etc/hosts when one existed."""
    _mkfile(home, "etc/hosts", b"HOME COPY")
    assert _create(client, "/etc/hosts")[0] == 400
    st, resp = _create(client, str(home / "etc" / "hosts"))       # absolute, inside home
    assert st == 200 and _raw(client, "/s/" + resp["token"])[2] == b"HOME COPY"
    assert _create(client, "etc/hosts")[0] == 200                  # home-relative as before


def test_create_refuses_a_lifetime_that_is_not_a_number_of_days(client, home, mgr):
    _mkfile(home, "n.txt", b"x")
    for bad in ("NaN", "Infinity"):
        req = urllib.request.Request(client.base + "/api/share", method="POST",
                                     data=('{"path": "n.txt", "ttl": %s}' % bad).encode(),
                                     headers={"Content-Type": "application/json",
                                              "Cookie": client._cookie(None) or ""})
        try:
            urllib.request.urlopen(req, timeout=10)
            raise AssertionError("accepted ttl=" + bad)
        except urllib.error.HTTPError as e:
            assert e.code == 400
    assert client.get("/api/share/list")[0] == 200                 # the list still works


def test_one_users_links_never_evict_anothers(client, home, mgr, users, monkeypatch):
    monkeypatch.setattr(mgr, "SHARE_MAX", 2)
    (ahome, alice), (bhome, bob) = users["alice"], users["bob"]
    (ahome / "Documents" / "a.txt").write_bytes(b"a")
    (bhome / "Documents" / "b.txt").write_bytes(b"b")
    st, a = client.post("/api/share", {"path": "Documents/a.txt"}, cookie=alice)
    assert st == 200
    assert client.post("/api/share", {"path": "Documents/b.txt"}, cookie=bob)[0] == 200
    assert client.post("/api/share", {"path": "Documents/b.txt"}, cookie=bob)[0] == 200
    assert client.post("/api/share", {"path": "Documents/b.txt"}, cookie=bob)[0] == 409
    assert a["token"] in mgr._read_shares()                        # alice's link survived
    assert client.post("/api/share", {"path": "Documents/a.txt"}, cookie=alice)[0] == 200


def test_only_the_owner_can_revoke(client, home, mgr, users):
    (ahome, alice), (_, bob) = users["alice"], users["bob"]
    (ahome / "Documents" / "a.txt").write_bytes(b"a")
    _, a = client.post("/api/share", {"path": "Documents/a.txt"}, cookie=alice)
    st, r = client.post("/api/share/revoke", {"token": a["token"]}, cookie=bob)
    assert r.get("removed") is False and a["token"] in mgr._read_shares()


def test_the_folder_itself_spelled_with_a_dot_redirects_to_itself(client, home):
    base = _site(client, home)
    assert _noredirect(client, base + "/.") == (302, "./")


def test_one_odd_entry_does_not_take_the_listing_down(mgr):
    page = mgr._share_listing_html("s", "/", {"entries": [
        {"name": "old.txt", "dir": False, "size": 1, "mtime": 10 ** 18},
        {"name": "ok.txt", "dir": False, "size": 1, "mtime": 0}]}).decode()
    assert "old.txt" in page and "ok.txt" in page
