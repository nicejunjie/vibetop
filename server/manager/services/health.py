"""Disk usage, service status and system warnings."""
import os
import pwd
import subprocess
import time

from ..core.identity import APP_USER
from ..core.units import _sanitize_unit
from .accounts import _is_real_login_user

# ---- system-health warnings --------------------------------------------------
# A single, extensible producer of "something is wrong" alerts, surfaced as a red
# banner on EVERY client via the desktop heartbeat (see /api/desktop). It is the
# generic mechanism: to add a future warning (a wedged service, an overheating GPU,
# a failed backup…), append another block here that returns
#   {"id": <stable-slug>, "level": "warn"|"critical", "text": <human message>}
# The frontend keys dismissal on id+level, so an escalation (warn -> critical)
# re-surfaces even after the user dismissed the milder one. Kept cheap — this rides
# the 5s heartbeat (memoized ~5s); each check must be a fast syscall, no subprocess.
def _system_warnings():
    warns = []
    # Disk almost full: the operator's own workloads (not vibetop) can fill the
    # root FS; when they do, atomic state writes / terminals / saves fail in
    # confusing, intermittent ways. Surface it loudly BEFORE 100%. %/free match df.
    try:
        st = os.statvfs("/")
        used = st.f_blocks - st.f_bfree
        denom = used + st.f_bavail
        pct = round(100.0 * used / denom) if denom > 0 else 0
        free_gb = st.f_frsize * st.f_bavail / (1024 ** 3)
        if pct >= 95 or free_gb < 2:
            warns.append({"id": "disk", "level": "critical",
                          "text": "Disk almost full — %d%% used, %.1f GB free. "
                                  "Free space now; apps, terminals and saves may fail." % (pct, free_gb)})
        elif pct >= 90 or free_gb < 10:
            warns.append({"id": "disk", "level": "warn",
                          "text": "Low disk space — %d%% used, %.1f GB free." % (pct, free_gb)})
    except Exception:
        pass
    return warns
# Host-local service definitions (gitignored). Each entry may carry a "key" and a
# "health" URL; those are added to /api/health so the Home Service page can show
# live dots without baking personal hostnames into the repo.
SERVICES_FILE = os.path.expanduser(f"~{APP_USER}/vibetop-www/services.json")


# ---- Disk usage (Config app) -------------------------------------------------
def _disk_usage():
    """Filesystem usage for the roots that matter + the largest real-user homes.
    Reuses the df-style statvfs math from _system_warnings (Use%/free exclude the
    root reserve). Home sizes via `du -sx` (bounded by a timeout, best-effort)."""
    fs = []
    seen = set()
    for mount in ("/", "/home"):
        try:
            st = os.statvfs(mount)
        except OSError:
            continue
        key = (st.f_fsid, st.f_blocks)
        if st.f_blocks == 0 or key in seen:      # skip /home if same fs as /
            continue
        seen.add(key)
        used = st.f_blocks - st.f_bfree
        denom = used + st.f_bavail
        fs.append({
            "mount": mount,
            "total": st.f_frsize * st.f_blocks,
            "used": st.f_frsize * used,
            "free": st.f_frsize * st.f_bavail,
            "pct": round(100.0 * used / denom) if denom > 0 else 0,
        })
    homes = []
    truncated = False
    budget = time.monotonic() + 20.0        # overall wall-clock cap across all du's
    for pw in pwd.getpwall():
        if not _is_real_login_user(pw):
            continue
        h = pw.pw_dir
        if not h or not os.path.isdir(h):
            continue
        if time.monotonic() > budget:        # many/large homes — stop rather than hang
            truncated = True
            break
        try:
            r = subprocess.run(["du", "-sx", "--block-size=1", h],
                               capture_output=True, text=True, timeout=15)
            if r.returncode == 0:
                homes.append({"user": pw.pw_name, "bytes": int(r.stdout.split()[0])})
            else:
                truncated = True        # unreadable subtree, permissions, ...
        except (OSError, subprocess.SubprocessError, ValueError, IndexError):
            # `truncated` covered only the 20s WALL BUDGET above, so a single home
            # that hit its own 15s timeout was dropped from the list in silence —
            # and since the panel exists to show the LARGEST homes, and the largest
            # is the likeliest to time out, it systematically omitted the answer it
            # was opened to give. A missing row must make the list say it is partial.
            truncated = True
    homes.sort(key=lambda x: -x["bytes"])
    return {"filesystems": fs, "homes": homes, "truncated": truncated}


# ---- Service health (Config app) ---------------------------------------------
# The shared, host-level services (per-user terminals/xpra/files are dynamic and
# excluded). `kind` picks the status/restart mechanism. Restart is allowlisted to
# exactly these names.
_HEALTH_SERVICES = [
    {"label": "Manager", "name": "vibetop-manager", "kind": "unit"},
    {"label": "Web (nginx)", "name": "nginx", "kind": "unit"},
    {"label": "Tunnel", "name": "cloudflared", "kind": "unit"},
    {"label": "Office (OnlyOffice)", "name": "vibetop-onlyoffice", "kind": "docker"},
]
_HEALTH_BY_NAME = {s["name"]: s for s in _HEALTH_SERVICES}


def _service_status(name, kind):
    try:
        if kind == "docker":
            r = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", name],
                               capture_output=True, text=True, timeout=10)
            if r.returncode != 0:
                return "inactive"
            return "active" if r.stdout.strip() == "true" else "inactive"
        r = subprocess.run(["systemctl", "is-active", name],
                           capture_output=True, text=True, timeout=10)
        return (r.stdout or r.stderr).strip() or "unknown"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def _service_health():
    return [{"label": s["label"], "name": s["name"], "kind": s["kind"],
             "status": _service_status(s["name"], s["kind"])}
            for s in _HEALTH_SERVICES]


def _restart_service(name):
    """Restart an allowlisted shared service. System units restart OUT-OF-BAND via
    a transient timer (like the self-update), so bouncing nginx/the manager doesn't
    kill this very request mid-flight. Returns (ok, err)."""
    svc = _HEALTH_BY_NAME.get(name)
    if not svc:
        return False, "unknown service"
    try:
        if svc["kind"] == "docker":
            r = subprocess.run(["docker", "restart", name],
                               check=False, capture_output=True, text=True, timeout=60)
        else:
            # --collect so a failed transient unit (e.g. nginx with a bad config)
            # is reaped instead of lingering and blocking every future restart with
            # "unit already exists". Deferred timer so bouncing nginx/the manager
            # can't kill this in-flight request.
            r = subprocess.run(["systemd-run", "--collect", "--on-active=2",
                                f"--unit=vibetop-cfg-restart-{_sanitize_unit(name)}",
                                "systemctl", "restart", name],
                               check=False, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    if r.returncode != 0:
        return False, (r.stderr or r.stdout or "restart failed").strip()[:300]
    return True, None
