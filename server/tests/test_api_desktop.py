"""Endpoint contracts for the cross-instance desktop registry (HTTP level;
complements the pure state-machine math in test_desktop.py):
GET/POST /api/desktop, /api/desktop/close, /api/desktop/ui."""


def test_heartbeat_response_shape(client):
    status, body = client.post("/api/desktop",
                               {"instance": "a", "open": ["terminal"], "active": "terminal"})
    assert status == 200 and body["ok"] is True
    for k in ("running", "reset_epoch", "close_targets", "sys_stats",
              "claude_usage", "codex_usage", "agy_usage", "terminals_running", "warnings"):
        assert k in body
    assert body["running"] == ["terminal"]
    assert body["system"] == {"cpu": {"pct": 0}, "mem": {}}   # folded in (stats on)


def test_instance_required(client):
    status, _ = client.post("/api/desktop", {"open": ["x"]})
    assert status == 400


def test_open_must_be_a_list(client):
    status, _ = client.post("/api/desktop", {"instance": "a", "open": "terminal"})
    assert status == 400


def test_get_restores_own_windows(client):
    client.post("/api/desktop", {"instance": "phone", "open": ["notes"], "active": "notes"})
    status, body = client.get("/api/desktop?instance=phone")
    assert status == 200
    assert body["open"] == ["notes"]
    assert body["active"] == "notes"


def test_union_merges_across_instances(client):
    client.post("/api/desktop", {"instance": "a", "open": ["terminal"]})
    _, body = client.post("/api/desktop", {"instance": "b", "open": ["files"]})
    assert set(body["running"]) == {"terminal", "files"}


def test_ui_toggle_hides_system_field(client):
    status, body = client.post("/api/desktop/ui", {"sysStats": False})
    assert status == 200 and body["sys_stats"] is False
    _, hb = client.post("/api/desktop", {"instance": "a", "open": []})
    assert hb["sys_stats"] is False
    assert "system" not in hb            # server omits it so it isn't collected


def test_codex_usage_toggle_folds_snapshot_into_heartbeat(client, mgr, monkeypatch):
    monkeypatch.setattr(mgr, "_codex_usage_payload",
                        lambda home=None, enabled=True: {"enabled": enabled,
                                                        "session": {"pct": .25}})
    status, body = client.post("/api/desktop/ui", {"codexUsage": True})
    assert status == 200 and body["codex_usage"] is True
    _, hb = client.get("/api/desktop?instance=codex-test")
    assert hb["codex_usage"] is True
    assert hb["codex"]["session"]["pct"] == .25


def test_agy_usage_toggle_folds_snapshot_into_heartbeat(client, mgr, monkeypatch):
    monkeypatch.setattr(mgr, "_agy_usage_payload",
                        lambda user=None, enabled=True: {"enabled": enabled,
                                                        "weekly": {"pct": .5}})
    _, hb = client.get("/api/desktop?instance=agy-test")
    assert hb["agy_usage"] is False and "agy" not in hb      # off by default
    status, body = client.post("/api/desktop/ui", {"agyUsage": True})
    assert status == 200 and body["agy_usage"] is True
    _, hb = client.get("/api/desktop?instance=agy-test")
    assert hb["agy_usage"] is True and hb["agy"]["weekly"]["pct"] == .5
    status, hb = client.post("/api/desktop", {"instance": "agy-test", "open": [], "active": None})
    assert hb["agy_usage"] is True and hb["agy"]["weekly"]["pct"] == .5
    client.post("/api/desktop/ui", {"agyUsage": False})


def test_close_records_targets_for_live_holders(client):
    client.post("/api/desktop", {"instance": "a", "open": ["browser"]})
    status, body = client.post("/api/desktop/close", {"app": "browser"})
    assert status == 200
    assert body["close_targets"].get("browser") == ["a"]


def test_close_requires_app(client):
    status, _ = client.post("/api/desktop/close", {})
    assert status == 400


def test_master_usage_switch_hides_the_readings_but_keeps_each_plan(client, mgr, monkeypatch):
    calls = []
    monkeypatch.setattr(mgr, "_agy_usage_payload",
                        lambda user=None, enabled=True: calls.append("agy") or {"enabled": True, "weekly": {"pct": .5}})
    monkeypatch.setattr(mgr, "_codex_usage_payload",
                        lambda home=None, enabled=True: calls.append("codex") or {"enabled": True})
    client.post("/api/desktop/ui", {"agyUsage": True, "codexUsage": True})
    _, hb = client.get("/api/desktop?instance=master")
    assert hb["usage_show"] is True, "on by default"
    assert "agy" in hb and "codex" in hb
    status, body = client.post("/api/desktop/ui", {"usageShow": False})
    assert status == 200 and body["usage_show"] is False and body["agy_usage"] is True
    calls.clear()
    for hb in (client.get("/api/desktop?instance=master")[1],
               client.post("/api/desktop", {"instance": "master", "open": [], "active": None})[1]):
        assert hb["usage_show"] is False
        assert hb["agy_usage"] is True and hb["codex_usage"] is True, "each plan's own switch is untouched"
        assert "agy" not in hb and "codex" not in hb, "no readings while nobody can see them"
    assert calls == [], "and nothing was fetched to produce them"
    client.post("/api/desktop/ui", {"usageShow": True})
    _, hb = client.get("/api/desktop?instance=master")
    assert hb["usage_show"] is True and "agy" in hb and "codex" in hb
    client.post("/api/desktop/ui", {"agyUsage": False, "codexUsage": False})
