"""The system-metrics history ring."""
import os
import threading
import time

import metrics_history
import system_status

from . import wall_power
from ..core.background import _cached
from ..core.logs import log
from .policies import _read_power_plug
from .wall_power import _wall_lock, _wall_note, _wall_retarget

# ---- system-metrics history --------------------------------------------------
# Seven days of the Monitor's numbers in a fixed ~930KB ring (metrics_history.py).
#
# The sampling is piggyback-first, which is the same shape as the wall-power
# memo and for the same reason: work nobody asked for should not happen. Every
# status collection a request already paid for is folded into the open bucket,
# so while ANYONE is watching the recorder costs nothing at all. Only when a
# bucket would otherwise close empty does the ticker collect one itself — and
# then it skips the top-process scan, which is 90% of the collector's cost
# (11.3ms vs 1.3ms, measured) and the one part not worth keeping a week of.
METRICS_FILE = os.environ.get("METRICS_HISTORY_FILE") or "/var/lib/vibetop/metrics.ring"
METRICS_STEP = metrics_history.TIERS[0][1]      # the fine tier's 2s bucket

# How often we sample WHEN NOBODY IS WATCHING, and how long after the last
# request we still count as watched.
#
# The first version sampled every bucket regardless, and that quietly undid the
# thing the wall-power memo was built for. _wall_power_w() refreshes on demand,
# so with nobody looking it cost nothing — until this loop became a caller that
# never stops. Measured on an idle host: 11 connections to the plug in 20s, and
# the manager burning 1.30% of a core, of which the collection itself is 0.07%.
# Nearly all of it was a thread plus an HTTP round-trip to a small board on the
# LAN, twice a second, forever, for a chart nobody had open.
#
# 60s matches the coarse tier exactly: one sample per 60s bucket, which is the
# resolution a 7-day view reads anyway, so nothing a week-old chart can show is
# lost. It also matches what the plug itself keeps (two complete per-minute
# means per reply), so the wall figure has no hole either.
METRICS_IDLE_STEP = 60.0
METRICS_WATCH_GRACE = 15.0     # > the desktop heartbeat's 5s, with slack
# A GPU reading and a plug reading only describe the same instant if the plug
# answers promptly. The plug itself updates at 1Hz, so a longer round trip is
# too imprecise to pair with the just-collected GPU sensor value.
METRICS_POWER_PAIR_MAX_DELAY = 1.0

_hist_lock = threading.Lock()
_hist = None                                    # metrics_history.History, or None
_hist_demand = 0.0             # monotonic of the last REQUEST-path sample
_hist_self_at = 0.0            # monotonic of our last self-sample


def _hist_open():
    global _hist
    with _hist_lock:
        if _hist is None:
            try:
                _hist = metrics_history.History(METRICS_FILE)
            except Exception as e:
                log.warning("metrics history unavailable: %s", e)
                _hist = False                   # tried and failed; don't retry per poll
        return _hist or None


def _hist_saw_monitor():
    """Someone has the Monitor open — that page, and only that page, needs 2s
    resolution.

    Marked from the /api/system/status ROUTE rather than from _hist_note,
    because the collector is also driven by the desktop heartbeat to fill the
    taskbar's stats strip every 5s. Treating that as demand kept the recorder —
    and through it the smart plug — running at the full 2s rate whenever any
    desktop was open with the toggle on, which is most of the time. A 5s strip
    does not need 2s samples; its own collection still feeds the ring for free."""
    global _hist_demand
    _hist_demand = time.monotonic()


def _hist_note(st, sampled_at=None):
    """Fold a status payload into the open bucket. Never marks demand: every
    caller of the collector lands here, including our own idle sample."""
    h = _hist_open()
    if h is None or not isinstance(st, dict) or "error" in st:
        return
    with _hist_lock:
        try:
            h.note(st, time.time() if sampled_at is None else sampled_at)
        except Exception as e:
            log.warning("metrics history note failed: %s", e)


def _hist_watched(now=None):
    """Is the Monitor open right now?

    True while its own /api/system/status polls are still arriving. Nothing
    else asks for 2s resolution, so when they stop there is nobody to show a
    2s-resolution chart to."""
    return (now or time.monotonic()) - _hist_demand <= METRICS_WATCH_GRACE


def _hist_wall_power_w():
    """Read the plug for a background metrics point, without a cached wattage.

    The taskbar intentionally accepts a reading up to 60s old. Reusing that
    number beside a GPU sensor read *now* creates impossible power pairs in the
    history. This runs only on the recorder thread, at most once per idle minute
    (or to fill a missed watched bucket), never on a request thread.
    """
    plug = _cached("power_plug", 5.0, _read_power_plug)
    _wall_retarget(plug)
    if not system_status.wall_power_endpoint(plug):
        return None
    started = time.monotonic()
    try:
        sample = system_status.read_wall_power(
            plug, timeout=METRICS_POWER_PAIR_MAX_DELAY)
    except Exception:
        return None
    if not isinstance(sample, dict):
        return None
    # Even a server that ignores our timeout must not turn a late answer into
    # a purportedly simultaneous GPU/wall point. It can still repair the plug's
    # own clock-based series.
    _wall_note(sample, plug)
    if time.monotonic() - started > METRICS_POWER_PAIR_MAX_DELAY:
        return None
    with _wall_lock:
        if plug != wall_power._wall_plug:
            return None
    return sample.get("w")


# Where in a bucket the ticker wakes, as a fraction of it. LATE on purpose: by
# then a watcher's poll has almost certainly already landed in this bucket, so
# the piggyback saving survives — but we are still INSIDE the bucket, so the
# sample we take belongs to it.
METRICS_WAKE = 0.85


def _hist_next_wake(now, step=None, frac=METRICS_WAKE):
    """The next wake instant, computed from the WALL CLOCK every time.

    A free-running `sleep(step)` drifts: each pass costs a little more than the
    sleep, so the sample walks forward through the bucket and, once it crosses a
    boundary, one bucket gets two samples and the next gets none. Measured on
    z20 that plateaued at ~40 of 60 slots — a chart of spikes rather than a
    line. Re-deriving the wake from the clock cannot accumulate error."""
    step = step or METRICS_STEP
    t = (now // step) * step + step * frac
    return t if t > now else t + step


def _hist_loop():
    """Close each bucket, sampling ourselves only if nobody else filled it."""
    while True:
        now = time.time()
        time.sleep(max(0.01, _hist_next_wake(now) - now))
        h = _hist_open()
        if h is None:
            continue
        try:
            global _hist_self_at
            mono = time.monotonic()
            bucket = int(time.time()) // METRICS_STEP * METRICS_STEP
            with _hist_lock:
                covered = h.pending(bucket)
            # Watched: fill only the buckets a poller missed, which is normally
            # none. Unwatched: nobody needs 2s resolution, so drop to a cadence
            # that still describes the hours but stops paying per bucket — and
            # stops driving the smart plug, which is most of the cost.
            due = (not covered) if _hist_watched(mono) \
                else (mono - _hist_self_at >= METRICS_IDLE_STEP)
            if due:
                _hist_self_at = mono
                st = system_status.get_system_status([], _cached, want_procs=False)
                sampled_at = time.time()
                wall = _hist_wall_power_w()
                if wall is not None:
                    st["wall_power_w"] = wall
                _hist_note(st, sampled_at)
            # The flush stays on the fine cadence whatever the sampling rate:
            # it is arithmetic on an empty dict when there is nothing to write,
            # and it keeps a newly-opened Monitor from waiting for its data.
            with _hist_lock:
                h.tick(time.time())
        except Exception as e:
            log.warning("metrics history tick failed: %s", e)
