"""Image/video types, ffmpeg preparation and the video cache."""
import hashlib
import json
import os
import pwd
import re
import shutil
import subprocess
import threading
import time

from ..core.files import _office_home, _rm_quiet
from ..core.identity import _ctx_user
from ..core.logs import log
from ..core.settings import _port_env
from ..core.user_files import _as_user, _make_user_dir, _user_creds

# ---- Video player (in-Files) -----------------------------------------------
# Browsers can't demux .mkv/.avi and can't switch embedded audio/subtitle tracks
# in a plain <video>. The video app (video.html) drives three endpoints that read
# files under the user's home (VIDEO_RE + _resolve_under_home), using ffmpeg to:
#  - probe tracks (/api/video/info),
#  - serve one browser-playable MP4 PER AUDIO track (/api/video/media) — a lossless
#    remux when the video is already H.264 (~instant), transcode only otherwise;
#    the page switches audio by swapping <video> src, subtitles via WebVTT <track>,
#  - extract a subtitle stream to WebVTT (/api/video/subs).
# Prepared MP4s + VTTs are cached by realpath+mtime+size under the user's cache dir,
# same scheme as the office PDF cache.
VIDEO_RE = re.compile(
    r"\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ogv|mpg|mpeg|ts|m2ts|3gp)$", re.I)
# An SVG opened as a page of its own is a document on our origin, scripts and all.
# As an <img> it never runs any, and this header changes nothing.
SVG_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"
# Images the native viewer serves (/api/file/image). SVG stays safe here: it is
# only ever rendered via <img>, where scripts don't execute.
_IMAGE_RE = re.compile(r"\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$", re.I)
_IMAGE_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
               ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
               ".svg": "image/svg+xml", ".avif": "image/avif", ".ico": "image/x-icon"}
# Codecs a browser <video> can play directly (so we can `-c copy` remux, not
# transcode). Anything else -> transcode to H.264/AAC (slow, cached once).
_VIDEO_OK_VCODECS = {"h264", "vp8", "vp9", "av1"}
_VIDEO_OK_ACODECS = {"aac", "mp3"}
# Containers we can stream as-is (fast path, no ffmpeg) when the video codec is
# compatible and there's a single audio track.
_VIDEO_DIRECT_EXT = {".mp4", ".m4v", ".webm"}
# Text subtitle codecs that convert cleanly to WebVTT; image subs (PGS/VobSub)
# can't be shown as text tracks and are omitted from the picker.
_VIDEO_TEXT_SUBS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
_VIDEO_PREP_TIMEOUT = _port_env("VIDEO_PREP_TIMEOUT", 1800)  # transcode ceiling
# PER-CACHE-KEY, not one global lock. It exists to stop two requests building the
# SAME file twice — but as a single process-wide lock it also made two users
# transcoding DIFFERENT videos serialize, with the lock held across an ffmpeg run
# bounded at _VIDEO_PREP_TIMEOUT (1800s). nginx's proxy_read_timeout for /api/ is
# 3600s, i.e. LONGER, so the second user got an indefinitely hanging <video>
# request rather than a 504 — no error, no log line, nothing to see. Subtitle
# extraction shares it too, so a long transcode also stalled every subtitle fetch.
#
# Unlike _office_convert_lock — which is global on purpose, because LibreOffice
# locks its user profile — ffmpeg has no shared state, so there was never a reason
# for one lock. The dict is bounded: an entry is dropped when its last holder
# leaves.
_video_locks = {}
_video_locks_meta = threading.Lock()


class _video_key_lock:
    """`with _video_key_lock(key):` — mutual exclusion for one cache key only."""

    def __init__(self, key):
        self.key = key

    def __enter__(self):
        with _video_locks_meta:
            ent = _video_locks.get(self.key)
            if ent is None:
                ent = _video_locks[self.key] = [threading.Lock(), 0]
            ent[1] += 1
            self.lock = ent[0]
        self.lock.acquire()
        return self

    def __exit__(self, *exc):
        self.lock.release()
        with _video_locks_meta:
            ent = _video_locks.get(self.key)
            if ent is not None:
                ent[1] -= 1
                if ent[1] <= 0:
                    _video_locks.pop(self.key, None)
        return False


def _video_cache_dir(user=None):
    return os.path.join(_office_home(user), ".cache", "vibetop-video")


