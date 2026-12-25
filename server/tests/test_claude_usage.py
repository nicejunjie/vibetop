"""Unit tests for the opt-in Claude plan-usage feature's manager helpers.

The security/correctness-critical part is the settings.json env surgery
(`_set_claude_usage_env`): it edits the user's real ~/.claude/settings.json, so
it MUST preserve every other setting and, on disable, only remove the key when
it's *ours* (never clobber a user's own ANTHROPIC_BASE_URL). The toggle ordering
(`_set_claude_usage`) is pinned too: on enable the proxy starts before Claude is
routed to it; on disable the running proxy is left alive (a `disable`, not
`disable --now`) so sessions pinned to it don't get ConnectionRefused.

No systemd/nginx/root needed — subprocess.run is stubbed for the ordering test;
the env/read helpers are pure file I/O pointed at a tmp dir.
"""
import json
import os

import pytest


@pytest.fixture
def cu(mgr, tmp_path, monkeypatch):
    """Point the Claude-usage helpers at throwaway files."""
    settings = tmp_path / "settings.json"
    usage = tmp_path / "usage.json"
    monkeypatch.setattr(mgr, "CLAUDE_SETTINGS_FILE", str(settings))
    monkeypatch.setattr(mgr, "CLAUDE_USAGE_FILE", str(usage))
    return mgr, settings, usage


def _write(p, obj):
    p.write_text(json.dumps(obj))


# ---- _claude_usage_enabled -------------------------------------------------

def test_enabled_false_when_no_settings(cu):
    mgr, _, _ = cu
    assert mgr._claude_usage_enabled() is False


def test_enabled_only_when_env_is_our_url(cu):
    mgr, settings, _ = cu
    _write(settings, {"env": {"ANTHROPIC_BASE_URL": mgr.CLAUDE_PROXY_URL}})
    assert mgr._claude_usage_enabled() is True
    # someone else's base url is NOT us
    _write(settings, {"env": {"ANTHROPIC_BASE_URL": "http://elsewhere:1234"}})
    assert mgr._claude_usage_enabled() is False
    # malformed env shapes don't crash
    _write(settings, {"env": "nope"})
    assert mgr._claude_usage_enabled() is False


def test_enabled_survives_garbage_settings(cu):
    mgr, settings, _ = cu
    settings.write_text("{ not json")
    assert mgr._claude_usage_enabled() is False


# ---- _set_claude_usage_env (the env surgery) -------------------------------

def test_enable_adds_env_preserving_other_settings(cu):
    mgr, settings, _ = cu
    _write(settings, {"model": "opus", "permissions": {"allow": []},
                      "env": {"FOO": "bar"}})
    mgr._set_claude_usage_env(True)
    d = json.loads(settings.read_text())
    assert d["model"] == "opus"                          # untouched
    assert d["permissions"] == {"allow": []}             # untouched
    assert d["env"]["FOO"] == "bar"                       # other env kept
    assert d["env"]["ANTHROPIC_BASE_URL"] == mgr.CLAUDE_PROXY_URL
    assert mgr._claude_usage_enabled() is True


def test_enable_creates_settings_when_absent(cu):
    mgr, settings, _ = cu
    assert not settings.exists()
    mgr._set_claude_usage_env(True)
    d = json.loads(settings.read_text())
    assert d["env"]["ANTHROPIC_BASE_URL"] == mgr.CLAUDE_PROXY_URL


def test_disable_removes_only_our_key_keeps_other_env(cu):
    mgr, settings, _ = cu
    _write(settings, {"env": {"ANTHROPIC_BASE_URL": mgr.CLAUDE_PROXY_URL,
                              "FOO": "bar"}})
    mgr._set_claude_usage_env(False)
    d = json.loads(settings.read_text())
    assert "ANTHROPIC_BASE_URL" not in d["env"]
    assert d["env"]["FOO"] == "bar"


def test_disable_never_clobbers_users_own_base_url(cu):
    mgr, settings, _ = cu
    _write(settings, {"env": {"ANTHROPIC_BASE_URL": "http://my-own-proxy:9"}})
    mgr._set_claude_usage_env(False)
    d = json.loads(settings.read_text())
    assert d["env"]["ANTHROPIC_BASE_URL"] == "http://my-own-proxy:9"


