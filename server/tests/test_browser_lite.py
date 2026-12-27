"""Browser Lite: what the installers and Update do with it."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_proxy_sources_not_published_and_update_paths_are_specific():
    installer=(ROOT/'shell/install.sh').read_text()
    assert "! -path '*/browser-lite/proxy/*'" in installer
    for path in ('server/manager/handlers/updates.py','server/update-watchdog.py'):
        src=(ROOT/path).read_text()
        if path.endswith('handlers/updates.py'):
            assert 'touched("apps/everyday/browser-lite/")' in src
        else:
            assert 'activation.rollback(refresh_manager=False)' in src
            assert 'apps/everyday/browser-lite/install.sh' not in src
        assert 'touched("apps/everyday/browser/")' in src
        assert 'INSTALL_DEPS' in src
