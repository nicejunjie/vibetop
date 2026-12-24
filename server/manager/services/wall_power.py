"""Wall-power readings from the smart plug."""
import threading
import time

import system_status

from ..core.background import _bg, _bg_cached, _bg_lock, _cached
from .policies import _read_power_plug

# System-status readers (CPU/MEM/GPU/disk/net/processes) live in system_status.py
# and are reached via system_status.get_system_status(); the per-poll CPU/RAPL/
# disk/process snapshot globals moved there with them.

# ---- wall power --------------------------------------------------------------
# The one system-status number that comes off the NETWORK: a smart plug the
# machine is plugged into, reporting the whole box's draw (VIBETOP_POWER_PLUG,
# see system_status.read_wall_power). Everything about how it is driven follows
# from that single difference.
#
# The plug updates its own measurement at 1Hz (measured: successive readings
# change on a 1.00s cadence, and it served 10.8 req/s with a 39ms median and no
# errors — it is an ESP32-class board, not the fragile thing "limited memory"
# suggested). So 1s is the floor worth asking for: anything faster returns the
# same number twice, and anything slower throws readings away. This is a CEILING
# on the rate, not a schedule — the memo only refreshes when something asks, so
# the real cadence is set by the watcher (the Monitor's 2s tick, the desktop
# heartbeat's 5s) and drops to zero when nobody is looking.
WALL_POWER_FRESH = 1.0
# A failed sample is retried after this, instead of the memo's 30s default. That
# default is sized for producers where retrying hard costs more than staleness;
# here the producer is a 40ms request on a Wi-Fi device, and a 30s penalty for
# one dropped packet would blank the row for fifteen Monitor frames.
WALL_POWER_RETRY = 3.0
# How old a reading may be before it is withheld entirely. _bg_cached serves its
# last value however old it is — right for a disk sweep, wrong for a live
# wattage. Ten seconds is ~2 heartbeats or 5 Monitor frames: long enough that a
# closed-then-reopened Monitor or a single retry does not blink the row, short
# enough that a plug which went quiet stops being drawn as though it were live.
# How long PAST the freshness a caller asked for we keep serving its last
# reading before calling it unknown. A fixed cutoff cannot work now that
# callers ask for different rates: at 10s absolute, a consumer refreshing every
# 60s would have a valid reading for 10 of every 60 seconds and show "--" for
# the other 50. The honest rule is "one missed refresh, plus a little", which
# scales with whatever that caller asked for.
WALL_POWER_GRACE = 10.0


def _wall_max_age(fresh):
    return fresh + WALL_POWER_GRACE

# How fresh the WALL figure has to be for a consumer that is not the Monitor.
#
# The memo refreshes whenever a caller finds the value older than the freshness
# IT asks for, so the fastest caller sets the plug's rate. The taskbar's stats
# strip rides the desktop heartbeat every 5s and shows a rounded wattage — it
# has no use for a sub-second reading, but at WALL_POWER_FRESH every heartbeat
# was older than 1s and so fetched. With two desktops open that was 24 requests
# a minute to the plug, and it scaled with the number of devices.
#
# Asking for 60s makes the strip cost at most one fetch per MINUTE no matter how
# many devices are watching, while the Monitor's own poll still gets 1s.
#
# 60s is safe because of what the plug keeps: every reply carries the last three
# per-minute means, of which two are complete (measured: `by_minute` has 3
# entries covering 120s back from `minute_ts`). So a once-a-minute poll still
# reconstructs every completed minute — twice over — and the history has no hole
# in it. What is lost is the 1Hz detail between polls, which nobody is watching.
#
# The visible cost: the taskbar's wattage now updates once a minute rather than
# every five seconds.
WALL_POWER_STRIP_FRESH = 60.0


# The chart's own window: 60 slots of 2s = the last two minutes, matching the
# Monitor's tick so the wall line and the CPU/GPU lines cover the same span.
WALL_SERIES_STEP = 2
WALL_SERIES_SLOTS = 60
# Raw seconds retained. Longer than the window by more than the plug's 3-minute
# buffer, so a repair that arrives late still has somewhere to land.
WALL_HISTORY_SPAN = WALL_SERIES_STEP * WALL_SERIES_SLOTS + 300

_wall_lock = threading.Lock()
_wall_hist = {}          # device-second -> watts
_wall_recon = set()      # which of those were reconstructed, not measured
_wall_anchor = None      # (device_at, host_fetched) of the newest sample
_wall_plug = ""          # the plug every one of the above belongs to ("" = none)


def _wall_retarget(plug):
    """Point the history at `plug`, discarding it if that is a different device.

    Watts from one socket say nothing about another, so the chart cannot carry
    across a change of address — and the history is keyed by the DEVICE's clock,
    which the next plug has no reason to share. Keeping the plug beside the data
    rather than clearing on write also covers the paths the Config app never
    sees: a hand-edited file, a changed env var, a restart."""
    global _wall_plug, _wall_anchor
    plug = plug or ""                      # None and "" are both "no plug"
    with _wall_lock:
        if plug == _wall_plug:
            return
        _wall_hist.clear()
        _wall_recon.clear()
        _wall_anchor = None
        _wall_plug = plug
    with _bg_lock:
        _bg.pop("wall_power", None)        # drop the last reading of the old plug


