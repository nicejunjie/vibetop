"""Claude Code's status line: how fast the model reads the input (prefill) and writes (decode),
now or in the last reply. The numbers come from vibetop-claude-proxy."""
import json
import os
import sys
import time
from pathlib import Path


def _read(path):
    try:
        return json.loads(path.read_bytes())
    except (OSError, ValueError):
        return None


def _rates(prefill, decode):
    parts = ["prefill ≈%s tok/s" % format(prefill, ",.0f")] if prefill else []
    return " · ".join(parts + [decode])


def _waiting(what, before):
    """Nothing to measure yet, or hidden thinking: say so, with the last speed known."""
    return what + " waiting" + (" (before: ≈%s tok/s)" % format(before, ",.0f") if before else "")


def live_rate(session, directory):
    active = []
    for path in directory.glob(session + ".*"):
        if path.suffix in (".tmp", ".prefill", ".last"):
            continue
        try:
            start, first, samples = json.loads(path.read_bytes())
            now = time.monotonic()
            if 0 <= now - samples[-1][0] < 900 and time.time() - path.stat().st_mtime < 900:
                active.append((start, first, samples))
        except (OSError, ValueError, TypeError, IndexError):
            continue
    if not active:
        return None
    start, first, samples = max(active)
    measured, prefill = _read(directory / (session + ".prefill")) or (None, None)
    if not first:
        return "now: " + _waiting("prefill", prefill)
    elapsed = samples[-1][0] - samples[0][0]
    rate = (samples[-1][1] - samples[0][1]) / elapsed if elapsed >= 0.2 else 0
    if rate < 1:
        rate = 0                          # a first scrap of text, not a speed
    if not rate or time.monotonic() - samples[-1][0] > 3:
        last = _read(directory / (session + ".last")) or (None, None)
        decode = _waiting("decode", rate or last[1])
    else:
        decode = "decode ≈%.0f tok/s" % rate
    return "now: " + _rates(prefill if measured == start else None, decode)


def status(session, directory=None):
    directory = directory or Path.home() / ".cache/vibetop-claude"
    if not session or not all(c.isalnum() or c in "_-" for c in session):
        return ""
    live = live_rate(session, directory)
    if live:
        return live
    last = _read(directory / (session + ".last"))
    return "last reply: " + _rates(last[0], "decode %.0f tok/s" % last[1]) if last else ""


def fit(name, text, width):
    """The fullest wording that fits: Claude Code cuts a longer line off with "…"."""
    short = text.replace("prefill", "in").replace("decode", "out").replace(" tok/s ·", " ·")
    short = short.replace("last reply:", "last:")
    bare = short.split(": ", 1)[-1]
    lines = [" · ".join(x for x in (name, t) if x) for t in (text, short)]
    brief = bare.split(" (")[0]
    lines += [short, bare, brief, brief.replace(" tok/s", "").replace("≈", "")]
    return next((line for line in lines if len(line) <= width), lines[-1]) if text else name


if __name__ == "__main__":
    data = json.load(sys.stdin)
    model = data.get("model") or {}
    name = model.get("display_name") or model.get("id") or ""
    try:
        columns = int(os.environ["COLUMNS"])
    except (KeyError, ValueError):
        columns = 1000
    print(fit(name, status(data.get("session_id")), columns - 4))   # 4: Claude Code's own margins
