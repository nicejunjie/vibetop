"""Public Claude reset announcements from the independent Claude Resets tracker."""
import json
import re
import urllib.request
from datetime import date, datetime, timezone

SOURCE = "https://clauderesets.com"
POLL_SEC = 300
DAY = 86400
MAX_REPLY = 256 * 1024
_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,127}")


def _timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return int(dt.timestamp()) if dt.tzinfo else None
    except (ValueError, OverflowError):
        return None


def _date(value):
    if not isinstance(value, str):
        return None
    try:
        return date.fromisoformat(value) if len(value) == 10 else None
    except ValueError:
        return None


def _midnight(day):
    return int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp())


def _announcement(row, kind, now):
    if not isinstance(row, dict) or row.get("event_status") != "confirmed":
        return None
    slug, headline = row.get("id"), row.get("title")
    if (row.get("kind") != kind or not isinstance(slug, str) or not _ID.fullmatch(slug)
            or not isinstance(headline, str) or not headline.strip()):
        return None
    expires_at = expires_on = None
    if kind == "credit":
        offer = row.get("reset_offer")
        if not isinstance(offer, dict):
            return None
        expires_at = _timestamp(offer.get("expires_at"))
        expires_on = _date(offer.get("expires_on"))
        # The source lists active credits. For date-only deadlines, keep the
        # date as supplied and allow for the last timezone to reach midnight.
        until = expires_at or (_midnight(expires_on) + 36 * 3600 if expires_on else None)
        if until is None:
            until = now + DAY
    else:
        announced_on = _date(row.get("announced_on"))
        applied = (_timestamp(row.get("effective_at")) or _timestamp(row.get("announced_at"))
                   or (_midnight(announced_on) if announced_on else None))
        if applied is None or applied > now:
            return None
        until = applied + 2 * DAY
    if until <= now:
        return None
    return {"id": slug, "type": "offer" if kind == "credit" else "applied",
            "title": " ".join(headline.split())[:150], "url": SOURCE + "/resets/" + slug,
            "expires_at": expires_at, "expires_on": expires_on.isoformat() if expires_on else None,
            "until": until}


def announcements(raw, now):
    data = raw.get("data") if isinstance(raw, dict) else None
    if not isinstance(data, dict) or not isinstance(data.get("reset_offers"), list):
        raise ValueError("unexpected reset tracker response")
    out = {}
    for row in data["reset_offers"][:64]:
        notice = _announcement(row, "credit", now)
        if notice:
            out[notice["id"]] = notice
    applied = _announcement(data.get("latest_reset"), "usage_reset", now)
    if applied:
        out[applied["id"]] = applied
    return list(out.values())


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch(now):
    req = urllib.request.Request(SOURCE + "/api/v1/status", headers={
        "Accept": "application/json", "User-Agent": "Vibetop/Claude-reset-alerts"})
    with urllib.request.build_opener(_NoRedirect).open(req, timeout=10) as reply:
        data = reply.read(MAX_REPLY + 1)
    if len(data) > MAX_REPLY:
        raise ValueError("reset tracker response too large")
    return announcements(json.loads(data), now)


def event(offer, now):
    if offer["expires_at"]:
        expiry = datetime.fromtimestamp(offer["expires_at"], timezone.utc)
        detail = expiry.strftime("Ends %b %d at %H:%M UTC. ")
    elif offer["expires_on"]:
        detail = "Ends %s. " % offer["expires_on"]
    else:
        detail = ""
    title = "Claude free reset announced" if offer["type"] == "offer" else "Claude limit reset announced"
    return {"kind": "claude_reset", "reset_id": offer["id"], "t": int(now), "title": title,
            "body": offer["title"].rstrip(".") + ". " + detail + "Check your account in Claude Usage."}
