"""Exercise the real shell rendering entry point, including nginx parsing."""
import json
import os
from pathlib import Path
import pwd
import shutil
import socket
import subprocess
import time

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize('enabled', [False, True, 'disabled'])
def test_render_only_never_invokes_mutators_and_nginx_accepts_output(tmp_path, enabled):
    config = tmp_path / 'browser.json'
    if enabled:
        config.write_text(json.dumps({'domain': 'realms.example.com', 'uiOrigin': 'https://lite.example.com',
                                     'mainOrigins': ['https://main.example.com'], 'localHosts': ['test-host'], 'enabled': enabled != 'disabled'}))
    commands = tmp_path / 'bin'
    commands.mkdir()
    for name in ('sudo', 'install', 'mkdir', 'systemctl', 'nginx', 'openssl', 'setfacl'):
        script = commands / name
        script.write_text('#!/bin/sh\necho "unexpected mutation: ' + name + '" >&2\nexit 99\n')
        script.chmod(0o755)
    env = {**os.environ, 'PATH': str(commands) + ':' + os.environ['PATH'], 'ENABLE_TLS': '0',
           'APP_USER': pwd.getpwuid(os.getuid()).pw_name, 'BROWSER_PROXY_CONFIG': str(config),
           'LANDING_DIR': str(ROOT / 'shell')}
    result = subprocess.run(['bash', str(ROOT / 'server/install.sh'), '--render-only'],
                            env=env, text=True, capture_output=True, check=True)
    assert 'unexpected mutation' not in result.stderr
    site = result.stdout
    assert site.count('map $host $vt_browser_main_host_allowed') == 1
    assert 'if ($vt_browser_main_host_allowed = 0) { return 421; }' in site
    assert ('server_name lite.example.com;' in site) == (bool(enabled) and enabled != 'disabled')
    if enabled == 'disabled':
        assert 'default 0;' in site and 'host.docker.internal 1;' in site
    if enabled:
        from browser_proxy_nginx import update_browser_site
        assert update_browser_site(site, json.loads(config.read_text()), [socket.gethostname(), socket.getfqdn()]) == site
    assert 'vibetop install\n' not in site
    nginx = shutil.which('nginx') or '/usr/sbin/nginx'
    if not Path(nginx).exists():
        pytest.skip('nginx unavailable for real parse check')
    (tmp_path / 'logs').mkdir()
    (tmp_path / 'extras').mkdir()
    site = site.replace('/etc/nginx/snippets/vibetop-extras.d/*.conf', str(tmp_path / 'extras/*.conf'))
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    site = site.replace('listen 80', f'listen 127.0.0.1:{port}').replace('listen [::]:80', f'listen [::1]:{port}')
    prefix = ('pid ' + str(tmp_path / 'nginx.pid') + ';\nerror_log stderr;\nevents {}\nhttp { access_log off;\n'
              # CI's nginx defaults to a 64-byte bucket, too small for the main-host map.
              '  map_hash_bucket_size 128;\n')
    aux = '\n'.join((ROOT / 'server/nginx' / name).read_text() for name in ('vibetop-upgrade.conf', 'vibetop-limits.conf'))
    target = tmp_path / 'nginx.conf'
    target.write_text(prefix + aux + '\n' + site + '\n}\n')
    check = subprocess.run([nginx, '-t', '-p', str(tmp_path) + '/', '-c', str(target)], capture_output=True, text=True)
    assert check.returncode == 0, check.stderr
    if enabled is True:
        check_long_addresses(nginx, tmp_path, target, port)


