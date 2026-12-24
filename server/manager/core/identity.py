"""Who is who: APP_USER, the admins/OPERATOR, and the per-request user."""
import grp
import os
import pwd
import threading

from .background import _cached


def _app_user():
    """The non-root user that owns this install.

    The manager runs as root, so it can't rely on ~ or $HOME. Resolve the
    target user from $APP_USER, else from the owner of this script file.
    """
    env = os.environ.get("APP_USER") or os.environ.get("BROWSER_USER")
    if env:
        return env
    return pwd.getpwuid(os.stat(__file__).st_uid).pw_name


APP_USER = _app_user()


def _admin_users():
    """The human admin(s) — kept SEPARATE from APP_USER (the service account that
    owns the code + runs deploys). Once prod lives in /opt/vibetop owned by a
    no-login `vibetop` account, APP_USER == 'vibetop', which nobody logs in as —
    so the web-UI admin identity must be named explicitly. Comma-separated
    `VIBETOP_ADMINS`; defaults to [APP_USER] so a home-owned install (where
    APP_USER *is* the operator) behaves exactly as before."""
    env = (os.environ.get("VIBETOP_ADMINS") or "").strip()
    if env:
        return [u.strip() for u in env.split(",") if u.strip()]
    return [APP_USER]


ADMIN_USERS = _admin_users()
# The operator whose Claude Code the (single) plan-usage strip observes — the
# first admin (the feature reads one ~/.claude). Falls back to APP_USER.
OPERATOR = ADMIN_USERS[0] if ADMIN_USERS else APP_USER


def _is_admin(user):
    # A named human admin, OR APP_USER itself — the latter only ever appears as
    # _ctx_user() on a cookieless loopback request (trusted local/admin tooling;
    # nginx blocks cookieless access to protected paths, and `vibetop` is a
    # no-login account nobody can authenticate as).
    return user == APP_USER or user in ADMIN_USERS


# Sudo capability of a real OS user — the gate for the Config admin app. This is
# DELIBERATELY distinct from _is_admin (VIBETOP_ADMINS): Config does OS-level
# things (add/remove Linux users, reset OS passwords), so it keys on actual
# membership in a sudoers-granting group, not the app's admin list. Cached ~30s
# (group files rarely change) so /api/me + the user list stay cheap.
_SUDO_GROUPS = ("sudo", "admin", "wheel")


def _can_sudo(user):
    def _compute():
        try:
            pw = pwd.getpwnam(user)
        except KeyError:
            return False
        for gname in _SUDO_GROUPS:
            try:
                gr = grp.getgrnam(gname)
            except KeyError:
                continue
            if user in gr.gr_mem or gr.gr_gid == pw.pw_gid:   # supplementary OR primary
                return True
        return False
    return _cached("can_sudo:" + user, 30.0, _compute)


def _user_home(user):
    """Home directory for a Linux user. Multi-user (Option B): per-request state
    and file ops resolve under the *authenticated* user's real home. Overridable
    in tests (monkeypatched to a tmp dir)."""
    try:
        return pwd.getpwnam(user).pw_dir
    except KeyError:
        return os.path.expanduser(f"~{user}")


# Per-request identity. The server is threaded (one thread per request), so the
# authenticated user for the in-flight request lives in a thread-local set at the
# top of dispatch (_bind_request_user). The per-user path helpers and _chown_app
# read it, so a handler's on-disk effects land in THAT user's home. Falls back to
# APP_USER for cookieless loopback/admin requests (and unit tests that don't set
# a user).
_req_ctx = threading.local()


def _ctx_user():
    return getattr(_req_ctx, "user", None) or APP_USER


def _ctx_home():
    return _user_home(_ctx_user())
