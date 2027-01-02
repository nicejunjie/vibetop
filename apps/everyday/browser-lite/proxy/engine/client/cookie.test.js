'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRealm } = require('./realm.js');
const { createCookieShim, encodeMirrorValue, decodeMirrorValue } = require('./cookie.js');

// A realm page's `document.cookie`, tested against a jar that behaves like a browser's:
// pairs joined with `; `, a value truncated at the first `;` (the fake splits the write
// there, exactly as a browser's parser does), and an `Expires`/`Max-Age` in the past
// deleting the name. The mirror names it holds are built with the same nine-field format
// the door sends (`sync-cookie-policy.cjs`), so a test that passes here is a test of the
// wire format and not of a private one.
const HOST = 'https://bl-u1000-3f.vt-proxy.example:443';
const NOW = 1700000000000;
const clock = () => NOW;
const b36 = value => Number(value).toString(36);
const FLAGS = encodeURIComponent(JSON.stringify({ secure: false, sameSite: '', hostOnly: false }));
// A mirror name in the door's own shape; `type` defaults to the server's one-shot copy.
const mirror = (name, options = {}) => ['__Host-' + (options.type || 's'), options.sid || 'sess1',
  encodeURIComponent(name), encodeURIComponent(options.domain || 'site.example'),
  encodeURIComponent(options.path || '/'), options.expires === undefined ? '' : b36(options.expires),
  b36(options.at === undefined ? 1600000000000 : options.at),
  options.maxAge === undefined ? '' : b36(options.maxAge), options.flags || FLAGS].join('|');

function fakeJar(seed = '') {
  const jar = new Map();
  const put = line => {
    const [pair, ...attrs] = String(line).split(';');
    const at = pair.indexOf('=');
    const name = (at < 0 ? pair : pair.slice(0, at)).trim();
    if (!name) return;
    if (at < 0 && /^__(Host|Secure)-/.test(name)) return;   // as browsers do
    const value = at < 0 ? '' : pair.slice(at + 1);
    const expired = attrs.some(attr => {
      const text = attr.trim().toLowerCase();
      if (text.startsWith('max-age=')) { const n = Number(text.slice(8)); return Number.isFinite(n) && n <= 0; }
      if (text.startsWith('expires=')) { const d = Date.parse(text.slice(8)); return !Number.isNaN(d) && d <= Date.now(); }
      return false;
    });
    if (expired) jar.delete(name); else jar.set(name, value);
  };
  for (const pair of seed.split(';')) if (pair.trim()) put(pair);
  return { jar, put, get: () => [...jar].map(([name, value]) => name + '=' + value).join('; ') };
}

function harness({ seed = '', destination = 'https://site.example/app', sessionId = 'sess1', now = clock, registrable } = {}) {
  const store = fakeJar(seed);
  // The accessor sits on a prototype, as `cookie` sits on `Document.prototype`, so the
  // shim has to find it the way a browser's own lookup would.
  const proto = {};
  Object.defineProperty(proto, 'cookie', {
    get() { return store.get(); }, set(value) { store.put(value); }, configurable: true, enumerable: true,
  });
  const document = Object.create(proto);
  const realm = createRealm({ physical: HOST, destination, proxy: d => d });
  const shim = createCookieShim({ realm, document, sessionId, now, registrable });
  return { store, document, realm, shim, jar: store.jar, proto };
}

test('a page reads the mirror as the site\'s own cookies, and nothing else', () => {
  const { shim, store } = harness({ seed: 'vt-session=keepme; ' + mirror('sid') + '=abc123' });
  assert.equal(shim.read(), 'sid=abc123', 'decoded out of the key, in the site\'s name');
  assert.ok(!shim.read().includes('__Host-'), 'the mirror\'s name encoding never leaks to a page');
  assert.ok(store.get().includes('vt-session=keepme'), 'Lite\'s own cookie is left alone in the jar');
  assert.equal(shim.readJar(), store.get(), 'and the jar the browser holds is still the transport, not the page\'s list');
});