# Prepared/transcoded videos are cached per user under ~/.cache/vibetop-video, but
# each is as big as (or bigger than) its source, so the cache grows without bound.
# Two-part bound (mtime is "last used" — bumped on every serve so a video you're
# still watching/re-watching is never evicted mid-playback):
#   • age: drop any entry not used within VIDEO_CACHE_MAX_AGE (idle transcodes go),
#   • size: if still over VIDEO_CACHE_MAX_BYTES, evict least-recently-used until under.
# Pruned after each prepare AND swept periodically (so idle caches clean even with no
# new prepare); the just-made/served file (`keep`) is never removed. Env-tunable.
VIDEO_CACHE_MAX_BYTES = int(os.environ.get("VIDEO_CACHE_MAX_BYTES") or 6 * 1024**3)
VIDEO_CACHE_MAX_AGE = int(os.environ.get("VIDEO_CACHE_MAX_AGE") or 3600)   # 1 hour
VIDEO_CACHE_SWEEP_INTERVAL = int(os.environ.get("VIDEO_CACHE_SWEEP_INTERVAL") or 600)  # 10 min


def _video_cache_prune(cache_dir, keep=None):
    """Age- then size-bound the video cache in `cache_dir`. Never removes `keep`.
    Best-effort; never raises."""
    try:
        keep = os.path.abspath(keep) if keep else None
        now = time.time()
        entries = []                        # (mtime, size, path) for evictable files
        for name in os.listdir(cache_dir):
            if not name.endswith(".mp4") or name.endswith(".tmp.mp4"):
                continue                    # skip in-progress writes
            p = os.path.join(cache_dir, name)
            if keep and os.path.abspath(p) == keep:
                continue                    # never touch the current file
            try:
                st = os.stat(p)
            except OSError:
                continue
            entries.append((st.st_mtime, st.st_size, p))
        # (1) age TTL: drop anything not used within the window.
        fresh = []
        for mtime, size, p in entries:
            if now - mtime > VIDEO_CACHE_MAX_AGE:
                try:
                    os.remove(p)
                except OSError:
                    pass
            else:
                fresh.append((mtime, size, p))
        # (2) size cap on what remains (count the kept file too).
        keep_size = 0
        if keep:
            try:
                keep_size = os.path.getsize(keep)
            except OSError:
                pass
        total = keep_size + sum(s for _m, s, _p in fresh)
        if total <= VIDEO_CACHE_MAX_BYTES:
            return
        fresh.sort()                        # least-recently-used first
        for _mtime, size, p in fresh:
            if total <= VIDEO_CACHE_MAX_BYTES:
                break
            try:
                os.remove(p)
                total -= size
            except OSError:
                pass
    except OSError:
        pass


def _video_cache_sweep_once():
    """Prune every real user's video cache — run periodically so idle caches are
    cleaned even when no new video is being prepared (the manager is root, so it can
    reach each home). Best-effort."""
    try:
        seen = set()
        for pw in pwd.getpwall():
            if not (1000 <= pw.pw_uid <= 65533) or not pw.pw_dir or pw.pw_dir in seen:
                continue
            seen.add(pw.pw_dir)
            cd = os.path.join(pw.pw_dir, ".cache", "vibetop-video")
            with _as_user(pw.pw_name):
                if os.path.isdir(cd):
                    _video_cache_prune(cd)
    except Exception as e:
        log.warning("video cache sweep failed: %s", e)


def _video_cache_sweep_loop():
    while True:
        try:
            time.sleep(VIDEO_CACHE_SWEEP_INTERVAL)
            _video_cache_sweep_once()
        except Exception:
            time.sleep(VIDEO_CACHE_SWEEP_INTERVAL)


def _ffprobe(src, user=None):
    """Probe `src` with ffprobe -> parsed JSON dict, or None. A dedicated wrapper
    so tests can monkeypatch it. Runs as the user, like ffmpeg below: a media
    parser fed an untrusted file has no business being root."""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        p = subprocess.run(
            [ffprobe, "-v", "quiet", "-print_format", "json",
             "-show_format", "-show_streams", src],
            capture_output=True, text=True, timeout=30, **_user_creds(user or _ctx_user()))
    except Exception:
        return None
    if p.returncode != 0:
        return None
    try:
        return json.loads(p.stdout)
    except (ValueError, TypeError):
        return None


