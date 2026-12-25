"""Touch a user's files with THAT user's permissions, from the root manager.

The manager is root, and everything under a user's home is a name the user
controls: any file, or any directory above it, can be a symlink to somewhere
root may go and the user may not. Checking the path first cannot close that (each
check covers one path component, and the answer can change before the open). So
the kernel decides instead: inside `_as_user` this THREAD's filesystem identity
is the user's, and every open, mkdir, rename and unlink gets exactly the answer
the user would get in their own Terminal. Links a user made for their own files
keep working.

Linux keeps the filesystem uid/gid per thread, so other requests are unaffected.
Only file access changes: euid stays 0, and a subprocess started inside the block
is root again after exec. Give a subprocess `_user_creds` for that. Never start a
thread inside the block: it would inherit the user's identity and keep it."""
import contextlib
import ctypes
import os
import platform
import pwd
import stat
import struct

from .identity import _ctx_user, _user_home

_libc = ctypes.CDLL(None, use_errno=True)

# The raw system call, because glibc's setgroups() changes every thread.
_SYS_SETGROUPS = ({"x86_64": 116, "aarch64": 159, "riscv64": 159, "ppc64le": 81,
                   "s390x": 206, "loongarch64": 159}.get(platform.machine())
                  if struct.calcsize("P") == 8 else 206)


def _set_thread_groups(gids):
    if _SYS_SETGROUPS is None:
        raise OSError("per-user file access is not supported on " + platform.machine())
    arr = (ctypes.c_uint * max(1, len(gids)))(*gids)
    if _libc.syscall(ctypes.c_long(_SYS_SETGROUPS), ctypes.c_long(len(gids)), arr) != 0:
        err = ctypes.get_errno()
        raise OSError(err, "setgroups: " + os.strerror(err))


def _set_fs_ids(uid, gid):
    """Both calls return the PREVIOUS id and never report failure, so read back."""
    _libc.setfsgid(gid)
    _libc.setfsuid(uid)
    if _libc.setfsuid(-1) != uid or _libc.setfsgid(-1) != gid:
        raise OSError("could not switch the file identity to %d:%d" % (uid, gid))


def _user_creds(user):
    """subprocess arguments that run a child AS `user` ({} when not root)."""
    if os.geteuid() != 0:
        return {}
    pw = _passwd(user)
    return {"user": pw.pw_uid, "group": pw.pw_gid,
            "extra_groups": os.getgrouplist(pw.pw_name, pw.pw_gid)}


def _passwd(user):
    try:
        return pwd.getpwnam(user)
    except KeyError:
        raise PermissionError("no such user: %s" % user) from None


@contextlib.contextmanager
def _as_user(user=None):
    """Run the block's file operations as `user` (default: the request user).
    Does nothing when the manager is not root (tests, a home install): the kernel
    already applies the right permissions there. May be nested."""
    if os.geteuid() != 0:
        yield
        return
    pw = _passwd(user or _ctx_user())
    gids = os.getgrouplist(pw.pw_name, pw.pw_gid)
    old_uid, old_gid = _libc.setfsuid(-1), _libc.setfsgid(-1)
    old_groups = os.getgroups()
    try:
        _set_thread_groups(gids)
        _set_fs_ids(pw.pw_uid, pw.pw_gid)
        yield
    finally:
        _set_fs_ids(old_uid, old_gid)
        _set_thread_groups(old_groups)


def _open_user(path, user=None):
    """Open a user's file for reading (binary), as them. Only a regular file:
    without O_NONBLOCK a FIFO would hang the request thread in open()."""
    with _as_user(user):
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError("not a regular file: %s" % path)
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def _read_user_text(path, user=None):
    """A user's text file, exactly as stored (no newline translation)."""
    with _open_user(path, user) as f:
        return f.read().decode("utf-8")


def _claim_root_dirs(path, user):
    """Give `user` the root-owned directories on the way to `path` inside their
    home. Earlier versions created ~/.local/share and the like as root and handed
    over only the last one, which now stops the user writing there. Walks without
    following a link or leaving the home's filesystem, so nothing outside the
    home can be reached."""
    if os.geteuid() != 0:
        return
    home = _user_home(user)
    rel = os.path.relpath(path, home)
    if rel.startswith("..") or not rel.startswith("."):
        return                      # only the hidden state directories are ours
    pw = _passwd(user)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    try:
        dev = os.fstat(fd).st_dev
        for part in rel.split(os.sep):
            try:
                nxt = os.open(part, flags, dir_fd=fd)
            except OSError:
                return
            os.close(fd)
            fd = nxt
            st = os.fstat(fd)
            if st.st_dev != dev:
                return
            if st.st_uid == 0:
                os.fchown(fd, pw.pw_uid, pw.pw_gid)
    finally:
        os.close(fd)


def _make_user_dir(path, user=None):
    """mkdir -p as the user."""
    user = user or _ctx_user()
    try:
        with _as_user(user):
            os.makedirs(path, exist_ok=True)
    except PermissionError:
        _claim_root_dirs(path, user)
        with _as_user(user):
            os.makedirs(path, exist_ok=True)