test('a folded cookie outlives its physical copy: the jar is transport, not the page\'s memory', () => {
  // The question #52 asked: the mirror copies are ten-minute transport (`max-age=600`), so does a
  // long-lived SPA reading `document.cookie` twenty minutes in see less? No — the fold moved the
  // value into the shim's memory with the *site's* expiry, and the physical copy lapsing afterwards
  // takes nothing off the page's list. Measured on a real Wikipedia tab in three columns (native,
  // the engine being replaced, and no proxy all read the same names at t+11 min as at load);
  // pinned here against a jar that forgets a pair when the clock passes the max-age it was written
  // with, which is what a browser's jar does with the shim's transport copies.
  let at = NOW;
  const jar = new Map();
  const put = line => {
    const [pair, ...attrs] = String(line).split(';');
    const equals = pair.indexOf('=');
    const name = (equals < 0 ? pair : pair.slice(0, equals)).trim();
    if (!name) return;
    let expiry = Infinity;
    for (const attr of attrs) {
      const text = attr.trim().toLowerCase();
      if (text.startsWith('max-age=')) { const n = Number(text.slice(8)); if (Number.isFinite(n)) expiry = at + n * 1000; }
      // The shim's delete is a past `expires`, and a jar that ignored it would store the
      // tombstone instead of removing the name.
      if (text.startsWith('expires=')) { const d = Date.parse(text.slice(8)); if (!Number.isNaN(d)) expiry = d; }
    }
    if (expiry <= at) jar.delete(name); else jar.set(name, { value: equals < 0 ? '' : pair.slice(equals + 1), expiry });
  };
  const get = () => {
    for (const [name, entry] of [...jar]) if (entry.expiry <= at) jar.delete(name);
    return [...jar].map(([name, entry]) => name + '=' + entry.value).join('; ');
  };
  const proto = {};
  Object.defineProperty(proto, 'cookie', { get, set: put, configurable: true });
  put(mirror('sid') + '=abc123;path=/;Secure;max-age=600');   // the door's one-shot copy, as `serverSyncCookies` sends it
  const shim = createCookieShim({
    realm: createRealm({ physical: HOST, destination: 'https://site.example/a/b', proxy: d => d }),
    document: Object.create(proto), sessionId: 'sess1', now: () => at,
  });
  assert.equal(shim.read(), 'sid=abc123');
  at = NOW + 11 * 60e3;
  assert.equal(get(), '', 'the ten-minute transport copy is gone from the jar, as a browser would drop it');
  assert.equal(shim.read(), 'sid=abc123', 'and the page still reads its cookie, until the site\'s own expiry says otherwise');
});

test('a cookie the mirror did not send must not appear', () => {
  const { shim } = harness({ seed: 'leftover=x; other=y; ' + mirror('gone', { sid: 'other' }) + '=1' });
  assert.equal(shim.read(), '', 'a realm leftover and another session\'s copy are nobody\'s site cookies here');
  const { shim: any } = harness({ seed: mirror('shared') + '=1', sessionId: null });
  assert.equal(any.read(), 'shared=1', 'a shim given no session filters on nothing');
});

test('the name written for a page cookie is the mirror\'s own, field for field', () => {
  const { shim, jar } = harness();
  shim.write('theme=dark');
  assert.equal(jar.size, 1, 'one copy, in the jar, for the one cookie: ' + [...jar.keys()]);
  const key = [...jar.keys()][0];
  assert.equal(key, '__Host-cw|sess1|theme|site.example|%2F||' + b36(NOW) + '||' +
    encodeURIComponent(JSON.stringify({ secure: false, sameSite: '', hostOnly: true })),
    'type, session, name, domain, path, no expiry (a session cookie), lastAccessed, no max-age, flags');
  assert.equal(jar.get(key), 'dark');
});

test('a write survives a re-read in the same document, and an update re-reads once', () => {
  const { shim, jar } = harness();
  shim.write('theme=dark');
  assert.equal(shim.read(), 'theme=dark');
  shim.write('theme=light');
  assert.equal(shim.read(), 'theme=light');
  assert.equal(jar.size, 1, 'the same name again updates the same mirror copy rather than adding a second');
});

test('attributes stay out of the value and inside the key', () => {
  const { shim, jar } = harness();
  shim.write('s=1; Domain=site.example; Path=/app; Expires=' + new Date(1800000000000).toUTCString() + '; Secure; SameSite=Lax');
  assert.equal(shim.read(), 's=1', 'a page reads a value, not a header');
  const key = [...jar.keys()][0];
  const fields = key.slice(7).split('|');
  assert.equal(fields.length, 9, 'the nine fields the door parses: ' + key);
  assert.equal(fields[0], 'cw');
  assert.equal(fields[2], 's');
  assert.equal(fields[3], 'site.example', 'the domain rides in the key, not on the realm');
  assert.equal(fields[4], '%2Fapp', 'and so does the path');
  assert.equal(fields[5], b36(1800000000000), 'the expiry, base-36');
  assert.equal(jar.get(key), '1', 'the value is the value: no `Path=` in it');
  assert.deepEqual(JSON.parse(decodeURIComponent(fields[8])), { secure: true, sameSite: 'lax', hostOnly: false });
});

