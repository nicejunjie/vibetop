"""Launching and talking to each user's file agent."""
import json
import os
import pwd
import shutil
import socket
import stat
import struct
import subprocess
import time

from ..core.logs import log
from ..core.settings import REPO_DIR, _port_env
from ..core.units import (
    _provision_user, _resource_props, _sanitize_unit, _selinux_props, _unit_alive,
    _workdir_props,
)

# ---- Per-user file agent (Files-native phase 1, docs/files-native.md) ------
# A tiny read-only daemon run AS the user (files/fileagent.py), spawned on the
# first /api/fs/* call. The manager only PROXIES the authenticated request to
# the user's socket — it performs no file operation itself; Unix permissions
# in the agent's process are the entire authorization fence.
FILEAGENT_IDLE = _port_env("FILEAGENT_IDLE", 900)


# The agent socket must live where NOBODY ELSE CAN BIND IT. It used to sit
# directly in /tmp as vibetop-fileagent-<user>.sock: when an agent idle-exits it
# unlinks its socket, and in sticky /tmp any other real user could then bind that
# exact path. The manager connected by path with no owner check, so the squatter
# served a FORGED listing to its victim and captured the bytes of their uploads —
# a total break of the "Unix permissions are the whole fence" invariant
# (reproduced between two real accounts; see docs/design-decisions.md).
#
# Now: a root-owned base dir holding one 0700 dir per user, owned BY that user —
# only they (and root) can create the socket inside — plus an SO_PEERCRED check
# on every connection, so even a mis-provisioned directory cannot be exploited.
FILEAGENT_RUN_DIR = os.environ.get("VIBETOP_FILEAGENT_DIR", "/run/vibetop/fileagent")


def _fileagent_dir(user):
    return os.path.join(FILEAGENT_RUN_DIR, _sanitize_unit(user))


def _fileagent_sock(user):
    return os.path.join(_fileagent_dir(user), "sock")


def _prepare_fileagent_dir(user):
    """Create (or repair) the user's private socket directory. Returns an error
    string, or None on success. Must run before the agent is started; the agent
    itself only needs to bind inside a directory it already owns."""
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return "no such user"
    d = _fileagent_dir(user)
    try:
        os.makedirs(FILEAGENT_RUN_DIR, mode=0o755, exist_ok=True)
        os.chmod(FILEAGENT_RUN_DIR, 0o755)
        # lexists, not isdir: for a SYMLINK to a directory os.path.isdir follows
        # it and is True, shutil.rmtree refuses to remove a symlink (and
        # ignore_errors swallowed the refusal), the second isdir is still True —
        # so the chmod/chown below followed the link and re-permissioned its
        # TARGET. A repair routine that repairs the wrong directory is worse than
        # none. Unlink anything that is not a real directory, explicitly.
        if os.path.lexists(d):
            st = os.lstat(d)
            bad = (not stat.S_ISDIR(st.st_mode) or st.st_uid != pw.pw_uid
                   or (st.st_mode & 0o077))
            if bad:
                log.warning("fileagent dir %s is not a private dir owned by %s — recreating", d, user)
                if stat.S_ISDIR(st.st_mode):
                    shutil.rmtree(d, ignore_errors=True)
                else:
                    try:
                        os.unlink(d)              # symlink, socket, plain file…
                    except OSError:
                        pass
                if os.path.lexists(d):
                    return f"cannot replace {d} (still present after repair)"
        if not os.path.lexists(d):
            os.mkdir(d, 0o700)
        # O_NOFOLLOW via the fd: never chmod/chown through a link that appeared
        # between the check above and here.
        fd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fchmod(fd, 0o700)
            os.fchown(fd, pw.pw_uid, pw.pw_gid)
        finally:
            os.close(fd)
    except OSError as e:
        return f"cannot prepare {d}: {e}"
    return None


def _fs_peer_is(user, s):
    """True when the process on the other end of `s` really runs as `user`.
    SO_PEERCRED is kernel-supplied and unforgeable, so this holds even if the
    socket path itself were somehow hijacked."""
    try:
        raw = s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        _pid, uid, _gid = struct.unpack("3i", raw)
        return uid == pwd.getpwnam(user).pw_uid
    except (OSError, KeyError, struct.error):
        return False


def _fs_reject_impostor(user, s):
    """Close a connection whose peer is not `user`, and get the bad socket out of
    the way so the next _ensure_fileagent can start a real agent."""
    log.error("SECURITY: file-agent socket for %s answered by another uid — dropping", user)
    try:
        s.close()
    except OSError:
        pass
    try:
        os.unlink(_fileagent_sock(user))
    except OSError:
        pass


def _fileagent_unit(user):
    return f"vibetop-fileagent-{_sanitize_unit(user)}.service"


def _fileagent_bin():
    return os.path.join(REPO_DIR, "apps", "everyday", "files", "fileagent.py")


