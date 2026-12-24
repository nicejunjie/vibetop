"""/api/push and Claude reset alerts."""
import json

from ..core.identity import _ctx_user
from ..services.notifications import _push, _reset_alerts_status


class NotificationsRoutes:
    def _handle_push(self, action):
        # subscribe   {subscription: PushSubscription.toJSON()} -- this browser wants notices
        # unsubscribe {endpoint}                                -- and no longer does
        # test        {}                                        -- send one now, report per service
        body = self._read_body(8192)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        user = _ctx_user()
        if action == "subscribe":
            err = _push.subscribe(user, data.get("subscription"), self.headers.get("User-Agent", ""))
            if err:
                return self._json(400, {"error": err})
        elif action == "unsubscribe":
            _push.unsubscribe(user, str(data.get("endpoint") or ""))
        else:
            sent = _push.send(user, {"title": "Vibetop notifications are on",
                                     "body": "You will hear when a terminal needs you.",
                                     "tag": "vt-test", "n": 0, "kind": "test"})
            return self._json(200, {"ok": True, "sent": [
                {"service": h, "status": st, "device": dev} for h, st, dev in sent]})
        return self._json(200, {"ok": True, "subscriptions": len(_push.subscriptions(user))})

    def _handle_reset_alerts(self, save=False):
        user = self._require_authed()
        if not user:
            return
        enabled = None
        if save:
            body = self._read_body(1024)
            try:
                data = json.loads(body) if body else None
            except ValueError:
                data = None
            if not isinstance(data, dict) or type(data.get("enabled")) is not bool:
                return self._json(400, {"error": "enabled must be a boolean"})
            enabled = data["enabled"]
        return self._json(200, _reset_alerts_status(user, enabled))
