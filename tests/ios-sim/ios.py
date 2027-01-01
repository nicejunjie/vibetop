#!/usr/bin/env python3
"""Drive a real iOS Safari, in the simulator of a Mac reachable over ssh.

    tests/ios-sim/ios.py start [--model "iPhone 17 Pro Max"] [--port 8931] [--root CHECKOUT]
    tests/ios-sim/ios.py check [--port 8931]        # the regression checks, on a started phone
    tests/ios-sim/ios.py sweep [--port 8931] [--out DIR]   # every app, a screenshot and a layout audit
    tests/ios-sim/ios.py stop  [--port 8931]

    from ios import Phone; p = Phone(8931); p.open(); p.tap(200, 500); p.shot("/tmp/x.png")

Coordinates are screen points. See README.md."""
import argparse
import base64
import http.client
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
CONF = os.path.expanduser("~/.config/vibetop/ios-sim-host")
# One connection for everything, and not the person's own shared one, which has a limit on sessions.
LINE = os.path.expanduser("~/.cache/vibetop/ios-sim/ssh")
SSH = ["ssh", "-o", "ControlMaster=no", "-o", "ControlPath=" + LINE, "-o", "BatchMode=yes", "-o", "LogLevel=ERROR", "-o", "ForwardX11=no"]
if os.path.exists(CONF):            # further lines: ssh options, e.g. how to reach it
    SSH += [x for line in open(CONF).read().split("\n")[1:] if line.strip() for x in ("-o", line.strip())]


def mac():
    host = os.environ.get("VIBETOP_IOS_HOST") or (open(CONF).readline().strip() if os.path.exists(CONF) else "")
    return host or sys.exit("set VIBETOP_IOS_HOST, or put the Mac's ssh name in " + CONF)


def connect():
    """Log in, unless we are. Gone after 4 idle hours."""
    os.makedirs(os.path.dirname(LINE), exist_ok=True)
    quiet = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    for wait in (0, 10, 30, 60):
        if subprocess.run(SSH + ["-O", "check", mac()], **quiet).returncode == 0:
            return
        time.sleep(wait)
        try:
            subprocess.run(SSH[:1] + ["-o", "ControlMaster=yes", "-o", "ControlPersist=4h", "-o", "ServerAliveInterval=5",      # ssh takes the first of two
                                      "-o", "ServerAliveCountMax=12"] + SSH[1:] + [mac(), "true"], timeout=25, **quiet)
        except subprocess.TimeoutExpired:
            pass
    if subprocess.run(SSH + ["-O", "check", mac()], **quiet).returncode:
        sys.exit("the Mac does not answer ssh")