test('a Domain the site cannot claim discards the write, as a browser does', () => {
  const { shim, jar } = harness();
  shim.write('x=1; Domain=other.test');
  assert.equal(shim.read(), '');
  assert.equal(jar.size, 0, 'and nothing reached the jar to corrupt it');
});

test('a value with = round-trips', () => {
  const { shim, jar } = harness();
  shim.write('t=a=b');
  assert.equal(shim.read(), 't=a=b');
  const key = [...jar.keys()][0];
  assert.ok(!key.includes('='), 'the mirror name carries no `=` of its own, so the first `=` is the pair: ' + key);
  assert.equal(jar.get(key), 'a=b');
});

test('a value with ; round-trips, because the jar copy encodes it', () => {
  const { shim, jar } = harness();
  shim.write('t=x;y');
  assert.equal(shim.read(), 't=x;y', 'the page reads back what it wrote');
  assert.equal(jar.get([...jar.keys()][0]), 'x%3By', 'and the transport copy survives a jar that ends a value at `;`');
});

test('a value with % round-trips, and a mirror sends %3B meaning `;`', () => {
  const { shim, jar } = harness();
  shim.write('t=100%');
  assert.equal(shim.read(), 't=100%');
  assert.equal(jar.get([...jar.keys()][0]), '100%25');
  const seeded = harness({ seed: mirror('k') + '=a%3Bb' });
  assert.equal(seeded.shim.read(), 'k=a;b');
  assert.equal(decodeMirrorValue(encodeMirrorValue('a%;=b')), 'a%;=b', 'the codec is unambiguous both ways');
});

test('deleting a page cookie takes it out of the page and the jar', () => {
  const { shim, jar } = harness();
  shim.write('t=1');
  shim.write('t=; Max-Age=0');
  assert.equal(shim.read(), '');
  assert.deepEqual([...jar].map(([key, value]) => [key.split('|')[0], key.split('|')[5], value]), [['__Host-cw', '0', '']],
    'the removal alone stays, for the door to read: the page reading again must not undo it');
});

test('a delete keeps the domain scope the write had', () => {
  // The door folds a page's delete by handing the jar a cookie built out of the tombstone's *key* — and
  // tough-cookie removes the cookie whose domain scope matches. Say "host-only" about a
  // `Domain=wikipedia.org` delete and the jar loses a copy it never had while the real one stays, which
  // a plain browser would have forgotten; and since a document is refilled from the jar, the next load
  // hands the deleted cookie straight back. Measured on Wikipedia, whose `GeoIP` is domain-scoped.
  const flagsOf = key => JSON.parse(decodeURIComponent(key.split('|')[8]));
  const named = name => [...jar.keys()].find(key => key.startsWith('__Host-cw|') && key.split('|')[2] === name);
  const { shim, jar } = harness();
  shim.write('GeoIP=1; Domain=site.example');
  shim.write('GeoIP=; Domain=site.example; Max-Age=0');
  const tombstone = named(encodeURIComponent('GeoIP'));
  assert.ok(tombstone, 'the delete is a tombstone, not a silence: ' + [...jar.keys()]);
  assert.equal(tombstone.split('|')[3], encodeURIComponent('site.example'), 'and it names the domain it means');
  assert.equal(flagsOf(tombstone).hostOnly, false, 'with the scope the write carried: ' + tombstone);
  // The host-only half, so the flag cannot simply be written `false` everywhere.
  shim.write('t=1');
  shim.write('t=; Max-Age=0');
  assert.equal(flagsOf(named(encodeURIComponent('t'))).hostOnly, true, 'a write with no `Domain=` stays host-only');
});

test('deleting a server-set cookie works too', () => {
  const { shim, jar } = harness({ seed: mirror('sid') + '=1' });
  assert.equal(shim.read(), 'sid=1');
  shim.write('sid=; Path=/; Max-Age=0');
  assert.equal(shim.read(), '');
  assert.ok([...jar.keys()].every(key => key.startsWith('__Host-cw|')), 'the consumed copy is gone, not waiting to resurrect the name');
});

