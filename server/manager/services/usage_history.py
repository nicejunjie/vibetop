"""Plan-usage history and pace."""
import os
import time

import usage_history

from ..core.identity import OPERATOR, _ctx_user
from ..core.logs import log

# ---- plan-usage history -------------------------------------------------------
# The usage strips show the latest reading; usage_history.py keeps the readings
# and works out the pace ("at this rate, full 1h 20m before the reset"). Readings
# are recorded as a side effect of the heartbeat that already produced them --
# nothing here fetches anything.
#
# WHOSE HISTORY: Codex and Antigravity are the requesting user's own accounts.
# Claude usage is the OPERATOR's (the proxy captures one account, admin-gated
# everywhere), so it is filed under OPERATOR whichever admin's heartbeat saw it.
USAGE_HISTORY_DIR = os.environ.get("USAGE_HISTORY_DIR") or "/var/lib/vibetop/usage-history"
_usage_hist = usage_history.History(USAGE_HISTORY_DIR)


def _usage_owner(provider, user=None):
    return OPERATOR if provider == "claude" else (user or _ctx_user())


def _usage_pace(provider, payload, user=None, now=None):
    """Record `payload` and return {"session": pace|None, "weekly": pace|None}
    for it, or None when there is nothing to say (off, stale, no reading)."""
    if not isinstance(payload, dict) or not payload.get("enabled") or not payload.get("updated"):
        return None
    owner = _usage_owner(provider, user)
    now = time.time() if now is None else now
    try:
        _usage_hist.note(owner, provider, payload, now)
        if payload.get("stale"):
            return None
        out = {}
        rows = None
        for key in ("session", "weekly"):
            w = payload.get(key)
            if not isinstance(w, dict) or w.get("pct") is None or not w.get("reset"):
                continue
            if rows is None:
                rows = _usage_hist.rows(owner, provider, now - usage_history.WEEKLY_LEN - 86400)
            got = usage_history.pace(rows, key, w["pct"], w["reset"], now,
                                     usage_history.window_len(payload, key))
            if got:
                out[key] = got
        return out or None
    except Exception as e:          # a chart must never take the heartbeat down
        log.warning("usage history (%s): %s", provider, e)
        return None


def _usage_fold(resp, provider, payload, user=None):
    """Put a strip payload on the heartbeat, with its pace attached."""
    got = _usage_pace(provider, payload, user)
    if got:
        payload = dict(payload, pace=got)
    resp[provider] = payload
