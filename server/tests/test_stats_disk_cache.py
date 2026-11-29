"""Parsed transcripts survive a restart, and nothing stale or foreign is trusted."""
import json
import os
import pickle
import time

import pytest

import agy_stats
import claude_stats
import codex_stats
import stats_disk_cache as sdc


@pytest.fixture(autouse=True)
def cache_dir(tmp_path, monkeypatch):
    d = tmp_path / "stats-cache"
    monkeypatch.setattr(sdc, "CACHE_DIR", str(d))
    sdc._saved_at.clear()
    for mod in (claude_stats, codex_stats, agy_stats):
        mod._cache.clear()
        mod._file_cache.clear()
    return d


def _restart():
    """What a manager restart does to the worker: all in-memory state is gone."""
    sdc._saved_at.clear()
    for mod in (claude_stats, codex_stats, agy_stats):
        mod._cache.clear()
        mod._file_cache.clear()


def _claude_line(mid, when="2026-11-27T04:28:33Z", tin=100):
    return json.dumps({"timestamp": when, "sessionId": "s1", "requestId": "r" + mid,
                       "message": {"id": mid, "model": "claude-opus-5",
                                   "usage": {"input_tokens": tin, "output_tokens": 10}}}) + "\n"


def _codex_file(home, name, tin=1000):
    d = home / ".codex" / "sessions" / "2026"
    d.mkdir(parents=True, exist_ok=True)
    (d / name).write_text(
        json.dumps({"type": "turn_context", "payload": {"model": "gpt-5.6-sol"}}) + "\n" +
        json.dumps({"type": "event_msg", "timestamp": "2026-11-27T04:28:33Z",
                    "payload": {"type": "token_count", "info": {"last_token_usage": {
                        "input_tokens": tin, "cached_input_tokens": 0, "output_tokens": 5}}}}) + "\n")
    return d / name


def test_a_restart_does_not_reparse_unchanged_transcripts(tmp_path, monkeypatch, cache_dir):
    home = tmp_path / "home"
    proj = home / ".claude" / "projects" / "p"
    proj.mkdir(parents=True)
    (proj / "a.jsonl").write_text(_claude_line("m1") + _claude_line("m2"))
    (proj / "b.jsonl").write_text(_claude_line("m3"))
    _codex_file(home, "x.jsonl")
    first_c = claude_stats.get_stats(str(home))
    first_x = codex_stats.get_stats(str(home))
    assert first_c["windows"]["all"]["req"] == 3 and first_x["windows"]["all"]["req"] == 1
    assert sorted(os.listdir(cache_dir)) == sorted(os.listdir(cache_dir)) and len(os.listdir(cache_dir)) == 2
    assert oct(os.stat(cache_dir).st_mode & 0o777) == "0o700"
    assert all(oct(os.stat(cache_dir / f).st_mode & 0o777) == "0o600" for f in os.listdir(cache_dir))

    _restart()
    parsed = []
    real_c, real_x = claude_stats._parse_file, codex_stats._parse_file
    monkeypatch.setattr(claude_stats, "_parse_file", lambda p: parsed.append(p) or real_c(p))
    monkeypatch.setattr(codex_stats, "_parse_file", lambda p: parsed.append(p) or real_x(p))
    again_c, again_x = claude_stats.get_stats(str(home)), codex_stats.get_stats(str(home))
    assert parsed == [], "nothing changed, so nothing is read again"
    for a, b in ((first_c, again_c), (first_x, again_x)):
        a, b = dict(a), dict(b)
        a.pop("updated"); b.pop("updated")
        assert a == b, "and the figures are identical"

    # One transcript grew: only that one is read.
    _restart()
    with open(proj / "a.jsonl", "a") as f:
        f.write(_claude_line("m4"))
    assert claude_stats.get_stats(str(home))["windows"]["all"]["req"] == 4
    assert parsed == [str(proj / "a.jsonl")]
    # A deleted transcript leaves the figures, and the saved map, too.
    _restart()
    os.remove(proj / "b.jsonl")
    assert claude_stats.get_stats(str(home))["windows"]["all"]["req"] == 3
    _restart()
    assert str(proj / "b.jsonl") not in sdc.load("claude", str(home))


