"""Local Antigravity CLI token and API-equivalent cost statistics.

Antigravity (`agy`) writes one transcript per conversation at
    ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl
and every model turn in it (`source: MODEL`) carries its own model name,
`input_tokens`, `cache_read_tokens`, `output_tokens` and `created_at`. That is
everything the Token Stats page needs, so this is the Codex module's shape with
a different parser (the aggregation is shared: codex_stats.summarise).

`input_tokens` here EXCLUDES the cached part (a turn reads 4,533 fresh + 10,122
cached), where Codex's includes it. The page's "in" column is total input, so
the two are added.

Only transcript_full.jsonl is read. Its neighbours (`transcript.jsonl`, the
`chunks/` copies, the conversation .db) hold the same turns again; counting
them would multiply every number.
"""
import glob
import json
import os
import threading
import time
from datetime import datetime

import claude_stats
import codex_stats

# USD per million tokens: input, cached input, output -- the public API price
# of the model, for comparison; an Antigravity plan is not billed this way.
# Gemini 4 rates as published 2026-11 (Hydrogen from launch; Carbon and Argon
# at their 2026-12-01 rate). Antigravity also serves Claude and GPT models,
# which are priced by the modules that already know them.
PRICING = {
    "hydrogen": (1.5, .075, 7.5),
    "carbon": (4.0, .2, 20.0),
    "argon": (4.0, .2, 20.0),
}
_cache, _lock, _TTL = {}, threading.Lock(), 45
_file_cache = {}


def _cost(model, fresh, cached, tout):
    m = (model or "").lower()
    if "claude" in m or any(t in m for t in ("opus", "sonnet", "haiku", "fable")):
        return claude_stats._cost(claude_stats._tier(m), fresh, tout, 0, 0, cached)
    if "gpt" in m or "codex" in m:
        return codex_stats._cost(m, fresh + cached, cached, tout)
    pi, pc, po = next((v for k, v in PRICING.items() if k in m), PRICING["hydrogen"])
    return (fresh * pi + cached * pc + tout * po) / 1_000_000


def _int(v):
    try:
        return max(0, int(v))
    except (TypeError, ValueError):
        return 0


def _parse_file(path):
    by_day, by_hour, by_model = {}, {}, {}
    part = {"by_day": by_day, "by_hour": by_hour, "by_model": by_model}
    try:
        fh = open(path, errors="replace")
    except OSError:
        return part
    with fh:
        for line in fh:
            if '"input_tokens"' not in line and '"output_tokens"' not in line:
                continue
            try:
                step = json.loads(line)
            except ValueError:
                continue
            if not isinstance(step, dict):
                continue
            fresh, cached = _int(step.get("input_tokens")), _int(step.get("cache_read_tokens"))
            tout = _int(step.get("output_tokens"))
            if not (fresh or cached or tout):
                continue
            try:
                dt = datetime.fromisoformat(step["created_at"].replace("Z", "+00:00")).astimezone()
            except (KeyError, ValueError, TypeError, AttributeError):
                continue
            model = step.get("model") if isinstance(step.get("model"), str) and step.get("model") else "unknown"
            cost = _cost(model, fresh, cached, tout)
            tin = fresh + cached
            codex_stats._add(by_day, dt.strftime("%Y-%m-%d"), tin, tout, cached, cost)
            codex_stats._add(by_hour, int(dt.timestamp()) // 3600, tin, tout, cached, cost)
            codex_stats._add(by_model, model, tin, tout, cached, cost)
    return part


def _files(home):
    # antigravity-cli is the CLI; a sibling "antigravity" tree, where present,
    # is the desktop app keeping the same layout.
    out = []
    for tree in ("antigravity-cli", "antigravity"):
        out += glob.glob(os.path.join(home, ".gemini", tree, "brain", "*",
                                      ".system_generated", "logs", "transcript_full.jsonl"))
    return out


def _compute(home):
    files = _files(home)
    parts = codex_stats.cached_parts(home, files, _parse_file, _file_cache, "agy")
    by_day, by_hour, by_model = codex_stats.merge_parts(parts)
    # A conversation that never reached a model turn is not a session of use.
    sessions = sum(1 for p in parts if p["by_model"])
    return codex_stats.summarise(by_day, by_hour, by_model, sessions, "agy")


def get_stats(home):
    now = time.time()
    with _lock:
        hit = _cache.get(home)
        if hit and now - hit["ts"] < _TTL:
            return hit["data"]
    data = _compute(home)
    with _lock:
        _cache[home] = {"ts": time.time(), "data": data}
    return data
