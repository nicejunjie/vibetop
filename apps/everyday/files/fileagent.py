#!/usr/bin/env python3
"""vibetop-fileagent — per-user file-operations daemon (Files-native, phase 1).

Runs AS the user (a `systemd-run` transient unit the manager starts on the
first /api/fs/* call — same launch pattern as vibetop-session). Unix
permissions are the ENTIRE authorization fence: this process can list/read
exactly what the user's own shell could, no more. The manager (root) only
ever proxies bytes between the authenticated HTTP request and this socket —
it performs no file operation itself. Design of record: docs/files-native.md.

Protocol: one JSON request per AF_UNIX connection, one JSON response, close
(the injector's short-connection shape). Requests/responses are single JSON
objects, UTF-8, request capped at 64KB.

Ops (phase 1 — read-only):
  {"op":"home"}                          -> {"ok":true, "home":"/home/u"}
  {"op":"list","path":"/abs/dir"}        -> {"ok":true, "path":..., "entries":[
        {"name","isDir","size","mtime","mode"} ...], "truncated":bool}
  {"op":"stat","path":"/abs/x"}          -> {"ok":true, "stat":{...entry, "path"}}
  {"op":"read","path":"/abs/f","max":N}  -> {"ok":true, "size":total,
        "truncated":bool, "binary":bool, "text":"..."}   (utf-8, replace)

Ops (phase 2 — mutations; the request is JSON like above):
  {"op":"mkdir","path":"/abs/new"}       -> {"ok":true}
  {"op":"rename","path":"/abs/x","to":"newname"}       (same-directory)
  {"op":"move","src":["/abs/a",...],"dst":"/abs/dir"}  -> per-item results
  {"op":"copy","src":[...],"dst":"/abs/dir"}           -> per-item results
        (move/copy auto-suffix " (2)" on a name collision, macOS-style)
  {"op":"delete","paths":["/abs/a",...]}               -> per-item results
        (recursive; refuses "/" and the home root itself)

Streaming ops (a JSON HEADER LINE, then raw bytes on the same connection):
  upload:   client sends {"op":"upload","path":"/abs/dst","size":N}\n followed
            by exactly N raw bytes; agent writes to a same-directory temp file
            and renames into place on completion, then answers one JSON.
  download: client sends {"op":"download","path":"/abs/f"}\n; agent answers
            one JSON header line ({"ok":true,"size":N,"name":...}\n) followed
            by the raw bytes (nothing after a not-ok header).
  zip:      {"op":"zip","paths":[...]} -> same shape as download; the zip is
            built with `zip -r -` when available, else python zipfile, streamed.

Errors: {"ok":false, "error": str, "code": "enoent|eperm|eisdir|eexist|einval|..."}

The socket lives at the path given by --sock, owned by the user, mode 0600
(the root manager connects regardless; other users cannot). Exits after
IDLE_EXIT seconds without a request (systemd --collect reaps the unit), so
the idle-reaper story stays trivial.
"""
import errno
import json
import os
import shutil
import socket
import stat as statmod
import struct
import subprocess
import sys
import tempfile
import time
import zipfile

IDLE_EXIT = int(os.environ.get("VIBETOP_FILEAGENT_IDLE", 900))
MAX_ENTRIES = 5000          # rows returned to the UI
SCAN_MAX = 100000           # hard OOM guard on the directory scan itself
MAX_READ = 1024 * 1024
MAX_REQ = 256 * 1024
MAX_UPLOAD = int(os.environ.get("VIBETOP_FILEAGENT_MAXUP", 4 * 1024 * 1024 * 1024))


def _umask():
    """Read the process umask without permanently changing it."""
    m = os.umask(0o022)
    os.umask(m)
    return m


def _errcode(e):
    return {
        errno.ENOENT: "enoent", errno.EACCES: "eperm", errno.EPERM: "eperm",
        errno.EISDIR: "eisdir", errno.ENOTDIR: "enotdir",
    }.get(getattr(e, "errno", None), "eio")


def _entry(name, st, path=None):
    """One listing row. `path` (when known) lets us mark symlinks: they rendered
    as ordinary files, so a link and a 19-byte real file were indistinguishable
    and a dangling one only ever said "couldn\'t read this file"."""
    e = {
        "name": name,
        "isDir": statmod.S_ISDIR(st.st_mode),
        "size": st.st_size,
        "mtime": int(st.st_mtime),
        "mode": st.st_mode & 0o7777,
    }
    if path:
        try:
            if os.path.islink(path):
                e["isLink"] = True
                e["target"] = os.readlink(path)
                e["broken"] = not os.path.exists(path)
        except OSError:
            pass
    return e


def op_home(_req):
    return {"ok": True, "home": os.path.expanduser("~")}


def op_list(req):
    path = req.get("path") or ""
    if not path.startswith("/"):
        return {"ok": False, "error": "path must be absolute", "code": "einval"}
    entries = []
    truncated = False
    total = 0
    try:
        with os.scandir(path) as it:
            for de in it:
                # Read the WHOLE directory, then sort, THEN truncate. Truncating
                # inside the scan cut in filesystem (hash) order, so a 6000-file
                # folder returned an arbitrary 5000 — measured: f0003, f0009,
                # f0018 … missing from a list that still looked contiguous — and
                # the UI's "showing the first 5000" was simply false. SCAN_MAX is
                # only an out-of-memory guard, an order of magnitude above the
                # display cap.
                total += 1
                if len(entries) >= SCAN_MAX:
                    truncated = True
                    break
                try:
                    st = de.stat(follow_symlinks=True)
                except OSError:
                    try:  # broken symlink etc — show it, with its own lstat
                        st = de.stat(follow_symlinks=False)
                    except OSError:
                        continue
                entries.append(_entry(de.name, st, de.path))
    except OSError as e:
        return {"ok": False, "error": str(e), "code": _errcode(e)}
    entries.sort(key=lambda x: (not x["isDir"], x["name"].lower()))
    if len(entries) > MAX_ENTRIES:
        truncated = True
        # Cut in the order the user is looking at: by name, a folder sorted "newest
        # first" lost whichever of its newest files came late in the alphabet. Only when
        # cutting, so the digest of an ordinary folder does not depend on the sort.
        key, desc = req.get("sort"), req.get("order") == "desc"
        if key == "mtime":
            entries.sort(key=lambda x: x["mtime"], reverse=desc)
        elif key == "size":
            entries.sort(key=lambda x: x["size"], reverse=desc)
        elif desc:
            entries.reverse()
        if key != "mtime":
            entries.sort(key=lambda x: not x["isDir"])      # folders lead, as in the UI
        entries = entries[:MAX_ENTRIES]
    # Conditional listing. The Files app re-lists the open folder every 4s purely
    # to notice a change, and a folder usually has not changed — so it downloaded
    # a full listing (measured 7.7KB raw / 1.6KB gzipped for a plain home, and it
    # grows linearly with entry count) and threw it away, once every 4 seconds for
    # as long as Files was on screen.
    #
    # `sig` is the signature the CLIENT already holds, computed by the same rule
    # it uses to decide whether to re-render (name/size/mtime/isDir per row). When
    # it still matches, say so in a few bytes instead of resending the listing.
    # The scan still happens here — this saves the transfer, not the syscalls,
    # which is the part that was actually costing anything.
    sig = req.get("sig")
    if sig and sig == _list_digest(entries):
        return {"ok": True, "path": path, "unchanged": True}
    return {"ok": True, "path": path, "entries": entries,
            "truncated": truncated, "total": total}


