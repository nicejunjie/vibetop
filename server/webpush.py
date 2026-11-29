"""Web Push (RFC 8030 / 8291 / 8292) with nothing but `cryptography`.

A notification that only appears while the desktop is open is a toast. The
point of this is the phone in your pocket: the browser registers with ITS push
service (Apple, Google, Mozilla), hands us an endpoint URL and two keys, and we
POST an encrypted message there. The push service cannot read it -- the payload
is encrypted to a key only that browser holds (aes128gcm, RFC 8291) -- and it
accepts the POST because it is signed with our VAPID key (RFC 8292), whose
public half the browser was given when it subscribed.

WHAT LEAVES THE HOST
    To the push service's own host only (see ALLOWED_HOSTS; anything else is
    refused, since the endpoint URL comes from a client and this process is
    root): the ciphertext, and a signed token naming the push service and --
    only if the operator configured one -- a contact address. Apple requires
    that contact; Google and Mozilla do not.

STATE (root-owned, 0600, under one directory)
    vapid.json   the signing key pair, generated on first use
    subs.json    {user: [{endpoint, p256dh, auth, ua, added}]}
"""
import base64
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

# The hosts browsers actually register with. An endpoint anywhere else is not a
# push service, it is somebody asking root to POST to a URL of their choosing.
ALLOWED_HOSTS = (
    "fcm.googleapis.com",                    # Chrome, Edge, Android
    ".push.apple.com",                       # Safari / iOS (web.push.apple.com)
    "updates.push.services.mozilla.com",     # Firefox
    ".notify.windows.com",                   # legacy Edge
)
MAX_SUBS_PER_USER = 12
RECORD_SIZE = 4096
MAX_PAYLOAD = 3000          # stays under every service's 4 KB message limit
_USER_OK = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$")
_CONTACT_OK = re.compile(r"^(mailto:[^\s@]+@[^\s@]+\.[^\s@]+|https://[^\s]+)$")


