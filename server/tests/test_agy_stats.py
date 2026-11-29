"""Antigravity token statistics from its local transcripts."""
import json
import os

import agy_stats
import codex_stats


def _write(home, conv, steps, tree="antigravity-cli", name="transcript_full.jsonl"):
    d = home / ".gemini" / tree / "brain" / conv / ".system_generated" / "logs"
    d.mkdir(parents=True, exist_ok=True)
    (d / name).write_text("".join(json.dumps(s) + "\n" for s in steps))
    return d / name


def _turn(when, model="gemini-4-hydrogen-high", fresh=1000, cached=0, out=100, **kw):
    return dict({"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "created_at": when,
                 "model": model, "input_tokens": fresh, "cache_read_tokens": cached,
                 "output_tokens": out}, **kw)


def _fresh():
    agy_stats._cache.clear()
    agy_stats._file_cache.clear()


def test_tokens_and_cost_from_a_real_shaped_transcript(tmp_path):
    _fresh()
    _write(tmp_path, "c1", [
        {"step_index": 0, "source": "USER", "type": "USER_INPUT", "created_at": "2026-11-27T04:28:00Z", "content": "hi"},
        _turn("2026-11-27T04:28:33Z", fresh=1_000_000, cached=0, out=0),
        # Antigravity writes the counts as strings in some builds.
        _turn("2026-11-27T04:29:00Z", fresh="0", cached="2000000", out="1000000"),
        {"step_index": 3, "source": "MODEL", "type": "TOOL", "created_at": "2026-11-27T04:29:05Z"},
    ])
    got = agy_stats.get_stats(str(tmp_path))
    assert got["provider"] == "agy" and got["sessions"] == 1 and got["estimate"] is True
    a = got["windows"]["all"]
    # "in" is TOTAL input: the transcript's input_tokens excludes the cached part.
    assert (a["in"], a["cr"], a["out"], a["req"]) == (3_000_000, 2_000_000, 1_000_000, 2)
    # Hydrogen: $1.50 fresh, $0.075 cached, $7.50 out per million.
    assert a["cost"] == round(1.5 + 2 * .075 + 7.5, 4)
    assert got["cacheHitRate"] == round(2 / 3, 4)
    assert [m["model"] for m in got["byModel"]] == ["gemini-4-hydrogen-high"]
    assert len(got["byDay"]) == 30 and len(got["byHour"]) == 48, "the same axes as the other tools"


def test_only_the_full_transcript_is_counted_once(tmp_path):
    _fresh()
    full = _write(tmp_path, "c1", [_turn("2026-11-27T04:28:33Z")])
    _write(tmp_path, "c1", [_turn("2026-11-27T04:28:33Z")], name="transcript.jsonl")
    chunk = full.parent / "chunks" / "transcript_full"
    chunk.mkdir(parents=True)
    (chunk / "00000001.jsonl").write_text(json.dumps(_turn("2026-11-27T04:28:33Z")) + "\n")
    assert agy_stats.get_stats(str(tmp_path))["windows"]["all"]["req"] == 1


def test_other_vendors_models_are_priced_by_the_modules_that_know_them(tmp_path):
    assert agy_stats._cost("claude-opus-5", 1_000_000, 0, 0) == 5.0
    assert agy_stats._cost("claude-sonnet-5", 0, 1_000_000, 0) == .3
    assert agy_stats._cost("gpt-5.6-luna", 1_000_000, 0, 0) == codex_stats._cost("gpt-5.6-luna", 1_000_000, 0, 0)
    assert agy_stats._cost("gemini-4-argon", 1_000_000, 0, 1_000_000) == 24.0
    assert agy_stats._cost("something-new", 1_000_000, 0, 0) == 1.5, "an unknown model is estimated, not dropped"
    assert agy_stats._cost(None, 0, 0, 0) == 0


def test_junk_is_skipped_and_nothing_at_all_is_a_clean_zero(tmp_path):
    _fresh()
    empty = agy_stats.get_stats(str(tmp_path))
    assert empty["sessions"] == 0 and empty["windows"]["all"]["tokens"] == 0 and empty["byModel"] == []
    assert empty["firstDay"] is None and len(empty["byDay"]) == 30
    _fresh()
    p = _write(tmp_path, "c1", [_turn("2026-11-27T04:28:33Z")])
    with open(p, "a") as f:
        f.write('{"input_tokens": 5, "created_at": "not a date", "output_tokens": 1}\n')
        f.write('{"input_tokens": "lots", "output_tokens": -4, "created_at": "2026-11-27T04:28:33Z"}\n')
        f.write('["input_tokens", "output_tokens"]\n')
        f.write('{"input_tokens": 9, "output_tokens"\n')
        f.write(b"\xff\xfe".decode("latin-1") + '"input_tokens"\n')
    _write(tmp_path, "c2", [{"step_index": 0, "source": "USER", "created_at": "2026-11-27T04:00:00Z"}])
    got = agy_stats.get_stats(str(tmp_path))
    assert got["windows"]["all"]["req"] == 1
    assert got["sessions"] == 1, "a conversation that never reached the model is not a session of use"


def test_a_changed_file_is_reread_and_homes_do_not_share(tmp_path):
    _fresh()
    a, b = tmp_path / "a", tmp_path / "b"
    p = _write(a, "c1", [_turn("2026-11-27T04:28:33Z")])
    _write(b, "c9", [_turn("2026-11-27T04:28:33Z", fresh=7, out=0)])
    assert agy_stats.get_stats(str(a))["windows"]["all"]["req"] == 1
    assert agy_stats.get_stats(str(b))["windows"]["all"]["in"] == 7
    with open(p, "a") as f:
        f.write(json.dumps(_turn("2026-11-27T05:00:00Z")) + "\n")
    agy_stats._cache.clear()                      # past the 45s memo
    assert agy_stats.get_stats(str(a))["windows"]["all"]["req"] == 2
    # The desktop app's tree, where present, is read too.
    _write(a, "d1", [_turn("2026-11-27T06:00:00Z")], tree="antigravity")
    agy_stats._cache.clear()
    assert agy_stats.get_stats(str(a))["windows"]["all"]["req"] == 3


def test_worker_and_route_know_the_provider(client, mgr, monkeypatch):
    import stats_worker
    assert stats_worker.compute("agy", "/nonexistent-home")["provider"] == "agy"
    monkeypatch.setattr(mgr, "_stats_from_worker", lambda provider, home: {"provider": provider})
    mgr._cache.clear()
    for _ in range(40):
        status, body = client.get("/api/agy/stats")
        if not body.get("pending"):
            break
        import time
        time.sleep(0.05)
    assert status == 200 and body == {"provider": "agy"}
