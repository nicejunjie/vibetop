"""Endpoint contracts for the Office (OnlyOffice) endpoints:
config (JWT), doc + callback (HMAC t= auth), forcesave, new-from-template,
download original, preview path guard. Files live in the tmp HOME; the
OnlyOffice secret is written into the sandbox."""
import http.server
import json
import os
import shutil
import threading

import pytest


def _setup(mgr, home, ext="docx"):
    """Write the OnlyOffice secret + a real office file into the sandbox.
    Returns (rel_path, secret)."""
    os.makedirs(os.path.dirname(mgr.ONLYOFFICE_SECRET_FILE), exist_ok=True)
    with open(mgr.ONLYOFFICE_SECRET_FILE, "w") as f:
        f.write("test-secret-123")
    docs = os.path.join(str(home), "Documents")
    os.makedirs(docs, exist_ok=True)
    tmpl = os.path.join(mgr.REPO_DIR, "apps", "everyday", "office", "templates", f"new.{ext}")
    dst = os.path.join(docs, f"file.{ext}")
    shutil.copyfile(tmpl, dst)
    return f"Documents/file.{ext}", "test-secret-123"


def test_config_returns_signed_editor_config(client, mgr, home):
    rel, secret = _setup(mgr, home)
    status, cfg = client.get("/api/office/config?path=" + rel)
    assert status == 200
    assert cfg["document"]["fileType"] == "docx"
    assert cfg["documentType"] == "word"
    assert cfg["document"]["key"]
    assert mgr._jwt_verify(cfg["token"], secret) is not None


def test_config_rejects_non_office_path(client, mgr, home):
    _setup(mgr, home)
    status, _ = client.get("/api/office/config?path=Documents/notes.txt")
    assert status == 400


def test_config_spreadsheet_doctype(client, mgr, home):
    rel, _ = _setup(mgr, home, ext="xlsx")
    _, cfg = client.get("/api/office/config?path=" + rel)
    assert cfg["documentType"] == "cell"


def test_doc_serves_bytes_with_valid_hmac(client, mgr, home):
    rel, secret = _setup(mgr, home)
    u = mgr.APP_USER
    sig = mgr._onlyoffice_sig(secret, u, rel)
    status, headers, body = client.get_raw(
        "/api/office/doc?path=%s&u=%s&t=%s" % (rel, u, sig))
    assert status == 200
    assert headers.get("Content-Type") == "application/octet-stream"
    assert body[:2] == b"PK"                 # docx is a zip


def test_doc_rejects_bad_hmac(client, mgr, home):
    rel, _ = _setup(mgr, home)
    status, _, _ = client.get_raw(
        "/api/office/doc?path=%s&u=%s&t=forged" % (rel, mgr.APP_USER))
    assert status == 403


def test_doc_rejects_hmac_for_other_user(client, mgr, home):
    # A token minted for user APP_USER must not authorize a different u=.
    rel, secret = _setup(mgr, home)
    sig = mgr._onlyoffice_sig(secret, mgr.APP_USER, rel)
    status, _, _ = client.get_raw(
        "/api/office/doc?path=%s&u=%s&t=%s" % (rel, "someoneelse", sig))
    assert status == 403


def test_download_serves_attachment(client, mgr, home):
    rel, _ = _setup(mgr, home)
    status, headers, body = client.get_raw("/api/office/download?path=" + rel)
    assert status == 200
    assert "attachment" in headers.get("Content-Disposition", "")
    assert body[:2] == b"PK"


def test_download_rejects_escape(client, mgr, home):
    _setup(mgr, home)
    status, _, _ = client.get_raw("/api/office/download?path=../../etc/passwd")
    assert status == 404


def test_callback_rejects_missing_jwt(client, mgr, home):
    rel, secret = _setup(mgr, home)
    u = mgr.APP_USER
    sig = mgr._onlyoffice_sig(secret, u, rel)
    # Valid path HMAC but no JWT in body/header -> refused (error 1).
    status, body = client.post(
        "/api/office/callback?path=%s&u=%s&t=%s" % (rel, u, sig),
        {"status": 2, "url": "http://x/y"})
    assert status == 200 and body == {"error": 1}


def test_callback_bad_hmac(client, mgr, home):
    rel, _ = _setup(mgr, home)
    status, body = client.post(
        "/api/office/callback?path=%s&u=%s&t=nope" % (rel, mgr.APP_USER),
        {"status": 2})
    assert status == 200 and body == {"error": 1}


