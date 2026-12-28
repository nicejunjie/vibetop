"""/api/terminals and scheduled messages."""
import json
import math
import secrets
import time
import urllib.parse

from ..core.background import _cache, _cache_lock, _cached, _metric_inc
from ..core.identity import _ctx_user
from ..core.logs import log
from ..core.settings import MAX_INSTANCE
from ..services.answers import _answer_terminal
from ..services.limits import (
    LIMIT_GRACE, LIMIT_PLANS, LIMIT_WINDOW, _next_reset, _terminal_plan,
)
from ..services.schedules import (
    SCHED_MAX_HORIZON, SCHED_MAX_PER_USER, SCHED_MAX_RUNS, SCHED_MIN_INTERVAL,
    SCHED_PAST_TOLERANCE, SCHED_TEXT_MAX, _prune_schedules, _read_schedules,
    _run_due_schedules, _sched_next_slot, _schedules_lock, _stop_terminal_schedules,
    _user_schedules, _valid_schedule_text, _write_schedules,
)
from ..services.terminals import (
    _TerminalRestorePending, _forget_terminal_state, _inject_terminal,
    _list_running_terminals, _read_tab_names, _restorable_terminals, _start_user_terminal,
    _stop_user_terminal, _tab_names_lock, _tab_order_lock, _write_tab_names,
    _write_tab_order,
)


