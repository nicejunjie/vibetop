"""Scheduled terminal messages."""
import json
import os
import threading
import time

from browser_proxy_deploy import sync_directory

from ..core.files import _atomic_write
from ..core.logs import log
from .terminals import _TerminalRestorePending, _inject_terminal

# ---- Scheduled terminal messages --------------------------------------------
# "Type this into terminal N at 07:00" — the answer to a Claude Code session that
# stopped at its 5h token limit overnight. A background sweeper injects the text
# into the session's PTY, so it fires whether or not any browser tab is open (a
# client-side setTimeout dies with the tab, the device sleeping, or a deploy
# reload — i.e. exactly the unattended case this exists for).
#
# The injection channel already existed and needed nothing new: vibetop-session's
# Unix socket is a raw bidirectional byte stream, and every byte a client sends is
# written straight into the PTY master — indistinguishable from typing.
SCHEDULES_FILE = os.environ.get("SCHEDULES_FILE") or "/var/lib/vibetop/schedules.json"
SCHED_MAX_PER_USER = 20             # pending cap per user
SCHED_MAX_HORIZON = 30 * 86400      # no scheduling further out than a month
SCHED_PAST_TOLERANCE = 90           # "send now" grace; older loop starts skip elapsed slots
SCHED_LATE_GRACE = 2 * 3600         # fire up to 2h late (manager restart), else "missed"
SCHED_TICK = 15                     # sweeper period -> ±15s accuracy
SCHED_TEXT_MAX = 2000
SCHED_KEEP_DONE = 24 * 3600         # keep fired/failed entries this long (UI history)
SCHED_MIN_INTERVAL = 60             # a loop repeats at most once a minute
SCHED_MAX_RUNS = 500                # cap on the firings ONE loop may schedule
_schedules_lock = threading.Lock()
# Entry ids a pass has taken and not yet recorded, guarded by _schedules_lock.
# "Send now" runs a pass of its own next to the 15s sweeper; without a claim both
# saw the same pending entry and typed it twice.
_sched_claimed = set()
_sched_unsaved = set()      # sent, but the registry could not be written


def _var_lib_dir():
    """Ensure /var/lib/vibetop exists as 0700 root:root and return it.

    The directory holds registries the manager ACTS ON as root (schedules, port
    slots, policies). os.makedirs leaves it 0755, which would let a tenant who
    owns a file inside it rewrite that file — and schedules.json names both the
    user and the text to inject, so a writable copy is code execution as another
    user. Locking the directory closes that for every registry inside it at once.
    Nothing but the (root) manager reads this path."""
    d = os.path.dirname(SCHEDULES_FILE)
    existed = os.path.isdir(d)
    os.makedirs(d, mode=0o700, exist_ok=True)
    try:
        if os.geteuid() == 0:
            os.chown(d, 0, 0)
        os.chmod(d, 0o700)
    except OSError:
        pass
    if not existed:
        sync_directory(os.path.dirname(d) or ".")
    return d


def _read_schedules():
    """Load the schedule registry ({user: [entry, ...]}), tolerating a missing or
    corrupt file. Malformed users/entries are dropped rather than raising — a bad
    file must not wedge the sweeper thread forever."""
    try:
        with open(SCHEDULES_FILE) as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        return {}
    return {u: [e for e in lst if isinstance(e, dict) and "id" in e]
            for u, lst in data.items()
            if isinstance(u, str) and isinstance(lst, list)}


def _write_schedules(reg):
    """Persist the registry as root-owned 0600. NOT _atomic_write's default chown:
    see _var_lib_dir — the sweeper trusts this file's `user` key to pick whose PTY
    to write to, so it must not be tenant-writable."""
    _var_lib_dir()
    _atomic_write(SCHEDULES_FILE, json.dumps(reg), owner="root", durable=True)
    try:
        os.chmod(SCHEDULES_FILE, 0o600)
    except OSError:
        pass


