"""Plan-usage readings over time, and the pace they imply.

The Claude / Codex / Antigravity strips each show the LATEST reading of two
windows (5-hour and weekly). A latest reading cannot answer the question that
matters while working: "at this rate, do I run out before it resets?" That
needs the readings from an hour ago, and nothing kept them.

WHAT IS KEPT
    One JSON line per reading that says something new, per user and provider:
        [t, session_pct, session_reset, weekly_pct, weekly_reset]
    A reading is stored when a percentage moved, a window rolled over, or
    HEARTBEAT seconds have passed (so a flat stretch is a line of points, not a
    hole indistinguishable from "the desktop was closed"). At one line per ten
    minutes that is ~2,000 lines a fortnight; the file is rewritten without its
    old lines when it passes MAX_LINES, so it cannot grow without bound.

WHEN IT IS RECORDED
    Readings are produced for the desktop heartbeat, so they are recorded while
    a desktop is open with that strip switched on, and not otherwise. A gap in
    the series is therefore normal and the chart draws it as a gap.

WHERE
    In the manager's own state directory, keyed by username. These are numbers
    about an account's quota that the manager itself fetched; they are not the
    user's files, so nothing is written into a home directory.

THE PACE
    `pace()` turns the current window's readings into a rate. It prefers the
    recent rate (the last hour for the 5-hour window, the last day for the
    weekly one) and falls back to the average since the window opened. It
    refuses to guess from too short a span: fifteen minutes of a 5-hour window,
    twelve hours of a weekly one -- a weekly rate measured over one working
    afternoon and extended across six nights would cry wolf every Monday.
"""
import json
import os
import re
import threading
import time

PROVIDERS = ("claude", "codex", "agy")
KEEP_SEC = 14 * 86400
HEARTBEAT = 600            # a flat reading is still stored this often
MIN_STEP = 0.005           # half a point: the strips round to whole percents
MAX_LINES = 6000           # ~3x a fortnight of heartbeats; rewrite past this

SESSION_LEN = 5 * 3600
WEEKLY_LEN = 7 * 86400
# window -> (how far back "recent" looks, the shortest span worth a rate)
_PACE = {"session": (3600, 900), "weekly": (86400, 12 * 3600)}

_USER_OK = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$")


def _num(v):
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _window(payload, key):
    """(pct, reset) of one window of a strip payload, or (None, None)."""
    w = payload.get(key) if isinstance(payload, dict) else None
    if not isinstance(w, dict):
        return None, None
    pct, reset = _num(w.get("pct")), _num(w.get("reset"))
    if pct is None or not 0 <= pct <= 1.5:
        return None, None
    return round(min(pct, 1.0), 4), (int(reset) if reset and reset > 0 else None)


