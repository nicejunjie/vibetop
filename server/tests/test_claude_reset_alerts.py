from datetime import datetime, timezone
import threading

import pytest

import claude_reset_alerts as alerts
from conftest import ANON


NOW = int(datetime(2026, 12, 23, 20, tzinfo=timezone.utc).timestamp())
PATH = "/api/claude/reset-alerts"


def credit(slug="holiday-reset", expiry="2026-12-25T07:59:00Z", **fields):
    return dict(id=slug, kind="credit", event_status="confirmed",
                title="Holiday reset", reset_offer={"expires_at": expiry}, **fields)


def source(*offers, latest=None):
    return {"data": {"reset_offers": list(offers), "latest_reset": latest}}


@pytest.fixture
def watcher(mgr, home, monkeypatch):
    monkeypatch.setattr(mgr, "RESET_ALERTS_FILE", str(home / "reset-alerts.json"))
    monkeypatch.setattr(mgr, "_reset_alert_wake", threading.Event())
    monkeypatch.setattr(mgr, "_reset_alert_snapshot",
                        {"checked_at": None, "unreachable": False, "announcements": []})
    return mgr


def test_track_active_offers_and_recent_automatic_resets_only():
    expired = credit("old", "2026-11-30T07:59:00Z")
    pending = dict(credit("rumor"), event_status="announced")
    multiplier = dict(credit("double"), kind="usage_multiplier")
    applied = {"id": "direct", "kind": "usage_reset", "event_status": "confirmed", "title": "Weekly reset",
               "announced_at": "2026-12-23T19:30:00Z"}
    got = alerts.announcements(source(credit(), expired, pending, multiplier, credit("../link"), latest=applied), NOW)
    assert [(a["id"], a["type"]) for a in got] == [("holiday-reset", "offer"), ("direct", "applied")]
    assert got[0]["url"] == "https://clauderesets.com/resets/holiday-reset"
    assert "Ends Dec 25 at 07:59 UTC" in alerts.event(got[0], NOW)["body"]
    applied["announced_at"] = "2026-11-01T00:00:00Z"
    assert alerts.announcements(source(latest=applied), NOW) == []
    with pytest.raises(ValueError):
        alerts.announcements({"data": {}}, NOW)


def test_watcher_runs_without_a_desktop_and_dedupes_across_restarts(watcher, monkeypatch):
    mgr = watcher
    fetches, sent = [], []
    monkeypatch.setattr(alerts, "fetch",
                        lambda now: fetches.append(now) or alerts.announcements(source(credit()), now))
    monkeypatch.setattr(mgr._push, "subscriptions", lambda user: [{}])
    monkeypatch.setattr(mgr, "_desktop_watching", lambda *args: True)
    monkeypatch.setattr(mgr._push, "send", lambda user, msg, ttl: sent.append((user, msg)) or [("push", 201, "phone")])
    mgr._reset_alert_watch_once(NOW)
    assert fetches == []
    mgr._reset_alerts_status("alice", True)
    mgr._reset_alerts_status("bob", True)
    mgr._reset_alerts_status("bob", False)
    mgr._reset_alert_watch_once(NOW)
    assert fetches == [NOW]
    assert mgr._events.seq("alice") == 1 and mgr._events.seq("bob") == 0
    assert [(u, msg["kind"], msg["tag"]) for u, msg in sent] == [
        ("alice", "claude_reset", "vt-claude-reset-holiday-reset")]
    mgr._reset_alert_watch_once(NOW + 10)
    assert fetches == [NOW]
    mgr._reset_alert_snapshot["checked_at"] = None
    mgr._reset_alert_watch_once(NOW + 30)
    assert mgr._events.seq("alice") == 1 and len(sent) == 1


def test_failed_push_retries_without_relogging_and_expired_offer_stops(watcher, monkeypatch):
    mgr = watcher
    sent = []
    status = [503, 201]
    expiry = "2026-12-23T20:06:00Z"
    monkeypatch.setattr(alerts, "fetch", lambda now: alerts.announcements(source(credit(expiry=expiry)), now))
    monkeypatch.setattr(mgr._push, "subscriptions", lambda user: [{}])
    monkeypatch.setattr(mgr._push, "send",
                        lambda user, msg, ttl: sent.append(ttl) or [("push", status.pop(0), "phone")])
    mgr._reset_alerts_status("alice", True)
    mgr._reset_alert_watch_once(NOW)
    mgr._reset_alert_watch_once(NOW + alerts.POLL_SEC)
    mgr._reset_alert_watch_once(NOW + 2 * alerts.POLL_SEC)
    assert sent == [360, 60]
    assert mgr._events.seq("alice") == 1


def test_alert_switch_is_authenticated_and_independent_of_the_bars(watcher, client):
    mgr = watcher
    assert client.get(PATH, cookie=ANON)[0] == 401
    assert client.post(PATH, {"enabled": True}, cookie=ANON)[0] == 401
    assert client.post(PATH, {"enabled": "false"})[0] == 400
    assert client.get(PATH)[1]["enabled"] is False
    assert client.post(PATH, {"enabled": True})[1]["enabled"] is True
    assert mgr._reset_alert_wake.is_set()
    assert client.post("/api/desktop/ui", {"usageShow": False})[0] == 200
    assert client.get(PATH)[1]["enabled"] is True
    assert client.post(PATH, {"enabled": False})[1]["enabled"] is False
