"""Paths, port bases and limits, read once from the environment."""
import os

# Upper bound on terminal instances. Reads MAX_INSTANCES so it can't drift from
# the installer's nginx port map (server/install.sh generates /tN/ routes for
# 1..MAX_INSTANCES); a hardcoded 50 here would reject terminals the nginx map
# happily routes when the installer is run with a higher MAX_INSTANCES.
try:
    MAX_INSTANCE = int(os.environ.get("MAX_INSTANCES", "50"))
except ValueError:
    MAX_INSTANCE = 50
# Loopback ports the /api/health probe checks. Read from env (fallbacks match the
# installer defaults) so they don't silently drift if a deploy overrides them.
def _port_env(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default
BASE_PORT = _port_env("BASE_PORT", 7680)   # /tN/ -> BASE_PORT+N
XPRA_PORT = _port_env("XPRA_PORT", 14500)  # Browser (xpra HTML5)

# The git checkout this manager runs from: <repo>/server/manager/core/settings.py.
# The Update app pulls + redeploys from here.
REPO_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
# The Terminal APP's own directory — vibetop-session and ttyd-run.sh live with the
# app, not with the server. Only a FALLBACK: _term_helper prefers the
# world-readable copies in TERM_HELPER_DIR that the installer makes.
TERMINAL_DIR = os.path.join(REPO_DIR, "apps", "everyday", "terminal")
# World-readable/executable copies of the per-user helper scripts. Multi-user: a
# terminal runs AS the logged-in user, so the scripts it execs (vibetop-session,
# ttyd-run.sh) must be reachable by every user — NOT inside the operator's 0750
# home where the checkout lives. server/install.sh copies them here (0755).
TERM_HELPER_DIR = "/usr/local/lib/vibetop"
USER_TERM_BASE = _port_env("USER_TERM_BASE", 17000)
PER_USER_TERMS = 100                               # port span per user block
# EVERY per-user TCP port (the user's terminals AND both xpra HTML5 ports) lives
# inside that one 100-port block: base + slot*100 + offset.
# Terminals take offsets 1..MAX_INSTANCE; the app ports sit just above the
# terminal range (so they never overlap a terminal) and still inside the block (so
# they never reach into the NEXT user's block). This makes cross-user port
# collisions impossible at any slot count. The old layout put the app ports in
# SEPARATE bands (18000+slot, 24500/24700+slot), which the terminal band
# (17000+slot*100+n) overran once slots reached ~10 — e.g. the 11th user's (slot
# 10) terminals 18001..18050 collided with slots 1..50's file managers.
# Offset MAX_INSTANCE+1 is RETIRED (it was the per-user FileBrowser) and is
# deliberately left unused: reusing it would shift both xpra ports, and a port
# shift strands every already-running transient unit on its old baked-in port
# (the stale-port 502 class).
USER_BROWSER_XPRA_OFFSET = MAX_INSTANCE + 2        # Browser xpra HTML5 port
USER_X11_XPRA_OFFSET = MAX_INSTANCE + 3            # X11 xpra HTML5 port
if USER_X11_XPRA_OFFSET >= PER_USER_TERMS:         # guardrail: block must hold them all
    raise SystemExit("MAX_INSTANCES too large for PER_USER_TERMS "
                     f"({MAX_INSTANCE} + 3 app ports must be < {PER_USER_TERMS})")
