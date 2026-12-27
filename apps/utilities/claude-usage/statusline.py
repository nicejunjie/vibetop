"""Show output throughput for the latest timed request in this session."""
import json
import sys
import time
from pathlib import Path
from datetime import datetime

def latest_rate(path):
    if not path:
        return None
    with open(path, 'rb') as stream:
        stream.seek(0, 2)
        stream.seek(max(0, stream.tell() - 1048576))
        start = rate = None
        for line in stream:
            try:
                event = json.loads(line)
                kind = event['type']
                if kind not in ('user', 'assistant'):
                    continue
                stamp = datetime.fromisoformat(event['timestamp'].replace('Z', '+00:00')).timestamp()
                if kind in ("user", "api-request"):
                    start = stamp
                    continue
                tokens = event['message']['usage']['output_tokens']
                if start is not None and stamp > start and tokens > 0:
                    rate = tokens / (stamp - start)
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
        return rate


def live_rate(session):
    if not session or not all(c.isalnum() or c in "_-" for c in session):
        return None
    directory = Path.home() / ".cache/vibetop-claude"
    try:
        measured, speed = json.loads((directory / (session + ".prefill")).read_bytes())
        prefill = f"prefill ≈{speed:,.0f} tok/s"
    except (OSError, ValueError, TypeError):
        measured, prefill = None, "prefill … tok/s"
    active = []
    for path in directory.glob(session + ".*"):
        if path.suffix in (".tmp", ".prefill"):
            continue
        try:
            start, first, samples = json.loads(path.read_bytes())
            now = time.monotonic()
            if 0 <= now - samples[-1][0] < 900 and time.time() - path.stat().st_mtime < 900:
                active.append((start, first, samples))
        except (OSError, ValueError, TypeError, IndexError):
            continue
    if not active:
        return None
    start, first, samples = max(active)
    now = time.monotonic()
    if not first:
        return "prefill · last ≈" + f"{speed:,.0f} tok/s" if measured is not None else prefill
    prefix = prefill + " · " if measured == start else ""
    elapsed = samples[-1][0] - samples[0][0]
    if now - samples[-1][0] > 3:
        return prefix + "decode · waiting"
    if elapsed < 0.2:
        return prefix + "decode · … tok/s"
    rate = (samples[-1][1] - samples[0][1]) / elapsed
    return prefix + f"decode ≈{rate:.1f} tok/s"


def status(data):
    transcript = data.get("transcript_path")
    session = data.get("session_id") or (Path(transcript).stem if transcript else None)
    live = live_rate(session)
    if live:
        return live
    try:
        rate = latest_rate(transcript)
    except OSError:
        rate = None
    return f"last ≈{rate:.1f} tok/s" if rate else "— tok/s"


if __name__ == "__main__":
    data = json.load(sys.stdin)
    model = data.get("model") or {}
    print(status(data), model.get("display_name") or model.get("id") or "")
