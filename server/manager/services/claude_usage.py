"""Claude plan-usage strip."""
import json
import os
import subprocess
import threading
import time
from datetime import datetime

from ..core.files import _atomic_write
from ..core.identity import OPERATOR
from ..core.logs import log
from ..core.units import _unit_definitely_dead
from ..core.user_files import _read_user_text

# ---- Claude plan-usage strip (opt-in) --------------------------------------
# There is no API to *query* Max-plan usage; the numbers exist only as
# `anthropic-ratelimit-unified-*` response headers on live API calls. The opt-in
# vibetop-claude-proxy pass-through captures them to CLAUDE_USAGE_FILE. Turning
# the feature ON starts that proxy AND adds ANTHROPIC_BASE_URL to the user's
# Claude settings so Claude Code routes through it; OFF removes both. Nothing
# routes through the proxy while the feature is off.
# Both follow OPERATOR (the human whose Claude Code is observed), NOT APP_USER —
# once APP_USER is the `vibetop` service account, the proxy still writes into the
# operator's home (it runs as OPERATOR), so the manager must read there too.
CLAUDE_USAGE_FILE = (os.environ.get("CLAUDE_USAGE_FILE")
                     or os.path.expanduser(f"~{OPERATOR}/.local/share/vibetop-claude-usage.json"))
CLAUDE_SETTINGS_FILE = os.path.expanduser(f"~{OPERATOR}/.claude/settings.json")
CLAUDE_PROXY_URL = "http://127.0.0.1:7690"
CLAUDE_PROXY_SERVICE = "vibetop-claude-proxy.service"
CLAUDE_USAGE_STALE_SEC = 15 * 60
# THE ACCOUNT, WHEN THE PROXY HAS GONE QUIET. The proxy only sees a reading when
# Claude Code makes a request on this host, so an idle desktop greyed the Claude
# row after 15 minutes while Codex and Antigravity (both asked directly) stayed
# live -- and it could never see usage from another device. Claude Code's own
# /usage reads this endpoint with the login it keeps in ~/.claude/.credentials.json,
# so the strip asks it too, but ONLY while the proxy's reading is older than
# CLAUDE_USAGE_API_TTL: an active session costs Anthropic no extra calls. The
# endpoint is undocumented, so every failure falls back to the proxy's reading.
CLAUDE_CREDENTIALS_FILE = (os.environ.get("CLAUDE_CREDENTIALS_FILE")
                           or os.path.expanduser(f"~{OPERATOR}/.claude/.credentials.json"))
CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CLAUDE_USAGE_API_TTL = 120
CLAUDE_USAGE_API_BACKOFF = 15 * 60  # after a 429: the endpoint throttles hard
_claude_api_cache = {}             # {"tried", "wait", "epoch", "payload", "err", "inflight"}
_claude_api_lock = threading.Lock()
_claude_lock = threading.Lock()


def _claude_settings_for_edit():
    """The settings as a dict we may write back. Only a MISSING file counts as
    empty. Raises ValueError on anything we cannot read faithfully: treating a
    stray comma as {} made the toggle replace the whole file (hooks, permissions,
    model) with our one key."""
    try:
        text = _read_user_text(CLAUDE_SETTINGS_FILE, OPERATOR)
    except FileNotFoundError:
        return {}
    except (OSError, UnicodeError) as e:
        raise ValueError("cannot read %s: %s" % (CLAUDE_SETTINGS_FILE, e)) from None
    if not text.strip():
        return {}
    try:
        d = json.loads(text)
    except ValueError as e:
        raise ValueError("%s is not valid JSON (%s). Fix it first; nothing was changed."
                         % (CLAUDE_SETTINGS_FILE, e)) from None
    if not isinstance(d, dict) or not isinstance(d.get("env", {}), dict):
        raise ValueError("%s has an unexpected layout; nothing was changed."
                         % CLAUDE_SETTINGS_FILE)
    return d


def _claude_settings_read():
    try:
        with open(CLAUDE_SETTINGS_FILE) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _claude_usage_enabled():
    """Enabled == our proxy URL is wired into the user's Claude settings env."""
    env = _claude_settings_read().get("env")
    return isinstance(env, dict) and env.get("ANTHROPIC_BASE_URL") == CLAUDE_PROXY_URL