def _video_probe_tracks(src):
    """ffprobe -> {video:{codec,width,height}, audio:[{ai,codec,lang,title}],
    subs:[{si,codec,lang,title}], duration}. `ai`/`si` are per-type stream indices
    for ffmpeg's -map 0:a:<ai> / 0:s:<si>; image-only subtitle streams are dropped
    from `subs` but still counted so kept text subs keep their true 0:s:N index."""
    data = _ffprobe(src)
    if not data:
        return None
    video, audio, subs = None, [], []
    ai = si = 0
    for s in data.get("streams", []):
        ct = s.get("codec_type")
        codec = s.get("codec_name", "") or ""
        if ct == "video":
            # Skip attached cover-art/thumbnail "video" streams.
            if video is None and codec not in ("mjpeg", "png", "bmp", "gif"):
                video = {"codec": codec, "width": s.get("width"),
                         "height": s.get("height")}
        elif ct == "audio":
            tags = s.get("tags") or {}
            audio.append({"ai": ai, "codec": codec,
                          "lang": tags.get("language", "") or "",
                          "title": tags.get("title", "") or ""})
            ai += 1
        elif ct == "subtitle":
            if codec in _VIDEO_TEXT_SUBS:
                tags = s.get("tags") or {}
                subs.append({"si": si, "codec": codec,
                             "lang": tags.get("language", "") or "",
                             "title": tags.get("title", "") or ""})
            si += 1
    try:
        duration = float((data.get("format") or {}).get("duration") or 0)
    except (TypeError, ValueError):
        duration = 0
    return {"video": video, "audio": audio, "subs": subs, "duration": duration}


def _video_prepared_path(src, aidx, user=None):
    """Build (once, cached) a browser-playable MP4 of `src` carrying video + the
    single audio track `aidx`. Lossless `-c copy` when the codecs are already
    browser-compatible (the H.264-in-MKV common case, ~instant), transcoding only
    what isn't. Returns the cached path or None. Serialized like the office cache."""
    user = user or _ctx_user()
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    try:
        st = os.stat(src)
    except OSError:
        return None
    tracks = _video_probe_tracks(src)
    if not tracks:
        return None
    vcodec = (tracks.get("video") or {}).get("codec", "")
    acodec = next((a["codec"] for a in tracks.get("audio", []) if a["ai"] == aidx), "")
    vc = (["-c:v", "copy"] if vcodec in _VIDEO_OK_VCODECS
          else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                "-pix_fmt", "yuv420p"])
    ac = (["-c:a", "copy"] if acodec in _VIDEO_OK_ACODECS
          else ["-c:a", "aac", "-b:a", "192k"])
    cache_dir = _video_cache_dir(user)
    key = hashlib.sha1(
        f"{src}:{int(st.st_mtime)}:{st.st_size}:a{aidx}".encode()).hexdigest()
    cached = os.path.join(cache_dir, key + ".mp4")
    if os.path.isfile(cached):
        return cached
    with _video_key_lock(key + ".mp4"):
        if os.path.isfile(cached):
            return cached
        try:
            _make_user_dir(cache_dir, user)
        except OSError as e:
            log.warning("video cache %s: %s", cache_dir, e)
            return None
        tmp = cached + ".tmp.mp4"
        cmd = ([ffmpeg, "-y", "-i", src, "-map", "0:v:0", "-map", "0:a:%d" % aidx]
               + vc + ac + ["-movflags", "+faststart", tmp])
        try:
            p = subprocess.run(cmd, capture_output=True, text=True,
                               timeout=_VIDEO_PREP_TIMEOUT, **_user_creds(user))
        except Exception:
            _rm_quiet(tmp, user)
            return None
        if p.returncode != 0 or not os.path.isfile(tmp):
            _rm_quiet(tmp, user)
            return None
        try:
            with _as_user(user):
                os.replace(tmp, cached)
        except OSError:
            _rm_quiet(tmp, user)
            return None
        with _as_user(user):
            _video_cache_prune(cache_dir, keep=cached)   # bound the cache (LRU eviction)
        return cached


def _ffmpeg_extract_subs(src, sidx, user=None):
    """Extract subtitle stream `sidx` (per-type) to a cached WebVTT file. Returns
    the path or None."""
    user = user or _ctx_user()
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    try:
        st = os.stat(src)
    except OSError:
        return None
    cache_dir = _video_cache_dir(user)
    key = hashlib.sha1(
        f"{src}:{int(st.st_mtime)}:{st.st_size}:s{sidx}".encode()).hexdigest()
    cached = os.path.join(cache_dir, key + ".vtt")
    if os.path.isfile(cached):
        return cached
    with _video_key_lock(key + ".vtt"):
        if os.path.isfile(cached):
            return cached
        try:
            _make_user_dir(cache_dir, user)
        except OSError as e:
            log.warning("video cache %s: %s", cache_dir, e)
            return None
        tmp = cached + ".tmp.vtt"
        cmd = [ffmpeg, "-y", "-i", src, "-map", "0:s:%d" % sidx, "-f", "webvtt", tmp]
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=120,
                               **_user_creds(user))
        except Exception:
            _rm_quiet(tmp, user)
            return None
        if p.returncode != 0 or not os.path.isfile(tmp):
            _rm_quiet(tmp, user)
            return None
        try:
            with _as_user(user):
                os.replace(tmp, cached)
        except OSError:
            _rm_quiet(tmp, user)
            return None
        return cached
