"""Web Push: the message really is encrypted to the browser, signed as us, and
only ever sent to a push service."""
import json

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

import webpush as wp


def _browser():
    key = ec.generate_private_key(ec.SECP256R1())
    point = key.public_key().public_bytes(serialization.Encoding.X962,
                                          serialization.PublicFormat.UncompressedPoint)
    return key, point, b"0123456789abcdef"


def _sub(point, auth, endpoint="https://fcm.googleapis.com/fcm/send/abc"):
    return {"endpoint": endpoint, "keys": {"p256dh": wp.b64u(point), "auth": wp.b64u(auth)}}


def _decrypt(body, key, point, auth):
    """What the BROWSER does (RFC 8291 section 3.4), written from the spec and
    sharing no code with webpush.encrypt."""
    salt, rs, idlen = body[:16], int.from_bytes(body[16:20], "big"), body[20]
    as_public, cipher = body[21:21 + idlen], body[21 + idlen:]
    assert rs == 4096 and idlen == 65
    shared = key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_public))
    h = lambda s, ikm, info, n: HKDF(algorithm=hashes.SHA256(), length=n, salt=s, info=info).derive(ikm)
    ikm = h(auth, shared, b"WebPush: info\x00" + point + as_public, 32)
    cek = h(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = h(salt, ikm, b"Content-Encoding: nonce\x00", 12)
    plain = AESGCM(cek).decrypt(nonce, cipher, None)
    assert plain.endswith(b"\x02"), "the last-record delimiter"
    return plain[:-1]


def test_the_browser_can_decrypt_what_we_send_and_nobody_else():
    key, point, auth = _browser()
    body = wp.encrypt(b'{"title":"hi"}', point, auth)
    assert _decrypt(body, key, point, auth) == b'{"title":"hi"}'
    assert b"hi" not in body
    assert wp.encrypt(b"x", point, auth) != wp.encrypt(b"x", point, auth), "fresh salt and key every time"
    other, _, _ = _browser()
    with pytest.raises(Exception):
        _decrypt(body, other, point, auth)
    with pytest.raises(Exception):
        _decrypt(body, key, point, b"f" * 16)
    for bad in ((point[:64], auth), (point, auth[:8])):
        with pytest.raises(ValueError):
            wp.encrypt(b"x", *bad)
    with pytest.raises(ValueError):
        wp.encrypt(b"x" * (wp.MAX_PAYLOAD + 1), point, auth)


def test_the_vapid_token_is_signed_by_the_key_the_browser_was_given(tmp_path):
    p = wp.Push(str(tmp_path), contact="mailto:ops@example.com")
    pub = wp.unb64u(p.public_key())
    assert len(pub) == 65 and pub[0] == 4
    head = p.vapid_header("https://web.push.apple.com/QGk3xyz", now=1_800_000_000)
    assert head.startswith("vapid t=") and head.endswith(", k=" + p.public_key())
    token = head[len("vapid t="):head.index(", k=")]
    h, c, sig = token.split(".")
    assert json.loads(wp.unb64u(h)) == {"typ": "JWT", "alg": "ES256"}
    assert json.loads(wp.unb64u(c)) == {"aud": "https://web.push.apple.com",
                                        "exp": 1_800_000_000 + 12 * 3600,
                                        "sub": "mailto:ops@example.com"}
    raw = wp.unb64u(sig)
    assert len(raw) == 64
    der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), pub).verify(
        der, (h + "." + c).encode(), ec.ECDSA(hashes.SHA256()))
    # The key is generated once and survives a restart; it is private to root.
    again = wp.Push(str(tmp_path))
    assert again.public_key() == p.public_key()
    assert oct((tmp_path / "vapid.json").stat().st_mode & 0o777) == "0o600"
    # No contact configured: the claim is simply absent, never invented.
    c2 = again.vapid_header("https://fcm.googleapis.com/fcm/send/x").split(".")[1]
    assert "sub" not in json.loads(wp.unb64u(c2))


def test_contact_must_be_a_real_mailto_or_https():
    for ok in ("mailto:a@b.co", "https://example.com/contact"):
        assert wp.contact_ok(ok)
    for bad in ("", None, "a@b.co", "mailto:", "mailto: a@b.co", "http://example.com", "javascript:x", 5):
        assert not wp.contact_ok(bad), bad
    assert wp.Push("/nonexistent", contact="nope").contact is None


def test_only_a_push_service_is_ever_an_endpoint():
    for ok in ("https://fcm.googleapis.com/fcm/send/abc", "https://web.push.apple.com/Qx",
               "https://updates.push.services.mozilla.com/wpush/v2/g", "https://db5.notify.windows.com/w/?t=1"):
        assert wp.endpoint_ok(ok), ok
    for bad in ("http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://localhost:7680/api/update",
                "https://fcm.googleapis.com.evil.io/x", "https://evilfcm.googleapis.com/x",
                "https://push.apple.com.evil.io/", "https://user:pw@fcm.googleapis.com/x",
                "https://fcm.googleapis.com:8443/x", "file:///etc/passwd", "", None, 5,
                "https://fcm.googleapis.com/" + "a" * 3000):
        assert not wp.endpoint_ok(bad), bad


