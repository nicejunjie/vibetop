"""The user registry: port slots and session-revocation epochs."""
import json
import os
import threading

from .background import _cache, _cache_lock, _cached
from .files import _atomic_write

# ---- Per-user terminals (multi-user Phase 3) -------------------------------
# A terminal runs as the AUTHENTICATED user via a `systemd-run` transient unit, so
# each user gets a real shell in their own home. For (user, N): the session daemon
# and ttyd are units vibetop-uterm-<user>-<N> / vibetop-uttyd-<user>-<N>, the
# vibetop-session instance id is "<user>-<N>" (socket /tmp/vibetop-session-<id>.sock),
# and ttyd binds a PER-USER port so nginx can route /tN/ by identity (via authcheck).
USERS_REGISTRY = "/var/lib/vibetop/users.json"     # {user:{slot:k}} — root-owned
_users_lock = threading.Lock()


def _read_users_registry():
    try:
        with open(USERS_REGISTRY) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _user_slot(user):
    """Stable small-integer slot for a user (assigned on first use), carving a
    per-user terminal port block. Persisted in a root-owned registry."""
    with _users_lock:
        reg = _read_users_registry()
        ent = reg.get(user)
        if isinstance(ent, dict) and isinstance(ent.get("slot"), int):
            return ent["slot"]
        used = {e.get("slot") for e in reg.values() if isinstance(e, dict)}
        slot = 0
        while slot in used:
            slot += 1
        ent = ent if isinstance(ent, dict) else {}     # preserve token_epoch etc.
        ent["slot"] = slot
        reg[user] = ent
        try:
            os.makedirs(os.path.dirname(USERS_REGISTRY), exist_ok=True)
            _atomic_write(USERS_REGISTRY, json.dumps(reg), owner="root")
        except OSError:
            pass
        return slot


def _user_token_epoch(user):
    """The user's session-token epoch (0 by default). A 'log out everywhere' bumps
    it; tokens embed the epoch at mint time and are rejected once it advances,
    invalidating every device signed in as that user. Cached ~5s so the
    per-request _verify_session stays cheap (a logout-everywhere takes effect
    within ~5s on other devices)."""
    def _read():
        ent = _read_users_registry().get(user)
        try:
            return int(ent.get("token_epoch", 0)) if isinstance(ent, dict) else 0
        except (TypeError, ValueError):
            return 0
    return _cached("token_epoch:" + user, 5.0, _read)


def _bump_token_epoch(user):
    """Invalidate every existing session for `user` (log out everywhere)."""
    with _users_lock:
        reg = _read_users_registry()
        ent = reg.get(user) if isinstance(reg.get(user), dict) else {}
        try:
            ent["token_epoch"] = int(ent.get("token_epoch", 0)) + 1
        except (TypeError, ValueError):
            ent["token_epoch"] = 1
        reg[user] = ent
        try:
            os.makedirs(os.path.dirname(USERS_REGISTRY), exist_ok=True)
            _atomic_write(USERS_REGISTRY, json.dumps(reg), owner="root")
        except OSError:
            pass
    with _cache_lock:
        _cache.pop("token_epoch:" + user, None)


def _tombstone_user_in_registry(user):
    """On user removal: strip the slot/heartbeat but KEEP the (already-bumped)
    token_epoch as a tombstone, so every session ever issued to `user` stays
    revoked even though the registry entry no longer describes a live user — and,
    if the username is later re-created (fresh account, epoch would otherwise reset
    to 0), old cookies minted at the lower epoch still can't validate. Dropping the
    whole entry (the previous behavior) reset the epoch to 0 on read, which
    silently un-did the `_bump_token_epoch` revocation done just before userdel."""
    with _users_lock:
        reg = _read_users_registry()
        ent = reg.get(user)
        if not isinstance(ent, dict):
            return                                  # nothing to tombstone
        try:
            epoch = int(ent.get("token_epoch", 0))
        except (TypeError, ValueError):
            epoch = 0
        reg[user] = {"token_epoch": epoch}          # drop slot/ts, keep the epoch
        try:
            os.makedirs(os.path.dirname(USERS_REGISTRY), exist_ok=True)
            _atomic_write(USERS_REGISTRY, json.dumps(reg), owner="root")
        except OSError:
            pass
    with _cache_lock:                               # so revocation is visible at once
        _cache.pop("token_epoch:" + user, None)
