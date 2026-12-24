"""Status, history, metrics, health and the speed test."""
import json
import os
import re
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor

import system_status

from ..core.background import _METRICS, _START_TIME, _cached, _metrics_lock
from ..core.identity import _ctx_user, _is_admin
from ..core.logs import log
from ..core.settings import BASE_PORT, XPRA_PORT
from ..services.health import SERVICES_FILE
from ..services.metrics import METRICS_POWER_PAIR_MAX_DELAY, _hist_lock, _hist_note, _hist_open
from ..services.policies import _read_power_plug
from ..services.terminals import _list_running_terminals
from ..services.wall_power import WALL_POWER_FRESH, _wall_power_sample, _wall_series

_SPEED_TEST_MAX_BYTES = 16 * 1024 * 1024
_SPEED_TEST_PAYLOAD = memoryview(os.urandom(256 * 1024))
_SPEED_TEST_SLOTS = threading.BoundedSemaphore(4)


class SystemRoutes:
    def _handle_speed_test(self):
        upload = self.command == "POST"
        if upload:
            size_arg = self.headers.get("Content-Length", "")
            if self.headers.get("Transfer-Encoding") or self.headers.get_content_type() != "application/octet-stream":
                return self._json(400, {"error": "expected a binary upload with a known length"})
        else:
            query = self.path.partition("?")[2]
            size_arg = query.removeprefix("bytes=") if query.startswith("bytes=") else ""
            if not query:
                self.send_response(204)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return

        if not re.fullmatch(r"[0-9]{1,8}", size_arg) or int(size_arg) < 1:
            return self._json(400, {"error": "expected a positive byte count"})
        size = int(size_arg)
        if size > _SPEED_TEST_MAX_BYTES:
            return self._json(413, {"error": "speed test sample is too large"})
        if not _SPEED_TEST_SLOTS.acquire(blocking=False):
            return self._json(429, {"error": "speed test is busy"})

        # Bound the total transfer time as well as memory, even if a slow
        # client keeps making enough progress to evade an idle timeout.
        deadline = time.monotonic() + 20
        self.close_connection = True
        try:
            if not upload:
                self.connection.settimeout(20)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store, no-transform")
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()

            remaining = size
            while remaining:
                seconds_left = deadline - time.monotonic()
                if seconds_left <= 0:
                    return
                self.connection.settimeout(seconds_left)
                chunk_size = min(remaining, len(_SPEED_TEST_PAYLOAD))
                if upload:
                    chunk = self.rfile.read1(chunk_size)
                    if not chunk:
                        return self._json(400, {"error": "incomplete speed test upload"})
                    remaining -= len(chunk)
                else:
                    self.wfile.write(_SPEED_TEST_PAYLOAD[:chunk_size])
                    remaining -= chunk_size
            if upload:
                return self._json(200, {"bytes": size})
        except OSError:
            # A canceled or timed-out transfer ends when this connection closes.
            pass
        finally:
            _SPEED_TEST_SLOTS.release()

    def _get_running_terminals(self):
        # 2s TTL, per-user: both /api/system/status and /api/terminals/status poll
        # this, and each miss forks `systemctl list-units`. Scoped to the request
        # user so each user sees only their own running terminals.
        user = _ctx_user()
        return _cached("running_terminals:" + user, 2.0,
                       lambda: _list_running_terminals(user))

    def _get_system_status(self, wall_fresh=WALL_POWER_FRESH, want_procs=True):
        # Collection lives in system_status.py; inject the running-terminal
        # list and the shared _cached memoizer (terminal start/stop
        # invalidates its running_terminals entry). Guarded so an unexpected
        # /proc/sysfs hiccup degrades to a 200 with an error, not a 500.
        try:
            st = system_status.get_system_status(
                self._get_running_terminals(), _cached, want_procs=want_procs)
        except Exception as e:
            log.warning("system status collection failed: %s", e)
            return {"error": "status unavailable: %s" % e}
        # Wall power rides along rather than living in system_status.get_system_status():
        # it is the one reading that must not be produced on a request thread
        # (it is an HTTP call to a plug on the LAN), so it is served from a
        # refresh-ahead memo here. Omitted entirely when unconfigured or stale —
        # the key's ABSENCE is what makes the Monitor say "--" rather than 0W.
        if isinstance(st, dict):
            wall_sample = _wall_power_sample(wall_fresh)
            wall = wall_sample.get("w") if wall_sample else None
            wall_age = max(0, time.time() - wall_sample.get("fetched", 0)) if wall_sample else None
            if wall is not None:
                st["wall_power_w"] = wall
                st.setdefault("power_sample_age_s", {})["wall"] = round(wall_age, 1)
            # Whether a plug is CONFIGURED, which is a different question from
            # whether it answered. The Monitor needs both to be honest: an
            # unreachable plug keeps its row showing '--' (there is a meter, it
            # is quiet), while an address cleared in Config retires the row.
            # Reading alone cannot tell those apart, and now that the address is
            # editable at runtime the difference is one a user can create.
            #
            # Sent even when false, unlike every other key here. Its ABSENCE has
            # to keep meaning "a manager too old to answer the question", or a
            # page that outlived a deploy could not tell "no plug" from "old
            # server" and would strand the row it can no longer explain.
            st["wall_plug"] = bool(_cached("power_plug", 5.0, _read_power_plug))
            # The chart's series is sent even when the latest reading is stale:
            # it is placed on the device's clock, so an outage has to show as a
            # gap of the right WIDTH at the right PLACE. Withholding it would
            # hide exactly the thing the history exists to make visible.
            series = _wall_series()
            if series is not None:
                st["wall_series"] = series
            # Record BEFORE the per-user process filtering below: the history is
            # host-wide and keeps no process data at all, so it must not vary
            # with who happened to trigger this collection.
            # The taskbar may display a cached wall reading up to a minute old.
            # Do not pair it with a fresh GPU reading in the persisted history;
            # the recorder's own background sample uses a fresh plug fetch.
            if (wall_age is not None and wall_age > METRICS_POWER_PAIR_MAX_DELAY) and "wall_power_w" in st:
                record_st = dict(st)
                record_st.pop("wall_power_w")
                _hist_note(record_st)
            else:
                _hist_note(st)
            # One host-time window for all power lines. Client poll arrival and
            # the plug's device-clock series must never share an index axis.
            if want_procs:
                h = _hist_open()
                if h is not None:
                    with _hist_lock:
                        st["power_series"] = h.window(time.time(), 120, 60,
                            ["cpu_power_w", "gpu_power_w", "wall_power_w"])
        # Multi-user: the top-processes list carries every user's process names —
        # a non-admin sees only their OWN processes; an ADMIN (VIBETOP_ADMINS, e.g.
        # the human operator on a prod host where APP_USER is the no-login service
        # account) sees ALL of them. Gate on _is_admin, NOT `!= APP_USER`: the
        # latter wrongly filtered the admin too, hiding the real CPU hogs (root/
        # other-user jobs) so the Monitor surfaced the admin's own idle process
        # (e.g. claude) as the top one. CPU/MEM/GPU aggregates stay visible to all.
        me = _ctx_user()
        if isinstance(st, dict) and st.get("processes") and not _is_admin(me):
            st = dict(st)
            st["processes"] = [p for p in st["processes"] if p.get("user") == me]
        return st

    # Spans the Monitor offers. Bounded on purpose: an arbitrary ?span= lets a
    # caller ask for a window the rings cannot cover and get a chart that is
    # mostly holes, which reads as an outage rather than as "not kept".
    HISTORY_SPANS = {"2m": 120, "1h": 3600, "6h": 21600,
                     "24h": 86400, "7d": 7 * 24 * 3600}

    def _handle_system_history(self):
        if not self._require_authed():
            return
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        span = self.HISTORY_SPANS.get((q.get("span") or ["1h"])[0])
        if span is None:
            return self._json(400, {"error": "span must be one of "
                                             + ", ".join(self.HISTORY_SPANS)})
        try:
            slots = int((q.get("slots") or ["120"])[0])
        except ValueError:
            return self._json(400, {"error": "slots must be a number"})
        slots = max(10, min(600, slots))
        h = _hist_open()
        if h is None:
            return self._json(200, {"unavailable": True})
        fields = [f for f in (q.get("fields") or [""])[0].split(",") if f] or None
        # Read under the same lock as note/tick: a window spans thousands of
        # slots and must not be interleaved with the writer's pwrite.
        with _hist_lock:
            out = h.window(time.time(), span, slots, fields)
        out["span"] = span
        self._json(200, out)

    def _handle_metrics(self):
        # Snapshot the in-process counters (see _METRICS). A plain JSON snapshot —
        # no time series — meant for `curl …/api/metrics | jq` and a future
        # external monitor. Cheap enough to poll.
        with _metrics_lock:
            counted = _METRICS["request_counted"]
            avg = (_METRICS["request_seconds_total"] / counted) if counted else 0.0
            data = {
                "uptime_seconds": round(time.time() - _START_TIME, 1),
                "requests_total": _METRICS["requests_total"],
                "requests_in_flight": _METRICS["in_flight"],
                "request_avg_seconds": round(avg, 4),
                "responses": {str(k): v for k, v in _METRICS["responses"].items()},
                "errors_total": _METRICS["errors_total"],
                "sse_clients": _METRICS["sse_clients"],
                "terminals_started_total": _METRICS["terminals_started_total"],
                "terminals_stopped_total": _METRICS["terminals_stopped_total"],
            }
        data["terminals_running"] = len(self._get_running_terminals())
        self._json(200, data)

    def _check_health(self):
        import urllib.request, ssl
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        checks = {
            "terminals": f"http://127.0.0.1:{BASE_PORT + 1}/t1/",
            "browser": f"http://127.0.0.1:{XPRA_PORT}/",
        }
        # Merge host-local services (each with a "key" and a "health" URL).
        try:
            with open(SERVICES_FILE) as f:
                for s in json.load(f):
                    key, url = s.get("key"), s.get("health") or s.get("url")
                    if key and url:
                        checks[key] = url
        except Exception:
            pass
        # Probe concurrently — sequentially, one down service (2s timeout)
        # delays every dot behind it.
        def probe(name_url):
            name, url = name_url
            try:
                kw = {"timeout": 2}
                if url.startswith("https"):
                    kw["context"] = ctx
                with urllib.request.urlopen(url, **kw):
                    pass          # close the response so the socket isn't leaked
                return name, True
            except urllib.error.HTTPError:
                return name, True
            except Exception:
                return name, False
        with ThreadPoolExecutor(max_workers=8) as ex:
            return dict(ex.map(probe, checks.items()))