def _prune_schedules(reg, now=None):
    """Drop finished entries older than SCHED_KEEP_DONE and cap each user's list.
    Mutates and returns the registry."""
    now = time.time() if now is None else now
    for user in list(reg.keys()):
        kept = [e for e in reg[user]
                if e.get("status") == "pending"
                or (now - (e.get("fired") or e.get("at") or 0)) < SCHED_KEEP_DONE]
        # Newest-first, then cap: pending entries are already capped at creation,
        # so this only ever trims history.
        kept.sort(key=lambda e: e.get("at") or 0, reverse=True)
        if len(kept) > SCHED_MAX_PER_USER * 2:
            pend = [e for e in kept if e.get("status") == "pending"]
            done = [e for e in kept if e.get("status") != "pending"]
            kept = pend + done[:SCHED_MAX_PER_USER]
        if kept:
            reg[user] = kept
        else:
            del reg[user]
    return reg


def _prune_expired_schedules(now=None):
    """Expire history on its own, without waiting for the next entry to fire.

    `_prune_schedules` only ran from the two paths that already rewrite the
    registry — a sweeper pass that fired something, and creating a new entry — so
    with nothing else queued the last batch's history sat in the panel forever and
    the SCHED_KEEP_DONE window never actually elapsed for anyone. The sweeper now
    calls this every tick instead. Cheap: it reads the small JSON it already reads
    and rewrites the file ONLY when the prune really dropped something."""
    now = time.time() if now is None else now
    with _schedules_lock:
        reg = _read_schedules()
        before = sum(len(v) for v in reg.values())
        _prune_schedules(reg, now)
        if sum(len(v) for v in reg.values()) == before:
            return False
        try:
            _write_schedules(reg)
        except OSError as e:
            log.warning("schedule prune write failed: %s", e)
            return False
    return True


def _user_schedules(user):
    """This user's entries, newest-first. Read-only convenience."""
    lst = list(_read_schedules().get(user, []))
    lst.sort(key=lambda e: e.get("at") or 0, reverse=True)
    return lst


def _user_has_pending_schedule(user):
    return any(e.get("status") == "pending" for e in _read_schedules().get(user, []))


def _valid_schedule_text(text):
    """Single line, non-empty, bounded. Any C0 control is rejected: we append the
    Enter ourselves, and allowing \\r/\\n would let one entry chain commands past
    what the user reviewed in the form."""
    if not isinstance(text, str):
        return None
    t = text.strip()
    if not t or len(t) > SCHED_TEXT_MAX:
        return None
    if any(ord(c) < 0x20 or ord(c) == 0x7f for c in t):
        return None
    return t


def _sched_every(ent):
    """The entry's repeat interval in seconds, or None for a one-shot.

    Sanitising here rather than trusting the stored value is load-bearing: the
    sweeper re-arms a recurring entry to `at + every`, so an `every` of 0 (or a
    corrupt tiny value) would make the entry due again on the very next tick
    forever — a message typed into someone's PTY every 15s. Anything below the
    creation-time floor is treated as "not a loop" and fires once."""
    try:
        every = int(ent.get("every") or 0)
    except (TypeError, ValueError):
        return None
    return every if every >= SCHED_MIN_INTERVAL else None