def tunnel(port):
    """The Mac serves on its own localhost only; bring that port here."""
    connect()
    subprocess.run(SSH + ["-O", "forward", "-L", "127.0.0.1:%d:127.0.0.1:%d" % (port, port), mac()],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


class Phone:
    def __init__(self, port=8931):
        self.port, self.base, self.landscape = port, "http://127.0.0.1:%d" % port, False

    def http(self, path, data=None, timeout=60):
        body = None if data is None else json.dumps(data).encode()
        for left in (2, 1, 0):          # Wi-Fi drops the ssh connection now and then
            try:
                with urllib.request.urlopen(urllib.request.Request(self.base + path, body), timeout=timeout) as r:
                    return r.read().decode()
            except (urllib.error.URLError, ConnectionError, http.client.HTTPException) as e:
                if not left or isinstance(getattr(e, "reason", None), TimeoutError):
                    raise
                tunnel(self.port)

    def _ask(self, who, cmd, timeout):
        r = json.loads(self.http("/%s/ask" % who, dict(cmd, timeout=timeout, key=uuid.uuid4().hex), timeout + 10))
        if "error" in r:
            raise TimeoutError("%s: %s" % (who, r["error"]))
        return r["result"]

    def do(self, what, timeout=60, **args):
        return self._ask("agent", dict(args, do=what), timeout)

    def ok(self, *args, **kw):
        r = self.do(*args, **kw)
        if r:
            raise RuntimeError(r)

    # --- the page -------------------------------------------------------------------------
    def js(self, code, timeout=20):
        """Evaluate an expression in the desktop page; same-origin frames are reachable."""
        return self._ask("page", {"js": code}, timeout)

    def log(self, clear=False):
        out = [json.loads(x) for x in self.http("/log").splitlines()]
        if clear:
            self.http("/reset")
        return out

    def open(self, app="terminal", path="/"):
        """Open the desktop in Safari, in place of what it showed, and one app on it."""
        self.http("/reset")
        self.do("kill", app="safari")
        self.do("open", url="http://localhost:%s%s" % (self.base.rsplit(":", 1)[1], path))
        self.wait("desk")
        if app:
            self.app(app)

    def icon(self):
        """Go to the Home Screen page with vibetop's icon on it. False if there is none."""
        self.do("home")
        time.sleep(1)
        self.do("home")                     # and to its first page
        time.sleep(1)
        for _ in range(3):
            tree = self.tree("home")
            m = re.search(r"Icon, [^\n]*{{(-?[\d.]+), [^}]*}, {([\d.]+),[^\n]*'Vibetop'", tree)
            if not m:
                return False
            wide = float(re.search(r"{{0\.0, 0\.0}, {([\d.]+),", tree).group(1))
            if 0 <= float(m.group(1)) < wide - 40 and float(m.group(2)):   # on a page not drawn yet it is all 0
                return True
            self.swipe(wide * .8, 300, 20, 300, .15)
            time.sleep(1)
        return False

    def install(self):
        """Put the desktop on the Home Screen, as a person does it, unless it is there."""
        if self.icon():
            return
        self.open(app=None)
        steps = ("MoreMenuButton", "Share", "View More", "Add to Home Screen", "Add")
        for label in steps[self.js("Math.min(screen.width, screen.height) >= 600"):]:      # an iPad has Share in its toolbar
            self.ok("tapLabel", label=label)
            time.sleep(2)

    def open_installed(self, app="terminal"):
        """Start the installed app afresh: no address bar, so more room, and its own storage."""
        self.do("kill", app="webapp")
        if not self.icon():
            raise RuntimeError("not installed")
        self.http("/reset")
        self.ok("tapLabel", label="Vibetop", app="home")
        self.wait("desk")
        if self.js("!!navigator.standalone") is not True:
            raise RuntimeError("not the installed app")
        if app:
            self.app(app)

    def rotate(self, landscape):
        self.do("rotate", to=3 if landscape else 1)
        self.landscape = landscape
        time.sleep(2)

    def app(self, name):
        self.js("__launch(%s), 1" % json.dumps(name))
        if name == "terminal" and not self.js("!!document.querySelector('iframe[src*=\"/terminals/\"]').contentWindow.__activeTermFrame?.()?.contentWindow.term"):
            self.wait("terminal")
        time.sleep(1.5)

    def until(self, code, seconds=15):
        """Until that expression in the page is true. True if it became so."""
        end = time.time() + seconds
        while time.time() < end:
            if self.js(code) is True:
                return True
            time.sleep(.3)
        return False

    def keyboard(self, up, seconds=15):
        """Until the soft keyboard is up (or down), then let the page settle."""
        ok = self.until("(visualViewport.height < screen.height * (Math.min(screen.width, screen.height) >= 600 ? .75 : .65)) === %s" % str(up).lower(), seconds)
        time.sleep(1)
        return ok

    def wait(self, kind):
        """Until the page has logged that."""
        end = time.time() + 40
        while time.time() < end:
            if any(x[2] == kind for x in self.log()):
                return
            time.sleep(.3)
        raise TimeoutError("the page never said " + kind)

    # --- fingers --------------------------------------------------------------------------
    def touch(self, *fingers):
        if self.landscape:                  # touches are given on the upright screen
            w = self.js("Math.min(screen.width, screen.height)")
            fingers = [[(w - y, x, t) for x, y, t in f] for f in fingers]
        self.ok("touch", fingers=[[list(p) for p in f] for f in fingers], orientation=1)

    def tap(self, x, y):
        self.touch([(x, y, 0), (x, y, .06)])

    def double_tap(self, x, y):
        self.touch([(x, y, 0), (x, y, .05)], [(x, y, .18), (x, y, .23)])

    def hold(self, x, y, seconds=.9):
        self.touch([(x, y, 0), (x, y, seconds)])

    def swipe(self, x1, y1, x2, y2, seconds=.3):
        self.touch([(x1, y1, 0), (x2, y2, seconds), (x2, y2, seconds + .02)])

    def pinch(self, x, y, start, end, seconds=.5):
        self.touch([(x, y - start, 0), (x, y - end, seconds)], [(x, y + start, 0), (x, y + end, seconds)])

    def type(self, text):
        self.ok("type", text=text)

    def shot(self, path):
        png = base64.b64decode(self.do("shot"))
        with open(path, "wb") as f:
            f.write(png)
        if self.landscape:                  # the screen's own pixels are always upright
            try:
                from PIL import Image
                Image.open(path).transpose(Image.Transpose.ROTATE_90).save(path)
            except ImportError:
                pass
        return path

    def tree(self, app="safari"):
        """The accessibility tree: iOS's own menus and keyboard, with frames. Never while iOS
        shows its Paste question: Safari is frozen then and this hangs for a minute."""
        return self.do("tree", app=app, timeout=90)


LIVE = ("system/status", "system/history", "update", "services/discover", "config/disk", "config/hints", "config/idle",
        "config/resources", "config/services", "config/sessions", "config/terminal", "config/users", "claude/stats", "codex/stats", "agy/stats")


def capture(root, stage):
    """From this host, over its own nginx: a terminal page as it is served (only the page, no
    socket is opened, so no terminal notices) and a few read-only answers for data.py."""
    keep = os.path.expanduser("~/.cache/vibetop/ios-sim")
    os.makedirs(keep, exist_ok=True)
    c = subprocess.run(["sudo", "-n", "python3", "-B", os.path.join(root, "tools/mint-session-cookie.py"),
                        os.environ.get("USER", "")], capture_output=True, text=True).stdout.strip()

    def get(path):
        return urllib.request.urlopen(urllib.request.Request("http://127.0.0.1" + path, headers={"Cookie": c}), timeout=10).read()
    try:
        ttyd = get("/t%d/" % int(os.environ.get("VT_SIM_TERM") or json.loads(get("/api/terminals/status"))["running"][0]))
        live = {"/api/" + x: json.loads(get("/api/" + x)) for x in LIVE}
        with open(os.path.join(keep, "ttyd.html"), "wb") as f:
            f.write(ttyd)
        with open(os.path.join(keep, "live.json"), "w") as f:
            json.dump(live, f)
    except (OSError, LookupError, ValueError):
        if not os.path.exists(os.path.join(keep, "live.json")):
            sys.exit("no terminal page: open a terminal on this host first")
    for f in ("ttyd.html", "live.json"):
        shutil.copy(os.path.join(keep, f), stage)


def window(shown):
    """The simulator's window on the Mac. While it is open the simulator and the Mac share one
    clipboard, so a test that uses it would overwrite what someone there has copied."""
    connect()
    subprocess.run(SSH + [mac(), 'open -g "$(xcode-select -p)/../Applications/DeviceHub.app"' if shown else "pkill -x DeviceHub; sleep 1"],
                   stdin=subprocess.DEVNULL)


def start(a):
    connect()
    host, root = mac(), os.path.abspath(a.root)
    with tempfile.TemporaryDirectory() as stage:
        web = os.path.join(stage, "web")
        os.mkdir(web)
        for f in ("srv.py", "data.py", "fake.js", "mac.sh"):
            shutil.copy(os.path.join(HERE, f), stage)
        for d in ("App", "Tests", "UI.xcodeproj"):
            shutil.copytree(os.path.join(HERE, d), os.path.join(stage, d))
        for top in ("apps", "shared", "shell"):       # the flat web root shell/install.sh makes
            for folder, dirs, files in os.walk(os.path.join(root, top)):
                dirs[:] = [d for d in dirs if d not in ("node_modules", "tests")]
                for f in files:
                    if f.endswith((".html", ".js", ".css", ".svg", ".png", ".json")) and not f.endswith(".test.js"):
                        shutil.copy(os.path.join(folder, f), web)
        capture(root, stage)
        subprocess.run(["rsync", "-a", "--delete", "--exclude", "/out", "--exclude", "/dd", "-e", shlex.join(SSH),
                        stage + "/", host + ":ios-sim/"], check=True)
    # On its own there: it must outlive a dropped connection.
    run = SSH + [host]
    last = "pkill -f 'mac.sh .* %d$'; pkill -f 'ios-sim/srv.py %d$'; id=$(xcrun simctl list devices | grep -F '    vibetop %s (' | grep -oE '[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}' | head -1); "
    last = (last + "[ -n \"$id\" ] && pkill -f \"test-without-building.*id=$id\" && sleep 3") % (a.port, a.port, a.model)
    subprocess.run(run + ["%s; cd ios-sim && mkdir -p out && rm -f out/start-%d.log; nohup bash mac.sh '%s' %d >out/start-%d.log 2>&1 </dev/null &"
                          % (last, a.port, a.model, a.port, a.port)], check=True)
    phone, end = Phone(a.port), time.time() + 280
    while time.time() < end:
        time.sleep(1)
        said = subprocess.run(run + ["cat ios-sim/out/start-%d.log; pgrep -f 'mac.sh .* %d$'" % (a.port, a.port)], capture_output=True, text=True)
        if said.returncode == 1:
            sys.exit("did not start:\n" + said.stdout)
        try:
            phone.do("rotate", to=1, timeout=5)
            return print("ready: %s on port %d" % (a.model, a.port))
        except (OSError, TimeoutError):
            pass
    sys.exit("did not start in time")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["start", "check", "table", "limit", "sweep", "stop"])
    ap.add_argument("--model", default="iPhone 17 Pro Max")
    ap.add_argument("--port", type=int, default=8931)
    ap.add_argument("--root", default=os.path.join(HERE, "../.."))
    ap.add_argument("--out", default=os.path.join(tempfile.gettempdir(), "vibetop-ios"))
    a = ap.parse_args()
    if a.command == "start":
        start(a)
    elif a.command == "stop":
        try:
            Phone(a.port).do("quit", timeout=2)
        except (OSError, TimeoutError):
            pass
    else:
        import checks
        os.makedirs(a.out, exist_ok=True)
        if a.command == "check":
            window(False)
        try:
            bad = getattr(checks, a.command)(Phone(a.port), a.out)
        finally:
            if a.command == "check":
                window(True)
        sys.exit(bad)
