"""Linux users as the Config app manages them."""
import os
import pwd
import subprocess
import time

from ..core.identity import ADMIN_USERS, APP_USER, _can_sudo
from .desktop import DESKTOP_TTL
from .idle import _user_last_heartbeat, _user_presence
from .sessions import _USERNAME_RE

# ---- User management (Config app; sudo-gated) --------------------------------
# Add/remove real Linux users, reset their OS password, and list who exists /
# who's online. The manager is root, so these shell out to useradd/chpasswd/
# userdel. Guards live in the handlers (_valid_target_user + _is_real_login_user);
# passwords go via chpasswd STDIN, never argv.
UID_MIN, UID_MAX = 1000, 65533           # real login users (skip system + nobody)
_NOLOGIN_SHELLS = ("nologin", "false", "sync", "")


def _is_real_login_user(pw):
    if not (UID_MIN <= pw.pw_uid <= UID_MAX):
        return False
    return os.path.basename(pw.pw_shell or "") not in _NOLOGIN_SHELLS


def _list_real_users():
    """Real login users with sudo/online flags and their last web-activity time.
    `lastActive` is the newest desktop-state heartbeat `ts` (epoch seconds) or None
    if the user has never opened a vibetop desktop; `online` = that heartbeat is
    within DESKTOP_TTL. Both come from one heartbeat read per user (a pure SSH
    session isn't counted — presence here means 'has a live/recent web desktop')."""
    now = time.time()
    users = []
    for pw in pwd.getpwall():
        if not _is_real_login_user(pw):
            continue
        last = _user_last_heartbeat(pw.pw_name)
        users.append({
            "user": pw.pw_name, "uid": pw.pw_uid,
            "name": (pw.pw_gecos or "").split(",")[0].strip(),
            "sudo": _can_sudo(pw.pw_name),
            "online": last is not None and (now - last) < DESKTOP_TTL,
            "lastActive": last,        # epoch seconds, or None if never seen
        })
    users.sort(key=lambda u: u["user"])
    return users


def _list_active_sessions():
    """Users who have actually used a vibetop desktop, newest activity first.

    Sessions are stateless signed cookies, so they can't be enumerated — presence
    is inferred from the desktop-state heartbeat each open browser writes every 5s.
    `devices` counts instances heartbeating within DESKTOP_TTL (0 = signed in at
    some point but nothing live right now, which is still worth showing so an admin
    can revoke it). A user who has never opened the desktop is omitted."""
    sessions = []
    for pw in pwd.getpwall():
        if not _is_real_login_user(pw):
            continue
        last, devices = _user_presence(pw.pw_name)
        if last is None:
            continue
        sessions.append({
            "user": pw.pw_name,
            "devices": devices,
            "lastActive": last,
            "sudo": _can_sudo(pw.pw_name),
        })
    sessions.sort(key=lambda s: s["lastActive"], reverse=True)
    return sessions


def _valid_target_user(username):
    """(ok, err) — a syntactically valid, non-protected target for user ops.
    Refuses root/APP_USER/named admins so a sudoer can't lock out the operator."""
    if not (isinstance(username, str) and _USERNAME_RE.match(username)):
        return False, "invalid username"
    if username in ("root", APP_USER) or username in ADMIN_USERS:
        return False, "protected user"
    return True, None


def _valid_password(pw):
    # Reject CR/LF (would split the chpasswd `user:pass` line) and NUL (mishandled
    # on a text stdin / by PAM).
    return (isinstance(pw, str) and 1 <= len(pw) <= 1024
            and "\n" not in pw and "\r" not in pw and "\0" not in pw)


def _set_unix_password(username, password):
    """Set a user's OS password via `chpasswd` with `user:pass` on STDIN — NEVER
    on argv (argv is world-readable via /proc). Returns (ok, err)."""
    try:
        r = subprocess.run(["chpasswd"], input=f"{username}:{password}",
                           capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    if r.returncode != 0:
        return False, (r.stderr or "chpasswd failed").strip()
    return True, None
