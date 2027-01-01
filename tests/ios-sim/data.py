"""Made-up answers for the API, enough for every page to show something.

live.json, copied by ios.py from this host's read-only endpoints, fills in the big status
pages (Monitor, Update, Config); it goes to the Mac only and is never in the repo."""
import json
import os
import time

NOW = time.time()
HOME = "/home/tester"


def usage(session, weekly):
    return {"enabled": True, "session": {"pct": session, "reset": NOW + 8000, "minutes": 300},
            "weekly": {"pct": weekly, "reset": NOW + 180000, "minutes": 10080}, "plan": "x",
            "updated": NOW, "ageSec": 10, "stale": False, "source": "api"}


def work(n, name, state, last):
    lines = ["step %d of the work in %s, a line long enough to be cut on a phone screen" % (i, name) for i in range(12)]
    return {"n": n, "name": name, "cwd": "~/" + name, "cmd": "claude", "agent": True, "quiet": n * 90,
            "since": NOW - n * 3000, "state": state, "screen": {"lines": lines + [last]}}


FILES = {
    HOME: ["Documents/", "Downloads/", "Pictures/", "projects/", "Uploads/", "a-very-long-file-name-that-does-not-fit-on-any-phone-screen-2026-12-26.tar.gz",
           "results.csv", "notes.txt", "report.pdf", "photo.jpg", "photo with spaces.png", "script.py", "song.mp3", "clip.mp4", "\u4f1a\u8bae\u8bb0\u5f55.docx"],
    HOME + "/projects": ["app-%02d/" % i for i in range(30)] + ["log-%03d.txt" % i for i in range(120)],
}
FIXED = {
    "/api/me": {"user": "tester", "home": HOME, "name": "Test", "can_sudo": True},
    "/api/desktop": {
        "ok": True, "open": [], "active": None, "running": ["terminal"], "reset_epoch": 1, "close_targets": [],
        "sys_stats": True, "usage_show": True, "claude_usage": True, "codex_usage": True, "agy_usage": True,
        "claude": usage(.42, .3), "codex": usage(.2, .6), "agy": usage(.1, .9), "terminals_running": 5, "warnings": [],
        "system": {"cpu_percent": 18, "cpu_temp": 86, "memory_used_gb": 100, "memory_total_gb": 121, "gpus": [
            {"id": "gpu%d" % i, "name": "GPU", "integrated": False, "percent": 100, "temp": 65 - i, "vram_used_gb": 24, "vram_total_gb": 24} for i in (1, 2)]}},
    "/api/terminals/names": {"ok": True, "order": [1, 2, 3, 4, 5], "names": {
        "1": "claude", "2": "a-very-long-descriptive-terminal-name", "3": "\u6784\u5efa\u670d\u52a1\u5668", "4": "deploy"}},
    "/api/terminals/status": {"running": [1, 2, 3, 4, 5], "unprotected": [], "order": [1, 2, 3, 4, 5], "schedules": [
        {"id": "s1", "term": 1, "text": "continue with the next step please and run all the tests", "at": NOW + 3600, "status": "pending", "created": NOW},
        {"id": "s2", "term": 1, "text": "/compact", "at": NOW + 7200, "status": "pending", "created": NOW, "loop": {"every": 3600, "until": NOW + 90000}}]},
    "/api/terminals/limit": {"limit": {"plan": "claude", "name": "Claude", "pct": .97, "reset": NOW + 5400, "at": NOW + 5460}},
    "/api/work": {"now": NOW, "quietSec": 60, "items": [
        work(1, "claude", "waiting", "Do you want to proceed? (y/n)"), work(2, "a-very-long-descriptive-terminal-name", "working", "Thinking..."),
        work(3, "\u6784\u5efa\u670d\u52a1\u5668", "done", "All 1204 tests passed"), work(4, "deploy", "idle", "$ ")]},
    "/api/notes": {"tabs": [{"id": "1", "name": "Notes"}, {"id": "2", "name": "Shopping list for the weekend"}], "active": "1", "rev": 3},
    "/api/fs/home": {"ok": True, "home": HOME},
    "/api/fs/usage": {"ok": True, "total": 4e12, "free": 2.9e12, "used": 1.1e12},
    "/api/fs/trashList": {"ok": True, "entries": []},
    "/api/files/tabs": {"ok": True, "tabs": None},
    "/api/upload/list": {"dir": HOME + "/Uploads", "rel_to_home": "Uploads", "files": [
        {"name": "IMG_%04d.jpeg" % i, "size": 2400000 + i, "mtime": NOW - i * 4000} for i in range(6)]},
    "/api/x/windows": {"windows": []},
    "/api/config/startmenu": {"layout": "grid"},
}
TEXT = "\n".join("Line %d. Some text a person might write in a note, long enough to wrap." % i for i in range(1, 60))
_live = os.path.join(os.path.dirname(os.path.abspath(__file__)), "live.json")
LIVE = json.load(open(_live)) if os.path.exists(_live) else {}


def entry(name):
    folder = name.endswith("/")
    n = sum(map(ord, name))
    return {"name": name.rstrip("/"), "isDir": folder, "size": 4096 if folder else n * 7919, "mtime": NOW - n * 5000, "mode": 0o755 if folder else 0o644}


def table():
    """100,000 rows; row 7, 1007, ... hold a word to search for."""
    return "name,score,\u57ce\u5e02,note\n" + "".join(
        '%s %d,%d,%s,"a note, long enough not to fit into the column of a phone, number %d"\n'
        % ("needle" if i % 1000 == 7 else "item", i, i * 7919 % 100003, "\u5317\u4eac" if i % 2 else "\u4e0a\u6d77", i) for i in range(100000))


def answer(path, q):
    if path == "/api/terminals/schedules":
        return {"ok": True, "id": "s3", "schedule": {"at": NOW + 5460}, "schedules": FIXED["/api/terminals/status"]["schedules"]}
    if path == "/api/fs/download":
        return table()
    if path == "/api/fs/list":
        names = FILES.get(q.get("path", "").rstrip("/"), ["inside-%d.txt" % i for i in range(5)])
        return {"ok": True, "path": q.get("path"), "entries": [entry(n) for n in names]}
    if path == "/api/fs/stat":
        name = os.path.basename(q.get("path", ""))
        return {"ok": True, "stat": dict(entry(name + ("" if "." in name else "/")), path=q.get("path"))}
    if path == "/api/fs/read":
        return {"ok": True, "size": len(TEXT), "truncated": False, "binary": False, "lossy": False, "text": TEXT}
    if path == "/api/notes" and "id" in q:
        return {"id": q["id"], "content": TEXT, "rev": "r1"}
    return FIXED.get(path) or LIVE.get(path) or {"ok": True}
