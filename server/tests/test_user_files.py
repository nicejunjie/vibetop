"""The root manager must reach a user's files only as that user.

A symlink anywhere on a path in a user's home points wherever they like, and root
may open what they may not. The tests that prove the fence only mean something as
root, so they skip otherwise; CI runs this file once more under sudo:

    sudo python3 -m pytest -p no:cacheprovider server/tests/test_user_files.py
"""
import json
import os
import pwd
import shutil
import stat
import subprocess
import tempfile
import threading

import pytest

TENANT = "nobody"
as_root = pytest.mark.skipif(os.geteuid() != 0, reason="needs root")


# ---- any user ---------------------------------------------------------------

def test_only_regular_files_are_opened(mgr, tmp_path):
    """open() on a FIFO nobody writes to blocks, and with it a request thread."""
    fifo = tmp_path / "pipe"
    os.mkfifo(fifo)
    got = []

    def run():
        for p in (fifo, tmp_path):
            try:
                mgr._read_user_text(str(p))
            except OSError:
                got.append("refused")
    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(5)
    assert got == ["refused", "refused"]


@pytest.mark.skipif(os.geteuid() == 0, reason="root's tmp_path is closed to the user")
def test_text_is_read_without_newline_translation(mgr, tmp_path):
    f = tmp_path / "n.md"
    f.write_bytes("a\r\nb\u00e9\n".encode())
    assert mgr._read_user_text(str(f)) == "a\r\nb\u00e9\n"


# ---- as root ----------------------------------------------------------------

@pytest.fixture
def tenant(mgr, monkeypatch):
    """`nobody` with a real home, and a file only root may read."""
    pw = pwd.getpwnam(TENANT)
    base = tempfile.mkdtemp(prefix="vt-user-files-", dir="/tmp")
    os.chmod(base, 0o755)
    home = os.path.join(base, "home")
    os.mkdir(home, 0o700)
    os.chown(home, pw.pw_uid, pw.pw_gid)
    root_dir = os.path.join(base, "rootonly")
    os.mkdir(root_dir, 0o755)
    secret = os.path.join(root_dir, "secret.md")
    with open(secret, "w") as f:
        f.write("ROOT SECRET")
    os.chmod(secret, 0o600)
    monkeypatch.setattr(mgr, "_user_home", lambda u: home)
    monkeypatch.setattr(mgr, "_ctx_user", lambda: TENANT)

    class T:
        uid, gid = pw.pw_uid, pw.pw_gid

        def __init__(self):
            self.base, self.home, self.secret, self.root_dir = base, home, secret, root_dir

        def path(self, rel):
            return os.path.join(home, rel)

        def mkdir(self, rel):
            """Every level owned by the tenant."""
            p = home
            for part in rel.split("/"):
                p = os.path.join(p, part)
                if not os.path.isdir(p):
                    os.mkdir(p)
                    os.chown(p, self.uid, self.gid)
            return p

        def link(self, rel, target):
            self.mkdir(os.path.dirname(rel)) if os.path.dirname(rel) else None
            os.symlink(target, self.path(rel))
    yield T()
    shutil.rmtree(base)


@as_root
def test_the_switch_covers_this_thread_only_and_is_undone(mgr, tenant):
    before = (os.getgroups(), open(tenant.secret).read())
    seen, go = [], threading.Event()

    def other_request():
        go.wait(5)
        seen.append(open(tenant.secret).read())
    t = threading.Thread(target=other_request)       # running already, like a request
    t.start()
    with mgr._as_user(TENANT):
        with pytest.raises(PermissionError):
            open(tenant.secret)
        go.set()
        t.join()
        with mgr._as_user(TENANT):                       # nested
            pass
        with pytest.raises(PermissionError):
            open(tenant.secret)
    assert seen == ["ROOT SECRET"], "another request lost its identity"
    with pytest.raises(ZeroDivisionError):
        with mgr._as_user(TENANT):
            1 / 0
    assert (os.getgroups(), open(tenant.secret).read()) == before


@as_root
def test_roots_groups_are_dropped_too(mgr, tenant):
    f = os.path.join(tenant.root_dir, "group-only")
    with open(f, "w") as fh:
        fh.write("x")
    os.chmod(f, 0o040)                                    # root:root, group may read
    old = os.getgroups()
    os.setgroups([0])
    try:
        with mgr._as_user(TENANT), pytest.raises(PermissionError):
            open(f)
    finally:
        os.setgroups(old)


@as_root
def test_an_unknown_user_is_refused_not_served_as_root(mgr, tenant):
    with pytest.raises(PermissionError):
        with mgr._as_user("no-such-user-vt"):
            pytest.fail("ran with root's identity")


