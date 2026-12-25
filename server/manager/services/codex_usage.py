"""Codex plan-usage strip."""
import glob
import json
import os
import threading
import time
from datetime import datetime

from ..core.files import _office_home
from ..core.identity import _ctx_user
from ..core.user_files import _as_user, _open_user, _read_user_text

# ---- Codex plan-usage strip (opt-in display) -------------------------------
# Codex already records account rate-limit snapshots in token_count events in
# ~/.codex/sessions. Enabling this only controls whether Vibetop displays them.
CODEX_USAGE_STALE_SEC = 15 * 60
_codex_rate_cache = {}
_codex_rate_cache_lock = threading.Lock()
# Rollouts may contain multi-megabyte tool/image events. Rate-limit records are
# small; never let one unrelated JSONL line become an unbounded Python object.
_CODEX_RATE_LINE_MAX = 1 << 20

# THE ACCOUNT, NOT THE LOGS. The rollout scan below only ever sees requests made
# from THIS machine, so it cannot see time passing (a window that rolled while
# Codex sat idle) or usage from any other device (the phone app, a laptop). Both
# happened at once on 2026-09-08..10: the last local record said "weekly 100%,
# resets Sep 8", the reset passed, no local turn followed, and the strip showed
# two 0% bars with no reset and "8121m ago" while Codex's own /status said
# "weekly 5%, resets Sep 15". Codex's /status reads the same endpoint Codex
# itself polls, with the ChatGPT token Codex keeps in ~/.codex/auth.json, so
# the strip does too. The scan stays as the fallback for an API-key login, an
# expired token, or no network.
#
# The call runs in a BACKGROUND thread, single-flight per user, no more than
# once per CODEX_USAGE_API_TTL: the desktop heartbeat that carries this payload
# fires every 5s and must never wait on chatgpt.com. The first heartbeat after
# a restart gets the log reading; the next gets the account's.
CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
CODEX_USAGE_API_TTL = 60
_codex_api_cache = {}          # home -> {"at", "tried", "epoch", "payload", "err", "inflight"}
_codex_api_lock = threading.Lock()


def _codex_auth(home, user=None):
    """(access_token, account_id) from ~/.codex/auth.json, or None when Codex is
    logged in with an API key (no ChatGPT token) or not at all. Read only; the
    token is never refreshed or written back -- Codex owns that file."""
    try:
        auth = json.loads(_read_user_text(os.path.join(home, ".codex", "auth.json"), user))
        tokens = auth.get("tokens") or {}
        tok, acct = tokens.get("access_token"), tokens.get("account_id")
        if tok and acct:
            return tok, acct
    except (OSError, ValueError, AttributeError):
        pass
    return None


