"""The manager's logger: journald plus a self-rotating file."""
import logging
import logging.handlers
import os
import sys

# ---- logging -----------------------------------------------------------------
# Selective + leveled: errors and significant events (terminal/app launches,
# reset, cross-device close, office save-back, deploys, SSE pushes) at INFO; the
# noisy per-request access log only at DEBUG (`LOG_LEVEL=DEBUG` on the unit).
# Emitted to stderr (systemd journal: `journalctl -u vibetop-manager`) AND a
# **self-rotating file** so logs stay bounded/cleaned without any external config:
# /var/log/vibetop/manager.log, ~2 MB × 5 = ~12 MB cap, oldest auto-pruned.
LOG_FILE = "/var/log/vibetop/manager.log"


def _setup_logging():
    lg = logging.getLogger("vibetop")
    if lg.handlers:                 # idempotent (the module is re-imported under pytest)
        return lg
    lg.setLevel(getattr(logging, os.environ.get("LOG_LEVEL", "INFO").upper(), logging.INFO))
    lg.propagate = False
    sh = logging.StreamHandler(sys.stderr)               # -> journald (it adds the timestamp)
    sh.setFormatter(logging.Formatter("%(levelname)s %(message)s"))
    lg.addHandler(sh)
    try:                                                 # bounded, self-cleaning file
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        fh = logging.handlers.RotatingFileHandler(LOG_FILE, maxBytes=2_000_000, backupCount=5)
        fh.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s",
                                          "%Y-%m-%d %H:%M:%S"))
        lg.addHandler(fh)
    except OSError:
        pass                                             # no /var/log perms -> journal only
    return lg


log = _setup_logging()