def _wall_note(sample, plug=None):
    """Record one sample on the DEVICE's timeline, and repair what a gap ate.

    Placement uses the plug's clock, never ours. The reading crosses a network,
    so the moment it arrives is not the moment it was measured — and after an
    outage the difference is not jitter but minutes.

    The repair is the reason for fetching a buffer rather than an instant: the
    plug kept measuring while we could not reach it, and holds three minutes of
    completed per-minute means. Those fill ONLY seconds we have nothing for.
    A bucket is quantised to ~7.15W and averages a whole minute, so letting one
    overwrite a real spot reading would trade measurement for reconstruction —
    the fill is `if t not in _wall_hist` precisely so it cannot.
    """
    if not isinstance(sample, dict):
        return sample
    at = sample.get("at")
    if not isinstance(at, int):
        return sample
    with _wall_lock:
        global _wall_anchor
        if (plug or "") != _wall_plug:
            # In flight when the address changed: this reading is from a socket
            # we are no longer showing, and belongs in nobody's chart.
            return sample
        _wall_hist[at] = sample.get("w")
        _wall_recon.discard(at)          # a measured second outranks a repaired one
        if _wall_anchor is None or at >= _wall_anchor[0]:
            _wall_anchor = (at, sample.get("fetched") or time.time())
        mts, bm = sample.get("minute_ts"), sample.get("by_minute") or []
        if isinstance(mts, int):
            # by_minute[0] (the minute in progress) was already dropped by the
            # collector, so bucket i here starts at minute_ts - i*60.
            for i, wv in enumerate(bm, start=1):
                if wv is None:
                    continue
                start = mts - i * 60
                for t in range(start, start + 60):
                    if t not in _wall_hist:
                        _wall_hist[t] = wv
                        _wall_recon.add(t)
        cutoff = at - WALL_HISTORY_SPAN
        for t in [t for t in _wall_hist if t < cutoff]:
            del _wall_hist[t]
            _wall_recon.discard(t)
    return sample


def _wall_now_dev():
    """Where 'now' sits on the DEVICE's timeline.

    Anchored on the last device timestamp and advanced by elapsed host time.
    Our clock is only ever asked for a DURATION here, never for a position —
    that way a plug whose clock is off still has its samples placed
    self-consistently, and the window keeps scrolling while it is unreachable
    so an outage grows a visible gap instead of freezing the chart."""
    if _wall_anchor is None:
        return None
    at, fetched = _wall_anchor
    return int(at + max(0.0, time.time() - fetched))


def _wall_series():
    """The last WALL_SERIES_SLOTS slots as {t0, step, w[]}, w[i] None where
    nothing is known. Resampled server-side because only the manager knows the
    device's clock; a client stamping on arrival would misplace every point."""
    with _wall_lock:
        if not _wall_hist:
            return None
        now_dev = _wall_now_dev() or max(_wall_hist)
        step, slots = WALL_SERIES_STEP, WALL_SERIES_SLOTS
        t_end = (now_dev // step) * step
        t0 = t_end - (slots - 1) * step
        vals = []
        for k in range(slots):
            lo = t0 + k * step
            xs = [_wall_hist[t] for t in range(lo, lo + step)
                  if t in _wall_hist and _wall_hist[t] is not None]
            vals.append(round(sum(xs) / len(xs), 1) if xs else None)
    return {"t0": t0, "step": step, "w": vals}


def _wall_power_sample(fresh=WALL_POWER_FRESH):
    """Wall sample with measurement/fetch timestamps, or None when unconfigured,
    no sample has landed yet, or the last one has gone stale.

    `fresh` is how old a reading may be before THIS caller wants a new one.
    The memo is shared, so the most demanding caller sets the plug's actual
    rate — which is the point: the Monitor gets 1s, everything else settles for
    less and costs the device nothing extra."""
    plug = _cached("power_plug", 5.0, _read_power_plug)
    # Before the endpoint check, so CLEARING the setting empties the chart too
    # rather than leaving the last plug's two minutes frozen on screen.
    _wall_retarget(plug)
    if not system_status.wall_power_endpoint(plug):
        return None
    sample, have = _bg_cached("wall_power", fresh,
                              lambda: _wall_note(system_status.read_wall_power(plug), plug),
                              retry_after=WALL_POWER_RETRY)
    if not have or not isinstance(sample, dict):
        return None
    # Liveness is judged on OUR clock ("are we still hearing from it"), never on
    # the device's. A plug with a wrong clock must not be able to declare itself
    # permanently fresh — or permanently stale.
    if time.time() - sample.get("fetched", 0.0) > _wall_max_age(fresh):
        return None
    return sample


def _wall_power_w(fresh=WALL_POWER_FRESH):
    sample = _wall_power_sample(fresh)
    return sample.get("w") if sample is not None else None