def _sched_next_slot(at, every, now):
    """The first slot strictly after `now` on the `at + k*every` grid.

    Stepping the GRID rather than adding `every` to the wall clock keeps a loop
    on the minute it was scheduled for (a 5h loop from 19:00 stays at 00:00,
    05:00, ... even though each pass runs a few seconds late), and it collapses a
    backlog: after a two-day suspend the entry lands on the next FUTURE slot in
    one step instead of firing once per missed slot."""
    if every <= 0:
        return None
    if at > now:
        return at
    return at + (int((now - at) // every) + 1) * every


def _due_schedules(reg, now=None):
    """Pure: [(user, entry)] for every pending entry whose time has come."""
    now = time.time() if now is None else now
    due = []
    for user, lst in reg.items():
        for ent in lst:
            if ent.get("status") == "pending" and (ent.get("at") or 0) <= now:
                due.append((user, ent))
    return due


def _run_due_schedules(now=None):
    """One sweeper pass: fire everything due, record the outcome. Returns the list
    of entries acted on (for tests/logging).

    A recurring entry (`every` set) is RE-ARMED rather than finished: its `at`
    moves to the next slot and it stays `pending`, so one registry row carries the
    whole loop and the pending cap / idle-reaper reprieve keep counting it once.

    The injection happens OUTSIDE the registry lock (a wedged session daemon would
    otherwise block every /api/terminals/schedules request behind it), then the
    statuses are applied in one locked read-modify-write keyed by entry id."""
    now = time.time() if now is None else now
    with _schedules_lock:
        due = [(u, e) for u, e in _due_schedules(_read_schedules(), now)
               if e.get("id") not in _sched_claimed]
        claimed = {e.get("id") for _u, e in due}
        _sched_claimed.update(claimed)
    if not due:
        # Nothing to fire is the COMMON case, and it is exactly when history would
        # otherwise never expire — so age it out here rather than only on a firing
        # pass. Writes only when something actually aged out.
        _prune_expired_schedules(now)
        return []
    results = {}
    try:
        return _fire_schedules(due, results, now)
    finally:
        with _schedules_lock:
            _sched_claimed.difference_update(claimed - _sched_unsaved)


def _follow_limits(now=None):
    """Move the entries that wait for a usage limit to where its reset now is (limits.py)."""
    from . import limits                 # it types through answers.py, which imports this file
    now = time.time() if now is None else now
    waiting = [(u, e) for u, lst in _read_schedules().items() for e in lst
               if e.get("limit") and e.get("status") == "pending"]
    moves = limits._limit_moves(waiting, now) if waiting else {}
    if not moves:
        return 0
    with _schedules_lock:
        reg = _read_schedules()
        for lst in reg.values():
            for e in lst:
                if e.get("status") == "pending" and e.get("id") in moves:
                    e.update(moves[e["id"]])
        try:
            _write_schedules(reg)
        except OSError as e:
            log.warning("schedule write failed: %s", e)
            return 0
    return len(moves)


def _fire_limit(user, ent, now):
    """One due entry that waits for a usage limit: what to record, or None to look again."""
    from . import limits
    eid, until = ent.get("id"), ent.get("until")
    if until and now > until + limits.LIMIT_SLACK:
        return {"status": "sent" if ent.get("runs") else "missed", "fired": now,
                "error": "the limit resets after the end time"}
    if not until and now - (ent.get("at") or 0) > SCHED_LATE_GRACE:
        return {"status": "missed", "fired": now, "error": "missed: the host was down"}
    try:
        verdict, why = limits._limit_send(user, ent, now)
    except _TerminalRestorePending:
        return None
    except Exception as e:                          # never let one bad entry kill the pass
        verdict, why = "failed", str(e)
    if verdict == "wait":
        return None
    log.info("schedule %s after the %s limit: %s term %s -> %s%s", eid, ent["limit"], user,
             ent.get("term"), verdict, ": %s" % why if why else "")
    if verdict == "later":
        return {"status": "pending", "at": why}
    upd = {"error": why, "fired": now, "status": verdict}
    if until:
        if verdict == "sent":
            upd["runs"] = 1
        if now + 60 < until:
            # When the next window ends is not known before it has begun: _follow_limits will say.
            upd["status"], upd["at"] = "pending", now + limits.LIMIT_WINDOW + limits.LIMIT_GRACE
        elif ent.get("runs"):
            upd["status"] = "sent"
    return upd


def _fire_schedules(due, results, now):
    """Inject each due entry, then record the outcomes. See _run_due_schedules."""
    for user, ent in due:
        if ent.get("limit"):
            upd = _fire_limit(user, ent, now)
            if upd:
                results[ent.get("id")] = upd
            continue
        eid, n, text = ent.get("id"), ent.get("term"), ent.get("text") or ""
        at, every = ent.get("at") or 0, _sched_every(ent)
        # Too late to be what the user meant: the host was down or asleep. A
        # one-shot gives up; a LOOP just skips the slot and re-arms, so waking a
        # laptop after two days does not machine-gun the terminal with a backlog.
        late = (now - at) > SCHED_LATE_GRACE
        if late:
            ok, err = False, f"missed by more than {SCHED_LATE_GRACE // 3600}h"
            log.warning("schedule %s (%s term %s) missed", eid, user, n)
        else:
            try:
                ok, err = _inject_terminal(user, n, text)
            except _TerminalRestorePending as e:
                # Preserve the slot. Try again while it is inside the same
                # catch-up window as any other late delivery.
                log.info("schedule %s waiting for restore: %s", eid, e)
                continue
            except Exception as e:                  # never let one bad entry kill the pass
                ok, err = False, str(e)
            log.info("schedule %s fired: %s term %s -> %s", eid, user, n,
                     "sent" if ok else "failed: %s" % err)
        upd = {"error": None if ok else err}
        if not late:
            upd["fired"] = now          # a real attempt; a skipped slot keeps the old one
        if every is None:
            upd["status"] = "missed" if late else ("sent" if ok else "failed")
        else:
            nxt = _sched_next_slot(at, every, now)
            until = ent.get("until")
            if not late:
                upd["runs"] = 1                     # a DELTA, applied under the lock
            if nxt is not None and (until is None or nxt <= until):
                # Still inside the window: stay pending, armed for the next slot.
                # A failed injection does NOT end the loop — the terminal may
                # simply be stopped right now and back before the next slot.
                upd["status"], upd["at"] = "pending", nxt
                if late:
                    log.info("schedule %s (%s term %s) skipped a late slot -> %s",
                             eid, user, n, nxt)
            else:
                # Last slot done: the loop's own outcome is its last run's.
                ran = (ent.get("runs") or 0) + (0 if late else 1)
                upd["status"] = ("sent" if ok else "failed") if ran else "missed"
        # `fired` is what _prune_schedules ages history from, so every entry that
        # reaches a terminal status needs one — including a `missed` we never
        # attempted, or it is swept out of the panel before anyone reads it.
        if upd["status"] != "pending":
            upd["fired"] = now
        results[eid] = upd
    if not results:
        _prune_expired_schedules(now)
        return []
    fired = []
    with _schedules_lock:
        reg = _read_schedules()
        for user, lst in reg.items():
            for ent in lst:
                upd = results.get(ent.get("id"))
                if not upd or ent.get("status") != "pending":
                    continue
                if "runs" in upd:
                    ent["runs"] = (ent.get("runs") or 0) + upd["runs"]
                for k in ("at", "fired", "error", "status"):
                    if k in upd:
                        ent[k] = upd[k]
                fired.append(ent)
        _prune_schedules(reg, now)
        try:
            _write_schedules(reg)
        except OSError as e:
            # The file still says "pending" for messages already typed. Keep them
            # claimed, or a full disk would type them again every 15 seconds.
            _sched_unsaved.update(results)
            log.warning("schedule write failed: %s", e)
    return fired


def _stop_terminal_schedules(user, n=None):
    """End the pending messages of terminal N (or all of them) when it is closed.
    Numbers are reused, so a message left behind would be typed into whatever the
    next terminal N is running. Kept in the panel as history, not deleted: the
    user should see that it was not sent."""
    with _schedules_lock:
        reg = _read_schedules()
        hit = [e for e in reg.get(user, []) if e.get("status") == "pending"
               and (n is None or e.get("term") == n)]
        if not hit:
            return 0
        for e in hit:
            ran = (e.get("runs") or 0) > 0
            e["status"] = "stopped" if ran else "failed"
            e["error"] = None if ran else "not sent: its terminal was closed"
            e["fired"] = time.time()
        try:
            _write_schedules(reg)
        except OSError as e:
            log.warning("schedule write failed: %s", e)
            return 0
    log.info("%d scheduled message(s) of %s ended with terminal %s", len(hit), user,
             "(all)" if n is None else n)
    return len(hit)


def _schedule_loop():
    """Background thread: fire due scheduled messages. Cheap while idle — one
    small JSON read per tick, and nothing else until something is due."""
    while True:
        time.sleep(SCHED_TICK)
        try:
            _follow_limits()
            _run_due_schedules()
        except Exception as e:
            log.warning("schedule loop error: %s", e)