def _codex_usage_fetch(home, user=None):
    """One GET to Codex's usage endpoint as this user. Returns the decoded JSON,
    None when there is no ChatGPT token to send, or raises on any failure."""
    auth = _codex_auth(home, user)
    if not auth:
        return None
    import urllib.request
    req = urllib.request.Request(CODEX_USAGE_URL, headers={
        "Authorization": "Bearer " + auth[0],
        "ChatGPT-Account-Id": auth[1],
        "Accept": "application/json",
        "User-Agent": "vibetop-codex-usage"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def _codex_usage_from_api(raw):
    """Shape the endpoint's answer into the strip's payload (same keys the log
    scan produces, so the client cannot tell them apart)."""
    if not isinstance(raw, dict):
        return None
    limit = raw.get("rate_limit")
    if not isinstance(limit, dict):
        return None

    def window(w):
        if not isinstance(w, dict) or w.get("used_percent") is None:
            return None
        try:
            pct = float(w["used_percent"])
        except (TypeError, ValueError):
            return None
        secs = w.get("limit_window_seconds")
        return {"pct": max(0.0, min(1.0, pct / 100.0)),
                "reset": w.get("reset_at"),
                "minutes": int(secs // 60) if secs else None}
    out = {"session": None, "weekly": None,
           "plan": raw.get("plan_type"),
           "limited": bool(limit.get("limit_reached"))}
    # A weekly-only account puts its seven-day window in primary_window.
    # The duration, not the slot, identifies which metric it represents.
    for slot, fallback in (("primary_window", "session"),
                           ("secondary_window", "weekly")):
        value = window(limit.get(slot))
        if value is not None:
            minutes = value["minutes"]
            key = fallback if minutes is None else ("weekly" if minutes >= 10080 else "session")
            out[key] = value
    return out


def _codex_usage_refresh(home, user=None):
    """Synchronous fetch + cache update for one user. Keeps the last good answer
    across failures (the payload reports its age; past CODEX_USAGE_STALE_SEC the
    caller drops to the logs) and remembers the error for the note."""
    try:
        raw = _codex_usage_fetch(home, user)
        if raw is None:
            shaped, err = None, "no ChatGPT login"
        else:
            shaped = _codex_usage_from_api(raw)
            err = None if shaped is not None else "unexpected reply"
    except Exception as e:                       # network, 401, JSON -- all "not now"
        shaped, err = None, str(e)[:120]
    now = time.monotonic()
    with _codex_api_lock:
        ent = _codex_api_cache.setdefault(home, {})
        ent["tried"], ent["inflight"], ent["err"] = now, False, err
        if shaped is not None:
            ent["at"], ent["epoch"], ent["payload"] = now, int(time.time()), shaped
    return shaped


def _codex_usage_api(home):
    """The cached account reading for `home`, refreshing in the background when
    it is older than CODEX_USAGE_API_TTL. Returns (payload, epoch, err) where
    payload is None until the first fetch has landed, or after the last good one
    has aged past CODEX_USAGE_STALE_SEC."""
    now = time.monotonic()
    with _codex_api_lock:
        ent = _codex_api_cache.setdefault(home, {})
        due = now - ent.get("tried", -1e9) >= CODEX_USAGE_API_TTL
        if due and not ent.get("inflight"):
            ent["inflight"] = True
            ent["tried"] = now
            threading.Thread(target=_codex_usage_refresh, args=(home, _ctx_user()),
                             name="codex-usage", daemon=True).start()
        payload, epoch, err = ent.get("payload"), ent.get("epoch"), ent.get("err")
        if payload is not None and now - ent["at"] > CODEX_USAGE_STALE_SEC:
            payload = None
    return payload, epoch, err


# Codex writes SEVERAL families of rate-limit record into the same rollout, and
# only one of them is the 5-hour/weekly pair this strip shows. Measured over
# 1225 real `token_count` events in ~/.codex/sessions:
#
#   limit_id=codex                 1220  primary 300 min + secondary 10080 min
#   limit_id=premium                  3  BOTH null - a credits limit
#                                        (`has_credits: false, balance: "0"`)
#   limit_id=base_model_inference     2  primary 10080 min, secondary null
#                                        (`limit_name: "gpt-reserve"`)
#
# Reading whichever record happened to be newest is what made the null handling
# dangerous: a `premium` record has both windows null for reasons that have
# nothing to do with usage, and `base_model_inference` puts a WEEKLY window in
# the PRIMARY slot, which the strip would have drawn as the 5-hour figure. In
# the real trace the premium record lands two seconds after the last codex one,
# so it wins on timestamp exactly when the numbers matter most.
#
# `limit_id` is the test. Older Codex builds may not carry it, so a record with
# no id is accepted only if its windows are the right SHAPE.
_CODEX_SESSION_MIN, _CODEX_WEEKLY_MIN = 300, 10080


def _is_codex_limit(limits):
    lid = limits.get("limit_id")
    if lid is not None:
        return lid == "codex"
    def mins(key):
        src = limits.get(key)
        return src.get("window_minutes") if isinstance(src, dict) else None
    return (mins("primary") in (None, _CODEX_SESSION_MIN)
            and mins("secondary") in (None, _CODEX_WEEKLY_MIN)
            and (mins("primary") is not None or mins("secondary") is not None))


# One window's best-known reading, as (resets_at, window_minutes, used_percent).
#
# WHY "BEST" AND NOT "NEWEST". Several Codex sessions write rollout files at the
# same time, and their snapshots of the same window disagree: a request that
# started earlier can land later carrying a staler number. Measured live on
# 2026-09-04 the strip read 96% -> 94% -> 99% -> 100% -> 99% within three
# minutes, flipping between two sessions, because the payload took whichever
# record happened to be newest by timestamp.
#
# Within ONE generation of a window -- the same `resets_at` -- used_percent is
# monotonically non-decreasing, so a lower reading is stale BY DEFINITION and
# the maximum is the truth. A later `resets_at` is a new generation and always
# wins outright, however low its number: that is the window having rolled.
def _codex_better(cur, src):
    if not isinstance(src, dict) or src.get("used_percent") is None:
        return cur                              # no reading here; keep what we have
    reset, mins = src.get("resets_at"), src.get("window_minutes")
    try:
        pct = float(src["used_percent"])
    except (TypeError, ValueError):
        return cur
    cand = (reset, mins, pct)
    if cur is None:
        return cand
    if reset is None or cur[0] is None:
        return cand if cur[0] is None else cur   # prefer a reading that has a reset
    # `resets_at` WOBBLES by a few seconds between calls — observed 1788583390 vs
    # 1788583393 for the same window, seconds apart. An exact comparison reads
    # that as a new generation and lets a stale-but-later record win outright,
    # which is the oscillation this function exists to stop. A real roll moves the
    # reset by most of a window, so anything inside half a span is the same one.
    span = (mins or cur[1] or 0) * 60
    if abs(reset - cur[0]) >= max(span // 2, 60):
        return cand if reset > cur[0] else cur   # a genuinely new generation
    newer = max(reset, cur[0])                   # keep the latest reset we've seen
    return (newer, mins or cur[1], max(pct, cur[2]))


def _last_codex_rate_limit(path):
    """Scan one rollout file: the newest rate-limit event (for plan/age) plus the
    best reading per window, as `_codex_better` defines best.

    A capped tail read lost the useful 100%-and-reset snapshot when error or
    tool records appended enough text after the final successful response.
    Cache by byte offset instead: new calls inspect only appended records, but
    keep returning the last valid limit while Codex is blocked. On a manager
    restart the first call streams the complete rollout once. Reading the whole
    file into `raw` and then `raw.splitlines()` retained roughly 1 GB in the
    manager after a single 980 MB rollout was scanned.

    A window whose value is null contributes NOTHING and is simply passed over —
    it is an event that carried no reading, not a signal about quota. Only
    `limit_id: codex` records are considered at all (`_is_codex_limit`).
    """
    with _codex_rate_cache_lock:
        try:
            with _open_user(path) as f:
                size = os.fstat(f.fileno()).st_size
                cached = _codex_rate_cache.get(path)
                if cached and cached[0] == size:
                    return cached[1]
                start = cached[0] if cached and cached[0] < size else 0
                state = dict(cached[1]) if cached and start else {
                    "newest": None, "primary": None, "secondary": None}
                f.seek(start)
                complete = start
                while f.tell() < size:
                    line_start = f.tell()
                    line = f.readline(min(_CODEX_RATE_LINE_MAX + 1, size - line_start))
                    if not line:
                        break
                    if len(line) > _CODEX_RATE_LINE_MAX and not line.endswith(b"\n"):
                        # Discard an oversized non-limit event in bounded chunks.
                        # Keep an incomplete final line for the next append.
                        while f.tell() < size and not line.endswith(b"\n"):
                            line = f.readline(min(65536, size - f.tell()))
                        if line.endswith(b"\n"):
                            complete = f.tell()
                        continue
                    if not line.endswith(b"\n"):
                        break
                    complete = f.tell()
                    if len(line) > _CODEX_RATE_LINE_MAX or b'"rate_limits"' not in line \
                            or b'"token_count"' not in line:
                        continue
                    try:
                        event = json.loads(line)
                        payload = event.get("payload") or {}
                        limits = payload.get("rate_limits")
                        if payload.get("type") != "token_count" or not isinstance(limits, dict):
                            continue
                        if not _is_codex_limit(limits):
                            continue
                        stamp = event.get("timestamp")
                        updated = int(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp())
                        state["newest"] = (updated, limits)
                        for key in ("primary", "secondary"):
                            state[key] = _codex_better(state[key], limits.get(key))
                    except (ValueError, TypeError, AttributeError):
                        continue
        except OSError:
            return None
        _codex_rate_cache[path] = (complete, state)
        return state


def _codex_usage_payload(home=None, enabled=True):
    """Latest Codex 5-hour/weekly usage snapshot for the requesting user.

    Asked of the account (`_codex_usage_api`) when Codex has a ChatGPT login;
    otherwise -- and until the first answer lands, and after the last one has
    gone stale -- read from the rollout logs under ~/.codex/sessions, with a
    `note` saying why. Only `limit_id: codex`
    records are consulted (`_is_codex_limit`); each window reports the best
    reading for its current generation (`_codex_better`); and a window whose
    `resets_at` has passed is unavailable (`rolled`).

    A NULL WINDOW MEANS "NO READING", NOT 100%. This used to infer exhaustion
    from a null `used_percent` -- Codex was believed to stop reporting a number
    once a limit was hit. Measured at the limit on 2026-09-04, it does not: the
    5-hour window went 97, 98, 99, 100.0 as ordinary numbers, and across 1420
    codex records not one has ever carried a null. The nulls that prompted the
    inference belong to the `limit_id: premium` credits record, which is null in
    every single case because the balance is "0" and has nothing to do with
    usage -- it arrives in the same instant as the codex record, so it looked
    like the limit talking. `_is_codex_limit` is what keeps those out, and it is
    the part actually doing the work.
    """
    out = {"enabled": bool(enabled)}
    if not enabled:
        return out
    home = home or _office_home()
    api, epoch, err = _codex_usage_api(home)
    if api is not None:
        age = max(0, int(time.time()) - epoch)
        out.update(api)
        out.update({"source": "api", "updated": epoch, "ageSec": age,
                    "stale": age > CODEX_USAGE_STALE_SEC})
        return out
    out["source"] = "logs"
    if err:
        out["note"] = ("Codex login expired — run codex to refresh"
                       if "401" in err or "403" in err else "account unreachable")
    with _as_user():
        paths = glob.glob(os.path.join(home, ".codex", "sessions", "**", "*.jsonl"),
                          recursive=True)
        paths.sort(key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0,
                   reverse=True)
    newest = None                      # (updated, limits) -- for plan_type + age
    best = {"primary": None, "secondary": None}
    for path in paths[:32]:
        state = _last_codex_rate_limit(path)
        if not state:
            continue
        if state["newest"] and (newest is None or state["newest"][0] > newest[0]):
            newest = state["newest"]
        for key in ("primary", "secondary"):
            got = state.get(key)
            if got is not None:
                best[key] = _codex_better(
                    best[key], {"used_percent": got[2], "window_minutes": got[1],
                                "resets_at": got[0]})
    if not newest:
        return out
    updated, limits = newest

    def window(got):
        if not got:
            return None
        reset, mins, pct = got
        return {"pct": max(0.0, min(1.0, pct / 100.0)), "reset": reset,
                "minutes": mins}

    def rolled(w):
        """Expired local readings cannot establish usage in the next window.

        Other devices may have used it, or the subscription may have ended.
        Wait for a new reading instead of inventing a zero or a reset time.
        """
        if w and w.get("reset") and int(time.time()) >= w["reset"]:
            return None
        return w

    session = rolled(window(best["primary"]))
    weekly = rolled(window(best["secondary"]))
    age = max(0, int(time.time()) - updated)
    out.update({"session": session, "weekly": weekly,
                "plan": limits.get("plan_type"), "updated": updated,
                "ageSec": age, "stale": age > CODEX_USAGE_STALE_SEC})
    return out
