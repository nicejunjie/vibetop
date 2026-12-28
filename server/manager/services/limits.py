"""Messages that wait for a plan's usage limit to reset, rather than for a time.

A schedule entry with `limit` ("claude", "codex", "agy") is due LIMIT_GRACE after that plan's
next reset. Its `at` follows the readings the usage bars show: a five-hour window starts with
the first message after a reset, so the one after next cannot be worked out in advance.

The message goes out whether or not the agent has gone on by itself (Claude Code sometimes does):
a repeated message is harmless, a missing one costs the night.
"""
import contextlib
import os
import re
import time

from ..core.identity import _is_admin, _req_ctx, _user_home
from ..core.logs import log
from . import answers
from .agy_usage import _agy_usage_payload
from .claude_usage import _claude_usage_payload
from .codex_usage import _codex_usage_payload
from .terminals import _inject_terminal, _send_terminal_bytes, _term_socket
from .work_board import _term_proc_state, _work_cmd

LIMIT_PLANS = {"claude": "Claude", "codex": "Codex", "agy": "Antigravity"}
LIMIT_GRACE = 60                   # sent this long after the reset
LIMIT_WINDOW = 5 * 3600            # stands in for the next reset until a reading names it
LIMIT_FULL = 0.995
LIMIT_SLACK = 900                  # each round starts a little later: "until" still includes it
LIMIT_WAIT_SEC = 600               # a terminal that is coming back after a reboot gets this
_LIMIT_MENU = re.compile(r"limit|wait here", re.I)


@contextlib.contextmanager
def _acting_for(user):
    """The usage readers resolve files as the request's user; the sweeper has no request."""
    before = getattr(_req_ctx, "user", None)
    _req_ctx.user = user
    try:
        yield
    finally:
        _req_ctx.user = before


def _terminal_plan(user, n):
    """The plan of the agent CLI running in (user, N), or None."""
    live = _term_proc_state(user, n)
    argv = (live or {}).get("argv")
    if not argv or not _work_cmd(argv)[1]:
        return None
    name = os.path.basename(argv[0][0])
    # Claude's reading is the operator's (claude_usage.py): not shown to, or used for, others.
    if name not in LIMIT_PLANS or (name == "claude" and not _is_admin(user)):
        return None
    return name


def _limit_reading(user, plan):
    with _acting_for(user):
        if plan == "claude":
            return _claude_usage_payload(True)
        if plan == "codex":
            return _codex_usage_payload(_user_home(user), True)
        return _agy_usage_payload(user, True)


def _next_reset(user, plan, now=None):
    """{"reset", "pct", "full"} of the window that holds this plan back: the last to end of
    those used up, else the five-hour one. None while there is no reading of it."""
    now = time.time() if now is None else now
    got = _limit_reading(user, plan) or {}
    ahead = []
    for key in ("session", "weekly"):
        w = got.get(key)
        if isinstance(w, dict) and (w.get("reset") or 0) > now:
            pct = w.get("pct") or 0
            ahead.append((key, {"reset": float(w["reset"]), "pct": pct,
                                "full": pct >= LIMIT_FULL or w.get("status") == "rejected"}))
    full = [w for _, w in ahead if w["full"]]
    if full:
        return max(full, key=lambda w: w["reset"])
    return dict(ahead).get("session")


def _limit_moves(entries, now):
    """What the latest readings change: {entry id: fields} for pending [(user, entry)]."""
    out, seen = {}, {}
    for user, ent in entries:
        at, until = ent.get("at") or 0, ent.get("until")
        # Once the awaited reset has passed the time stands. Another terminal may already have
        # opened the next window, and following that would put this message off for ever.
        if now >= at - LIMIT_GRACE:
            continue
        key = (user, ent["limit"])
        if key not in seen:
            try:
                seen[key] = _next_reset(user, ent["limit"], now)
            except Exception as e:
                log.warning("limit reading of %s for %s: %s", ent["limit"], user, e)
                seen[key] = None
        if not seen[key]:
            continue
        new = seen[key]["reset"] + LIMIT_GRACE
        if until and new > until + LIMIT_SLACK:
            out[ent["id"]] = {"status": "sent" if ent.get("runs") else "missed", "fired": now,
                              "error": "the limit resets after the end time"}
        elif abs(new - at) > 60:           # Codex's own answer wobbles by some seconds
            out[ent["id"]] = {"at": new}
    return out


def _limit_send(user, ent, now):
    """Type a due entry into its agent. (verdict, detail): "sent" | "failed", why |
    "wait" (look again) | "later", new time."""
    plan, n = ent["limit"], ent["term"]
    left = _next_reset(user, plan, now)
    if left and left["full"] and left["reset"] > now + 60:
        return "later", left["reset"] + LIMIT_GRACE        # the weekly limit is used up too
    if _terminal_plan(user, n) != plan:                    # never type it into a bare shell
        if now - (ent.get("at") or now) < LIMIT_WAIT_SEC:
            return "wait", None
        return "failed", LIMIT_PLANS.get(plan, plan) + " is not running there"
    screen = (answers._fresh_view(user, n) or (None, 0, None))[2]
    if screen and screen["kind"] == "menu":
        # Text and Enter would pick one of its choices.
        if not any(_LIMIT_MENU.search(o) for o in screen["options"]):
            return "failed", "it was asking a question"
        # Claude's own "Stop and wait for limit to reset / Wait here, then continue ...".
        _send_terminal_bytes(_term_socket(user, n), b"\x1b")
        time.sleep(1)
    ok, err = _inject_terminal(user, n, ent.get("text") or "")
    return ("sent", None) if ok else ("failed", err)
