"""Who may open the per-user Browser and X11 ports.

xpra listens on a loopback port without a password: nginx has checked the login by then. But any
account on the host can connect to loopback too, and would get that user's screen and keyboard. So a
packet-filter table of our own (nftables) refuses new connections to those ports unless they come
from root, the web server or the user the port belongs to. Terminals do the same check themselves
(vibetop-termweb), the file agent uses a socket only its user can open."""
import pwd
import re
import shutil
import subprocess

from ..core.logs import log
from ..core.registry import _read_users_registry
from ..core.settings import USER_BROWSER_XPRA_OFFSET, USER_X11_XPRA_OFFSET
from ..core.units import _user_block_port

GUARD_TABLE = "vibetop"
WEB_USERS = ("www-data", "nginx")


def _uid(name):
    try:
        return pwd.getpwnam(name).pw_uid
    except KeyError:
        return None


def _web_uids(conf="/etc/nginx/nginx.conf"):
    names = list(WEB_USERS)
    try:
        with open(conf) as f:
            names += re.findall(r"^\s*user\s+([\w.-]+)", f.read(), re.M)
    except OSError:
        pass
    return {u for u in map(_uid, names) if u is not None}


def _guard_rules(owners, web):
    """`owners` is [(port, uid)]. One text for `nft -f`: it replaces the table in one step."""
    head = "table inet %s\ndelete table inet %s\n" % (GUARD_TABLE, GUARD_TABLE)
    if not owners:
        return head
    ports = ", ".join(str(p) for p, _ in sorted(owners))
    pairs = ", ".join("%d . %d" % o for o in sorted(owners))
    trusted = ", ".join(str(u) for u in sorted({0} | set(web)))
    return head + """table inet %s {
  set owner { type inet_service . uid; elements = { %s } }
  chain out {
    type filter hook output priority filter; policy accept;
    oifname != "lo" accept
    tcp dport != { %s } accept
    tcp flags & (syn | ack) != syn accept
    meta skuid { %s } accept
    tcp dport . meta skuid @owner accept
    reject with tcp reset
  }
}
""" % (GUARD_TABLE, pairs, ports, trusted)


def _guard_user_ports(extra=None):
    """(Re)write the table for every user with a port block, and `extra`. True if it is in place.
    A host without nftables keeps working as before; doctor.sh says so."""
    if not shutil.which("nft"):
        log.warning("port guard: no nft here; Browser and X11 ports are open to every local account")
        return False
    users = {u for u, e in _read_users_registry().items() if isinstance(e, dict) and "slot" in e}
    users |= {extra} if extra else set()
    owners = [(_user_block_port(u, off), _uid(u)) for u in users if _uid(u) is not None
              for off in (USER_BROWSER_XPRA_OFFSET, USER_X11_XPRA_OFFSET)]
    try:
        r = subprocess.run(["nft", "-f", "-"], input=_guard_rules(owners, _web_uids()),
                           capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("port guard: nft failed: %s", e)
        return False
    if r.returncode != 0:
        log.warning("port guard: nft refused the rules: %s", (r.stderr or "").strip()[:300])
        return False
    return True
