"""/api/notes."""
import json
import os

from ..core.files import _atomic_write, _chown_app
from ..core.logs import log
from ..services.notes import (
    _note_file, _note_revision, _notes_dir, _notes_lock, _read_note, _read_notes_index,
    _safe_note_id, _write_notes_index,
)


class NotesRoutes:
    def _handle_notes_save(self):
        # POST {id, content, rev}. Match the exact body the editor started from.
        # A content hash keeps the Markdown file authoritative across restarts.
        body = self._read_body(1048576)
        if body is None:
            self._json(400, {"error": "invalid or too-large body (1MB max)"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        nid = data.get("id") or "1"
        if not _safe_note_id(nid):
            return self._json(400, {"error": "bad note id"})
        content = data.get("content", "")
        if not isinstance(content, str):
            return self._json(400, {"error": "content must be a string"})
        try:
            rev = _note_revision(content)
        except UnicodeEncodeError:
            return self._json(400, {"error": "invalid note text"})
        try:
            with _notes_lock:
                current = _read_note(nid)
                if "rev" not in data or (data["rev"] != current["rev"] and rev != current["rev"]):
                    return self._json(409, {"ok": False, "conflict": True, **current})
                if rev != current["rev"]:
                    os.makedirs(_notes_dir(), exist_ok=True)
                    _chown_app(_notes_dir())
                    _atomic_write(_note_file(nid), content)
        except (OSError, UnicodeError):
            log.exception("could not save note")
            return self._json(500, {"error": "could not save note"})
        self._json(200, {"ok": True, "rev": rev})

    def _handle_notes_tabs(self):
        # POST {tabs:[{id,name}], active} — the client owns the tab list; we store
        # it (order/names/active) and DELETE note files whose tab was closed.
        body = self._read_body(65536)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        raw = data.get("tabs")
        if not isinstance(raw, list) or not raw:
            return self._json(400, {"error": "tabs must be a non-empty list"})
        if len(raw) > 64:
            return self._json(400, {"error": "at most 64 notes"})
        tabs, seen = [], set()
        for t in raw:
            if not isinstance(t, dict):
                continue
            nid = t.get("id")
            if not _safe_note_id(nid) or nid in seen:
                continue
            seen.add(nid)
            tabs.append({"id": nid, "name": (str(t.get("name") or "Note"))[:64]})
        if not tabs:
            return self._json(400, {"error": "no valid tabs"})
        active = data.get("active")
        if not (_safe_note_id(active) and active in seen):
            active = tabs[0]["id"]
        with _notes_lock:
            current = _read_notes_index()
            rev = current.get("rev", 0)
            if type(data.get("rev")) is not int or data["rev"] != rev:
                return self._json(409, {"ok": False, "conflict": True, **current})
            removed = {t["id"] for t in current["tabs"]} - seen
            os.makedirs(_notes_dir(), exist_ok=True)
            _chown_app(_notes_dir())
            _write_notes_index({"tabs": tabs, "active": active, "rev": rev + 1})
            # Delete only explicitly removed tabs, never an unindexed/in-flight body.
            for nid in removed:
                try:
                    os.remove(_note_file(nid))
                except OSError as error:
                    log.warning("closed note cleanup failed: %s", error)
        self._json(200, {"ok": True, "tabs": tabs, "active": active, "rev": rev + 1})
