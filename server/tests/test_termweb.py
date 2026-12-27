"""vibetop-termweb: the WebSocket, the PTY behind it, and who may connect."""
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import re
import socket
import struct
import sys
import threading
import time
import zlib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
TERM = ROOT / "apps/everyday/terminal"


def _load():
    loader = importlib.machinery.SourceFileLoader("termweb", str(TERM / "vibetop-termweb"))
    spec = importlib.util.spec_from_loader("termweb", loader)
    m = importlib.util.module_from_spec(spec)
    old, sys.dont_write_bytecode = sys.dont_write_bytecode, True
    try:
        loader.exec_module(m)
    finally:
        sys.dont_write_bytecode = old
    return m


tw = _load()


class Browser:
    """Just enough of a WebSocket client."""

    def __init__(self, port, deflate=False, path="/t3/ws"):
        self.s = socket.create_connection(("127.0.0.1", port), timeout=5)
        self.f = self.s.makefile("rb")
        ext = "Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n" if deflate else ""
        self.s.sendall(("GET %s HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n"
                        "Sec-WebSocket-Protocol: tty\r\n%s\r\n" % (path, ext)).encode())
        self.head = b""
        while not self.head.endswith(b"\r\n\r\n"):
            line = self.f.readline()
            if not line:
                break
            self.head += line
        self.pack = zlib.compressobj(6, zlib.DEFLATED, -15) if deflate else None
        self.unpack = zlib.decompressobj(-15)
        self.out, self.close_code, self.packed_frames, self.pings = b"", None, 0, 0

    def frame(self, first, data, mask=b"\x01\x02\x03\x04"):
        n = len(data)
        head = bytes([first]) + (bytes([128 | n]) if n < 126 else
                                 b"\xfe" + struct.pack("!H", n) if n < 65536 else b"\xff" + struct.pack("!Q", n))
        self.s.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def send(self, data):
        if self.pack:
            d = self.pack.compress(data) + self.pack.flush(zlib.Z_SYNC_FLUSH)
            self.frame(0xC2, d[:-4])
        else:
            self.frame(0x82, data)

    def step(self):
        h = self.f.read(2)
        if len(h) < 2:
            return False
        n = h[1] & 127
        if n == 126:
            n = struct.unpack("!H", self.f.read(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", self.f.read(8))[0]
        data = self.f.read(n)
        op = h[0] & 15
        if op == 8:
            self.close_code = struct.unpack("!H", data[:2])[0]
            return False
        if op == 9:
            self.pings += 1
            self.frame(0x8A, data)
            return True
        if h[0] & 0x40:
            self.packed_frames += 1
            data = self.unpack.decompress(data + b"\0\0\xff\xff")
        assert data[:1] == b"0"
        self.out += data[1:]
        return True

    def until(self, text):
        while text not in self.out:
            assert self.step(), (self.close_code, self.out[-300:])
        return self.out

    def close(self):
        self.f.close()
        self.s.close()


@pytest.fixture
def serve():
    made = []

    def start(*argv, assets=None):
        s = tw.Server(0, "/t3", list(argv), assets)
        threading.Thread(target=s.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        made.append(s)
        return s.server_address[1]
    yield start
    for s in made:
        s.shutdown()
        s.server_close()


def get(port, path):
    with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
        s.sendall(("GET %s HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n" % path).encode())
        data = b""
        while True:
            d = s.recv(65536)
            if not d:
                return data.partition(b"\r\n\r\n")[::2]
            data += d


HELLO = b'{"columns":91,"rows":33}'


def test_page_token_and_unknown_paths(serve):
    port = serve("true")
    head, body = get(port, "/t3/")
    assert head.startswith(b"HTTP/1.1 200") and b"no-store" in head
    assert b"<title>Terminal 3</title>" in body and b"@TITLE@" not in body
    assert get(port, "/t3")[0].startswith(b"HTTP/1.1 302")
    assert json.loads(get(port, "/t3/token")[1]) == {"token": ""}
    for path in ("/", "/t4/", "/t3/../x", "/xterm.js"):
        assert get(port, path)[0].startswith(b"HTTP/1.1 404"), path


@pytest.mark.parametrize("deflate", [False, True])
def test_a_shell_at_the_browsers_size_with_input_resize_and_exit(serve, deflate):
    b = Browser(serve("bash", "--norc", "--noprofile"), deflate)
    assert b"101" in b.head.split(b"\r\n")[0]
    assert b"s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" in b.head          # the RFC's own example
    assert (b"permessage-deflate" in b.head) == deflate
    b.send(HELLO)
    b.send(b"0echo size $(stty size) term $TERM\r")
    b.until(b"size 33 91 term xterm-256color")
    b.send(b'1{"columns":70,"rows":20}')
    b.send(b"0echo size $(stty size)\r")
    b.until(b"size 20 70")
    b.send(b"0seq 1 5000 | tail -4000\r")
    b.until(b"\r\n5000\r\n")
    assert bool(b.packed_frames) == deflate
    b.send(b"0exit 0\r")
    while b.step():
        pass
    assert b.close_code == 1000
    b.close()


def test_a_large_paste_arrives_whole(serve):
    # Raw mode first, as `vibetop-session attach` does: a cooked line stops at 4096.
    code = ("import sys,tty,os,hashlib;tty.setraw(0);os.write(1,b'ready');d=b''\n"
            "while len(d)<900000:d+=os.read(0,65536)\n"
            "os.write(1,hashlib.sha256(d).hexdigest().encode())")
    b = Browser(serve(sys.executable, "-c", code), deflate=True)
    b.send(HELLO)
    b.until(b"ready")
    data = os.urandom(675000).hex()[:900000].encode()
    b.send(b"0" + data)
    b.until(hashlib.sha256(data).hexdigest().encode())
    b.close()


def test_a_resize_is_a_signal_and_leaving_is_a_hangup(serve, tmp_path):
    log = tmp_path / "log"
    code = ("import signal,time,os,sys\n"
            "def say(t):open(%r,'a').write(t+'\\n')\n"
            "signal.signal(signal.SIGWINCH,lambda *a:say('winch %%d'%%os.get_terminal_size(0).columns))\n"
            "signal.signal(signal.SIGHUP,lambda *a:(say('hup'),os._exit(0)))\n"
            "os.write(1,b'ready')\nwhile 1:time.sleep(1)" % str(log))
    b = Browser(serve(sys.executable, "-c", code))
    b.send(HELLO)
    b.until(b"ready")
    b.send(b'1{"columns":91,"rows":33}')        # the same size says nothing
    b.send(b'1{"columns":60,"rows":33}')
    deadline = time.time() + 5
    while time.time() < deadline and not log.exists():
        time.sleep(0.02)
    b.close()                                   # no close frame: the browser just went
    while time.time() < deadline and "hup" not in log.read_text():
        time.sleep(0.02)
    assert log.read_text().split("\n")[:2] == ["winch 60", "hup"]


def test_pause_holds_output_and_resume_lets_it_go(serve):
    b = Browser(serve("bash", "-c", "read a; echo one; read a; echo two; read a"))
    b.send(HELLO)
    b.send(b"0\r")
    b.until(b"one")
    b.send(b"2")
    time.sleep(0.1)
    b.send(b"0\r")
    b.s.settimeout(0.4)
    with pytest.raises(OSError):
        while b.step():
            pass
    assert b"two" not in b.out
    b.s.settimeout(5)
    b.f = b.s.makefile("rb")
    b.send(b"3")
    b.until(b"two")
    b.close()


def test_a_failing_command_is_not_a_clean_close(serve):
    b = Browser(serve("bash", "-c", "exit 3"))
    b.send(HELLO)
    while b.step():
        pass
    assert b.close_code == 1011
    b.close()


@pytest.mark.parametrize("bad, code", [
    (lambda b: b.s.sendall(b"\x82\x01x"), 1002),                                # not masked
    (lambda b: b.s.sendall(b"\x82\xff" + struct.pack("!Q", 1 << 40)), 1009),    # a terabyte
])
def test_broken_and_oversized_frames_end_the_connection(serve, bad, code):
    b = Browser(serve("cat"))
    b.send(HELLO)
    bad(b)
    while b.step():
        pass
    assert b.close_code == code
    b.close()


def test_a_message_that_unpacks_to_too_much_is_refused(serve, monkeypatch):
    monkeypatch.setattr(tw, "MAX_MESSAGE", 100000)
    b = Browser(serve("cat"), deflate=True)
    b.send(HELLO)
    b.send(b"0" + b"a" * 5000000)
    while b.step():
        pass
    assert b.close_code == 1009
    b.close()


def test_a_silent_browser_is_dropped_and_a_live_one_is_pinged(serve, monkeypatch):
    monkeypatch.setattr(tw, "PING_EVERY", 0.05)
    monkeypatch.setattr(tw, "SILENT_MAX", 0.6)
    b = Browser(serve("cat"))
    b.send(HELLO)
    end = time.time() + 1.2
    while time.time() < end:
        assert b.step()                 # answers every ping: stays, past SILENT_MAX
    assert b.pings > 5
    b.frame = lambda *a: None           # stops answering
    start = time.time()
    while b.step():
        pass
    assert time.time() - start < 3
    b.close()


def test_only_root_the_web_server_and_the_user_may_connect(serve, monkeypatch):
    port = serve("cat")
    assert get(port, "/t3/")[0].startswith(b"HTTP/1.1 200")
    monkeypatch.setattr(tw, "peer_uid", lambda *a: 4242)
    try:
        assert get(port, "/t3/") == (b"", b"")
    except ConnectionResetError:
        pass


def test_peer_uid_reads_the_other_end_and_nothing_else(tmp_path):
    with socket.create_server(("127.0.0.1", 0)) as srv:
        port = srv.getsockname()[1]
        with socket.create_connection(("127.0.0.1", port)) as c:
            mine = c.getsockname()[1]
            assert tw.peer_uid(mine, port) == os.getuid()
            assert tw.peer_uid(port, port) is None
            table = tmp_path / "tcp"        # a socket already closed shows uid 0
            table.write_text("  0: 0100007F:%04X 0100007F:%04X 06 0:0 0:0 0 0 0\n" % (mine, port))
            assert tw.peer_uid(mine, port, str(table)) is None
            assert tw.peer_uid(mine, port, "/nonexistent") is None


def test_the_web_servers_account_comes_from_its_own_config(tmp_path):
    me = __import__("pwd").getpwuid(os.getuid()).pw_name
    conf = tmp_path / "nginx.conf"
    conf.write_text("# user nobody;\nuser %s;\n" % me)
    assert os.getuid() in tw.web_uids(str(conf))


def test_the_manager_relay_speaks_to_it(serve):
    sys.path.insert(0, str(ROOT / "server"))
    import terminal_transport
    r = terminal_transport.Relay(serve("true"), 3)
    r.sock.close()


def test_vendored_xterm_matches_the_version_in_the_page():
    """Browsers keep these files by URL: new content needs a new ?v=."""
    page = (TERM / "terminal-page.src.html").read_text()
    urls = re.findall(r'src="/(xterm[\w-]*\.js)\?v=([\w.-]+)"', page)
    files = sorted(p.name for p in (TERM / "xterm").glob("*.js"))
    assert sorted(n for n, _ in urls) == files
    assert {v for _, v in urls} == {"5.5.0-1"}
    h = hashlib.sha256(b"".join((TERM / "xterm" / f).read_bytes() for f in files)).hexdigest()
    assert h[:16] == "0228adf422d185a7", "changed: set a new ?v= in the page, and both values here"


def test_the_page_has_the_anchors_nginx_edits():
    page = (TERM / "terminal-page.src.html").read_text()
    assert page.count("</head>") == 1
    assert page.count("scrollback: 50000") == 1
    assert "sub_filter 'scrollback: 50000'" in (TERM.parents[2] / "server/install.sh").read_text()


def test_an_update_of_the_page_reaches_a_terminal_that_is_already_open(tmp_path):
    f = tmp_path / "page.html"
    f.write_text("one @TITLE@")
    srv = tw.Server(0, "/t3", ["true"], page=str(f))
    try:
        assert srv.page() == b"one Terminal 3"
        f.write_text("two")
        assert srv.page() == b"two"
        f.unlink()
        assert srv.page() == b"two", "the moment an update replaces the file"
    finally:
        srv.server_close()