test('the mirror is consumed once — no resurrection', () => {
  const { shim, jar } = harness({ seed: mirror('sid') + '=1' });
  assert.equal(shim.read(), 'sid=1');
  shim.write('sid=2');
  assert.equal(shim.read(), 'sid=2', 'the page\'s own write outranks the mirror it arrived after');
  assert.ok(![...jar.keys()].some(key => key.startsWith('__Host-s|')), 'the `s` copy was consumed: ' + [...jar.keys()]);
  assert.equal(jar.get([...jar.keys()].find(key => key.startsWith('__Host-cw|'))), '2');
});

test('a copy written by another window is folded on the next read', () => {
  const { store, shim } = harness();
  store.put(mirror('shared', { type: 'w', at: NOW + 1000 }) + '=from-b');
  assert.equal(shim.read(), 'shared=from-b', 'no storage event, no polling — the jar is the message');
});

test('a malformed mirror name is ignored, not parsed, and left for the door to expire', () => {
  const { shim, store } = harness({ seed: '__Host-s|short=1; __Host-x|a|b|c|d|e|f|g|h=2' });
  assert.equal(shim.read(), '');
  assert.ok(store.get().includes('__Host-s|short=1'), 'an unknown shape is not this shim\'s to delete');
});

test('Max-Age outranks Expires, and either one can delete', () => {
  const { shim } = harness();
  shim.write('t=1; Expires=' + new Date(NOW - 86400000).toUTCString() + '; Max-Age=600');
  assert.equal(shim.read(), 't=1', 'a future Max-Age beats a past Expires');
  shim.write('u=1; Expires=' + new Date(NOW + 86400000).toUTCString() + '; Max-Age=0');
  assert.equal(shim.read(), 't=1', 'and Max-Age=0 deletes whatever Expires said');
});

test('the page\'s own order survives, and an update keeps its place', () => {
  const { shim } = harness();
  shim.write('b=1');
  shim.write('a=2');
  shim.write('b=3');
  assert.equal(shim.read(), 'b=3; a=2');
});

test('a cookie written without `=` has the empty value a browser gives it', () => {
  const { shim } = harness();
  shim.write('flag');
  assert.equal(shim.read(), 'flag=');
});

test('patch installs where the browser keeps the accessor, and the jar holds the mirror', () => {
  const { shim, document, proto, store } = harness();
  assert.deepEqual(shim.patch({ document }).patched, ['document.cookie']);
  document.cookie = 'a=1';
  assert.equal(document.cookie, 'a=1', 'the page reads its own write back synchronously');
  assert.ok(store.get().includes('__Host-cw|'),
    'the native jar holds the mirror, which is what the transport reads');
  assert.ok(!store.get().includes('a=1'),
    'and holds no bare site cookie of its own');
  assert.deepEqual(shim.patch({}).skipped, ['document.cookie'], 'a window without this document says so');
});

test('remove is the delete a caller reaches for, path and all', () => {
  const { shim, jar } = harness();
  shim.write('t=1; Path=/app');
  assert.equal(jar.size, 1);
  shim.remove('t', { path: '/app' });
  assert.equal(shim.read(), '');
  assert.ok(![...jar.values()].some(Boolean));
});

test('the shim says what it is missing', () => {
  assert.throws(() => createCookieShim({}), /needs a realm/);
  const realm = createRealm({ physical: HOST, destination: 'https://site.example/', proxy: d => d });
  assert.throws(() => createCookieShim({ realm }), /needs a document/);
  assert.throws(() => createCookieShim({ realm, document: {} }), /cookie accessor/);
});

test('a claim wider than the site is refused, as a browser refuses it: that is how pages find their own domain', () => {
  const { shim } = harness({ destination: 'https://shop.gandi.net/en', registrable: 'gandi.net' });
  shim.write('t=1; domain=net');
  assert.equal(shim.read(), '', 'analytics tries `net` first and would file every later cookie there');
  shim.write('t=1; domain=.gandi.net');
  assert.equal(shim.read(), 't=1');
  const suffix = harness({ destination: 'https://github.io/', registrable: '' });
  suffix.shim.write('own=1; domain=github.io');
  assert.equal(suffix.shim.read(), 'own=1', 'a suffix that is itself a site keeps a host-only cookie');
  const unknown = harness({ destination: 'https://a.site.example/' });
  unknown.shim.write('t=1; domain=example');
  assert.equal(unknown.shim.read(), '', 'without the list, one label is never a domain');
  unknown.shim.write('e=1; domain=; path=/');
  assert.equal(unknown.shim.read(), 'e=1', 'an empty domain says nothing');
});

