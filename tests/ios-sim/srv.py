"""The page server for the iPhone simulator tests; runs on the Mac, on localhost only.

localhost, because Safari lets a page read the clipboard only in a secure context. All data
is made up: nothing here talks to a vibetop host. `web/` beside this file holds the flat web
root that run.sh copied from a checkout, `ttyd.html` a terminal page."""
import json
import mimetypes
import os
import queue
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import data

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8931
LOG = os.path.join(HERE, "out", "page-%d.log" % PORT)


class Desk:
    """Commands from ios.py, waiting for whoever runs them: the agent or the page."""

    def __init__(self):
        self.todo, self.results, self.keys, self.n, self.boot = queue.Queue(), {}, {}, 0, ""
        self.lock = threading.Condition()

    def ask(self, cmd, timeout):
        key = cmd.pop("key")
        with self.lock:
            again = key in self.keys       # asked before, over a connection that broke
            if not again:
                self.n += 1
                self.keys[key] = self.n
            cmd["id"] = n = self.keys[key]
        if not again:
            self.todo.put(cmd)
        with self.lock:
            self.lock.wait_for(lambda: n in self.results, timeout)
            return {"result": self.results[n]} if n in self.results else {"error": "no answer in %ds" % timeout}

    def next(self, boot, first):
        """The next command. Only the newest page gets one: a reloaded page's old request
        may still be waiting here, and would swallow it."""
        if first:
            self.boot = boot
        for _ in range(100):
            if boot != self.boot:
                return {}
            try:
                return self.todo.get(timeout=.2)
            except queue.Empty:
                pass
        return {}

    def done(self, d):
        with self.lock:
            self.results[d["id"]] = d["result"]
            self.lock.notify_all()


DESKS = {"agent": Desk(), "page": Desk()}


def query(path):
    q = parse_qs(urlsplit(path).query)
    return q.get("boot", [""])[0], q.get("first", ["0"])[0] == "1"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, body, ctype="application/json", status=200):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def api(self):
        u = urlsplit(self.path)
        got = data.answer(u.path, {k: v[0] for k, v in parse_qs(u.query).items()})
        text = isinstance(got, str)
        self.reply((got if text else json.dumps(got)).encode(), "text/plain; charset=utf-8" if text else "application/json")

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        path = self.path.split("?")[0]
        who, _, what = path[1:].partition("/")
        if who in DESKS and what == "done":
            DESKS[who].done(json.loads(body))
            return self.reply(b"{}")
        if who in DESKS and what == "ask":
            cmd = json.loads(body)
            return self.reply(json.dumps(DESKS[who].ask(cmd, cmd.pop("timeout", 30))).encode())
        if path != "/log":
            return self.api()
        with open(LOG, "ab") as f:
            f.write(body + b"\n")
        self.reply(b"{}")

    def do_GET(self):
        path = self.path.split("?")[0]
        who, _, what = path[1:].partition("/")
        if who in DESKS and what == "next":
            return self.reply(json.dumps(DESKS[who].next(*query(self.path))).encode())
        if path == "/log":
            with open(LOG, "rb") as f:
                return self.reply(f.read(), "text/plain")
        if path == "/reset":
            open(LOG, "w").close()
            return self.reply(b"{}")
        if path in ("/api/events", "/sw.js"):
            return self.reply(b"", "text/plain", 404)
        if path.startswith("/api/"):
            return self.api()
        term = re.match(r"^/t\d+/$", path)
        name = {"/": "desktop.html", "/terminals/": "terminals.html", "/landing.html": "index.html"}.get(path, os.path.basename(path))
        file = os.path.join(HERE, "ttyd.html" if term else os.path.join("web", name))
        if not os.path.isfile(file):
            return self.reply(b"{}", status=404)
        with open(file, "rb") as f:
            body = f.read()
        if term or name == "desktop.html":
            with open(os.path.join(HERE, "fake.js"), "rb") as f:
                fake = (b"window.__fakeSocket=1;" if term else b"window.__desk=1;") + f.read()
            body = body.replace(b"<head>", b"<head><script>" + fake + b"</script>", 1)
        if name == "desktop.html":    # for ios.py's app()
            body = body.replace(b"  function launch(id) {", b"  window.__launch = launch;\n  function launch(id) {", 1)
        self.reply(body, "text/html" if term else mimetypes.guess_type(file)[0] or "text/html")


if __name__ == "__main__":
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    open(LOG, "a").close()
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