def test_the_cross_file_dedup_still_holds_from_a_loaded_cache(tmp_path):
    home = tmp_path / "home"
    proj = home / ".claude" / "projects" / "p"
    proj.mkdir(parents=True)
    # A resumed session re-records history: m1 is in both files and counts once.
    (proj / "a.jsonl").write_text(_claude_line("m1") + _claude_line("m2"))
    (proj / "b.jsonl").write_text(_claude_line("m1") + _claude_line("m3"))
    assert claude_stats.get_stats(str(home))["windows"]["all"]["req"] == 3
    _restart()
    assert claude_stats.get_stats(str(home))["windows"]["all"]["req"] == 3


def test_a_cache_written_by_other_code_or_for_another_home_is_ignored(tmp_path, monkeypatch):
    home = str(tmp_path / "home")
    assert sdc.save("codex", home, {"/x": {"sig": (1, 2), "part": {}}}, force=True)
    assert sdc.load("codex", home) == {"/x": {"sig": (1, 2), "part": {}}}
    assert sdc.load("codex", home + "2") == {} and sdc.load("claude", home) == {}
    # Costs are baked into the saved records: a price or parser change drops them.
    monkeypatch.setattr(sdc, "_version", "different-code")
    assert sdc.load("codex", home) == {}


def test_a_file_someone_else_could_have_written_is_not_unpickled(tmp_path, cache_dir):
    home = str(tmp_path / "home")
    sdc.save("codex", home, {"/x": {"sig": (1, 2), "part": {}}}, force=True)
    path = sdc._path("codex", home)
    os.chmod(path, 0o666)
    assert sdc.load("codex", home) == {}, "group/world-writable"
    os.chmod(path, 0o600)
    os.rename(path, path + ".real")
    os.symlink(path + ".real", path)
    assert sdc.load("codex", home) == {}, "a symlink is not followed"
    os.remove(path)
    with open(path, "wb") as f:
        f.write(b"not a pickle at all")
    os.chmod(path, 0o600)
    assert sdc.load("codex", home) == {}, "garbage is not an error"
    with open(path, "wb") as f:
        pickle.dump(["a", "list"], f)
    assert sdc.load("codex", home) == {}


def test_saves_are_spaced_out_except_right_after_a_cold_start(tmp_path, monkeypatch, cache_dir):
    home = tmp_path / "home"
    f = _codex_file(home, "x.jsonl")
    writes = []
    real = sdc.save
    monkeypatch.setattr(sdc, "save", lambda p, h, files, force=False: writes.append(force) or real(p, h, files, force))
    codex_stats.get_stats(str(home))
    assert writes == [True], "a cold start that parsed saves at once"
    for i in range(3):                               # the live transcript keeps growing
        with open(f, "a") as fh:
            fh.write("\n")
        codex_stats._cache.clear()
        codex_stats.get_stats(str(home))
    assert writes == [True, False, False, False]
    path = sdc._path("codex", str(home))
    before = os.stat(path).st_mtime_ns
    time.sleep(0.01)
    assert sdc.save("codex", str(home), {}, force=False) is False, "within the interval: not rewritten"
    assert os.stat(path).st_mtime_ns == before


def test_no_cache_directory_is_not_an_error(tmp_path, monkeypatch):
    monkeypatch.setattr(sdc, "CACHE_DIR", "/proc/definitely/not/writable")
    home = tmp_path / "home"
    _codex_file(home, "x.jsonl")
    assert codex_stats.get_stats(str(home))["windows"]["all"]["req"] == 1
    assert sdc.save("codex", str(home), {}, force=True) is False
    assert sdc.load("codex", str(home)) == {}