test('what the jar held already is taken in on load and leaves no copy behind', () => {
  const { shim, jar } = harness({ seed: mirror('held', { type: 'ss' }) + '=old; ' + mirror('news') + '=new' });
  shim.sync();
  const kinds = [...jar.keys()].map(key => key.split('|')[0]);
  assert.deepEqual(kinds, ['__Host-w'], 'only the news is passed on to other pages of the site');
  assert.equal(shim.read().split('; ').sort().join('; '), 'held=old; news=new');
});

test('a page that takes the accessor from Document.prototype takes the page\'s view with it', () => {
  const { shim, document, proto, store } = harness({ seed: mirror('sid') + '=abc' });
  shim.patch({ document });
  const taken = Object.getOwnPropertyDescriptor(proto, 'cookie');
  Object.defineProperty(document, 'cookie', { get() { return taken.get.call(document); }, set(v) { taken.set.call(document, v); } });
  document.cookie = 'choice=all';
  assert.equal(document.cookie.split('; ').sort().join('; '), 'choice=all; sid=abc');
  assert.ok(!/(^|; )choice=/.test(store.get()), 'nothing is filed under the site\'s bare name');
});

test('copies for the page that is starting are not taken by the one it replaces', () => {
  const { shim, store, jar } = harness({ seed: mirror('mine', { type: 'ss' }) + '=1' });
  assert.equal(shim.read(), 'mine=1');
  const next = mirror('next', { type: 'ss' });
  store.put(next + '=2');                       // the next page's, arriving while this one says goodbye
  assert.equal(shim.read(), 'mine=1');
  assert.ok(jar.has(next), 'left for the page it is for');
  shim.write('next=; Max-Age=0');
  assert.ok(!jar.has(next), 'but not past a removal');
});

test('two cookies of one name are two cookies, and removing one leaves the other', () => {
  const { shim } = harness({ destination: 'https://www.site.example/shop/list' });
  shim.write('q=site; Domain=site.example; Path=/');
  shim.write('q=; Path=/; Max-Age=0');              // qualified.com's chat: only the one of `www`
  assert.equal(shim.read(), 'q=site');
  shim.write('q=own; Path=/');
  assert.equal(shim.read(), 'q=site; q=own');
  shim.write('q=folder');
  assert.equal(shim.read(), 'q=folder; q=site; q=own', 'no path is the page\'s folder, and the narrower path comes first');
  shim.write('q=; Domain=site.example; Path=/; Max-Age=0');
  assert.equal(shim.read(), 'q=folder; q=own');
});

test('a page reads the cookies of its own path', () => {
  const { shim } = harness({ destination: 'https://site.example/shop/list' });
  for (const path of ['/shop', '/shop/', '/sho', '/blog', '/shop/list/2']) shim.write('p=' + path + '; Path=' + path);
  assert.equal(shim.read(), 'p=/shop/; p=/shop');
});

test('the site\'s news beside a write is the newer, whatever its clock says', () => {
  const { shim, store } = harness();
  shim.write('sid=old; Path=/');
  store.put(mirror('sid', { at: NOW - 5000 }) + '=new');
  assert.equal(shim.read(), 'sid=new');
  store.put(mirror('sid', { at: NOW - 9000, expires: 1 }) + '=');
  assert.equal(shim.read(), '', 'and its removal too');
  shim.write('login=; Path=/; Max-Age=0');
  store.put(mirror('login', { at: NOW - 5000 }) + '=in');
  assert.equal(shim.read(), 'login=in');
});

test('a removal by another tab reaches this one', () => {
  const { shim, store } = harness();
  shim.write('sid=1; Path=/');
  store.put(mirror('sid', { type: 'cw', at: NOW + 1, expires: 0 }) + '=');
  assert.equal(shim.read(), '');
});

test('removing what is not there writes nothing, unless it lies on another path', () => {
  const { shim, jar } = harness();
  for (let n = 0; n < 50; n++) shim.write('_ga' + n + '=; Path=/; Max-Age=0');
  assert.equal(jar.size, 0);
  shim.write('x=; Path=/elsewhere; Max-Age=0');
  assert.equal(jar.size, 1);
});
