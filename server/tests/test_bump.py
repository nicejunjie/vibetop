"""The build number carries its date: vYYYYMMDD.N, shown as "build 20261227.1"."""
import importlib.util
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BUILD = r"v20\d{6}\.[1-9]\d*"


def _bump():
    spec = importlib.util.spec_from_file_location("bump", ROOT / "tools/bump.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def test_the_day_counts_up_and_a_new_day_starts_at_one(tmp_path):
    b = _bump()
    assert b.next_build("v929", "20261227") == "v20261227.1"
    assert b.next_build("v20261227.1", "20261227") == "v20261227.2"
    assert b.next_build("v20261227.9", "20261227") == "v20261227.10"
    assert b.next_build("v20261227.9", "20261228") == "v20261228.1"
    (tmp_path / "shell").mkdir()
    (tmp_path / "VERSION").write_text("1.38.9\n")
    (tmp_path / "shell/sw.js").write_text("// x\nconst VERSION = 'v929';\nconst C = VERSION;\n")
    assert b.bump(tmp_path, "20261227") == "v1.38.10: … (sw v929->v20261227.1)"
    assert (tmp_path / "VERSION").read_text() == "1.38.10\n"
    assert "const VERSION = 'v20261227.1';\nconst C" in (tmp_path / "shell/sw.js").read_text()
    b.bump(tmp_path, "20261227", release=False)
    assert (tmp_path / "VERSION").read_text() == "1.38.10\n"


def test_every_reader_of_the_build_takes_its_format(mgr):
    """A reader that missed it would leave an empty stamp: no client would reload after an update."""
    line = re.search(r"^const VERSION = '(.*)';", (ROOT / "shell/sw.js").read_text(), re.M)
    assert re.fullmatch(BUILD, line[1])
    assert mgr._SW_VER_RE.search(line[0])[1] == line[1]
    grep = re.search(r'^SW_VERSION="\$\((grep .*)\)"$', (ROOT / "shell/install.sh").read_text(), re.M)[1]
    out = subprocess.run(["bash", "-c", grep], env={"DIR": str(ROOT / "shell"), "PATH": "/usr/bin:/bin"},
                         capture_output=True, text=True).stdout.strip()
    assert out == line[1]
    seds = re.findall(r'"\$\(sed -n ("s/.*?/\\1/p")', (ROOT / "tools/doctor.sh").read_text())
    seds = [s for s in seds if "VERSION" in s or "SHELL_VER" in s]
    assert len(seds) == 3
    for s in seds:
        text = line[0] if "const" in s else "  var STAMPED_SHELL_VER = '%s';" % line[1]
        assert subprocess.run(["bash", "-c", "sed -n " + s], input=text + "\n", capture_output=True,
                              text=True).stdout.strip() == line[1]
    page = (ROOT / "shell/desktop.html").read_text()
    js = re.search(r"loadedShellVer = /(.*?)/\.test", page)[1]
    assert re.fullmatch(js.strip("^$"), line[1])
