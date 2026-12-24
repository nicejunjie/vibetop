"""The manager package keeps its layers: core <- services <- handlers <- app."""
import ast
import os
import subprocess
import sys

SERVER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PKG = os.path.join(SERVER, "manager")
RANK = {"core": 0, "services": 1, "handlers": 2, "app": 3}


def _modules():
    for root, _dirs, files in os.walk(PKG):
        for f in files:
            if f.endswith(".py") and f != "__init__.py":
                path = os.path.join(root, f)
                yield os.path.relpath(path, PKG)[:-3].split(os.sep), path


def test_a_layer_never_imports_from_the_one_above_it():
    wrong, seen = [], 0
    for mod, path in _modules():
        with open(path, encoding="utf-8") as f:
            tree = ast.parse(f.read())
        for n in ast.walk(tree):
            if isinstance(n, ast.ImportFrom) and n.level:
                base = mod[:-1][:len(mod) - n.level]
                target = (base + (n.module or "").split("."))[0]
                if target in RANK:
                    seen += 1
                    if RANK[target] > RANK[mod[0]]:
                        wrong.append("/".join(mod) + " imports " + target)
    assert seen > 100, "the walk found almost no imports, so it proves nothing"
    assert not wrong, wrong


def test_every_module_can_be_imported_first():
    """An import cycle only fails for some starting points, so try each one."""
    names = ["manager." + ".".join(m) for m, _ in _modules()]
    code = ("import importlib, sys\n"
            "for n in sys.argv[1:]:\n"
            "    for k in [k for k in sys.modules if k.split('.')[0] == 'manager']:\n"
            "        del sys.modules[k]\n"
            "    importlib.import_module(n)\n")
    r = subprocess.run([sys.executable, "-c", code, *names], cwd=SERVER,
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr[-1500:]