def _list_digest(entries):
    """A SHORT digest of the client's sigOf() string.

    It must be short because it travels as a query parameter: the signature
    itself is name/size/mtime/isDir per row, i.e. about as large as the listing
    it is meant to avoid sending, so passing it raw would cost more than it saved.

    FNV-1a over UTF-8, which filesx.html implements identically. Both sides must
    hash the SAME BYTES -- JS string indexing yields UTF-16 code units, so the
    client encodes to UTF-8 first; a mismatch here means a folder that either
    never refreshes or refreshes on every poll, so it is asserted in the tests.

    Not a security boundary: a collision costs a missed refresh until the next
    change, never someone else's data."""
    sig = "\n".join("{}\x01{}\x01{}\x01{}".format(
        e["name"], e["size"], e["mtime"], 1 if e["isDir"] else 0) for e in entries)
    h = 0x811c9dc5
    for b in sig.encode("utf-8", "surrogatepass"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return format(h, "08x")


def op_usage(req):
    """Filesystem capacity for the volume holding `path` — the classic app's
    "x of y used" readout, which had no equivalent op here."""
    path = req.get("path") or os.path.expanduser("~")
    try:
        v = os.statvfs(path)
    except OSError as e:
        return {"ok": False, "error": str(e), "code": _errcode(e)}
    total = v.f_frsize * v.f_blocks
    free = v.f_frsize * v.f_bavail          # what THIS user may actually use
    return {"ok": True, "total": total, "free": free, "used": total - free}


def op_stat(req):
    path = req.get("path") or ""
    if not path.startswith("/"):
        return {"ok": False, "error": "path must be absolute", "code": "einval"}
    try:
        st = os.stat(path)
    except OSError as e:
        return {"ok": False, "error": str(e), "code": _errcode(e)}
    out = _entry(os.path.basename(path.rstrip("/")) or "/", st, path)
    out["path"] = path
    return {"ok": True, "stat": out}


def op_read(req):
    path = req.get("path") or ""
    if not path.startswith("/"):
        return {"ok": False, "error": "path must be absolute", "code": "einval"}
    # Clamp BOTH bounds before the open. `min(int(max), MAX_READ)` alone let a
    # negative value through to f.read(limit + 1) — and read(-1) reads the WHOLE
    # file, so max=-2 slurped an arbitrarily large file into this per-user agent
    # before the later slice threw it away, defeating the documented 1 MiB guard.
    # `or MAX_READ` also silently turned max=0 into the default; a caller asking
    # for nothing gets nothing.
    try:
        limit = int(req["max"]) if req.get("max") is not None else MAX_READ
    except (TypeError, ValueError):
        limit = MAX_READ
    if isinstance(req.get("max"), bool):          # True == 1 is never a real ask
        limit = MAX_READ
    limit = max(0, min(limit, MAX_READ))
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            data = f.read(limit + 1)
    except OSError as e:
        return {"ok": False, "error": str(e), "code": _errcode(e)}
    truncated = len(data) > limit
    data = data[:limit]
    binary = b"\x00" in data[:8192]
    # `lossy` — whether decoding DESTROYED anything. "binary" is only "is there a
    # NUL in the first 8KiB", so a latin-1/cp1252 .txt or an Excel-exported .csv
    # is neither binary nor truncated and opened in the EDITABLE editor; saving
    # posted the textarea back as UTF-8 and every invalid byte became U+FFFD
    # permanently, with a "Saved" toast and no signal at any point.
    #
    # The replaced text is still returned so the file can be PREVIEWED — the
    # caller just must not offer to write it back. Same contract the editor
    # already honours for `truncated`.
    text, lossy = "", False
    if not binary:
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            text, lossy = data.decode("utf-8", "replace"), True
    return {"ok": True, "size": size, "truncated": truncated, "binary": binary,
            "lossy": lossy, "text": text}


# ---- phase 2: mutations -----------------------------------------------------

def _abs_or_err(path):
    if not path or not path.startswith("/"):
        return None, {"ok": False, "error": "path must be absolute", "code": "einval"}
    return path, None


def _collide_free(dst):
    """macOS-style ' (2)' suffixing when the destination name is taken."""
    if not os.path.lexists(dst):
        return dst
    d, base = os.path.split(dst)
    stem, ext = os.path.splitext(base)
    if os.path.isdir(dst):
        stem, ext = base, ""
    n = 2
    while True:
        cand = os.path.join(d, f"{stem} ({n}){ext}")
        if not os.path.lexists(cand):
            return cand
        n += 1


def op_mkdir(req):
    path, err = _abs_or_err(req.get("path"))
    if err:
        return err
    try:
        os.makedirs(path, exist_ok=False)
    except OSError as e:
        return {"ok": False, "error": str(e),
                "code": "eexist" if getattr(e, "errno", None) == errno.EEXIST else _errcode(e)}
    return {"ok": True}


def op_rename(req):
    path, err = _abs_or_err(req.get("path"))
    if err:
        return err
    to = req.get("to") or ""
    if not to or "/" in to or to in (".", ".."):
        return {"ok": False, "error": "invalid new name", "code": "einval"}
    dst = os.path.join(os.path.dirname(path.rstrip("/")), to)
    if os.path.lexists(dst):
        return {"ok": False, "error": "name already exists", "code": "eexist"}
    try:
        os.rename(path, dst)
    except OSError as e:
        return {"ok": False, "error": str(e), "code": _errcode(e)}
    return {"ok": True, "path": dst}


BULK_MAX = 2000


def _bulk(req, one):
    """Run `one(src)` per item; report per-item results, ok iff all succeeded.
    A request over the cap is REPORTED, never silently truncated: the old
    `srcs[:500]` slice let "delete 2000 files" answer ok with 1500 still on
    disk."""
    srcs = req.get("src") or req.get("paths") or []
    if not isinstance(srcs, list) or not srcs:
        return {"ok": False, "error": "no items", "code": "einval"}
    if len(srcs) > BULK_MAX:
        return {"ok": False, "code": "etoomany", "requested": len(srcs), "limit": BULK_MAX,
                "error": f"too many items in one operation ({len(srcs)}; limit {BULK_MAX})"}
    results, all_ok = [], True
    for s in srcs:
        p, err = _abs_or_err(s)
        if err:
            results.append({"path": s, "ok": False, "code": "einval"})
            all_ok = False
            continue
        r = one(p)
        results.append(r)
        all_ok = all_ok and r.get("ok", False)
    return {"ok": all_ok, "results": results}


def op_move(req):
    dst, err = _abs_or_err(req.get("dst"))
    if err:
        return err

    def one(p):
        target = os.path.join(dst, os.path.basename(p.rstrip("/")))
        # Moving a file onto ITSELF is a no-op, not a rename. Without this the
        # collision suffixer saw the file already sitting there and produced
        # "text (2).txt" — cut-then-paste in the same folder silently renamed
        # the file, which Explorer and Finder both treat as doing nothing.
        try:
            if os.path.exists(target) and os.path.samefile(p, target):
                return {"path": p, "ok": True, "to": target, "noop": True}
        except OSError:
            pass
        target = _collide_free(target)
        try:
            shutil.move(p, target)
            return {"path": p, "ok": True, "to": target}
        except (OSError, shutil.Error) as e:
            return {"path": p, "ok": False, "error": str(e), "code": _errcode(e)}
    return _bulk(req, one)


def op_copy(req):
    dst, err = _abs_or_err(req.get("dst"))
    if err:
        return err

    def one(p):
        target = _collide_free(os.path.join(dst, os.path.basename(p.rstrip("/"))))
        try:
            if os.path.isdir(p) and not os.path.islink(p):
                shutil.copytree(p, target, symlinks=True)
            else:
                shutil.copy2(p, target, follow_symlinks=False)
            return {"path": p, "ok": True, "to": target}
        except (OSError, shutil.Error) as e:
            return {"path": p, "ok": False, "error": str(e), "code": _errcode(e)}
    return _bulk(req, one)


def op_delete(req):
    home = os.path.realpath(os.path.expanduser("~"))

    def one(p):
        # A shell could rm -rf anything the user owns, but a UI mis-click must
        # not vaporize "/" or the home root itself.
        rp = os.path.realpath(p)
        if rp in ("/", home):
            return {"path": p, "ok": False, "error": "refusing to delete this directory",
                    "code": "einval"}
        try:
            if os.path.isdir(p) and not os.path.islink(p):
                shutil.rmtree(p)
            else:
                os.unlink(p)
            return {"path": p, "ok": True}
        except OSError as e:
            return {"path": p, "ok": False, "error": str(e), "code": _errcode(e)}
    return _bulk(req, one)


SEARCH_MAX = 200
# MUST stay comfortably below _fs_call's transport timeout in the manager (10s).
# At exactly 10 the agent's own answer lost the race by construction: the socket
# read timed out at the same instant the search did, so the caller saw a
# transport failure instead of the partial results the agent was about to send.
# Two timeouts that must differ, in two files, with nothing tying them together —
# the same trap as a cache TTL set equal to the client's poll interval.
SEARCH_TIMEOUT = 6


def op_search(req):
    """Bounded search under a directory. mode "names" (default): case-
    insensitive filename substring via `find`. mode "content": line matches
    via `rg` when available (fast, .gitignore-aware, 2MB file cap), else
    `grep -rnI`. Both capped at SEARCH_MAX results / SEARCH_TIMEOUT seconds —
    a search must never hang the agent or ship an unbounded payload."""
    root, err = _abs_or_err(req.get("path"))
    if err:
        return err
    q = (req.get("q") or "").strip()
    if not q or len(q) > 256:
        return {"ok": False, "error": "query required", "code": "einval"}
    mode = req.get("mode") or "names"
    results, truncated, timed_out = [], False, False
    try:
        if mode == "content":
            if shutil.which("rg"):
                cmd = ["rg", "-n", "-S", "--no-heading", "--max-filesize", "2M",
                       "--max-count", "5", "-g", "!.git", "--fixed-strings", q, root]
            else:
                cmd = ["grep", "-rnI", "--exclude-dir=.git", "-F", q, root]
            r = subprocess.run(cmd, capture_output=True, text=True,
                               timeout=SEARCH_TIMEOUT, errors="replace")
            for line in r.stdout.splitlines():
                if len(results) >= SEARCH_MAX:
                    truncated = True
                    break
                parts = line.split(":", 2)
                if len(parts) == 3 and parts[1].isdigit():
                    results.append({"path": parts[0], "line": int(parts[1]),
                                    "text": parts[2].strip()[:300]})
        else:
            r = subprocess.run(["find", root, "-iname", f"*{q}*",
                               "-not", "-path", "*/.git/*"],
                              capture_output=True, text=True,
                              timeout=SEARCH_TIMEOUT, errors="replace")
            for line in r.stdout.splitlines():
                if len(results) >= SEARCH_MAX:
                    truncated = True
                    break
                if line and line != root:
                    results.append({"path": line, "isDir": os.path.isdir(line)})
    except subprocess.TimeoutExpired as e:
        # KEEP what the search already found. TimeoutExpired carries the output
        # produced before the deadline, and discarding it returned
        # {"ok": true, "results": [], "truncated": true} -- which the Files app
        # draws as "No matches", because it returns on an empty result list
        # BEFORE it ever looks at `truncated`. A search that gave up therefore
        # looked exactly like a search that found nothing, and the user concluded
        # the file did not exist.
        truncated, timed_out = True, True
        results = _search_rows(_as_text(e.stdout), mode, root, results)
    except (OSError, subprocess.SubprocessError) as e:
        return {"ok": False, "error": str(e), "code": "eio"}
    return {"ok": True, "results": results, "truncated": truncated,
            "timedOut": timed_out, "mode": mode}


def _as_text(out):
    if out is None:
        return ""
    return out if isinstance(out, str) else out.decode("utf-8", "replace")


def _search_rows(text, mode, root, results):
    """Parse search output into result rows, appending to `results` up to
    SEARCH_MAX. Shared by the normal path and the timeout path so a partial
    result is parsed exactly like a complete one."""
    for line in text.splitlines():
        if len(results) >= SEARCH_MAX:
            break
        if mode == "content":
            parts = line.split(":", 2)
            if len(parts) == 3 and parts[1].isdigit():
                results.append({"path": parts[0], "line": int(parts[1]),
                                "text": parts[2].strip()[:300]})
        elif line and line != root:
            results.append({"path": line, "isDir": os.path.isdir(line)})
    return results


HASH_ALGOS = {"md5", "sha1", "sha256", "sha512"}
HASH_DEADLINE = 6      # < the manager's _fs_call transport timeout; see op_hash


def op_hash(req):
    """Checksums for the info dialog (parity with the classic app's rows).
    Streams the file — any size — but one algo per call keeps each request
    snappy and lets the UI fill rows lazily like the classic Show links."""
    import hashlib
    path, err = _abs_or_err(req.get("path"))
    if err:
        return err
    algo = req.get("algo") or "sha256"
    if algo not in HASH_ALGOS:
        return {"ok": False, "error": "unknown algo", "code": "einval"}
    h = hashlib.new(algo)
    # A DEADLINE, because the accept loop is serial: whatever this is hashing, the
    # user's whole Files app is blocked behind it. "Streams the file -- any size"
    # meant a multi-GB file held the agent for minutes, long past the manager's
    # 10s transport timeout, so the caller had already given up while the agent
    # kept going. Below that transport timeout for the same reason as the search
    # deadline: the reply has to fit inside the window the caller is still waiting.
    #
    # A partial hash is worthless, so this reports honestly rather than returning
    # a wrong digest -- the info dialog shows "too large" and offers no checksum,
    # which is the truth.
    deadline = time.monotonic() + HASH_DEADLINE
    done = 0
    try:
        with open(path, "rb") as f:
            while True:
                chunk = f.read(1 << 20)
                if not chunk:
                    break
                h.update(chunk)
                done += len(chunk)
                if time.monotonic() > deadline:
                    return {"ok": False, "code": "etoobig", "bytes": done,
                            "error": "file too large to checksum quickly "
                                     f"(hashed {done} bytes in {HASH_DEADLINE}s)"}
    except OSError as e:
        return {"ok": False, "error": str(e), "code": _errcode(e)}
    return {"ok": True, "algo": algo, "hex": h.hexdigest()}



# ---- trash (freedesktop.org spec) -------------------------------------------
# Delete used to be the one unrecoverable thing this app could do, and it sat on
# the Delete key with Enter as the confirm dialog's default. It now moves to the
# user's real desktop trash — ~/.local/share/Trash/{files,info} — so GNOME Files
# and every other spec-compliant tool sees the same bin, and "Put back" knows
# where each item came from.

def _trash_dirs():
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
    root = os.path.join(base, "Trash")
    return root, os.path.join(root, "files"), os.path.join(root, "info")


def _trash_name(files_dir, info_dir, base):
    """A name free in BOTH files/ and info/ — the spec pairs them by name."""
    cand, n = base, 1
    stem, ext = os.path.splitext(base)
    while (os.path.lexists(os.path.join(files_dir, cand))
           or os.path.lexists(os.path.join(info_dir, cand + ".trashinfo"))):
        n += 1
        cand = f"{stem}.{n}{ext}"
    return cand


def op_trash(req):
    root, files_dir, info_dir = _trash_dirs()
    try:
        os.makedirs(files_dir, exist_ok=True)
        os.makedirs(info_dir, exist_ok=True)
    except OSError as e:
        return {"ok": False, "error": str(e), "code": _errcode(e)}
    home = os.path.expanduser("~")

    def one(p):
        p = p.rstrip("/") or "/"
        if p == "/" or os.path.realpath(p) == os.path.realpath(home):
            return {"path": p, "ok": False, "error": "refusing to trash that",
                    "code": "einval"}
        if os.path.realpath(p).startswith(os.path.realpath(root) + os.sep):
            return {"path": p, "ok": False, "error": "already in the trash",
                    "code": "einval"}
        name = _trash_name(files_dir, info_dir, os.path.basename(p))
        info = os.path.join(info_dir, name + ".trashinfo")
        try:
            # Write the info stub FIRST: an orphaned stub is harmless, an
            # orphaned file in the bin can never be put back.
            with open(info, "w") as f:
                f.write("[Trash Info]\nPath=%s\nDeletionDate=%s\n"
                        % (_url_quote(p), time.strftime("%Y-%m-%dT%H:%M:%S")))
            shutil.move(p, os.path.join(files_dir, name))
            return {"path": p, "ok": True, "trashName": name}
        except (OSError, shutil.Error) as e:
            try:
                os.unlink(info)
            except OSError:
                pass
            return {"path": p, "ok": False, "error": str(e), "code": _errcode(e)}
    return _bulk(req, one)


def _url_quote(p):
    safe = "/-_.!~*'()"
    out = []
    for ch in p:
        if ch.isalnum() or ch in safe:
            out.append(ch)
        else:
            out.extend("%%%02X" % b for b in ch.encode("utf-8"))
    return "".join(out)


def _url_unquote(s):
    out, i = bytearray(), 0
    while i < len(s):
        if s[i] == "%" and i + 2 < len(s):
            try:
                out.append(int(s[i + 1:i + 3], 16)); i += 3; continue
            except ValueError:
                pass
        out.extend(s[i].encode("utf-8")); i += 1
    return out.decode("utf-8", "replace")


def op_trash_list(_req):
    root, files_dir, info_dir = _trash_dirs()
    items = []
    try:
        names = sorted(os.listdir(files_dir))
    except OSError:
        return {"ok": True, "entries": [], "path": files_dir}
    for name in names[:MAX_ENTRIES]:
        full = os.path.join(files_dir, name)
        try:
            st = os.lstat(full)
        except OSError:
            continue
        e = _entry(name, st, full)
        e["trashName"] = name
        try:
            with open(os.path.join(info_dir, name + ".trashinfo")) as f:
                for line in f:
                    if line.startswith("Path="):
                        e["origin"] = _url_unquote(line[5:].strip())
                    elif line.startswith("DeletionDate="):
                        e["deleted"] = line[13:].strip()
        except OSError:
            pass
        items.append(e)
    return {"ok": True, "entries": items, "path": files_dir}


def op_untrash(req):
    root, files_dir, info_dir = _trash_dirs()
    names = req.get("names") or []
    if not isinstance(names, list) or not names:
        return {"ok": False, "error": "no items", "code": "einval"}
    if len(names) > BULK_MAX:           # refused whole, as in _bulk
        return {"ok": False, "code": "etoomany", "requested": len(names), "limit": BULK_MAX,
                "error": f"too many items in one operation ({len(names)}; limit {BULK_MAX})"}
    results, all_ok = [], True
    for name in names:
        if "/" in name or name in (".", ".."):
            results.append({"path": name, "ok": False, "code": "einval"})
            all_ok = False
            continue
        src = os.path.join(files_dir, name)
        info = os.path.join(info_dir, name + ".trashinfo")
        dst = None
        try:
            with open(info) as f:
                for line in f:
                    if line.startswith("Path="):
                        dst = _url_unquote(line[5:].strip())
        except OSError:
            pass
        if not dst:
            results.append({"path": name, "ok": False, "code": "enoent",
                            "error": "no record of where this came from"})
            all_ok = False
            continue
        try:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            target = _collide_free(dst)
            shutil.move(src, target)
            try:
                os.unlink(info)
            except OSError:
                pass
            results.append({"path": name, "ok": True, "to": target})
        except (OSError, shutil.Error) as e:
            results.append({"path": name, "ok": False, "error": str(e), "code": _errcode(e)})
            all_ok = False
    return {"ok": all_ok, "results": results}


def op_trash_empty(_req):
    root, files_dir, info_dir = _trash_dirs()
    n, errs = 0, []
    for d in (files_dir, info_dir):
        try:
            entries = os.listdir(d)
        except OSError:
            continue
        for name in entries:
            full = os.path.join(d, name)
            try:
                if os.path.isdir(full) and not os.path.islink(full):
                    shutil.rmtree(full)
                else:
                    os.unlink(full)
                if d == files_dir:
                    n += 1
            except OSError as e:
                errs.append(str(e))
    return {"ok": not errs, "removed": n, "error": errs[0] if errs else None}


# ---- X11 window list --------------------------------------------------------
# The desktop polls this every 4s to notice new GUI windows. It used to be
# `wmctrl -l` forked from the MANAGER as this user, which cost 74ms a call:
# subprocess's `user=` argument rules out posix_spawn, so Python falls back to
# fork(), and forking the ~1GB manager copies its page tables. Measured on z20,
# that single poll was 1.37% of a core, burnt almost entirely on process
# creation — the X query itself is 0.4ms.
#
# It lives HERE, in the per-user daemon, rather than being done by root with the
# user's cookie: window titles are user data (they carry file and document
# names), and the rule this codebase keeps relearning is that anything reading
# user data belongs to the process that IS the user, so Unix permissions stay
# the fence. As a bonus there is no fork left to be expensive.
#
# The protocol subset needed is small: connect, authenticate with the display's
# MIT-MAGIC-COOKIE, read _NET_CLIENT_LIST off the root window, then each
# window's title; and to raise or close one, a message to the window manager.
_X_MAX_WINDOWS = 256
_X_MAX_TITLE = 512


def _x_cookie(display, auth=None):
    """This user's MIT-MAGIC-COOKIE-1 for :<display>, or None."""
    path = auth or os.environ.get("XAUTHORITY") or os.path.join(
        os.path.expanduser("~"), ".Xauthority")
    try:
        with open(path, "rb") as f:
            data = f.read(1 << 20)
    except OSError:
        return None
    want = str(display).encode()
    i = 0
    try:
        while i + 2 <= len(data):
            i += 2                                  # family
            vals = []
            for _ in range(4):                      # address, number, name, data
                n = struct.unpack_from(">H", data, i)[0]
                vals.append(data[i + 2:i + 2 + n])
                i += 2 + n
            if vals[2] == b"MIT-MAGIC-COOKIE-1" and vals[1] == want:
                return vals[3]
    except (struct.error, IndexError):
        return None
    return None


def op_xwindows(req):
    """{"op":"xwindows","display":N} -> {"ok":true,"windows":[{id,title}]}

    An unreachable or not-yet-started display is NOT an error: it answers with
    an empty list, exactly as the forked `wmctrl` did by failing. The desktop
    polls this constantly and must not be taught to treat "no display yet" as a
    fault."""
    try:
        display = int(req.get("display"))
    except (TypeError, ValueError):
        return {"ok": False, "error": "display must be a number", "code": "arg"}
    if not 0 <= display <= 65535:
        return {"ok": False, "error": "display out of range", "code": "arg"}
    try:
        return {"ok": True, "windows": _x_list(display)}
    except Exception:
        return {"ok": True, "windows": []}


class _X:
    """One connection to this user's X server, as a context manager. It raises when the display is
    not there or does not let us in."""
    def __init__(self, display, auth=None):
        pad = self._pad
        cookie = _x_cookie(display, auth) or b""
        name = b"MIT-MAGIC-COOKIE-1" if cookie else b""
        self.sock = s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.settimeout(3.0)
            s.connect("/tmp/.X11-unix/X%d" % display)
            s.sendall(struct.pack("<BxHHHHxx", 0x6c, 11, 0, len(name), len(cookie))
                      + pad(name) + pad(cookie))
            head = _recv_exact(s, 8)
            body = _recv_exact(s, struct.unpack_from("<H", head, 6)[0] * 4)
            if head[0] != 1:                            # 0 = refused, 2 = auth needed
                raise OSError("the X server refused the connection")
            vendor_len = struct.unpack_from("<H", body, 16)[0]
            nformats = body[21]
            off = 32 + (vendor_len + 3) // 4 * 4 + 8 * nformats
            self.root = struct.unpack_from("<I", body, off)[0]
        except Exception:
            s.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.sock.close()

    @staticmethod
    def _pad(b):
        return b + b"\0" * (-len(b) % 4)

    def reply(self, payload):
        """The answer to one request: (header, rest). The header of an error starts with 0."""
        self.sock.sendall(payload)
        h = _recv_exact(self.sock, 32)
        extra = struct.unpack_from("<I", h, 4)[0] * 4 if h[0] == 1 else 0
        return h, (_recv_exact(self.sock, extra) if extra else b"")

    def atom(self, name):
        h, _ = self.reply(struct.pack("<BBHHxx", 16, 0, 2 + (len(name) + 3) // 4, len(name))
                          + self._pad(name))
        return struct.unpack_from("<I", h, 8)[0]

    def prop(self, win, a):
        h, b = self.reply(struct.pack("<BBHIIIII", 20, 0, 6, win, a, 0, 0, 1 << 16)) if a else (b"\0", b"")
        if h[0] != 1 or not h[1]:                       # the window is gone, or has no such thing
            return b""
        return b[:struct.unpack_from("<I", h, 16)[0] * (h[1] // 8)]

    def number(self, win, a):
        d = self.prop(win, a)
        return struct.unpack_from("<I", d, 0)[0] if len(d) >= 4 else None

    def clients(self):
        raw = self.prop(self.root, self.atom(b"_NET_CLIENT_LIST"))
        return struct.unpack("<%dI" % (len(raw) // 4), raw)[:_X_MAX_WINDOWS]

    def tell_wm(self, message, win, *data):
        """Ask the window manager for something, the way every pager and taskbar does."""
        event = struct.pack("<BBHII5I", 33, 32, 0, win, self.atom(message), *(data + (0,) * 5)[:5])
        # SendEvent to the root, for whoever holds SubstructureNotify | SubstructureRedirect
        self.sock.sendall(struct.pack("<BBHII", 25, 0, 11, self.root, 0x180000) + event)


def _x_list(display):
    with _X(display) as x:
        utf8, legacy = x.atom(b"_NET_WM_NAME"), x.atom(b"WM_NAME")
        desktop = x.atom(b"_NET_WM_DESKTOP")
        out = []
        for w in x.clients():
            # The WM's own sticky/desktop pseudo-windows are not somebody's app.
            if x.number(w, desktop) == 0xFFFFFFFF:
                continue
            title = x.prop(w, utf8) or x.prop(w, legacy)
            out.append({"id": "0x%08x" % w,
                        "title": title[:_X_MAX_TITLE].decode("utf-8", "replace")})
        return out


def x_sizes(display, auth=None):
    """{window: (pid, width, height)} of the managed windows, for tools/browser-health.py."""
    with _X(display, auth) as x:
        pid, out = x.atom(b"_NET_WM_PID"), {}
        for w in x.clients():
            h, _ = x.reply(struct.pack("<BBHI", 14, 0, 2, w))              # GetGeometry
            if h[0] == 1:
                out[w] = (x.number(w, pid),) + struct.unpack_from("<HH", h, 16)
        return out


def op_xwindow(req):
    """{"op":"xwindow","display":N,"id":"0x...","do":"raise"|"close"} -> {"ok":bool}

    Raising also goes to the window's desktop and maps it. Closing asks: the program may still
    put up its "save changes?"."""
    try:
        display, win, do = int(req.get("display")), int(str(req.get("id")), 16), req.get("do")
    except (TypeError, ValueError):
        return {"ok": False, "error": "bad display or window id", "code": "arg"}
    if not 0 <= display <= 65535 or not 0 < win <= 0xFFFFFFFF or do not in ("raise", "close"):
        return {"ok": False, "error": "bad request", "code": "arg"}
    try:
        with _X(display) as x:
            if win not in x.clients():
                return {"ok": False, "error": "no such window", "code": "enoent"}
            if do == "close":
                x.tell_wm(b"_NET_CLOSE_WINDOW", win)
            else:
                desktop = x.number(win, x.atom(b"_NET_WM_DESKTOP"))
                if desktop not in (None, 0xFFFFFFFF):
                    x.tell_wm(b"_NET_CURRENT_DESKTOP", x.root, desktop)
                x.tell_wm(b"_NET_ACTIVE_WINDOW", win)
                x.sock.sendall(struct.pack("<BBHI", 8, 0, 2, win)          # MapWindow
                               + struct.pack("<BBHIHxxI", 12, 0, 4, win, 64, 0))   # stack: Above
            x.atom(b"_NET_WM_NAME")          # an answer means that all of the above has arrived
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": type(e).__name__, "code": "x"}


def _recv_exact(s, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = s.recv(n - len(buf))
        if not chunk:
            raise OSError("short read from X server")
        buf.extend(chunk)
    return bytes(buf)


OPS = {"home": op_home, "list": op_list, "stat": op_stat, "usage": op_usage,
       "read": op_read, "mkdir": op_mkdir, "rename": op_rename, "move": op_move,
       "copy": op_copy, "delete": op_delete, "search": op_search,
       "hash": op_hash, "trash": op_trash, "trashList": op_trash_list,
       "untrash": op_untrash, "trashEmpty": op_trash_empty,
       "xwindows": op_xwindows, "xwindow": op_xwindow}


# ---- phase 2: streaming (upload / download / zip) ---------------------------

def _send_json(conn, obj):
    try:
        conn.sendall((json.dumps(obj) + "\n").encode("utf-8"))
    except OSError:
        pass


def stream_upload(conn, req, rest):
    """`rest` = bytes already read past the header line. Write to a temp file
    in the destination directory (same filesystem -> atomic rename)."""
    path, err = _abs_or_err(req.get("path"))
    if err:
        return _send_json(conn, err)
    try:
        size = int(req.get("size"))
    except (TypeError, ValueError):
        return _send_json(conn, {"ok": False, "error": "size required", "code": "einval"})
    if size < 0 or size > MAX_UPLOAD:
        return _send_json(conn, {"ok": False, "error": "size out of range", "code": "einval"})
    # Editor saves send the mtime they loaded; a mismatch means the file
    # changed underneath (another device, a shell) -> refuse, let the UI offer
    # reload-or-overwrite instead of silently clobbering.
    if req.get("ifMtime") is not None:
        try:
            cur = int(os.stat(path).st_mtime)
        except FileNotFoundError:
            cur = None
        except OSError as e:
            return _send_json(conn, {"ok": False, "error": str(e), "code": _errcode(e)})
        if cur is not None and cur != int(req["ifMtime"]):
            return _send_json(conn, {"ok": False, "error": "file changed on disk",
                                     "code": "econflict", "mtime": cur})
    d = os.path.dirname(path)
    if req.get("mkdirs"):
        try:
            os.makedirs(d, exist_ok=True)     # folder upload: create the chain
        except OSError as e:
            return _send_json(conn, {"ok": False, "error": str(e), "code": _errcode(e)})
    tmp = None
    got = 0
    try:
        fd, tmp = tempfile.mkstemp(prefix=".vtup-", dir=d)
        with os.fdopen(fd, "wb") as f:
            if rest:
                chunk = rest[:size]
                f.write(chunk)
                got = len(chunk)
            conn.settimeout(30)
            while got < size:
                data = conn.recv(min(1 << 20, size - got))
                if not data:
                    break
                f.write(data)
                got += len(data)
        if got != size:
            os.unlink(tmp)
            return _send_json(conn, {"ok": False, "error": f"short upload ({got}/{size})",
                                     "code": "eio"})
        # Overwriting keeps the ORIGINAL file's mode. mkstemp creates 0600, and
        # os.replace carries the temp file's bits onto the destination — so
        # saving an existing 0755 script in the editor silently un-executed it
        # and dropped group/other access. New files get the umask default.
        try:
            os.chmod(tmp, statmod.S_IMODE(os.stat(path).st_mode))
        except OSError:
            os.chmod(tmp, 0o666 & ~_umask())
        os.replace(tmp, path)
        tmp = None
        return _send_json(conn, {"ok": True, "size": got})
    except OSError as e:
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        return _send_json(conn, {"ok": False, "error": str(e), "code": _errcode(e)})


def stream_download(conn, req):
    path, err = _abs_or_err(req.get("path"))
    if err:
        return _send_json(conn, err)
    try:
        f = open(path, "rb")
        size = os.fstat(f.fileno()).st_size
    except OSError as e:
        return _send_json(conn, {"ok": False, "error": str(e), "code": _errcode(e)})
    with f:
        # `root` (an "Open in Browser" pass): the file that was actually opened
        # must sit inside that folder, with no dot component -- checked on the
        # descriptor, so a symlink in the folder cannot lead out of it.
        root = req.get("root")
        if root and not (statmod.S_ISREG(os.fstat(f.fileno()).st_mode)
                         and _share_fd_inside(f.fileno(), root, resolve=True)):
            return _send_json(conn, {"ok": False, "error": "not allowed", "code": "eperm"})
        # `max`: only the beginning (the table viewer, of a file of gigabytes).
        cap = req.get("max")
        left = min(size, cap) if type(cap) is int and cap >= 0 else None
        _send_json(conn, {"ok": True, "size": size if left is None else left, "total": size,
                          "name": os.path.basename(path)})
        try:
            while left is None or left > 0:
                chunk = f.read(1 << 20 if left is None else min(1 << 20, left))
                if not chunk:
                    break
                conn.sendall(chunk)
                if left is not None:
                    left -= len(chunk)
        except OSError:
            pass


def _share_fd_inside(fd, root, resolve=False):
    """Validate the opened inode, including hidden path components.

    `root` is taken LITERALLY: the manager validated it and passes a real path.
    Re-resolving it here followed whatever the owner had since put in its place,
    so swapping the shared folder for a symlink moved the fence with it.
    `resolve` is for a pass, whose folder is only normalized, not resolved."""
    base = os.path.realpath(root) if resolve else (root.rstrip("/") or "/")
    real = os.readlink(f"/proc/self/fd/{fd}")
    if real != base and not real.startswith(base + os.sep):
        return False
    return not any(p.startswith(".") for p in real[len(base):].split(os.sep) if p)


SHARE_LIST_MAX = 5000


def op_share_list(req):
    """What a public folder link may show of one path: its kind, and for a
    folder its plain files and sub-folders. Opened once, validated by the
    descriptor (so a swapped symlink cannot move it outside `root`); dot names
    and symlinks are never listed. `stat` asks for the kind only."""
    path, err = _abs_or_err(req.get("path"))
    if err:
        return err
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return {"ok": False, "code": "enoent"}
    try:
        st = os.fstat(fd)
        if not _share_fd_inside(fd, req["root"]):
            return {"ok": False, "code": "eperm"}
        if statmod.S_ISREG(st.st_mode):
            return {"ok": True, "kind": "file"}
        if not statmod.S_ISDIR(st.st_mode):
            return {"ok": False, "code": "enoent"}
        if req.get("stat"):
            return {"ok": True, "kind": "dir"}
        entries, index, truncated = [], False, False
        with os.scandir(fd) as it:
            for de in it:
                if de.name.startswith("."):
                    continue
                try:
                    de.name.encode("utf-8")      # a name that cannot be a URL
                except UnicodeEncodeError:
                    continue
                try:
                    est = de.stat(follow_symlinks=False)
                except OSError:
                    continue
                isdir = statmod.S_ISDIR(est.st_mode)
                if not isdir and not statmod.S_ISREG(est.st_mode):
                    continue                      # symlinks, sockets, devices
                if de.name == "index.html" and not isdir:
                    index = True
                if len(entries) >= SHARE_LIST_MAX:
                    truncated = True
                    continue
                entries.append({"name": de.name, "dir": isdir,
                                "size": est.st_size, "mtime": int(est.st_mtime)})
        entries.sort(key=lambda e: (not e["dir"], e["name"].lower()))
        return {"ok": True, "kind": "dir", "entries": entries, "index": index,
                "truncated": truncated}
    except (OSError, KeyError):
        return {"ok": False, "code": "enoent"}
    finally:
        os.close(fd)


OPS["share-list"] = op_share_list


def stream_share_download(conn, req):
    """Public share bytes, opened under this user's own Unix credentials."""
    path, err = _abs_or_err(req.get("path"))
    if err:
        return _send_json(conn, err)
    try:
        # O_NONBLOCK: opening a FIFO read-only otherwise blocks this thread for good.
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(f.fileno())
            if not statmod.S_ISREG(st.st_mode) or not _share_fd_inside(f.fileno(), req["root"]):
                return _send_json(conn, {"ok": False, "code": "eperm"})
            size = st.st_size
            start, end, partial = 0, size - 1, False
            value = (req.get("range") or "").strip()
            if value:
                import re
                m = re.fullmatch(r"bytes=(\d*)-(\d*)", value)
                if m and (m.group(1) or m.group(2)):
                    if not m.group(1):
                        start = max(0, size - int(m.group(2)))
                    else:
                        start = int(m.group(1))
                        end = int(m.group(2)) if m.group(2) else size - 1
                    if start > end or start >= max(size, 1):
                        return _send_json(conn, {"ok": False, "code": "erange", "total": size})
                    end = min(end, size - 1)
                    partial = True
            length = max(0, end - start + 1)
            _send_json(conn, {"ok": True, "size": length, "total": size,
                              "start": start, "end": end, "partial": partial})
            if req.get("head"):
                return
            f.seek(start)
            remaining = length
            while remaining:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    break
                conn.sendall(chunk)
                remaining -= len(chunk)
    except (OSError, KeyError, ValueError):
        return _send_json(conn, {"ok": False, "code": "enoent"})


def stream_share_zip(conn, req):
    """Build a bounded public archive as the owner, opening each member once."""
    path, err = _abs_or_err(req.get("path"))
    if err:
        return _send_json(conn, err)
    try:
        dirfd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            inside = _share_fd_inside(dirfd, req["root"])
        finally:
            os.close(dirfd)
        if not inside:
            return _send_json(conn, {"ok": False, "code": "eperm"})
        count = total = 0
        top = os.path.basename(path.rstrip("/")) or "share"
        with tempfile.TemporaryFile() as tmp:
            with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as z:
                for root, dirs, files in os.walk(path):
                    dirs[:] = [d for d in dirs if not d.startswith(".")]
                    for name in files:
                        if name.startswith("."):
                            continue
                        member = os.path.join(root, name)
                        try:
                            fd = os.open(member, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                            with os.fdopen(fd, "rb") as f:
                                st = os.fstat(f.fileno())
                                if not statmod.S_ISREG(st.st_mode) or not _share_fd_inside(f.fileno(), req["root"]):
                                    continue
                                count += 1
                                total += st.st_size
                                if count > int(req["max_files"]) or total > int(req["max_bytes"]):
                                    return _send_json(conn, {"ok": False, "code": "etoobig"})
                                arcname = os.path.join(top, os.path.relpath(member, path))
                                with z.open(arcname, "w") as out:
                                    shutil.copyfileobj(f, out, 65536)
                        except OSError:
                            continue
            size = tmp.tell()
            tmp.seek(0)
            _send_json(conn, {"ok": True, "size": size})
            while True:
                chunk = tmp.read(65536)
                if not chunk:
                    break
                conn.sendall(chunk)
    except (OSError, KeyError, ValueError):
        return _send_json(conn, {"ok": False, "code": "enoent"})


def stream_zip(conn, req):
    paths = req.get("paths") or []
    if not isinstance(paths, list) or not paths:
        return _send_json(conn, {"ok": False, "error": "no items", "code": "einval"})
    for p in paths:
        if not p.startswith("/") or not os.path.lexists(p):
            return _send_json(conn, {"ok": False, "error": f"missing: {p}", "code": "enoent"})
    base = os.path.basename(paths[0].rstrip("/")) if len(paths) == 1 else "files"
    _send_json(conn, {"ok": True, "name": base + ".zip"})
    # Stream python-zipfile straight onto the socket (size unknown up front).
    sock_file = conn.makefile("wb")
    try:
        with zipfile.ZipFile(sock_file, "w", zipfile.ZIP_DEFLATED) as zf:
            for p in paths:
                root = os.path.dirname(p.rstrip("/"))
                if os.path.isdir(p):
                    for dirpath, _dirs, files in os.walk(p):
                        for fn in files:
                            full = os.path.join(dirpath, fn)
                            try:
                                zf.write(full, os.path.relpath(full, root))
                            except OSError:
                                pass       # unreadable entry: skip, keep the archive
                else:
                    try:
                        zf.write(p, os.path.relpath(p, root))
                    except OSError:
                        pass
        sock_file.flush()
    except (OSError, ValueError):
        pass
    finally:
        try:
            sock_file.close()
        except OSError:
            pass



def handle(conn):
    conn.settimeout(10)
    buf = bytearray()
    # Header ends at the first newline (streaming ops carry raw bytes after
    # it) or EOF (plain JSON ops, client half-closes).
    while len(buf) <= MAX_REQ:
        try:
            chunk = conn.recv(65536)
        except socket.timeout:
            break
        if not chunk:
            break
        buf.extend(chunk)
        if b"\n" in buf:
            break
    nl = buf.find(b"\n")
    header = bytes(buf if nl < 0 else buf[:nl])
    rest = b"" if nl < 0 else bytes(buf[nl + 1:])
    try:
        req = json.loads(header.decode("utf-8", "replace"))
        op = req.get("op")
        if op == "upload":
            return stream_upload(conn, req, rest)
        if op == "download":
            return stream_download(conn, req)
        if op == "share-download":
            return stream_share_download(conn, req)
        if op == "share-zip":
            return stream_share_zip(conn, req)
        if op == "zip":
            return stream_zip(conn, req)
        fn = OPS.get(op)
        resp = fn(req) if fn else {"ok": False, "error": "unknown op", "code": "einval"}
    except Exception as e:  # never die on a bad request
        resp = {"ok": False, "error": str(e), "code": "einval"}
    try:
        conn.sendall(json.dumps(resp).encode("utf-8"))
    except OSError:
        pass


def main():
    sock_path = None
    args = sys.argv[1:]
    if "--sock" in args:
        sock_path = args[args.index("--sock") + 1]
    if not sock_path:
        print("usage: fileagent.py --sock <path>", file=sys.stderr)
        return 2
    try:
        os.unlink(sock_path)
    except FileNotFoundError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(sock_path)
    os.chmod(sock_path, 0o600)      # owner (the user) + root only
    my_ino = os.stat(sock_path).st_ino      # so shutdown only unlinks OUR socket
    srv.listen(16)
    srv.settimeout(5)
    last = time.monotonic()
    try:
        while True:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                if time.monotonic() - last > IDLE_EXIT:
                    break           # idle — exit; the manager respawns on demand
                continue
            last = time.monotonic()
            with conn:
                handle(conn)
    finally:
        # Only remove the socket if it is still OURS. On idle exit the manager
        # may already have started a replacement that re-bound this path; the
        # old process then deleted the LIVE socket, leaving the unit "active"
        # with nothing listening and every /api/fs/* at 502 until something
        # restarted it by hand.
        try:
            if os.stat(sock_path).st_ino == my_ino:
                os.unlink(sock_path)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