def b64u(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def unb64u(text):
    text = text.strip()
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def endpoint_ok(url):
    """An https URL on a known push service's host."""
    try:
        u = urllib.parse.urlsplit(url)
    except (ValueError, AttributeError):
        return False
    if u.scheme != "https" or not u.hostname or u.username or u.password:
        return False
    if u.port not in (None, 443) or len(url) > 2048:
        return False
    host = u.hostname.lower()
    return any(host == h or (h.startswith(".") and host.endswith(h)) for h in ALLOWED_HOSTS)


def contact_ok(text):
    return isinstance(text, str) and bool(_CONTACT_OK.match(text)) and len(text) < 200


def normalise_contact(text):
    """What a person types -> a VAPID contact, or None if it is not one.
    A bare email address is the usual input; it becomes a mailto: URL."""
    if not isinstance(text, str):
        return None
    text = text.strip()
    if text and ":" not in text and "@" in text:
        text = "mailto:" + text
    return text if contact_ok(text) else None


def device_label(ua):
    """A name a person recognises for the browser that subscribed, from the
    User-Agent it sent then: "iPhone", "Mac · Chrome", "Android · Firefox".
    A browser never tells a site its hostname, so this is the most that can be
    said about which device a notification went to."""
    ua = ua if isinstance(ua, str) else ""
    system = next((name for token, name in (
        ("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("CrOS", "Chromebook"),
        ("Macintosh", "Mac"), ("Windows", "Windows"), ("Linux", "Linux")) if token in ua), "")
    # Order matters: Edge and Opera also say Chrome, and Chrome also says Safari.
    browser = next((name for token, name in (
        ("Edg/", "Edge"), ("EdgiOS/", "Edge"), ("OPR/", "Opera"), ("Firefox/", "Firefox"),
        ("FxiOS/", "Firefox"), ("CriOS/", "Chrome"), ("Chrome/", "Chrome"), ("Safari/", "Safari")) if token in ua), "")
    # An iPhone/iPad Home Screen app has no browser token at all: it is the app.
    if system in ("iPhone", "iPad") and browser in ("", "Safari"):
        return system
    return " · ".join(x for x in (system, browser) if x) or "Unknown device"


def _ec():
    from cryptography.hazmat.primitives.asymmetric import ec
    return ec


def _hkdf(salt, ikm, info, length):
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def _point(pub):
    from cryptography.hazmat.primitives import serialization
    return pub.public_bytes(serialization.Encoding.X962,
                            serialization.PublicFormat.UncompressedPoint)


def encrypt(payload, p256dh, auth, _as_private=None, _salt=None):
    """RFC 8291 aes128gcm body for `payload` (bytes), for the browser whose
    subscription keys are `p256dh` (65-byte point) and `auth` (16 bytes)."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    ec = _ec()
    if len(p256dh) != 65 or len(auth) != 16:
        raise ValueError("bad subscription keys")
    if len(payload) > MAX_PAYLOAD:
        raise ValueError("payload too large")
    ua_public = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh)
    as_private = _as_private or ec.generate_private_key(ec.SECP256R1())
    as_public = _point(as_private.public_key())
    shared = as_private.exchange(ec.ECDH(), ua_public)
    ikm = _hkdf(auth, shared, b"WebPush: info\x00" + p256dh + as_public, 32)
    salt = _salt or os.urandom(16)
    cek = _hkdf(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = _hkdf(salt, ikm, b"Content-Encoding: nonce\x00", 12)
    body = AESGCM(cek).encrypt(nonce, payload + b"\x02", None)   # 0x02: the last record
    return salt + RECORD_SIZE.to_bytes(4, "big") + bytes([len(as_public)]) + as_public + body


class Push:
    def __init__(self, root, contact=None):
        self.root = root
        # The contact saved from the Notifications panel wins; the environment
        # value (VIBETOP_PUSH_CONTACT) is the pre-UI default and the fallback.
        saved = self._saved_contact()
        self.contact = saved if saved else (contact if contact_ok(contact) else None)
        self._lock = threading.Lock()
        self._key = None
        self._subs = None

    def _saved_contact(self):
        try:
            with open(os.path.join(self.root, "config.json")) as f:
                got = json.load(f).get("contact")
            return got if contact_ok(got) else None
        except (OSError, ValueError, AttributeError):
            return None

    def set_contact(self, text):
        """Save the contact (an email address, mailto: or https: URL). Returns
        the stored value, or None when `text` is not a usable contact. It takes
        effect on the next notification; no restart."""
        contact = normalise_contact(text)
        if contact is None:
            return None
        os.makedirs(self.root, mode=0o700, exist_ok=True)
        path = os.path.join(self.root, "config.json")
        fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"contact": contact}, f)
        os.replace(path + ".tmp", path)
        self.contact = contact
        return contact

    # ---- the signing key -------------------------------------------------
    def _load_key(self):
        from cryptography.hazmat.primitives import serialization
        ec = _ec()
        if self._key is not None:
            return self._key
        path = os.path.join(self.root, "vapid.json")
        try:
            with open(path) as f:
                pem = json.load(f)["private"]
            key = serialization.load_pem_private_key(pem.encode(), password=None)
        except (OSError, ValueError, KeyError, TypeError):
            key = ec.generate_private_key(ec.SECP256R1())
            pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                    serialization.NoEncryption()).decode()
            os.makedirs(self.root, mode=0o700, exist_ok=True)
            fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                json.dump({"private": pem, "created": int(time.time())}, f)
            os.replace(path + ".tmp", path)
        self._key = key
        return key

    def public_key(self):
        """The applicationServerKey a browser subscribes with (base64url)."""
        with self._lock:
            return b64u(_point(self._load_key().public_key()))

    def vapid_header(self, endpoint, now=None):
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
        ec = _ec()
        u = urllib.parse.urlsplit(endpoint)
        claims = {"aud": "%s://%s" % (u.scheme, u.netloc),
                  "exp": int(now if now is not None else time.time()) + 12 * 3600}
        if self.contact:
            claims["sub"] = self.contact
        enc = lambda o: b64u(json.dumps(o, separators=(",", ":")).encode())
        signing = enc({"typ": "JWT", "alg": "ES256"}) + "." + enc(claims)
        with self._lock:
            key = self._load_key()
        r, s = decode_dss_signature(key.sign(signing.encode(), ec.ECDSA(hashes.SHA256())))
        token = signing + "." + b64u(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
        return "vapid t=%s, k=%s" % (token, b64u(_point(key.public_key())))

    # ---- subscriptions ---------------------------------------------------
    def _load_subs(self):
        if self._subs is None:
            try:
                with open(os.path.join(self.root, "subs.json")) as f:
                    got = json.load(f)
                self._subs = got if isinstance(got, dict) else {}
            except (OSError, ValueError):
                self._subs = {}
        return self._subs

    def _save_subs(self):
        os.makedirs(self.root, mode=0o700, exist_ok=True)
        path = os.path.join(self.root, "subs.json")
        fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(self._subs, f)
        os.replace(path + ".tmp", path)

    def subscribe(self, user, sub, ua=""):
        """Store a browser's PushSubscription for `user`. Returns an error
        string, or None when stored."""
        if not _USER_OK.match(user or ""):
            return "bad user"
        if not isinstance(sub, dict) or not isinstance(sub.get("keys"), dict):
            return "bad subscription"
        endpoint, keys = sub.get("endpoint"), sub["keys"]
        if not isinstance(endpoint, str) or not endpoint_ok(endpoint):
            return "not a known push service"
        try:
            p256dh, auth = unb64u(keys.get("p256dh", "")), unb64u(keys.get("auth", ""))
            if len(p256dh) != 65 or len(auth) != 16:
                raise ValueError
            _ec().EllipticCurvePublicKey.from_encoded_point(_ec().SECP256R1(), p256dh)
        except (ValueError, TypeError, AttributeError):
            return "bad subscription keys"
        with self._lock:
            subs = self._load_subs()
            mine = [s for s in subs.get(user, []) if s.get("endpoint") != endpoint]
            mine.append({"endpoint": endpoint, "p256dh": b64u(p256dh), "auth": b64u(auth),
                         "ua": str(ua)[:200], "added": int(time.time())})
            subs[user] = mine[-MAX_SUBS_PER_USER:]
            self._save_subs()
        return None

    def unsubscribe(self, user, endpoint):
        with self._lock:
            subs = self._load_subs()
            mine = subs.get(user, [])
            keep = [s for s in mine if s.get("endpoint") != endpoint]
            if len(keep) == len(mine):
                return False
            if keep:
                subs[user] = keep
            else:
                subs.pop(user, None)
            self._save_subs()
            return True

    def subscriptions(self, user):
        with self._lock:
            return [dict(s) for s in self._load_subs().get(user, [])]

    # ---- sending ---------------------------------------------------------
    def _post(self, endpoint, body, headers):
        """One POST to a push service -> HTTP status (0 = unreachable).
        Separate so tests can replace it; redirects are not followed."""
        class _NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None
        opener = urllib.request.build_opener(_NoRedirect)
        req = urllib.request.Request(endpoint, data=body, headers=headers, method="POST")
        try:
            with opener.open(req, timeout=10) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code
        except (urllib.error.URLError, OSError, ValueError):
            return 0

    def send(self, user, message, ttl=3600):
        """Send `message` (a JSON-able dict) to every browser `user` subscribed.
        A subscription the service says is gone (404/410) is dropped. Returns
        [(endpoint host, status, device label)]."""
        payload = json.dumps(message, separators=(",", ":")).encode()
        results = []
        for sub in self.subscriptions(user):
            endpoint = sub["endpoint"]
            if not endpoint_ok(endpoint):
                continue
            try:
                body = encrypt(payload, unb64u(sub["p256dh"]), unb64u(sub["auth"]))
                headers = {"Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
                           "TTL": str(int(ttl)), "Urgency": "high",
                           "Authorization": self.vapid_header(endpoint)}
                status = self._post(endpoint, body, headers)
            except Exception:
                status = -1
            if status in (404, 410):
                self.unsubscribe(user, endpoint)
            results.append((urllib.parse.urlsplit(endpoint).hostname, status,
                            device_label(sub.get("ua"))))
        return results