def test_disable_drops_empty_env_block(cu):
    mgr, settings, _ = cu
    _write(settings, {"model": "opus",
                      "env": {"ANTHROPIC_BASE_URL": mgr.CLAUDE_PROXY_URL}})
    mgr._set_claude_usage_env(False)
    d = json.loads(settings.read_text())
    assert d["model"] == "opus"
    assert "env" not in d                                # emptied env removed


def test_enable_then_disable_is_clean_roundtrip(cu):
    mgr, settings, _ = cu
    _write(settings, {"model": "opus"})
    mgr._set_claude_usage_env(True)
    assert mgr._claude_usage_enabled() is True
    mgr._set_claude_usage_env(False)
    assert mgr._claude_usage_enabled() is False
    d = json.loads(settings.read_text())
    assert d == {"model": "opus"}                        # back to original


# ---- _read_claude_usage ----------------------------------------------------

def test_read_usage_missing_or_garbage_is_none(cu):
    mgr, _, usage = cu
    assert mgr._read_claude_usage() is None               # absent
    usage.write_text("{ not json")
    assert mgr._read_claude_usage() is None               # malformed
    usage.write_text("[1, 2, 3]")
    assert mgr._read_claude_usage() is None               # not a dict


def test_read_usage_returns_parsed_dict(cu):
    mgr, _, usage = cu
    usage.write_text(json.dumps({"session": {"pct": 0.5}, "updated": 123}))
    got = mgr._read_claude_usage()
    assert got["session"]["pct"] == 0.5 and got["updated"] == 123


# ---- _set_claude_usage (toggle ordering; subprocess stubbed) ---------------

def test_toggle_ordering_and_proxy_left_running(cu, monkeypatch):
    mgr, settings, _ = cu
    calls = []

    class _R:
        returncode, stdout, stderr = 0, "", ""

    def fake_run(cmd, **kw):
        calls.append(list(cmd))
        return _R()

    monkeypatch.setattr(mgr.subprocess, "run", fake_run)

    # ENABLE: proxy started (enable --now) BEFORE env is written.
    mgr._set_claude_usage(True)
    assert calls and calls[0][:3] == ["systemctl", "enable", "--now"]
    assert mgr._claude_usage_enabled() is True

    calls.clear()
    # DISABLE: env removed, unit disabled at boot, but the running proxy is NOT
    # stopped (no `--now` anywhere) — pinned sessions must survive.
    mgr._set_claude_usage(False)
    assert mgr._claude_usage_enabled() is False
    assert any(c[:2] == ["systemctl", "disable"] for c in calls)
    assert all("--now" not in c for c in calls), \
        "disable must not stop the proxy out from under pinned sessions"


# ---- the account reading (asked only when the proxy has gone quiet) --------

_ACCOUNT = {"five_hour": {"utilization": 45.0, "resets_at": "2026-11-30T16:50:00.234167+00:00"},
            "seven_day": {"utilization": 96.0, "resets_at": "2026-12-03T15:00:00+00:00"},
            "seven_day_opus": None}


@pytest.fixture
def acct(cu, monkeypatch):
    """Enabled feature, empty account cache, refresh run inline (no threads)."""
    import time
    mgr, settings, usage = cu
    _write(settings, {"env": {"ANTHROPIC_BASE_URL": mgr.CLAUDE_PROXY_URL}})
    mgr._claude_api_cache.clear()
    calls = []

    pending = []

    class Deferred:
        """Queued, then run once the caller has released its lock, like a thread."""
        def __init__(self, target=None, **kw):
            self.target = target

        def start(self):
            calls.append(1)
            pending.append(self.target)
    monkeypatch.setattr(mgr.threading, "Thread", Deferred)
    real = mgr._claude_usage_payload

    def payload(*a, **kw):
        real(*a, **kw)
        while pending:
            pending.pop()()
        return real(*a, **kw)
    monkeypatch.setattr(mgr, "_claude_usage_payload", payload)
    return mgr, usage, calls, time


def test_the_account_answer_is_shaped_like_the_proxy_capture(mgr):
    got = mgr._claude_usage_from_api(_ACCOUNT)
    assert got["session"] == {"pct": 0.45, "reset": pytest.approx(1796057400.234, abs=0.01)}
    assert got["weekly"]["pct"] == 0.96
    assert mgr._claude_usage_from_api({"five_hour": None, "seven_day": None}) is None
    assert mgr._claude_usage_from_api("nope") is None


