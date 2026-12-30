"""Unit + smoke tests for vibetop-claude-proxy: the usage-header capture
(`_record`/`_num`) and the fail-open streaming relay. No network — the upstream
HTTPS connection is stubbed; captures write into a tmp file."""
import http.server
import json
import os
import socket
import threading


UNIFIED = [
    ("anthropic-ratelimit-unified-status", "allowed"),
    ("anthropic-ratelimit-unified-representative-claim", "5h"),
    ("anthropic-ratelimit-unified-5h-utilization", "0.42"),
    ("anthropic-ratelimit-unified-5h-status", "allowed"),
    ("anthropic-ratelimit-unified-5h-reset", "1750000000"),
    ("anthropic-ratelimit-unified-7d-utilization", "0.75"),
    ("anthropic-ratelimit-unified-7d-status", "allowed"),
    ("anthropic-ratelimit-unified-7d-reset", "1750500000"),
    ("content-type", "application/json"),
]


# ---- _num ------------------------------------------------------------------

def test_num_parses_floats(proxy):
    assert proxy._num("0.42") == 0.42
    assert proxy._num("1") == 1.0


def test_num_none_on_garbage(proxy):
    assert proxy._num(None) is None
    assert proxy._num("not-a-number") is None


# ---- _record ---------------------------------------------------------------

def test_record_writes_usage_json(proxy, out_file):
    proxy._record(UNIFIED)
    data = json.loads(out_file.read_text())
    assert data["status"] == "allowed"
    assert data["representative"] == "5h"
    assert data["session"]["pct"] == 0.42
    assert data["session"]["reset"] == 1750000000.0
    assert data["weekly"]["pct"] == 0.75
    assert isinstance(data["updated"], int)


def test_record_skips_non_api_response(proxy, out_file):
    # A response with none of the unified headers must not create/blank the file.
    proxy._record([("content-type", "text/html"), ("server", "nginx")])
    assert not out_file.exists()


def test_record_atomic_leaves_no_temp(proxy, out_file):
    proxy._record(UNIFIED)
    leftovers = [n for n in os.listdir(out_file.parent) if n.startswith(".cu-")]
    assert leftovers == []
    # Header casing shouldn't matter (headers are case-insensitive).
    up = [(k.upper(), v) for k, v in UNIFIED]
    proxy._record(up)
    assert json.loads(out_file.read_text())["session"]["pct"] == 0.42


# ---- fail-open streaming relay --------------------------------------------

class _FakeResp:
    def __init__(self, status, reason, headers, body):
        self.status, self.reason = status, reason
        self._headers, self._body, self._done = headers, body, False

    def getheaders(self):
        return self._headers

    def read1(self, n):
        if self._done:
            return b""
        self._done = True
        return self._body

    read = read1


class _FakeConn:
    """Records the forwarded request; returns a preset response (or raises)."""
    last = None

    def __init__(self, host, port, timeout=None):
        self.host = host

    def request(self, method, path, body=None, headers=None):
        _FakeConn.last = {"method": method, "path": path, "body": body,
                          "headers": headers}
        if _FakeConn.raise_on_request:
            raise OSError("upstream unreachable")

    def getresponse(self):
        return _FakeConn.response

    def close(self):
        pass


def _serve(proxy):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), proxy.Handler)
    srv.daemon_threads = True
    threading.Thread(target=lambda: srv.serve_forever(poll_interval=0.02),
                     daemon=True).start()
    return srv


def _raw_post(port, path, body):
    """Raw-socket POST to the proxy (avoids urllib, which touches the same
    http.client.HTTPSConnection we stub). Returns (status_int, body_bytes)."""
    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    try:
        req = (("POST %s HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                "Content-Type: application/json\r\nContent-Length: %d\r\n"
                "Connection: close\r\n\r\n") % (path, len(body))).encode() + body
        s.sendall(req)
        s.settimeout(5)
        buf = b""
        while True:
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
    finally:
        s.close()
    head, _, payload = buf.partition(b"\r\n\r\n")
    status = int(head.split(b" ")[1])
    return status, payload


def test_relay_forwards_and_captures(proxy, out_file, monkeypatch):
    _FakeConn.response = _FakeResp(200, "OK", UNIFIED, b'{"ok":true}')
    _FakeConn.raise_on_request = False
    monkeypatch.setattr(proxy.http.client, "HTTPSConnection", _FakeConn)
    srv = _serve(proxy)
    try:
        status, payload = _raw_post(srv.server_address[1], "/v1/messages", b'{"q":1}')
        assert status == 200
        assert payload == b'{"ok":true}'              # body relayed verbatim
        # Upstream Host was rewritten and the body forwarded.
        assert _FakeConn.last["headers"]["Host"] == proxy.UPSTREAM_HOST
        assert _FakeConn.last["body"] == b'{"q":1}'
        # Usage headers on the response were captured to disk.
        assert json.loads(out_file.read_text())["session"]["pct"] == 0.42
    finally:
        srv.shutdown()


