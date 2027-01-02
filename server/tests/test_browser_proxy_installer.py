import importlib.util
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]


def test_absent_optional_runtime_skips_before_any_account_or_service_work(tmp_path, monkeypatch, capsys):
    spec = importlib.util.spec_from_file_location('test_lite_installer', ROOT / 'apps/everyday/browser-lite/install-proxy.py')
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    monkeypatch.setattr(installer, 'CONFIG_PATH', tmp_path / 'absent.json')
    monkeypatch.setenv('INSTALL_DEPS', '0')
    monkeypatch.setattr(sys, 'argv', ['install-proxy.py'])
    def unexpected(*args, **kwargs):
        raise AssertionError('Skipped installation must not inspect accounts or change services')
    monkeypatch.setattr(installer.pwd, 'getpwnam', unexpected)
    monkeypatch.setattr(installer, 'production_activation', unexpected)
    installer.main()
    assert json.loads(capsys.readouterr().out)['status'] == 'skipped'
    assert not list(tmp_path.iterdir())


def test_installer_creates_the_identity_store_the_manager_opens():
    # The manager's IdentityStore never creates its directory; a first install
    # that omitted it failed activation with "did not select the installed revision".
    source = (ROOT / 'apps/everyday/browser-lite/install-proxy.py').read_text()
    manager = (ROOT / 'server/browser_proxy.py').read_text()
    assert "IDENTITY_ROOT = Path('/var/lib/vibetop/browser-proxy')" in source
    assert 'directory(IDENTITY_ROOT, 0, 0, 0o700)' in source
    assert 'IdentityStore("/var/lib/vibetop/browser-proxy")' in manager


def test_staging_carries_every_input_the_release_builder_demands(tmp_path):
    # build-release.py names each input it refuses to build without. Staging
    # proxy/ with a flat listing staged a source missing proxy/engine — a
    # directory, not a file — so the gap only surfaced on a real deploy, after
    # the source had been pulled and the old release rolled back. Deriving the
    # check from the builder's own messages is what stops the two drifting again.
    spec = importlib.util.spec_from_file_location('lite_staging_installer', ROOT / 'apps/everyday/browser-lite/install-proxy.py')
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    app = installer.stage_source(tmp_path / 'source')
    builder = (ROOT / 'apps/everyday/browser-lite/build-release.py').read_text()
    required = re.findall(r'parser\.error\("([^"]+?) is missing', builder)
    assert 'proxy/engine' in required, 'the builder must keep naming what it requires'
    for requirement in required:
        assert (app / requirement).exists(), f'staged source lacks {requirement}'
    assert (app / 'proxy' / 'engine' / 'url-codec.test.js').is_file(), 'the release runs the engine units'
    assert not list((app / 'proxy').rglob('node_modules')), 'dependencies are reused, not staged'


def test_a_dropped_dependency_is_left_behind_without_a_download(tmp_path):
    # An Update reuses the installed release's modules; the ones nothing asks for any more stay there.
    spec = importlib.util.spec_from_file_location('lite_release_builder', ROOT / 'apps/everyday/browser-lite/build-release.py')
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    lock = "lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n    resolution: {integrity: sha512-a}\n\n  'b@2.0.0':\n    resolution: {integrity: sha512-b}\n\nsnapshots:\n\n  a@1.0.0: {}\n"
    assert list(builder.packages(lock).values()) == ['resolution: {integrity: sha512-a}', 'resolution: {integrity: sha512-b}']
    installed = tmp_path / 'node_modules'
    for name, needs in (('a', ['c']), ('c', []), ('old', ['c'])):
        home = installed / '.pnpm' / f'{name}@1.0.0' / 'node_modules'
        (home / name).mkdir(parents=True)
        (home / name / 'index.js').write_text(name)
        for other in needs:
            (home / other).symlink_to(f'../../{other}@1.0.0/node_modules/{other}')
        if name != 'c':
            (installed / name).symlink_to(f'.pnpm/{name}@1.0.0/node_modules/{name}')
    builder.copy_modules(installed, tmp_path / 'new', ['a'])
    assert sorted(item.name for item in (tmp_path / 'new').iterdir()) == ['.pnpm', 'a']
    assert sorted(item.name for item in (tmp_path / 'new' / '.pnpm').iterdir()) == ['a@1.0.0', 'c@1.0.0']
    assert (tmp_path / 'new' / '.pnpm' / 'a@1.0.0' / 'node_modules' / 'c' / 'index.js').read_text() == 'c'
