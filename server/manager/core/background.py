"""Memo caches, background refresh, worker processes and request counters."""
import multiprocessing
import threading
import time
from concurrent.futures import ProcessPoolExecutor

import stats_worker

from .logs import log

# Tiny TTL memo for hot-path values that are cheap to go slightly stale but
# expensive to recompute (each forks a subprocess). /api/system/status and
# /api/terminals/status are polled every few seconds by every open client.
_cache_lock = threading.Lock()
_cache = {}  # key -> (value, expires_at_monotonic)


def _cached(key, ttl, producer):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and hit[1] > now:
            return hit[0]
    # Produce outside the lock so a slow subprocess never blocks other handler
    # threads; a rare double-compute on concurrent misses is harmless.
    value = producer()
    with _cache_lock:
        _cache[key] = (value, time.monotonic() + ttl)
    return value


# A negative memo: "this failed recently, don't pay for it again". Separate from
# _cached because the thing being remembered has no value to return and its cost
# is precisely what we are avoiding — re-running the producer to learn "still
# broken" is the bug, not the cache miss.
def _note_failure(key, ttl):
    with _cache_lock:
        _cache["fail:" + key] = (True, time.monotonic() + ttl)


# A small token bucket for endpoints that write to the log on a client's say-so.
# Refills one slot per _LOG_BUDGET_WINDOW / _LOG_BUDGET_N seconds.
_LOG_BUDGET_N, _LOG_BUDGET_WINDOW = 20, 300.0
_log_budget_state = {}


def _log_budget(key):
    """True when `key` may write another log line. Bounded state: one entry per
    (endpoint, user), which is closed over the host's real users."""
    now = time.monotonic()
    with _cache_lock:
        tokens, last = _log_budget_state.get(key, (float(_LOG_BUDGET_N), now))
        tokens = min(float(_LOG_BUDGET_N),
                     tokens + (now - last) * (_LOG_BUDGET_N / _LOG_BUDGET_WINDOW))
        if tokens < 1.0:
            _log_budget_state[key] = (tokens, now)
            return False
        _log_budget_state[key] = (tokens - 1.0, now)
        return True


def _recent_failure(key):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get("fail:" + key)
        return bool(hit and hit[1] > now)


# A refresh-ahead memo for producers too slow to ever run on a request thread.
#
# _cached makes the FIRST caller after expiry pay the whole cost, so a 15s `du`
# sweep behind a 30s TTL means opening the Config app half a minute after the
# last look costs 15 SECONDS. A longer TTL only makes the number staler without
# making anyone wait less; the fix is to stop putting the work on the request
# path at all. This returns the last known value IMMEDIATELY and refreshes in a
# daemon thread, exactly as _codex_usage_api already does for its HTTP fetch.
#
# `fresh` is how old a value may be before a refresh is kicked off; the value
# itself is served however old it is (None only before the first one lands), so
# a caller never blocks. `inflight` is the thundering-herd guard: N clients
# polling during a slow refresh start ONE producer between them.
_bg_lock = threading.Lock()
_bg = {}            # key -> {"val":…, "at":…, "inflight":bool, "started":…}

# A dedicated spawned worker per provider keeps each module's per-file cache
# warm without retaining its parse allocations in the HTTP manager. `spawn`
# avoids inheriting the manager's large heap when the worker starts.
_stats_pool_lock = threading.Lock()
_stats_pools = {}


def _stats_from_worker(provider, home):
    with _stats_pool_lock:
        pool = _stats_pools.get(provider)
        if pool is None:
            pool = ProcessPoolExecutor(max_workers=1,
                                       mp_context=multiprocessing.get_context("spawn"))
            _stats_pools[provider] = pool
    try:
        return pool.submit(stats_worker.compute, provider, home).result(timeout=180)
    except Exception:
        with _stats_pool_lock:
            if _stats_pools.get(provider) is pool:
                _stats_pools.pop(provider)
                pool.shutdown(wait=False, cancel_futures=True)
        raise