def test_callback_valid_jwt_closes_session(client, mgr, home):
    rel, secret = _setup(mgr, home)
    u = mgr.APP_USER
    sig = mgr._onlyoffice_sig(secret, u, rel)
    mgr._office_sessions[(u, rel)] = "somekey"
    # status 4 = closed with no changes -> {"error":0}, session dropped, no write.
    token = mgr._jwt_sign({"status": 4}, secret)
    status, body = client.post(
        "/api/office/callback?path=%s&u=%s&t=%s" % (rel, u, sig),
        {"status": 4, "token": token})
    assert status == 200 and body == {"error": 0}
    assert (u, rel) not in mgr._office_sessions


def test_new_document_from_template(client, mgr, home):
    status, body = client.post("/api/office/new", {"type": "word"})
    assert status == 200 and body["ok"] is True
    assert body["path"].startswith("Documents/")
    assert body["path"].endswith(".docx")
    assert os.path.isfile(os.path.join(str(home), body["path"]))


def test_new_document_unknown_type(client, mgr, home):
    status, _ = client.post("/api/office/new", {"type": "bogus"})
    assert status == 400


@pytest.fixture
def onlyoffice(mgr, monkeypatch):
    """A stand-in for the container's conversion service: busy twice, then done."""
    seen = {"asked": [], "error": None}

    class H(http.server.BaseHTTPRequestHandler):
        def answer(self, body):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            seen["asked"].append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            if seen["error"]:
                return self.answer(json.dumps({"error": seen["error"]}).encode())
            done = len(seen["asked"]) % 3 == 0
            self.answer(json.dumps({"endConvert": done, "fileUrl":
                                    "https://desk.example/onlyoffice/cache/x.pdf?md5=1" if done else ""}).encode())

        def do_GET(self):
            seen["fetched"] = self.path
            self.answer(b"%PDF-1.4 made")

        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    monkeypatch.setattr(mgr, "ONLYOFFICE_PORT", str(srv.server_port))
    yield seen
    srv.shutdown()
    srv.server_close()


def test_preview_is_onlyoffices_pdf_and_is_kept(client, mgr, home, onlyoffice):
    rel, secret = _setup(mgr, home)
    for _ in range(2):
        status, headers, body = client.get_raw("/api/office/preview?path=" + rel)
        assert status == 200 and headers.get("Content-Type") == "application/pdf"
        assert body == b"%PDF-1.4 made"
    assert len(onlyoffice["asked"]) == 3, "the second time it comes from the cache"
    assert onlyoffice["fetched"] == "/cache/x.pdf?md5=1", "from the container, not the public address"
    ask = onlyoffice["asked"][0]
    signed = mgr._jwt_verify(ask.pop("token"), secret)
    assert signed == ask and ask["filetype"] == "docx" and ask["outputtype"] == "pdf"
    # The address in it lets the container have this file, as this user.
    q = ask["url"].split("/api/office/doc", 1)[1]
    assert client.get_raw("/api/office/doc" + q)[0] == 200

    path = os.path.join(str(home), rel)
    os.utime(path, (1, 1))
    client.get_raw("/api/office/preview?path=" + rel)
    assert len(onlyoffice["asked"]) == 6 and onlyoffice["asked"][-1]["key"] != ask["key"], "a changed file is made anew"


def test_preview_of_a_csv_says_how_to_read_it(client, mgr, home, onlyoffice):
    _setup(mgr, home)
    with open(os.path.join(str(home), "Documents", "t.csv"), "w") as f:
        f.write("a,b\n")
    assert client.get_raw("/api/office/preview?path=Documents/t.csv")[0] == 200
    assert (onlyoffice["asked"][0]["codePage"], onlyoffice["asked"][0]["delimiter"]) == (65001, 4)


def test_no_preview_is_a_page_not_json(client, mgr, home, onlyoffice, monkeypatch):
    """It is shown in the frame where the document would have been."""
    rel, _ = _setup(mgr, home)
    onlyoffice["error"] = -5                       # it has a password
    status, headers, body = client.get_raw("/api/office/preview?path=" + rel)
    assert status == 502 and headers["Content-Type"].startswith("text/html") and b"No preview" in body
    monkeypatch.setattr(mgr, "ONLYOFFICE_PORT", "1")          # nothing is listening
    status, _, body = client.get_raw("/api/office/preview?path=" + rel)
    assert status == 502 and b"No preview" in body


def test_preview_rejects_non_office(client, mgr, home):
    status, _ = client.get("/api/office/preview?path=Documents/readme.txt")
    assert status == 400