def test_relay_fails_open_with_502(proxy, out_file, monkeypatch):
    _FakeConn.response = None
    _FakeConn.raise_on_request = True                  # upstream down
    monkeypatch.setattr(proxy.http.client, "HTTPSConnection", _FakeConn)
    srv = _serve(proxy)
    try:
        status, _ = _raw_post(srv.server_address[1], "/v1/messages", b"{}")
        assert status == 502                           # fail-open, not a hang
    finally:
        srv.shutdown()


def test_live_meter(proxy, tmp_path, monkeypatch):
    monkeypatch.setattr(proxy, "LIVE_DIR", str(tmp_path))
    body = json.dumps({"metadata": {"user_id": json.dumps({"session_id": "abc"})}})
    meter = proxy.start_meter({}, body)
    path, = tmp_path.glob("abc.*")
    assert not json.loads(path.read_text())[1]
    meter.feed(b'data: {"type":"content_block_delta","delta":{"thi')
    meter.feed(b'nking":"abcdefgh"}}\n\n')
    _, first, samples = json.loads(path.read_text())
    assert first and samples and meter.count == 2
    assert "abcdefgh" not in path.read_text()
    meter.close()
    assert not path.exists()


def test_footer_tracks_stream(proxy, tmp_path, monkeypatch):
    import runpy
    from pathlib import Path
    monkeypatch.setattr(proxy, "LIVE_DIR", str(tmp_path))
    footer = runpy.run_path(str(Path(__file__).resolve().parents[1] / "statusline.py"))
    clock = [100.0]
    monkeypatch.setattr(proxy.time, "monotonic", lambda: clock[0])

    def show(session="abc"):
        return footer["status"](session, tmp_path)

    def event(meter, **what):
        meter.feed(b"data: " + json.dumps(what).encode() + b"\n")

    def begin(tokens):
        meter = proxy.start_meter({"X-Claude-Code-Session-Id": "abc"}, b"")
        event(meter, type="message_start", message={"usage": {
            "input_tokens": 100, "cache_creation_input_tokens": tokens, "cache_read_input_tokens": 8000}})
        return meter

    assert show() == show("../x") == show(None) == ""
    meter = begin(1500)
    assert show() == "now: prefill waiting"
    clock[0] += 1
    event(meter, type="content_block_start", content_block={"type": "thinking"})
    assert show() == "now: prefill ≈1,600 tok/s · decode waiting"
    slow = tmp_path / "slow.x"
    slow.write_text(json.dumps([99, 100, [[100, 0], [clock[0], 0.4]]]))
    assert show("slow") == "now: decode waiting", "never 0 tok/s"
    slow.unlink()
    for size, expected in [(40, 10), (120, 20)]:
        clock[0] += 1
        event(meter, type="content_block_delta", delta={"text": "x" * size})
        assert show() == "now: prefill ≈1,600 tok/s · decode ≈%d tok/s" % expected
    clock[0] += 4                         # hidden thinking: no text to time
    assert show() == "now: prefill ≈1,600 tok/s · decode waiting (before: ≈20 tok/s)"
    clock[0] -= 4
    event(meter, type="message_delta", delta={}, usage={"output_tokens": 100})
    meter.close()
    assert json.loads((tmp_path / "abc.last").read_text()) == [1600, 50, 1]
    assert show() == "last reply: prefill ≈1,600 tok/s · decode 50 tok/s", "the API's count, not the estimate"
    assert show("other") == ""

    meter = begin(5)                      # nearly all of it cached, and a scrap of an answer
    assert show() == "now: prefill waiting (before: ≈1,600 tok/s)"
    clock[0] += 1
    event(meter, type="content_block_start", content_block={"type": "text"})
    assert show() == "now: decode waiting (before: ≈50 tok/s)"
    clock[0] += 1
    event(meter, type="message_delta", delta={}, usage={"output_tokens": 9})
    meter.close()
    assert show() == "last reply: prefill ≈1,600 tok/s · decode 50 tok/s"


def test_footer_fits_the_terminal():
    import runpy
    from pathlib import Path
    fit = runpy.run_path(str(Path(__file__).resolve().parents[1] / "statusline.py"))["fit"]
    text = "now: prefill ≈12,938 tok/s · decode ≈174 tok/s"
    assert fit("Opus 5.6", text, 100) == "Opus 5.6 · " + text
    assert fit("Opus 5.6", text, 45) == "Opus 5.6 · now: in ≈12,938 · out ≈174 tok/s"
    assert fit("Opus 5.6", text, 36) == "now: in ≈12,938 · out ≈174 tok/s"
    assert fit("Opus 5.6", text, 28) == "in ≈12,938 · out ≈174 tok/s"
    assert fit("Opus 5.6", "", 28) == "Opus 5.6"
    for full in (text, "last reply: prefill ≈12,938 tok/s · decode 174 tok/s",
                 "now: prefill waiting (before: ≈12,938 tok/s)",
                 "now: prefill ≈12,938 tok/s · decode waiting (before: ≈174 tok/s)"):
        for width in range(24, 100):
            assert len(fit("Opus 5.6 (1M context)", full, width)) <= width