class TerminalsRoutes:
    def _handle_work_answer(self):
        # POST {n, screen} plus ONE of {option}, {key}, {text}: answer from the Work Board.
        body = self._read_body(65536)
        try:
            data = json.loads(body) if body else None
        except ValueError:
            data = None
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        n, screen = data.get("n"), data.get("screen")
        given = {k: data[k] for k in ("option", "key", "text") if data.get(k) is not None}
        if type(n) is not int or not 1 <= n <= MAX_INSTANCE or not isinstance(screen, str) \
                or len(given) != 1 or any(type(v) is not (int if k == "option" else str) for k, v in given.items()):
            return self._json(400, {"error": "bad answer"})
        user = _ctx_user()
        if n not in _list_running_terminals(user):
            return self._json(409, {"error": "That terminal is not running."})
        code, err = _answer_terminal(user, n, screen, **given)
        self._json(code, {"error": err} if err else {"ok": True})

    def _handle_tab_names_save(self):
        # POST {n, name} — upsert (name null/empty clears). Server-side so the
        # rename propagates to every session, not just the browser that did it.
        body = self._read_body(65536)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        try:
            n = int(data.get("n"))
        except (TypeError, ValueError):
            return self._json(400, {"error": "bad terminal number"})
        name = data.get("name")
        with _tab_names_lock:
            names = _read_tab_names()
            if name:
                names[str(n)] = str(name)[:64]
            else:
                names.pop(str(n), None)
            _write_tab_names(names)
        self._json(200, {"ok": True, "names": names})

    def _handle_tab_order_save(self):
        # POST {order:[n,...]} — the whole strip, not a delta: a reorder is one
        # gesture producing one arrangement, and sending the arrangement means a
        # dropped request loses nothing but that gesture.
        body = self._read_body(65536)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        raw = (data or {}).get("order")
        if not isinstance(raw, list) or len(raw) > MAX_INSTANCE:
            return self._json(400, {"error": "order must be a list of terminal numbers"})
        order, seen = [], set()
        for v in raw:
            try:
                n = int(v)
            except (TypeError, ValueError):
                return self._json(400, {"error": "order must be terminal numbers"})
            if not (1 <= n <= MAX_INSTANCE):
                return self._json(400, {"error": f"terminal numbers are 1-{MAX_INSTANCE}"})
            if n not in seen:
                seen.add(n)
                order.append(n)
        with _tab_order_lock:
            _write_tab_order(order)
        self._json(200, {"ok": True, "order": order})


    def _handle_terminal_open_at(self):
        """POST /api/terminals/open-at {path} — start a terminal for THIS user
        and drop it in `path`.

        The scheduler could already inject text, but it ticks every 15s, so
        "open a terminal here" would sit there doing nothing for up to a
        quarter of a minute. This injects immediately. It is strictly less
        powerful than the schedule API it borrows from: the only thing it can
        ever type is a `cd` to one directory, and it types it into a shell the
        caller owns and could open by hand."""
        user = self._require_authed()
        if not user:
            return
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        path = (data.get("path") or "").strip()
        if not path.startswith("/") or "\n" in path or "\r" in path or "\x00" in path:
            return self._json(400, {"error": "path must be one absolute line"})
        # Reuse a terminal the caller asked for, else the lowest free slot.
        running = _cached("running_terminals:" + user, 2.0,
                          lambda: _list_running_terminals(user))
        n = data.get("term")
        try:
            n = int(n)
        except (TypeError, ValueError):
            n = None
        restorable = set(_restorable_terminals(user))
        if n and n not in running and n in restorable:
            n = None        # it is coming back with its own command; the cd would land in that
        if not n or n < 1 or n > MAX_INSTANCE:
            taken = set(running) | restorable
            n = next((i for i in range(1, MAX_INSTANCE + 1) if i not in taken), None)
            if n is None:
                return self._json(409, {"error": "all terminals are in use"})
        if n not in running:
            ok, res = _start_user_terminal(user, n)
            _cache.pop("running_terminals:" + user, None)
            if not ok:
                log.warning("terminal %s-%d start (open-at) failed: %s", user, n, res)
                return self._json(500, {"error": str(res)})
            _metric_inc("terminals_started_total")
        # POSIX single-quoting: the only unsafe character inside '' is ' itself.
        quoted = "'" + path.replace("'", "'\\''") + "'"
        try:
            ok, err = _inject_terminal(user, n, "cd -- " + quoted)
        except _TerminalRestorePending as e:
            ok, err = False, str(e)
        if not ok:
            # The terminal is up either way — say so, and let the UI still switch
            # to it rather than pretending nothing happened.
            log.warning("open-at cd injection failed for %s-%d: %s", user, n, err)
            return self._json(200, {"ok": True, "instance": n, "cd": False, "error": str(err)})
        log.info("terminal %s-%d opened at %s", user, n, path)
        return self._json(200, {"ok": True, "instance": n, "cd": True})

    def _handle_terminal(self, m):
        n, action = int(m.group(1)), m.group(2)
        if n < 1 or n > MAX_INSTANCE:
            self._json(400, {"error": f"instance must be 1-{MAX_INSTANCE}"})
            return
        # Per-user: start/stop the terminal for THIS request's Linux user, running
        # as them (systemd-run --uid) in their own home.
        user = _ctx_user()
        if action == "start":
            ok, res = _start_user_terminal(user, n)
        else:
            ok, res = _stop_user_terminal(user, n)
            if ok:
                _forget_terminal_state(user, n)   # a closed tab is not restored
                _stop_terminal_schedules(user, n)
                self._drop_schedules_cache(user)
        _cache.pop("running_terminals:" + user, None)
        _cache.pop("restorable_terminals:" + user, None)
        if not ok:
            log.warning("terminal %s-%d %s failed: %s", user, n, action, res)
            self._json(500, {"error": str(res)})
            return
        log.info("terminal %s-%d %s", user, n, action)
        _metric_inc("terminals_started_total" if action == "start"
                    else "terminals_stopped_total")
        self._json(200, {"ok": True, "action": action, "instance": n})

    # ---- Scheduled terminal messages --------------------------------------
    def _schedules_payload(self, user=None):
        """This user's schedule entries, newest-first. Memoized on the same 2s TTL
        as the running-terminal list, since both ride the /status poll."""
        user = user or _ctx_user()
        return _cached("schedules:" + user, 2.0, lambda: _user_schedules(user))

    @staticmethod
    def _drop_schedules_cache(user):
        with _cache_lock:
            _cache.pop("schedules:" + user, None)

    @staticmethod
    def _limit_of(n):
        """(plan, its next reset) of the agent in this user's terminal N; None for unknown."""
        user = _ctx_user()
        plan = _terminal_plan(user, n)
        return plan, (_next_reset(user, plan) if plan else None)

    def _handle_terminal_limit(self):
        """GET /api/terminals/limit?term=N: when the usage limit of the agent running there
        resets, for the schedule form."""
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        try:
            n = int(q["term"][0])
        except (KeyError, ValueError):
            return self._json(400, {"error": "term must be a number"})
        plan, got = self._limit_of(n) if 1 <= n <= MAX_INSTANCE else (None, None)
        if not got:
            return self._json(200, {"limit": None, "plan": plan})     # a plan: its reading is on the way
        return self._json(200, {"limit": {"plan": plan, "name": LIMIT_PLANS[plan], "pct": got["pct"],
                                          "reset": got["reset"], "at": got["reset"] + LIMIT_GRACE}})

    def _handle_schedule_create(self):
        """POST /api/terminals/schedules {term, text, at[, every, until]} — queue a
        message to be typed into one of THIS user's terminals at an absolute time.

        With `every` (seconds) + `until` (epoch) it is a LOOP: the same message at
        that cadence from `at` until the end time, carried by this single entry —
        the sweeper re-arms it instead of finishing it. `every` absent/None is the
        one-shot this endpoint has always been.

        The owner is the authenticated user, never a body field: the sweeper runs
        as root and writes into whichever user's PTY the entry names."""
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        try:
            n = int(data.get("term"))
        except (TypeError, ValueError):
            return self._json(400, {"error": "term must be a number"})
        if n < 1 or n > MAX_INSTANCE:
            return self._json(400, {"error": f"term must be 1-{MAX_INSTANCE}"})
        text = _valid_schedule_text(data.get("text"))
        if text is None:
            return self._json(400, {
                "error": "text must be a single non-empty line "
                         f"(max {SCHED_TEXT_MAX} chars, no line breaks)"})
        limit = None
        if data.get("limit"):
            # Not a time but the next reset of the plan its agent uses; `until` makes it a loop
            # over the resets. The sweeper keeps `at` on the reading (services/limits.py).
            limit, got = self._limit_of(n)
            if limit is None:
                return self._json(400, {"error": "no Claude, Codex or Antigravity is running in that terminal"})
            if got is None:
                return self._json(400, {"error": f"{LIMIT_PLANS[limit]}'s next reset is not known yet, "
                                                 "try again in a minute"})
            data["at"] = got["reset"] + LIMIT_GRACE
            data["every"] = LIMIT_WINDOW if data.get("until") else None
        try:
            at = float(data.get("at"))
            if not math.isfinite(at):     # NaN passes every range check below
                raise ValueError
        except (TypeError, ValueError):
            return self._json(400, {"error": "at must be a unix timestamp"})
        now = time.time()
        # A small past tolerance rather than a required lead: the UI's
        # datetime-local picker only resolves to the MINUTE, so "now" is already
        # up to 59s in the past by the time it's submitted, and the seconds spent
        # typing the message add more. Inside the window it just fires on the next
        # sweeper tick (≤15s), which is what "send it now" should do; outside it,
        # scheduling 9am when it's 10am is still caught.
        if at < now - SCHED_PAST_TOLERANCE and data.get("every") in (None, ""):
            return self._json(400, {"error": "that time has already passed"})
        if at > now + SCHED_MAX_HORIZON:
            return self._json(400, {
                "error": f"can't schedule more than {SCHED_MAX_HORIZON // 86400} days out"})
        # A loop: `every` seconds from `at` until `until` (both required together).
        every = until = None
        if data.get("every") not in (None, ""):
            try:
                every = int(float(data.get("every")))
            except (TypeError, ValueError, OverflowError):
                return self._json(400, {"error": "every must be a number of seconds"})
            if every < SCHED_MIN_INTERVAL:
                return self._json(400, {
                    "error": f"repeat at most once every {SCHED_MIN_INTERVAL}s"})
            try:
                until = float(data.get("until"))
                if not math.isfinite(until):
                    raise ValueError
            except (TypeError, ValueError):
                return self._json(400, {"error": "a repeating message needs an end time"})
            if until < at:
                return self._json(400, {"error": "the end time is before the first run"})
            if until > now + SCHED_MAX_HORIZON:
                return self._json(400, {
                    "error": f"can't schedule more than {SCHED_MAX_HORIZON // 86400} days out"})
            # A past loop start anchors the cadence; it is not a missed one-shot.
            # Skip elapsed slots before counting runs or handing it to the
            # sweeper. Keep the short "send now" tolerance for the minute picker.
            if at < now - SCHED_PAST_TOLERANCE:
                at = _sched_next_slot(at, every, now)
                if at > until:
                    return self._json(400, {"error": "no remaining runs before the end time"})
            # Bound the whole loop, not just its cadence: "every 1m for 30 days" is
            # 43200 messages typed into someone's shell, which is a mistake rather
            # than a plan. The cap names both escapes so the fix is obvious.
            runs = int((until - at) // every) + 1
            if runs > SCHED_MAX_RUNS:
                return self._json(400, {
                    "error": f"that repeats {runs} times — at most {SCHED_MAX_RUNS}; "
                             "use a longer interval or an earlier end time"})
        user = _ctx_user()
        ent = {"id": secrets.token_urlsafe(8), "term": n, "text": text,
               "at": at, "created": now, "status": "pending",
               "fired": None, "error": None,
               "every": every, "until": until, "runs": 0}
        if limit:
            ent["limit"] = limit
        with _schedules_lock:
            reg = _read_schedules()
            lst = reg.setdefault(user, [])
            if sum(1 for e in lst if e.get("status") == "pending") >= SCHED_MAX_PER_USER:
                return self._json(400, {
                    "error": f"at most {SCHED_MAX_PER_USER} pending messages — "
                             "cancel one first"})
            lst.append(ent)
            _prune_schedules(reg, now)
            try:
                _write_schedules(reg)
            except OSError as e:
                log.warning("schedule write failed: %s", e)
                return self._json(500, {"error": "could not save the schedule"})
        self._drop_schedules_cache(user)
        log.info("schedule %s queued: %s term %d in %ds%s", ent["id"], user, n,
                 int(at - now),
                 "" if every is None else f", every {every}s until {int(until)}")
        # Already due (the UI's "Send now", or a time inside SCHED_PAST_TOLERANCE)?
        # Fire this pass instead of waiting for the sweeper. The tick is 15s, so
        # without this a button labelled "now" would sit there for up to fifteen
        # seconds looking broken. Same code path the sweeper uses, so the entry is
        # recorded and reported identically; a failure here is already captured on
        # the entry's own status, which the client re-reads straight after.
        if at <= now:
            try:
                _run_due_schedules()
                self._drop_schedules_cache(user)
                # Report the entry as it stands AFTER delivery. `ent` is the
                # pre-fire snapshot, so returning it would tell the caller
                # "pending" about a message that has already been sent — or,
                # worse, about one that just failed.
                for e2 in _read_schedules().get(user, []):
                    if e2.get("id") == ent["id"]:
                        ent = e2
                        break
            except Exception as e:                  # never fail the queue on this
                log.warning("immediate schedule run failed: %s", e)
        return self._json(200, {"ok": True, "id": ent["id"], "schedule": ent})

    def _handle_schedule_cancel(self):
        """POST /api/terminals/schedules/cancel {id} — stop one of this user's
        entries. Scoped to the caller's own list, so an id alone reveals nothing
        about (and can't touch) another user's schedules.

        Cancelling a LOOP THAT HAS ALREADY FIRED keeps it, as `stopped`, instead
        of deleting it: those runs happened: messages were typed into a terminal,
        and erasing the only record of that on a Cancel click loses history the
        user may need (which of the eight went out before I killed it?). `runs`
        is the whole test — a one-shot is cancelled before it ever fires, and a
        loop that never reached its first slot has nothing to remember. Deleting
        a row that is ALREADY history stays a delete: there the × means "clear
        this line", which is the only way to tidy the list."""
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        eid = (data or {}).get("id") if isinstance(data, dict) else None
        if not isinstance(eid, str) or not eid:
            return self._json(400, {"error": "id required"})
        user = _ctx_user()
        with _schedules_lock:
            reg = _read_schedules()
            lst = reg.get(user) or []
            ent = next((e for e in lst if e.get("id") == eid), None)
            if ent is None:
                return self._json(404, {"error": "no such scheduled message"})
            kept = ent.get("status") == "pending" and (ent.get("runs") or 0) > 0
            if kept:
                ent["status"] = "stopped"
                ent["error"] = None
                ent["fired"] = ent.get("fired") or time.time()   # ages the history
            else:
                lst = [e for e in lst if e.get("id") != eid]
                if lst:
                    reg[user] = lst
                else:
                    reg.pop(user, None)
            try:
                _write_schedules(reg)
            except OSError as e:
                log.warning("schedule write failed: %s", e)
                return self._json(500, {"error": "could not save the schedule"})
        self._drop_schedules_cache(user)
        log.info("schedule %s %s by %s", eid, "stopped" if kept else "cancelled", user)
        return self._json(200, {"ok": True, "kept": kept})