def _fs_call(user, req, timeout=10.0):
    """One request/response against `user`'s agent (injector-style short
    connection: send, half-close, read to EOF). Returns a dict; {"ok": False}
    with a code on transport failure."""
    sock_path = _fileagent_sock(user)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(timeout)
        s.connect(sock_path)
        if not _fs_peer_is(user, s):
            _fs_reject_impostor(user, s)
            return {"ok": False, "error": "agent identity check failed", "code": "agent"}
        s.sendall((json.dumps(req) + "\n").encode("utf-8"))
        try:
            s.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        buf = bytearray()
        while len(buf) < 8 * 1024 * 1024:
            chunk = s.recv(1 << 20)
            if not chunk:
                break
            buf.extend(chunk)
        return json.loads(bytes(buf).decode("utf-8", "replace"))
    except (OSError, ValueError) as e:
        return {"ok": False, "error": str(e), "code": "agent"}
    finally:
        try:
            s.close()
        except OSError:
            pass


def _ensure_fileagent(user):
    """Idempotently start `user`'s agent and wait for its socket. Same
    systemd-run pattern as the terminal session units (uid/gid + resource caps
    + workdir + SELinux props); --collect reaps it after its idle exit."""
    probe = _fs_call(user, {"op": "home"}, timeout=1.5)
    if probe.get("ok"):
        return True, None
    # A SILENT AGENT IS NOT A DEAD AGENT. The agent's accept loop is serial, so
    # while it is copying a large tree, zipping, or hashing a big file it cannot
    # answer this probe within 1.5s -- and the revive path below `systemctl stop`s
    # the unit, KILLING the operation in flight. Files polls the open folder every
    # 4s, and any second tab or device asks too, so a long copy was reliably
    # interrupted partway through by the app's own background traffic.
    #
    # Reproduced against a stub agent: a healthy agent busy for 3s probes as
    # {"ok": false, "code": "agent"} after exactly 1.5s -- identical to one that
    # has crashed. Ask systemd which it is instead of guessing from silence.
    if _unit_alive(_fileagent_unit(user)):
        log.info("file agent for %s is alive but busy (probe timed out) — "
                 "not restarting it", user)
        return True, None
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return False, "no such user"
    _provision_user(user)
    err = _prepare_fileagent_dir(user)
    if err:
        return False, err
    base = (["systemd-run", "--collect", f"--uid={user}", f"--gid={pw.pw_gid}"]
            + _resource_props() + _workdir_props(pw) + _selinux_props())
    try:
        r = subprocess.run(
            base + [f"--unit={_fileagent_unit(user)}",
                    "--setenv", f"VIBETOP_FILEAGENT_IDLE={FILEAGENT_IDLE}",
                    "/usr/bin/python3", _fileagent_bin(),
                    "--sock", _fileagent_sock(user)],
            capture_output=True, text=True, timeout=30)
        # An "already exists" unit (agent mid-shutdown race) is fine — we only
        # care whether the socket answers below.
        if r.returncode != 0 and "already exists" not in (r.stderr or ""):
            return False, (r.stderr or r.stdout or "agent start failed").strip()
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if _fs_call(user, {"op": "home"}, timeout=1.0).get("ok"):
            return True, None
        time.sleep(0.1)
    # A unit that "already exists" but whose socket never answers is an agent
    # from an older build (its socket path or op set has since changed). The
    # transient unit re-runs its ORIGINAL argv on restart, so it has to be
    # stopped and recreated — the same stale-unit trap as the per-user ports.
    try:
        subprocess.run(["systemctl", "stop", _fileagent_unit(user)],
                       capture_output=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return False, "agent did not come up"
    try:
        subprocess.run(
            base + [f"--unit={_fileagent_unit(user)}",
                    "--setenv", f"VIBETOP_FILEAGENT_IDLE={FILEAGENT_IDLE}",
                    "/usr/bin/python3", _fileagent_bin(),
                    "--sock", _fileagent_sock(user)],
            capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if _fs_call(user, {"op": "home"}, timeout=1.0).get("ok"):
            return True, None
        time.sleep(0.1)
    return False, "agent did not come up"


def _replace_old_fileagent(user):
    """The agent answered "unknown op": it was started before an update, and the desktop's own
    polling keeps it from ever going idle. It serves one request at a time and has just answered,
    so nothing is cut off. True once the new one is up."""
    try:
        subprocess.run(["systemctl", "stop", _fileagent_unit(user)], capture_output=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return False
    return _ensure_fileagent(user)[0]


def _fs_connect(user, header):
    """Open a connection to `user`'s agent and send the JSON header line.
    Returns the socket (caller owns it) or None."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(30)
        s.connect(_fileagent_sock(user))
        if not _fs_peer_is(user, s):
            _fs_reject_impostor(user, s)
            return None
        s.sendall((json.dumps(header) + "\n").encode("utf-8"))
        return s
    except OSError:
        try:
            s.close()
        except OSError:
            pass
        return None


def _fs_read_header(s):
    """Read the agent's one-line JSON header off a streaming connection."""
    buf = bytearray()
    while b"\n" not in buf and len(buf) < 65536:
        chunk = s.recv(4096)
        if not chunk:
            break
        buf.extend(chunk)
    nl = buf.find(b"\n")
    head = bytes(buf if nl < 0 else buf[:nl])
    rest = b"" if nl < 0 else bytes(buf[nl + 1:])
    try:
        return json.loads(head.decode("utf-8", "replace")), rest
    except ValueError:
        return {"ok": False, "error": "bad agent header", "code": "agent"}, b""