def test_a_fresh_proxy_reading_never_asks_the_account(acct, monkeypatch):
    mgr, usage, calls, time = acct
    monkeypatch.setattr(mgr, "_claude_usage_fetch", lambda: _ACCOUNT)
    _write(usage, {"session": {"pct": 0.1}, "weekly": {"pct": 0.2}, "updated": int(time.time()) - 5})
    got = mgr._claude_usage_payload()
    assert got["source"] == "proxy" and got["session"]["pct"] == 0.1 and not calls


def test_an_idle_proxy_reading_is_replaced_by_the_account(acct, monkeypatch):
    mgr, usage, calls, time = acct
    monkeypatch.setattr(mgr, "_claude_usage_fetch", lambda: _ACCOUNT)
    _write(usage, {"session": {"pct": 0.1}, "weekly": {"pct": 0.2},
                   "updated": int(time.time()) - 3600})
    got = mgr._claude_usage_payload()
    assert got["source"] == "api" and got["session"]["pct"] == 0.45
    assert got["stale"] is False and got["ageSec"] < 5
    mgr._claude_usage_payload()
    assert len(calls) == 1                     # one call per CLAUDE_USAGE_API_TTL


def test_no_proxy_capture_at_all_still_gets_a_reading(acct, monkeypatch):
    mgr, usage, calls, time = acct
    monkeypatch.setattr(mgr, "_claude_usage_fetch", lambda: _ACCOUNT)
    assert mgr._claude_usage_payload()["weekly"]["pct"] == 0.96


def test_a_failed_fetch_leaves_the_proxy_reading_and_a_429_backs_off(acct, monkeypatch):
    mgr, usage, calls, time = acct

    def throttled():
        e = OSError("HTTP Error 429")
        e.code = 429
        raise e
    monkeypatch.setattr(mgr, "_claude_usage_fetch", throttled)
    _write(usage, {"session": {"pct": 0.1}, "weekly": {"pct": 0.2},
                   "updated": int(time.time()) - 3600})
    got = mgr._claude_usage_payload()
    assert got["source"] == "proxy" and got["stale"] is True
    assert mgr._claude_api_cache["wait"] == mgr.CLAUDE_USAGE_API_BACKOFF


def test_the_feature_being_off_asks_nobody(cu, monkeypatch):
    mgr, settings, usage = cu
    mgr._claude_api_cache.clear()
    monkeypatch.setattr(mgr, "_claude_usage_fetch", lambda: pytest.fail("asked while off"))
    assert mgr._claude_usage_payload() == {"enabled": False}


def test_an_expired_or_missing_login_sends_no_token(cu, monkeypatch, tmp_path):
    import time
    mgr, _, _ = cu
    cred = tmp_path / "cred.json"
    monkeypatch.setattr(mgr, "CLAUDE_CREDENTIALS_FILE", str(cred))
    assert mgr._claude_token() is None
    _write(cred, {"claudeAiOauth": {"accessToken": "t", "expiresAt": (time.time() - 60) * 1000}})
    assert mgr._claude_token() is None and mgr._claude_usage_fetch() is None
    _write(cred, {"claudeAiOauth": {"accessToken": "t", "expiresAt": (time.time() + 3600) * 1000}})
    assert mgr._claude_token() == "t"


@pytest.mark.parametrize("text", ['{"hooks": {"Stop": []},}', '[1]', '{"env": "x"}'])
def test_a_settings_file_we_cannot_parse_is_left_alone(cu, monkeypatch, text):
    """One stray comma read as {} and the toggle wrote back only our key: hooks,
    permissions and model gone."""
    mgr, settings, _ = cu
    settings.write_text(text)
    ran = []
    monkeypatch.setattr(mgr.subprocess, "run", lambda *a, **k: ran.append(a))
    for on in (True, False):
        with pytest.raises(ValueError):
            mgr._set_claude_usage(on)
    assert settings.read_text() == text
    assert ran == [], "the service was touched for a refused toggle"


def test_a_refused_toggle_says_why(client, mgr, home):
    os.makedirs(os.path.dirname(mgr.CLAUDE_SETTINGS_FILE), exist_ok=True)
    with open(mgr.CLAUDE_SETTINGS_FILE, "w") as f:
        f.write("{,}")
    status, body = client.post("/api/claude/usage", {"enabled": True})
    assert status == 409 and "not valid JSON" in body["error"]