@as_root
@pytest.mark.parametrize("dirlink", [False, True])
def test_a_linked_note_does_not_reveal_a_root_file(mgr, tenant, dirlink):
    notes = ".local/share/desktop-notes"
    if dirlink:
        tenant.link(notes, tenant.root_dir)
    else:
        tenant.link(notes + "/secret.md", tenant.secret)
    with pytest.raises(PermissionError):
        mgr._read_note("secret")


@as_root
def test_a_users_own_links_still_work(mgr, tenant):
    tenant.mkdir("synced")
    with open(tenant.path("synced/a.md"), "w") as f:
        f.write("mine")
    os.chown(tenant.path("synced/a.md"), tenant.uid, tenant.gid)
    tenant.link(".local/share/desktop-notes", tenant.path("synced"))
    assert mgr._read_note("a")["content"] == "mine"


@as_root
def test_state_writes_cannot_leave_through_a_linked_directory(mgr, tenant):
    tenant.link(".local/share", tenant.root_dir)
    with pytest.raises(PermissionError):
        mgr._write_desktop_state({"instances": {}})
    tenant.link(".config", tenant.root_dir)
    assert mgr._write_browser_token(TENANT) is None
    assert os.listdir(tenant.root_dir) == ["secret.md"]
    assert os.stat(tenant.root_dir).st_uid == 0


@as_root
def test_state_lands_in_a_bare_home_owned_by_the_user(mgr, tenant):
    mgr._write_desktop_state({"instances": {}})
    p = tenant.path("")
    for part in (".local", "share", "desktop-state.json"):
        p = os.path.join(p, part)
        assert os.stat(p).st_uid == tenant.uid, p


@as_root
def test_root_owned_state_directories_left_by_old_versions_are_handed_over(mgr, tenant):
    os.makedirs(tenant.path(".local/share"))              # as root, like before
    mgr._write_desktop_state({"instances": {"a": {}}})
    assert mgr._read_desktop_state()["instances"] == {"a": {}}
    assert os.stat(tenant.path(".local")).st_uid == tenant.uid
    # ...but never through a link, and never outside the hidden state folders
    tenant.link(".cache", tenant.root_dir)
    mgr._claim_root_dirs(tenant.path(".cache/x"), TENANT)
    os.mkdir(tenant.path("admin"))
    mgr._claim_root_dirs(tenant.path("admin"), TENANT)
    assert os.stat(tenant.root_dir).st_uid == 0
    assert os.stat(tenant.path("admin")).st_uid == 0


@as_root
def test_uploads_and_new_documents_cannot_be_dropped_elsewhere(mgr, tenant):
    tenant.link("Uploads", tenant.root_dir)
    with pytest.raises(PermissionError):
        mgr._open_unique(tenant.path("Uploads/cron"))
    tenant.link("Documents", tenant.root_dir)
    with pytest.raises(PermissionError):
        with mgr._as_user():
            open(tenant.path("Documents/x.docx"), "xb")
    assert os.listdir(tenant.root_dir) == ["secret.md"]


@as_root
def test_media_tools_and_their_cache_run_as_the_user(mgr, tenant):
    out = subprocess.run(["id", "-u"], capture_output=True, text=True,
                         **mgr._user_creds(TENANT)).stdout.strip()
    assert out == str(tenant.uid)
    tenant.link(".cache/vibetop-video", tenant.root_dir)
    old = os.path.join(tenant.root_dir, "old.mp4")
    open(old, "w").close()
    os.utime(old, (1, 1))
    with mgr._as_user(TENANT):
        mgr._video_cache_prune(tenant.path(".cache/vibetop-video"))
    assert os.path.exists(old), "the sweep deleted another directory's file"


@as_root
@pytest.mark.parametrize("own", [True, False])
def test_a_saved_document_keeps_its_owner(mgr, tenant, own):
    """The user's own file became root's on every save: read-only outside the
    editor. A colleague's shared file must stay the colleague's."""
    d = tenant.mkdir("Documents")
    f = os.path.join(d, "a.docx")
    with open(f, "wb") as fh:
        fh.write(b"old")
    uid = tenant.uid if own else 1
    os.chown(f, uid, tenant.gid)
    os.chmod(f, 0o664)
    mgr.Handler._replace_document(f, b"new", TENANT)
    st = os.stat(f)
    assert (st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (uid, tenant.gid, 0o664)
    assert open(f, "rb").read() == b"new"
    assert os.listdir(d) == ["a.docx"]


@as_root
def test_codex_login_is_not_read_through_a_link(mgr, tenant):
    auth = os.path.join(tenant.root_dir, "auth.json")
    with open(auth, "w") as f:
        json.dump({"tokens": {"access_token": "t", "account_id": "a"}}, f)
    os.chmod(auth, 0o600)
    tenant.link(".codex", tenant.root_dir)
    assert mgr._codex_auth(tenant.home, TENANT) is None