def test_subscribe_validates_and_keeps_one_entry_per_browser(tmp_path):
    p = wp.Push(str(tmp_path))
    _, point, auth = _browser()
    assert p.subscribe("bob", _sub(point, auth), ua="Safari") is None
    assert p.subscribe("bob", _sub(point, auth)) is None, "the same browser again replaces itself"
    assert len(p.subscriptions("bob")) == 1
    assert p.subscribe("bob", _sub(point, auth, "https://evil.example/x")) == "not a known push service"
    assert p.subscribe("bob", {"endpoint": "https://fcm.googleapis.com/x", "keys": {"p256dh": "AAAA", "auth": "AAAA"}}) == "bad subscription keys"
    assert p.subscribe("bob", _sub(b"\x04" + b"\x01" * 64, auth)) == "bad subscription keys", "not a point on the curve"
    assert p.subscribe("bob", "nope") == "bad subscription"
    assert p.subscribe("../x", _sub(point, auth)) == "bad user"
    assert len(p.subscriptions("bob")) == 1 and p.subscriptions("alice") == []
    for i in range(wp.MAX_SUBS_PER_USER + 3):
        p.subscribe("bob", _sub(point, auth, "https://fcm.googleapis.com/fcm/send/%d" % i))
    assert len(p.subscriptions("bob")) == wp.MAX_SUBS_PER_USER
    assert oct((tmp_path / "subs.json").stat().st_mode & 0o777) == "0o600"
    assert len(wp.Push(str(tmp_path)).subscriptions("bob")) == wp.MAX_SUBS_PER_USER, "survives a restart"
    assert p.unsubscribe("bob", "https://fcm.googleapis.com/fcm/send/5") is True
    assert p.unsubscribe("bob", "https://fcm.googleapis.com/fcm/send/5") is False


def test_send_posts_ciphertext_and_drops_a_dead_subscription(tmp_path):
    p = wp.Push(str(tmp_path))
    key, point, auth = _browser()
    p.subscribe("bob", _sub(point, auth, "https://fcm.googleapis.com/fcm/send/live"))
    p.subscribe("bob", _sub(point, auth, "https://web.push.apple.com/gone"))
    p.subscribe("alice", _sub(point, auth, "https://fcm.googleapis.com/fcm/send/alice"))
    sent = []

    def post(endpoint, body, headers):
        sent.append((endpoint, body, headers))
        return 410 if endpoint.endswith("/gone") else 201
    p._post = post
    got = p.send("bob", {"title": "T6 is waiting for you", "n": 6})
    assert sorted(got) == [("fcm.googleapis.com", 201, "Unknown device"),
                           ("web.push.apple.com", 410, "Unknown device")]
    assert [e for e, _, _ in sent] == ["https://fcm.googleapis.com/fcm/send/live", "https://web.push.apple.com/gone"]
    for endpoint, body, headers in sent:
        assert json.loads(_decrypt(body, key, point, auth)) == {"title": "T6 is waiting for you", "n": 6}
        assert b"waiting" not in body
        assert headers["Content-Encoding"] == "aes128gcm" and headers["TTL"] == "3600"
        assert headers["Authorization"].startswith("vapid t=")
    assert [s["endpoint"] for s in p.subscriptions("bob")] == ["https://fcm.googleapis.com/fcm/send/live"], \
        "410 Gone removes the subscription"
    assert len(p.subscriptions("alice")) == 1, "and nobody else's"
    assert p.send("nobody", {"x": 1}) == []


def test_the_contact_can_be_saved_and_wins_over_the_environment(tmp_path):
    p = wp.Push(str(tmp_path), contact="mailto:env@example.com")
    assert p.contact == "mailto:env@example.com", "the environment value is the default"
    # A person types an address, not a URL.
    assert p.set_contact("  ops@example.com ") == "mailto:ops@example.com"
    assert p.contact == "mailto:ops@example.com", "and it applies at once, no restart"
    claims = json.loads(wp.unb64u(p.vapid_header("https://web.push.apple.com/x").split(".")[1]))
    assert claims["sub"] == "mailto:ops@example.com"
    assert oct((tmp_path / "config.json").stat().st_mode & 0o777) == "0o600"
    again = wp.Push(str(tmp_path), contact="mailto:env@example.com")
    assert again.contact == "mailto:ops@example.com", "the saved value survives a restart and wins"
    assert again.set_contact("https://example.com/contact") == "https://example.com/contact"
    for bad in ("", "   ", "not an address", "a@b", "mailto:", "http://x.example", None, 5, "a b@c.de"):
        assert again.set_contact(bad) is None, bad
    assert again.contact == "https://example.com/contact", "a refused value changes nothing"
    (tmp_path / "config.json").write_text("{broken")
    assert wp.Push(str(tmp_path), contact="mailto:env@example.com").contact == "mailto:env@example.com"


def test_normalise_contact():
    assert wp.normalise_contact("a@b.co") == "mailto:a@b.co"
    assert wp.normalise_contact("mailto:a@b.co") == "mailto:a@b.co"
    assert wp.normalise_contact("javascript:alert(1)@x.y") is None
    assert wp.normalise_contact("a" * 300 + "@b.co") is None


def test_a_subscription_is_named_by_the_browser_that_made_it(tmp_path):
    ua = {
        "iPhone": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
        "iPhone ": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        "iPhone · Chrome": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1",
        "Mac · Safari": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15",
        "Mac · Chrome": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
        "Windows · Edge": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0",
        "Android · Chrome": "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
        "Linux · Firefox": "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
    }
    for want, text in ua.items():
        assert wp.device_label(text) == want.strip(), text
    for junk in ("", None, 5, "curl/8.0"):
        assert wp.device_label(junk) == "Unknown device"
    # send() reports the name with each result.
    p = wp.Push(str(tmp_path))
    _, point, auth = _browser()
    p.subscribe("bob", _sub(point, auth, "https://web.push.apple.com/a"), ua=ua["iPhone"])
    p.subscribe("bob", _sub(point, auth, "https://fcm.googleapis.com/fcm/send/b"), ua=ua["Mac · Chrome"])
    p._post = lambda endpoint, body, headers: 201
    assert sorted(p.send("bob", {"x": 1})) == [("fcm.googleapis.com", 201, "Mac · Chrome"),
                                               ("web.push.apple.com", 201, "iPhone")]