def _bg_cached(key, fresh, producer, block_first=False, retry_after=30.0):
    """`retry_after` is how long a FAILED producer is left alone before another
    attempt. The default suits the expensive producers this was written for (a
    `du` sweep, an HTTP usage fetch), where retrying hard costs more than the
    staleness does. A cheap producer refreshed every second wants a much shorter
    floor, or one dropped packet blanks its reading for half a minute.

    `block_first` computes the FIRST value synchronously instead of reporting
    that none exists yet. Use it when the producer is slow enough to be worth
    moving off the steady-state path but short enough to wait for once per
    process — it keeps the response shape unchanged, so callers need no
    "pending" branch. Leave it off when a first call would block long enough to
    look like a hang; those callers must render a waiting state instead."""
    now = time.monotonic()
    with _bg_lock:
        ent = _bg.setdefault(key, {"val": None, "at": -1e9, "inflight": False,
                                   "started": -1e9})
        stale = now - ent["at"] >= fresh and now >= ent.get("retry_at", 0.0)
        # A producer that hangs must not wedge the key forever: allow a retry
        # once it has been running for more than 4x the freshness window.
        wedged = ent["inflight"] and now - ent["started"] > max(60.0, fresh * 4)
        if stale and (not ent["inflight"] or wedged):
            ent["inflight"] = True
            ent["started"] = now
            if block_first and ent["at"] <= -1e8:
                # Nothing measured yet AND the caller cannot render a wait state.
                # Compute inline, still holding `inflight` so concurrent callers
                # do not each start their own producer.
                pass
            else:
                threading.Thread(target=_bg_refresh,
                                 args=(key, producer, retry_after),
                                 name="bg-" + key[:24], daemon=True).start()
                return ent["val"], ent["at"] > -1e8
        else:
            return ent["val"], ent["at"] > -1e8
    # Inline first compute, OUTSIDE the lock so other keys are not blocked.
    _bg_refresh(key, producer, retry_after)
    with _bg_lock:
        ent = _bg[key]
        return ent["val"], ent["at"] > -1e8


def _bg_refresh(key, producer, retry_after=30.0):
    val, ok = None, False
    try:
        val, ok = producer(), True
    except Exception as e:
        log.warning("background refresh of %s failed: %s", key, e)
    with _bg_lock:
        ent = _bg.setdefault(key, {})
        ent["inflight"] = False
        if ok:
            ent["val"], ent["at"] = val, time.monotonic()
            ent["retry_at"] = 0.0
        else:
            # `at` is deliberately NOT stamped on failure: the last good value
            # must keep its real age rather than be laundered into looking fresh.
            # But the key would then be permanently stale, so every request would
            # kick another doomed producer — hence an explicit retry floor.
            ent["retry_at"] = time.monotonic() + retry_after


# ---- lightweight self-metrics ------------------------------------------------
# In-process counters surfaced at GET /api/metrics for self-diagnosis (the next
# weird sync/load bug should be answerable from data, not theory). Cheap: a dict
# behind a lock, bumped on the hot path. No external deps, no time series — a
# snapshot. The SSE /api/events stream is excluded from the latency average (it's
# long-lived by design and would dwarf everything).
_METRICS = {
    "requests_total": 0,           # every request, incl. /api/ping + SSE
    "request_seconds_total": 0.0,  # summed latency of non-SSE requests
    "request_counted": 0,          # denominator for the average (non-SSE)
    "in_flight": 0,                # gauge: requests currently being served
    "responses": {},               # status code -> count
    "errors_total": 0,             # responses with code >= 500
    "sse_clients": 0,              # gauge: open /api/events streams
    "terminals_started_total": 0,
    "terminals_stopped_total": 0,
}
_metrics_lock = threading.Lock()
_START_TIME = time.time()


def _metric_inc(key, n=1):
    with _metrics_lock:
        _METRICS[key] += n
