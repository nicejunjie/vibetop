"""/api/share and the public /s/ pages."""
import json
import os
import posixpath
import pwd
import re
import secrets
import stat
import tempfile
import time
import urllib.parse
import zipfile

from ..core.files import _content_disposition, _stat_readable_by
from ..core.identity import APP_USER, _ctx_user
from ..core.logs import log
from ..services.fileagent import _ensure_fileagent, _fs_connect, _fs_read_header
from ..services.office import _office_cache_dir
from ..services.shares import (
    SHARE_DEFAULT_TTL_DAYS, SHARE_MAX, SHARE_PUBLIC_BASE, SHARE_SITE_CSP,
    SHARE_ZIP_MAX_BYTES, SHARE_ZIP_MAX_FILES, _ShareTooBig, _ZipBusy, _read_shares,
    _safe_share_target, _share_content, _share_extra_target, _share_listing_html,
    _share_ls, _share_prune, _share_root, _shares_lock, _write_shares, _zip_slot,
)


class SharesRoutes:
    # ---- public share links (Files app) -------------------------------------
    def _share_url(self, token):
        """Public URL for a token: SHARE_PUBLIC_BASE if set, else derived from the
        request Host + X-Forwarded-Proto so the link matches how you reached the
        app (tunnel host over the tunnel, LAN IP on the LAN)."""
        if SHARE_PUBLIC_BASE:
            return SHARE_PUBLIC_BASE + "/s/" + token
        host = self.headers.get("Host", "") or "127.0.0.1"
        proto = self.headers.get("X-Forwarded-Proto") or "http"
        return "%s://%s/s/%s" % (proto, host, token)

    def _handle_share_create(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # POST /api/share {path, ttl(days)} -> mint a public read-only link.

        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        rel = (data.get("path") or "").strip()
        owner = _ctx_user()
        root, target, kind = None, None, None
        if rel.startswith("/"):
            # AN ABSOLUTE PATH MEANS THAT PATH. It used to be read as
            # home-relative first, so sharing /etc/hosts published ~/etc/hosts
            # when one existed: a different file from the one selected.
            home_real = os.path.realpath(_share_root(owner))
            try:
                real = os.path.realpath(rel)
            except ValueError:
                real = ""
            if real.startswith(home_real + os.sep):
                rel = real[len(home_real) + 1:]
                target, kind = _safe_share_target(rel, owner)
            else:
                root, xrel = _share_extra_target(rel, owner)
                if root:
                    target, kind = _safe_share_target(xrel, owner, root=root)
                    rel = xrel
        else:
            target, kind = _safe_share_target(rel, owner)
        if kind == "dir" and target and not _share_ls(target, target, owner, True).get("ok"):
            target = None                       # the owner cannot open it
        if not target:
            return self._json(400, {"error": "not shareable: must be a file or folder "
                                             "under home or an allowed share location, "
                                             "and not a dotfile"})
        ttl = data.get("ttl", SHARE_DEFAULT_TTL_DAYS)
        try:
            ttl = float(ttl)
        except (TypeError, ValueError):
            ttl = SHARE_DEFAULT_TTL_DAYS
        if ttl != ttl or ttl > 3650:               # NaN, or beyond ten years
            return self._json(400, {"error": "ttl out of range"})
        now = time.time()
        expires = 0 if ttl <= 0 else now + ttl * 86400
        token = secrets.token_urlsafe(16)          # 128-bit unguessable capability
        name = os.path.basename(target.rstrip("/")) or "share"
        with _shares_lock:
            reg = _read_shares()
            _share_prune(reg, now)
            # Each owner has their own allowance, and reaching it is refused
            # rather than evicting: the cap used to be global and evict the
            # oldest link whoever owned it, so one user creating links deleted
            # another user's.
            mine = sum(1 for e in reg.values()
                       if isinstance(e, dict) and e.get("owner", APP_USER) == owner)
            if mine >= SHARE_MAX:
                _write_shares(reg)
                return self._json(409, {"error": "too many share links — revoke one first"})
            reg[token] = {"rel": rel.lstrip("/"), "name": name, "kind": kind,
                          "owner": owner, "created": now, "expires": expires, "hits": 0}
            if root:
                reg[token]["root"] = root
            _write_shares(reg)
        log.info("share created: %s (%s) token=%s… expires=%s",
                 name, kind, token[:6], int(expires))
        return self._json(200, {"token": token, "url": self._share_url(token),
                                "name": name, "kind": kind, "expires": int(expires)})

    def _handle_share_list(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET /api/share/list -> active shares (authed; for the manage UI).
        now = time.time()
        with _shares_lock:
            reg = _read_shares()
            _share_prune(reg, now)
            _write_shares(reg)
            me = _ctx_user()
            items = [{
                "token": tok,
                "url": self._share_url(tok),
                "name": ent.get("name", ""),
                "rel": ent.get("rel", ""),
                "kind": ent.get("kind", "file"),
                "created": int(ent.get("created", 0)),
                "expires": int(ent.get("expires", 0)),
                "hits": int(ent.get("hits", 0)),
            } for tok, ent in reg.items()
                if isinstance(ent, dict) and ent.get("owner", APP_USER) == me]
        items.sort(key=lambda x: x["created"], reverse=True)
        return self._json(200, {"shares": items})

    def _handle_share_update(self):
        """POST /api/share/update {token, ttl(days)} -- give one of the caller's
        own links a new lifetime, counted from now. The URL does not change, so
        a link already sent out keeps working (or stops) without re-sending."""
        if not self._require_authed():
            return
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
            ttl = float(data.get("ttl"))
        except (ValueError, TypeError, AttributeError):
            return self._json(400, {"error": "ttl (days) is required"})
        if ttl != ttl or ttl > 3650:                 # NaN, or beyond ten years
            return self._json(400, {"error": "ttl out of range"})
        token = str(data.get("token") or "").strip()
        now = time.time()
        expires = 0 if ttl <= 0 else now + ttl * 86400
        with _shares_lock:
            reg = _read_shares()
            _share_prune(reg, now)
            ent = reg.get(token)
            if not isinstance(ent, dict) or ent.get("owner", APP_USER) != _ctx_user():
                _write_shares(reg)
                return self._json(404, {"error": "no such link"})
            ent["expires"] = expires
            _write_shares(reg)
        return self._json(200, {"ok": True, "token": token, "expires": int(expires)})

    def _handle_share_revoke(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # POST /api/share/revoke {token}
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        token = (data.get("token") or "").strip()
        removed = False
        with _shares_lock:
            reg = _read_shares()
            # Only the owner may revoke their own link.
            if token in reg and reg[token].get("owner", APP_USER) == _ctx_user():
                del reg[token]
                removed = True
            _share_prune(reg)
            _write_shares(reg)
        return self._json(200, {"ok": True, "removed": removed})

    def _share_safety_headers(self, site=False, active=False, listing=False):
        # The file is served from the app's OWN origin, so neutralize any active
        # content: nosniff + a null/sandbox CSP mean a shared .html/.svg can't run
        # JS in-origin even if a browser tried to render it.
        #
        # A folder site is the one place a page MAY run (`active`), and then only
        # in an opaque origin (SHARE_SITE_CSP has no allow-same-origin): it can
        # reach neither vibetop nor a visitor's session. Its assets are public to
        # anyone holding the link, so they are readable cross-origin -- that is
        # what lets the sandboxed page fetch its own data files.
        self.send_header("X-Content-Type-Options", "nosniff")
        if active:
            csp = SHARE_SITE_CSP
        elif listing:
            csp = "default-src 'none'; style-src 'unsafe-inline'; sandbox allow-downloads"
        else:
            csp = "default-src 'none'; sandbox"
        self.send_header("Content-Security-Policy", csp)
        if site:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "private, no-store")

    def _handle_share_serve(self):
        # GET/HEAD /s/<token>[?dl=1] -- PUBLIC, no auth; the token is the only gate.
        parsed = urllib.parse.urlparse(self.path)
        token = parsed.path[len("/s/"):].split("/")[0]
        if not re.match(r"^[A-Za-z0-9_-]{8,64}$", token or ""):
            return self.send_error(404)
        force_dl = "dl" in urllib.parse.parse_qs(parsed.query)
        now = time.time()
        ent = None
        with _shares_lock:
            reg = _read_shares()
            before = len(reg)
            _share_prune(reg, now)
            e = reg.get(token)
            changed = len(reg) != before
            if isinstance(e, dict):
                ent = dict(e)
                # count a fresh visit: not each range, not each file of a folder site
                if not self.headers.get("Range") and parsed.path.rstrip("/") == "/s/" + token:
                    reg[token]["hits"] = int(e.get("hits", 0)) + 1
                    changed = True
            if changed:
                _write_shares(reg)
        if ent is None:
            return self.send_error(404)
        # Re-validate the target on every fetch (moved/replaced/now-dotfile -> 404),
        # fenced to the OWNER's home (this request is cookieless/public).
        owner = ent.get("owner", APP_USER)
        target, kind = _safe_share_target(ent.get("rel", ""), owner, root=ent.get("root"))
        if not target or kind != ent.get("kind", "file"):
            return self.send_error(404)
        if kind == "dir":
            return self._serve_share_site(target, ent.get("name") or "share", owner, token,
                                          parsed, force_dl)
        if parsed.path != "/s/" + token:
            return self.send_error(404)          # a file share has nothing beneath it
        return self._serve_share_file(target, ent.get("name") or os.path.basename(target),
                                      force_dl, self.headers.get("Range"),
                                      base=os.path.realpath(ent.get("root") or _share_root(owner)),
                                      owner=owner)

    def _serve_share_site(self, target, name, owner, token, parsed, force_dl):
        """A shared folder as a read-only site: its index.html or a listing at
        the root, any file beneath it by path. `target` is both the folder and
        the fence -- nothing outside it, no dot names, no symlinks out."""
        sub = parsed.path[len("/s/") + len(token):]
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        if sub in ("", "/") and "zip" in query:
            return self._serve_share_zip(target, name, owner, token=token)
        if sub == "":
            self.send_response(302)              # relative links need the slash
            self.send_header("Location", "/s/" + token + "/")
            self.send_header("Content-Length", "0")
            self._share_safety_headers()
            self.end_headers()
            return
        try:
            rel = urllib.parse.unquote(sub, errors="strict")
        except (UnicodeDecodeError, ValueError):
            return self.send_error(404)
        norm = posixpath.normpath(rel)
        if "\x00" in rel or any(seg.startswith(".") for seg in norm.split("/") if seg):
            return self.send_error(404)
        path = target if norm == "/" else target + norm
        rng = self.headers.get("Range")
        if not rel.endswith("/"):
            kind = _share_ls(path, target, owner, True).get("kind")
            if kind == "file":
                return self._serve_share_file(path, os.path.basename(path), force_dl, rng,
                                              base=target, owner=owner, site=True)
            if kind != "dir":
                return self.send_error(404)
            self.send_response(302)
            self.send_header("Location", "./" if norm == "/" else
                             urllib.parse.quote(os.path.basename(path)) + "/")
            self.send_header("Content-Length", "0")
            self._share_safety_headers()
            self.end_headers()
            return
        listing = _share_ls(path, target, owner)
        if not listing.get("ok") or listing.get("kind") != "dir":
            return self.send_error(404)
        if listing.get("index"):
            return self._serve_share_file(path.rstrip("/") + "/index.html", "index.html", False,
                                          rng, base=target, owner=owner, site=True)
        body = _share_listing_html(name, norm, listing)
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._share_safety_headers(listing=True)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _serve_share_agent(self, path, name, owner, kind, force_dl=False, range_hdr=None,
                           base=None, site=False):
        """Stream a public share from the owner's agent, where OS permissions apply."""
        ok, _err = _ensure_fileagent(owner)
        if not ok:
            return self.send_error(503)
        req = {"op": "share-download" if kind == "file" else "share-zip",
               "path": path, "root": base or os.path.realpath(_share_root(owner)),
               "head": self.command == "HEAD"}
        if kind == "file":
            req["range"] = range_hdr or ""
        else:
            req.update(max_files=SHARE_ZIP_MAX_FILES, max_bytes=SHARE_ZIP_MAX_BYTES)
        s = _fs_connect(owner, req)
        if not s:
            return self.send_error(503)
        started = False
        try:
            if kind == "dir":
                # The agent sends its header only once the whole archive exists;
                # _fs_connect's 30s would drop any folder that takes longer.
                s.settimeout(3600)
            head, rest = _fs_read_header(s)
            started = True
            if not head.get("ok"):
                if head.get("code") == "erange":
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % head.get("total", 0))
                    self.end_headers()
                    return
                return self.send_error(413 if head.get("code") == "etoobig" else 404)
            active = False
            if kind == "dir":
                ctype, inline = "application/zip", False
                name = (name or "share") + ".zip"
            else:
                ctype, inline, active = _share_content(name, force_dl, site)
            partial = bool(head.get("partial"))
            self.send_response(206 if partial else 200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(head["size"]))
            self.send_header("Accept-Ranges", "bytes" if kind == "file" else "none")
            if partial:
                self.send_header("Content-Range", "bytes %d-%d/%d" %
                                 (head["start"], head["end"], head["total"]))
            self.send_header("Content-Disposition", _content_disposition(name, inline))
            self._share_safety_headers(site=site, active=active)
            self.end_headers()
            if self.command == "HEAD":
                return
            remaining = head["size"]
            if rest:
                self.wfile.write(rest[:remaining])
                remaining -= len(rest[:remaining])
            while remaining > 0:
                chunk = s.recv(min(65536, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)
        except (OSError, BrokenPipeError, ConnectionError):
            if not started:                     # the agent never answered
                try:
                    self.send_error(504)
                except OSError:
                    pass
        finally:
            s.close()

    def _serve_share_file(self, path, name, force_dl, range_hdr, base=None, owner=None,
                          site=False):
        if owner and os.geteuid() == 0:
            return self._serve_share_agent(path, name, owner, "file", force_dl,
                                           range_hdr, base, site=site)
        # OPEN ONCE, THEN VALIDATE THE DESCRIPTOR. `_safe_share_target` fences the
        # path correctly, but it returns a PATH — and this then resolved that path
        # twice more (getsize, open), as root, with every component under the
        # OWNER's control. Between the check and the open the owner can swap a
        # directory component for a symlink, hammering their own cookieless /s/
        # link, and root opens whatever it now points at. (The `limit_req` on /s/
        # is no bound: a local user reaches 127.0.0.1:7680 directly.)
        #
        # An fd cannot be swapped underneath us. `/proc/self/fd/N` gives the TRUE
        # path of the file actually opened, after every symlink — so validating
        # THAT against the fence, and serving from the same descriptor, closes the
        # window instead of narrowing it.
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        except OSError:
            return self.send_error(404)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise OSError("not a regular file")
            if base is not None:
                real = os.readlink("/proc/self/fd/%d" % fd)
                if real != base and not real.startswith(base + os.sep):
                    log.warning("share: opened %s resolved OUTSIDE the fence (%s)",
                                path, real)
                    raise OSError("outside the fence")
            size = st.st_size
        except OSError:
            os.close(fd)
            return self.send_error(404)
        ctype, inline, active = _share_content(name, force_dl, site)
        start, end, partial = 0, size - 1, False
        if range_hdr:
            m = re.match(r"bytes=(\d*)-(\d*)$", range_hdr.strip())
            if m and (m.group(1) or m.group(2)):
                if m.group(1) == "":
                    start, end = max(0, size - int(m.group(2))), size - 1
                else:
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else size - 1
                if start > end or start >= max(size, 1):
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.end_headers()
                    return
                end = min(end, size - 1)
                partial = True
        length = end - start + 1
        self.send_response(206 if partial else 200)
        # inline only for the safe allowlist; everything else downloads as octet-stream
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Disposition", _content_disposition(name, inline))
        self._share_safety_headers(site=site, active=active)
        self.end_headers()
        if self.command == "HEAD":
            os.close(fd)
            return
        try:
            f = os.fdopen(fd, "rb")             # the SAME descriptor we validated
        except OSError:
            os.close(fd)                        # fdopen did not take ownership
            return
        try:
            with f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (OSError, BrokenPipeError, ConnectionError):
            pass

    def _serve_share_zip(self, absdir, name, owner=None, token=None):
        # A shared FOLDER -> an on-the-fly .zip (built to a temp file on disk, then
        # streamed). Skips dotfiles/dot-dirs and any symlink escaping the owner's root.
        #
        # HEAD ANSWERS WITHOUT BUILDING. The `self.command == "HEAD"` check used to
        # sit AFTER the walk, the compression and the getsize — so a request that
        # costs a client one packet cost the shared root manager a full archive of
        # a tree up to 50k files / 10 GiB. A HEAD on a folder share now reports the
        # type and that the length is unknown, which is what an on-the-fly archive
        # honestly is.
        if self.command == "HEAD":
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition",
                             _content_disposition((name or "share") + ".zip"))
            self.send_header("Accept-Ranges", "none")
            self._share_safety_headers()
            self.end_headers()
            return
        if owner and os.geteuid() == 0:
            try:
                with _zip_slot(token):
                    # The folder is its own fence: right for a share outside
                    # home too, where the home root matched nothing.
                    return self._serve_share_agent(absdir, name, owner, "dir", base=absdir)
            except _ZipBusy:
                self.send_response(503)
                self.send_header("Retry-After", "10")
                self.end_headers()
                return
        base = os.path.realpath(absdir)        # the folder is its own fence
        tmpdir = _office_cache_dir(owner)
        try:
            os.makedirs(tmpdir, exist_ok=True)
        except OSError:
            tmpdir = None
        try:
            gate = _zip_slot(token).__enter__()
        except _ZipBusy as e:
            # 503 + Retry-After, not a queue: a waiting thread is still a held
            # thread, and the point is to stop one link occupying the manager.
            self.send_response(503)
            self.send_header("Retry-After", "10")
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self._share_safety_headers()
            self.end_headers()
            self.wfile.write(("Archive busy (%s) — retry in a few seconds.\n"
                              % e).encode())
            return
        fd, tmppath = tempfile.mkstemp(prefix=".share-", suffix=".zip", dir=tmpdir)
        os.close(fd)
        try:
            total = count = 0
            top = os.path.basename(absdir.rstrip("/")) or "share"
            with zipfile.ZipFile(tmppath, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as z:
                try:
                    _pw = pwd.getpwnam(owner)
                    _owner_uid = _pw.pw_uid
                    _owner_gids = set(os.getgrouplist(owner, _pw.pw_gid))
                except (KeyError, OSError):
                    _owner_uid, _owner_gids = -1, set()   # unknown -> nothing readable
                for root, dirs, files in os.walk(absdir):
                    dirs[:] = [d for d in dirs if not d.startswith(".")]
                    for fn in files:
                        if fn.startswith("."):
                            continue
                        p = os.path.join(root, fn)
                        if os.path.islink(p):
                            continue
                        rp = os.path.realpath(p)
                        if rp != base and not rp.startswith(base + os.sep):
                            continue            # escaped the fence
                        if not os.path.isfile(rp):
                            continue
                        try:
                            st = os.stat(rp)
                        except OSError:
                            continue
                        # Same rule as a single-file share: the fence proves the
                        # path is inside the owner's home, not that the owner can
                        # READ it. Without this, a 0600 file another tenant left
                        # in a world-writable directory of the owner's home was
                        # zipped up and served over a cookieless public URL.
                        if not _stat_readable_by(st, _owner_uid, _owner_gids):
                            continue
                        sz = st.st_size
                        count += 1
                        total += sz
                        if count > SHARE_ZIP_MAX_FILES or total > SHARE_ZIP_MAX_BYTES:
                            raise _ShareTooBig()
                        try:
                            z.write(rp, os.path.join(top, os.path.relpath(p, absdir)))
                        except OSError:
                            continue
            zsize = os.path.getsize(tmppath)
            fn = (name or "share") + ".zip"
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Length", str(zsize))
            self.send_header("Content-Disposition", _content_disposition(fn))
            self._share_safety_headers()
            self.end_headers()
            with open(tmppath, "rb") as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except _ShareTooBig:
            self.send_error(413, "Folder too large to share as a zip")
        except (OSError, BrokenPipeError, ConnectionError):
            pass
        finally:
            # Both the slot and the temp file must be released even when the
            # client disconnects mid-stream — otherwise a few aborted downloads
            # wedge the gate closed for everyone.
            gate.__exit__(None, None, None)
            try:
                os.unlink(tmppath)
            except OSError:
                pass
