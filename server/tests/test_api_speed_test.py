import http.client
import socket

from conftest import ANON


PATH = "/api/speed-test"
BINARY = {"Content-Type": "application/octet-stream"}


def test_speed_test_transfers(client):
    status, headers, body = client.get_raw(PATH)
    assert (status, body) == (204, b"")
    assert headers["Cache-Control"] == "no-store"

    size = 512 * 1024 + 1
    status, headers, body = client.get_raw(f"{PATH}?bytes={size}")
    assert status == 200
    assert headers["Content-Type"] == "application/octet-stream"
    assert headers["Cache-Control"] == "no-store, no-transform"
    assert len(body) == int(headers["Content-Length"]) == size
    assert client.post(PATH, raw=body, headers=BINARY) == (200, {"bytes": size})


def test_speed_test_requires_a_same_origin_session(client):
    assert client.get(PATH, cookie=ANON)[0] == 401
    assert client.get(f"{PATH}?bytes=65536", cookie=ANON)[0] == 401
    assert client.post(PATH, raw=b"test", headers=BINARY, cookie=ANON)[0] == 401
    assert client.post(PATH, raw=b"test", headers=BINARY, origin="http://other.example")[0] == 403


def test_speed_test_rejects_invalid_sizes(client, mgr):
    too_large = mgr._SPEED_TEST_MAX_BYTES + 1
    assert client.get(f"{PATH}?bytes=wrong")[0] == 400
    assert client.get(f"{PATH}?bytes=0")[0] == 400
    assert client.get(f"{PATH}?bytes={too_large}")[0] == 413
    assert client.post(PATH, raw=b"", headers=BINARY)[0] == 400
    assert client.post(PATH, raw=b"x", headers={**BINARY, "Content-Length": str(too_large)})[0] == 413


def test_speed_test_rejects_an_incomplete_upload(client, mgr):
    cookie = "vt_session=" + mgr._sign_session(mgr.APP_USER)
    connection = http.client.HTTPConnection(client.host, timeout=5)
    try:
        connection.request("POST", PATH, b"short", {**BINARY, "Cookie": cookie, "Content-Length": "10"})
        connection.sock.shutdown(socket.SHUT_WR)
        with connection.getresponse() as response:
            assert response.status == 400
    finally:
        connection.close()
