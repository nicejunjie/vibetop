"""Keep each transcript's parsed result across a restart.

The stats modules already avoid re-reading a transcript that has not changed --
but only in memory, and the worker process holding that memory dies with the
manager. Every restart (every deploy that touches the manager) therefore
re-read the whole corpus: measured here at 4.3s for Claude and 3.0s for Codex
over 1.6GB, with the page showing "Reading transcripts…" throughout.

This is that same {path: {"sig": (mtime_ns, size), ...}} map, written to disk.
A cold start then stats the files, loads the map, and parses only the handful
that changed since it was saved.

WHAT INVALIDATES IT
    A transcript whose (mtime, size) moved: re-parsed, as before.
    The parsing or pricing code: `code_version()` hashes the stats modules, and
    a file saved by different code is ignored. Costs are baked into the cached
    records, so a price-table edit must not leave old costs behind.

WHY PICKLE IS ACCEPTABLE HERE
    It is only ever loaded from a file this same user wrote: the loader refuses
    a symlink, a file owned by anyone else, and one that group or others can
    write. On a deployed host that means root's own file in root's 0700
    directory.

A missing or unwritable directory simply means no persistence: the modules work
exactly as they did.
"""
import hashlib
import os
import pickle
import stat
import time

CACHE_DIR = os.environ.get("VIBETOP_STATS_CACHE") or "/var/lib/vibetop/stats-cache"
SAVE_EVERY = 600.0     # a live transcript changes constantly; do not rewrite the map each refresh
_saved_at = {}         # (provider, home) -> monotonic of the last save
_version = None


def code_version():
    """A hash of every stats module's source: change the code, drop the cache."""
    global _version
    if _version is None:
        h = hashlib.sha1()
        here = os.path.dirname(os.path.abspath(__file__))
        for name in ("claude_stats.py", "codex_stats.py", "agy_stats.py", "stats_disk_cache.py"):
            try:
                with open(os.path.join(here, name), "rb") as f:
                    h.update(f.read())
            except OSError:
                h.update(name.encode())
        _version = h.hexdigest()
    return _version


def _path(provider, home):
    return os.path.join(CACHE_DIR, "%s-%s.pickle" % (
        provider, hashlib.sha1(home.encode("utf-8", "replace")).hexdigest()[:16]))


def load(provider, home):
    """The saved {path: entry} map for this provider and home, or {}."""
    try:
        fd = os.open(_path(provider, home), os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return {}
    try:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                or st.st_mode & (stat.S_IWGRP | stat.S_IWOTH)):
            return {}
        with os.fdopen(os.dup(fd), "rb") as f:
            got = pickle.load(f)
    except Exception:
        return {}
    finally:
        os.close(fd)
    if (not isinstance(got, dict) or got.get("version") != code_version()
            or got.get("home") != home or not isinstance(got.get("files"), dict)):
        return {}
    _saved_at[(provider, home)] = time.monotonic()
    return got["files"]


def save(provider, home, files, force=False):
    """Write the map, at most every SAVE_EVERY seconds unless `force`.
    Returns True when it was written."""
    key = (provider, home)
    now = time.monotonic()
    if not force and now - _saved_at.get(key, -1e9) < SAVE_EVERY:
        return False
    path = _path(provider, home)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    try:
        os.makedirs(CACHE_DIR, mode=0o700, exist_ok=True)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as f:
            pickle.dump({"version": code_version(), "home": home, "files": files}, f,
                        protocol=pickle.HIGHEST_PROTOCOL)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return False
    _saved_at[key] = now
    return True