class History:
    def __init__(self, root):
        self.root = root
        self._lock = threading.Lock()
        self._mem = {}      # (user, provider) -> list of rows, oldest first

    def _path(self, user, provider):
        return os.path.join(self.root, user, provider + ".jsonl")

    def _load(self, user, provider):
        key = (user, provider)
        rows = self._mem.get(key)
        if rows is not None:
            return rows
        rows = []
        try:
            with open(self._path(user, provider)) as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue                 # a torn last line costs one reading
                    if (isinstance(r, list) and len(r) == 5 and _num(r[0]) is not None
                            and all(v is None or _num(v) is not None for v in r[1:])):
                        rows.append(r)
        except OSError:
            pass
        rows.sort(key=lambda r: r[0])
        self._mem[key] = rows
        return rows

    def note(self, user, provider, payload, now=None):
        """Record `payload` if it is a reading that says something new.
        Returns True when a line was written."""
        if provider not in PROVIDERS or not _USER_OK.match(user or ""):
            return False
        if not isinstance(payload, dict) or payload.get("stale"):
            return False
        t = _num(payload.get("updated"))
        now = time.time() if now is None else now
        if t is None or t <= 0 or t > now + 300:
            return False
        sp, sr = _window(payload, "session")
        wp, wr = _window(payload, "weekly")
        if sp is None and wp is None:
            return False
        row = [int(t), sp, sr, wp, wr]
        with self._lock:
            rows = self._load(user, provider)
            if rows:
                last = rows[-1]
                if row[0] <= last[0]:
                    return False
                moved = any(
                    (a is None) != (b is None) or (a is not None and abs(a - b) >= MIN_STEP)
                    for a, b in ((sp, last[1]), (wp, last[3])))
                rolled = any(
                    a is not None and b is not None and abs(a - b) > 120
                    for a, b in ((sr, last[2]), (wr, last[4])))
                # A window that has not started yet (0%) reports "reset = now +
                # its length", which moves on every reading. That is not a roll.
                if rolled and not moved and (sp or 0) == 0 and (wp or 0) == 0:
                    rolled = False
                if not moved and not rolled and row[0] - last[0] < HEARTBEAT:
                    return False
            rows.append(row)
            try:
                path = self._path(user, provider)
                os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
                if len(rows) > MAX_LINES:
                    keep = [r for r in rows if r[0] >= now - KEEP_SEC][-MAX_LINES // 2:]
                    tmp = path + ".tmp"
                    with open(tmp, "w") as f:
                        for r in keep:
                            f.write(json.dumps(r, separators=(",", ":")) + "\n")
                    os.chmod(tmp, 0o600)
                    os.replace(tmp, path)
                    rows[:] = keep
                else:
                    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
                    with os.fdopen(fd, "a") as f:
                        f.write(json.dumps(row, separators=(",", ":")) + "\n")
            except OSError:
                pass                              # the chart loses a point; the strip is unaffected
            return True

    def rows(self, user, provider, since=0):
        if provider not in PROVIDERS or not _USER_OK.match(user or ""):
            return []
        with self._lock:
            return [list(r) for r in self._load(user, provider) if r[0] >= since]


def window_len(payload, key):
    """A window's length in seconds: what the provider said, else the usual."""
    w = payload.get(key) if isinstance(payload, dict) else None
    m = _num(w.get("minutes")) if isinstance(w, dict) else None
    if m and 30 <= m <= 60 * 24 * 31:
        return int(m * 60)
    return SESSION_LEN if key == "session" else WEEKLY_LEN


def pace(rows, key, pct, reset, now, length=None):
    """The rate a window is being used at, and where that leads.

    Returns None when there is no honest answer (no reset time, the window is
    over, or too little of it has been seen). Otherwise:
        perHour  fraction of the limit used per hour (0 when idle)
        end      projected fraction at the reset, capped at 1
        full     epoch the limit is reached, only when that is BEFORE the reset
        basis    'recent' or 'average'
    """
    pct, reset = _num(pct), _num(reset)
    if pct is None or not reset or reset <= now:
        return None
    length = length or (SESSION_LEN if key == "session" else WEEKLY_LEN)
    horizon, min_span = _PACE["session" if length <= 12 * 3600 else "weekly"]
    pi, ri = (1, 2) if key == "session" else (3, 4)
    tol = max(300, length * 0.02)
    start = reset - length
    # This window's own readings: same reset, taken after it opened.
    mine = [(r[0], r[pi]) for r in rows
            if r[pi] is not None and r[ri] is not None and abs(r[ri] - reset) <= tol
            and start - tol <= r[0] <= now]
    if pct >= 1:
        return {"perHour": 0.0, "end": 1.0, "full": None, "basis": "limit"}
    rate, basis = None, None
    # A minute of slack: a reading taken "an hour ago" must not fall just outside.
    recent = [p for p in mine if p[0] >= now - horizon - 60]
    if recent and now - recent[0][0] >= min_span:
        rate, basis = (pct - recent[0][1]) / (now - recent[0][0]), "recent"
    elif now - start >= min_span:
        rate, basis = pct / (now - start), "average"
    if rate is None:
        return None
    rate = max(0.0, rate)
    end = min(1.0, pct + rate * (reset - now))
    full = None
    if rate > 0:
        at = now + (1 - pct) / rate
        if at < reset:
            full = int(at)
    return {"perHour": round(rate * 3600, 5), "end": round(end, 4), "full": full, "basis": basis}