def _read_claude_usage():
    try:
        with open(CLAUDE_USAGE_FILE) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except (OSError, ValueError):
        return None


def _claude_token():
    """Claude Code's OAuth access token, or None when there is no subscription
    login or it has expired. Read only: the token is never refreshed or written
    back -- Claude Code owns that file, and a refresh here would rotate the
    refresh token out from under it."""
    try:
        with open(CLAUDE_CREDENTIALS_FILE) as f:
            o = json.load(f).get("claudeAiOauth") or {}
        tok, exp = o.get("accessToken"), o.get("expiresAt")
        if tok and (not exp or float(exp) / 1000.0 > time.time() + 30):
            return tok
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return None


def _claude_usage_fetch():
    """One GET to the account usage endpoint. Returns the decoded JSON, None when
    there is no live token to send, or raises on any failure."""
    tok = _claude_token()
    if not tok:
        return None
    import urllib.request
    req = urllib.request.Request(CLAUDE_USAGE_URL, headers={
        "Authorization": "Bearer " + tok,
        "anthropic-beta": "oauth-2025-04-20",
        "Accept": "application/json",
        "User-Agent": "vibetop-claude-usage"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def _claude_usage_from_api(raw):
    """Shape the endpoint's answer like the proxy's capture: {session, weekly},
    each {pct 0..1, reset epoch} or None. None when neither window is there
    (an answer we do not understand must not blank a good reading)."""
    if not isinstance(raw, dict):
        return None

    def window(w):
        if not isinstance(w, dict) or w.get("utilization") is None:
            return None
        try:
            pct = float(w["utilization"]) / 100.0
        except (TypeError, ValueError):
            return None
        reset = None
        try:
            reset = datetime.fromisoformat(str(w.get("resets_at")).replace("Z", "+00:00")).timestamp()
        except (TypeError, ValueError):
            pass
        return {"pct": max(0.0, min(1.0, pct)), "reset": reset}
    out = {"session": window(raw.get("five_hour")), "weekly": window(raw.get("seven_day"))}
    return out if (out["session"] or out["weekly"]) else None


def _claude_usage_refresh():
    """Synchronous fetch + cache update. Keeps the last good answer across
    failures; a 429 holds further attempts off for CLAUDE_USAGE_API_BACKOFF."""
    wait = CLAUDE_USAGE_API_TTL
    try:
        raw = _claude_usage_fetch()
        if raw is None:
            shaped, err = None, "no Claude login"
        else:
            shaped = _claude_usage_from_api(raw)
            err = None if shaped is not None else "unexpected reply"
    except Exception as e:                       # network, 401, 429, JSON -- "not now"
        shaped, err = None, str(e)[:120]
        if getattr(e, "code", None) == 429:
            wait = CLAUDE_USAGE_API_BACKOFF
    with _claude_api_lock:
        ent = _claude_api_cache
        ent["tried"], ent["wait"] = time.monotonic(), wait
        ent["inflight"], ent["err"] = False, err
        if shaped is not None:
            ent["epoch"], ent["payload"] = int(time.time()), shaped
    return shaped


def _claude_usage_api():
    """(payload, epoch) of the cached account reading, kicking a background
    refresh when one is due -- the 5s heartbeat never waits on the network."""
    now = time.monotonic()
    with _claude_api_lock:
        ent = _claude_api_cache
        due = now - ent.get("tried", -1e9) >= ent.get("wait", CLAUDE_USAGE_API_TTL)
        if due and not ent.get("inflight"):
            ent["inflight"], ent["tried"] = True, now
            threading.Thread(target=_claude_usage_refresh,
                             name="claude-usage", daemon=True).start()
        return ent.get("payload"), ent.get("epoch")


def _claude_usage_payload(enabled=None):
    """The `/api/claude/usage` response shape: {enabled} + the latest numbers
    (session/weekly/status/stale/ageSec). Shared by the GET endpoint and the
    desktop heartbeat, so both stay in lock-step. Pass `enabled` to avoid a
    redundant settings read when the caller already computed it.

    The proxy's capture serves while it is fresh (`source: proxy`); once it is
    older than CLAUDE_USAGE_API_TTL the account is asked and the NEWER of the
    two readings is reported (`source: api`)."""
    out = {"enabled": _claude_usage_enabled() if enabled is None else enabled}
    now = int(time.time())
    u = _read_claude_usage()
    updated = int((u or {}).get("updated") or 0)
    if u:
        out.update({
            "session": u.get("session"), "weekly": u.get("weekly"),
            "status": u.get("status"),
            "representative": u.get("representative"),
            "updated": updated, "source": "proxy",
        })
    if out["enabled"] and now - updated > CLAUDE_USAGE_API_TTL:
        api, epoch = _claude_usage_api()
        if api is not None and epoch > updated:
            updated = epoch
            out.update(api)
            out.update({"status": None, "representative": None,
                        "updated": epoch, "source": "api"})
    if updated:
        age = max(0, now - updated)
        out.update({"ageSec": age, "stale": age > CLAUDE_USAGE_STALE_SEC})
    return out


def _set_claude_usage_env(on):
    """Add/remove env.ANTHROPIC_BASE_URL in ~/.claude/settings.json, preserving
    everything else. On disable it only removes the key when it's *ours*, so a
    user's own ANTHROPIC_BASE_URL is never clobbered."""
    d = _claude_settings_for_edit()
    env = d.get("env") or {}
    if on:
        env["ANTHROPIC_BASE_URL"] = CLAUDE_PROXY_URL
    elif env.get("ANTHROPIC_BASE_URL") == CLAUDE_PROXY_URL:
        env.pop("ANTHROPIC_BASE_URL", None)
    if env:
        d["env"] = env
    else:
        d.pop("env", None)
    # OPERATOR, not the request user: this is the human operator's OWN
    # ~/.claude/settings.json, which their `claude` CLI reads outside vibetop
    # entirely. _atomic_write's default would chown it to whoever called the
    # endpoint — and while that is admin-gated, an install with more than one
    # name in VIBETOP_ADMINS would hand one admin's Claude config to another and
    # break the CLI for its owner. The documented rule for any `~` path meaning
    # "the operator's home".
    _atomic_write(CLAUDE_SETTINGS_FILE, json.dumps(d, indent=2), owner=OPERATOR)


def _set_claude_usage(on):
    """Toggle the feature. ON: start the proxy, THEN route Claude to it. OFF:
    remove the env so NEW sessions stop routing, and disable the unit at boot —
    but DO NOT stop the running proxy. Any Claude session started while the
    feature was on is pinned to ANTHROPIC_BASE_URL for its whole life; killing
    the proxy out from under it gives ConnectionRefused on every request (learned
    the hard way — a test toggle-off broke the operator's own live session). The
    idle loopback proxy is harmless when nothing routes to it, and it's gone on
    the next reboot — by when no session is still pinned. Serialized so
    concurrent toggles can't interleave the steps."""
    with _claude_lock:
        _claude_settings_for_edit()       # refuse before touching the service
        if on:
            # CHECK THE RESULT before routing Claude at it. The returncode was
            # discarded and the env written regardless, and `_claude_usage_enabled()`
            # re-reads the key it just wrote — so it echoed the WRITE, not the
            # service. The toggle reported ON while every new Claude session was
            # pinned to a loopback URL that refuses connections, and the strip
            # rendered empty, which is indistinguishable from "no session yet".
            r = subprocess.run(["systemctl", "enable", "--now", CLAUDE_PROXY_SERVICE],
                               capture_output=True, text=True, timeout=30)
            if r.returncode != 0 or _unit_definitely_dead(CLAUDE_PROXY_SERVICE):
                log.warning("claude usage: proxy did not start (rc=%s): %s",
                            r.returncode, (r.stderr or r.stdout or "").strip()[:200])
                # Do NOT write the env: pinning sessions to a dead proxy is worse
                # than leaving the feature off.
                return False
            _set_claude_usage_env(True)
        else:
            _set_claude_usage_env(False)
            # `disable` (NOT `disable --now`): stop it starting at boot, leave the
            # current process alive for sessions pinned to it.
            subprocess.run(["systemctl", "disable", CLAUDE_PROXY_SERVICE],
                           capture_output=True, text=True, timeout=30)
    log.info("claude usage enabled" if on else
             "claude usage disabled (proxy left running for pinned sessions)")
    return True