def check_long_addresses(nginx, tmp_path, target, port):
    """A realm takes a 30k address. Only a running nginx shows it: the realm block's own limit has no say."""
    temp = ''.join(f'  {kind}_temp_path {tmp_path}/{kind};\n' for kind in ('client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'))
    # Port 9 refuses, so nothing here reaches a manager that runs on this machine.
    target.write_text(target.read_text().replace('http {', 'http {\n' + temp, 1).replace('127.0.0.1:7680', '127.0.0.1:9'))
    server = subprocess.Popen([nginx, '-p', str(tmp_path) + '/', '-c', str(target), '-g', 'daemon off; master_process off;'],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def status(length):
        with socket.create_connection(('127.0.0.1', port), timeout=5) as client:
            client.sendall(f'GET /x?{"a" * length} HTTP/1.1\r\nHost: bl-u1000-{"a" * 32}.realms.example.com\r\n'
                           'Connection: close\r\n\r\n'.encode())
            return int(client.recv(64).split()[1])
    try:
        for _ in range(100):
            try:
                short = status(10)
                break
            except OSError:
                time.sleep(0.05)
        else:
            pytest.fail('nginx did not start')
        assert short != 414
        assert status(30000) == short
    finally:
        server.terminate()
        server.wait(timeout=5)


def test_browser_activation_preserves_every_unrelated_site_byte(monkeypatch):
    from browser_proxy_nginx import update_browser_site, without_browser_site
    current = 'map $remote_addr $something { default 1; }\nserver {\n    listen 18888;\n    server_name _;\n    root /custom/desktop;\n    ssl_certificate /custom/cert.pem;\n    location /office { proxy_pass http://127.0.0.1:9999; }\n}\n'
    config = {'domain': 'realms.example.com', 'uiOrigin': 'https://lite.example.com', 'mainOrigins': ['https://main.example.com']}
    monkeypatch.setenv('ONLYOFFICE_CALLBACK_HOST', 'http://office-callback.internal:18888')
    changed = update_browser_site(current, config)
    assert without_browser_site(changed) == current
    assert 'host.docker.internal 1;' in changed and 'office-callback.internal 1;' in changed
    assert update_browser_site(changed, config) == changed
    with pytest.raises(ValueError, match='Unrecognized'):
        update_browser_site('server { listen 80; }', config)


def test_renderer_rejects_trusted_host_in_realm_namespace():
    import pytest
    from browser_proxy_nginx import render
    with pytest.raises(ValueError, match="host configuration"):
        render("example.com", "https://bl-lite.example.com", ["https://main.example.com"])
    with pytest.raises(ValueError, match="host configuration"):
        render("example.com", "https://example.com", ["https://main.example.com"])
    # Single-label realms beside trusted hosts on one free wildcard certificate.
    rendered = render("example.com", "https://lite.example.com", ["https://main.example.com"])
    assert "server_name lite.example.com;" in rendered
    assert r"-[a-f0-9]{32}\.example\.com$" in rendered


def test_realm_server_buffers_cookie_heavy_headers():
    from browser_proxy_nginx import render
    rendered = render("example.com", "https://lite.example.com", ["https://main.example.com"])
    realm = rendered.split(r"-[a-f0-9]{32}\.example\.com$", 1)[1]
    # Both the auth reply and the rewritten upstream headers carry site cookies.
    assert realm.index("proxy_buffer_size 64k;") < realm.index("location = /__browser_auth")


def test_realm_pages_ask_for_their_own_agent_cluster():
    from browser_proxy_nginx import render
    rendered = render("example.com", "https://lite.example.com", ["https://main.example.com"])
    ui, realm = rendered.split(r"-[a-f0-9]{32}\.example\.com$", 1)
    # Chromium then runs a stuck site outside Vibetop's process. Every realm
    # response carries it, error pages included, so one origin never mixes.
    location = realm.split("location / {", 1)[1]
    assert 'add_header Origin-Agent-Cluster "?1" always;' in location
    assert "Origin-Agent-Cluster" not in ui


def test_realm_preflights_are_recognised_by_the_auth_subrequest():
    from browser_proxy_nginx import render
    rendered = render("example.com", "https://lite.example.com", ["https://main.example.com"])
    # A CORS preflight carries no credentials by spec, so the auth subrequest is the one
    # place that can still tell it apart and route it to the door that answers it — a 401
    # on the preflight kills the credentialed request behind it before that request is
    # ever sent (Google's `$rpc` POSTs, 2026-12-30). `auth_request` takes no variables
    # (a `$var` there is fetched as a literal path and 404s, taking the realm down with
    # 500s), so the discrimination travels as a forwarded header, not a conditional.
    realm = rendered.split(r"-[a-f0-9]{32}\.example\.com$", 1)[1]
    auth_location = realm.split("location = /__browser_auth {", 1)[1].split("location / {", 1)[0]
    assert "proxy_set_header Access-Control-Request-Method $http_access_control_request_method;" in auth_location
    location = realm.split("location / {", 1)[1]
    assert "auth_request /__browser_auth;" in location


def test_realm_server_accepts_large_cookie_headers():
    from browser_proxy_nginx import render
    rendered = render("example.com", "https://lite.example.com", ["https://main.example.com"])
    ui, realm = rendered.split(r"-[a-f0-9]{32}\.example\.com$", 1)
    assert "large_client_header_buffers 4 32k;" in realm.split("location", 1)[0]


def test_realm_pages_block_requests_outside_lite():
    from browser_proxy_nginx import render
    rendered = render("example.com", "https://lite.example.com", ["https://main.example.com"])
    realm = rendered.split(r"-[a-f0-9]{32}\.example\.com$", 1)[1]
    assert ("add_header Content-Security-Policy \"default-src https://*.example.com:* wss://*.example.com:* "
            "data: blob: 'unsafe-inline' 'unsafe-eval'; form-action https://*.example.com:*\" always;") in realm


def test_realm_requests_per_user_allow_a_heavy_page():
    from browser_proxy_nginx import render
    rendered = render("example.com", "https://lite.example.com", ["https://main.example.com"])
    realm = rendered.split(r"-[a-f0-9]{32}\.example\.com$", 1)[1]
    assert "limit_conn browser_lite_users 512;" in realm


def test_ui_host_accepts_a_saved_tab_list():
    from browser_proxy_nginx import render
    rendered = render("example.com", "https://lite.example.com", ["https://main.example.com"])
    ui = rendered.split(r"-[a-f0-9]{32}\.example\.com$", 1)[0]
    # Saved tabs with their histories (the manager allows 96k for /api/tabs)
    # ran past the old 8k cap, so nginx answered 413 and nothing was saved.
    assert "client_max_body_size 128k;" in ui.split("server_name lite.example.com;", 1)[1]
