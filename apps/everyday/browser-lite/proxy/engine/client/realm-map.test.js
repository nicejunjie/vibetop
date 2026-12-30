'use strict';
// Said before `realm-policy.cjs` is required, because that module asks the seam for its
// vocabulary at load: on the default choice the answer is the old engine's, and a host with
// no `node_modules` — which is what CI installs, and what a native-only host has — cannot
// answer it. The digest this test is about is the same bytes either way; the choice only
// decides which cookie library the registry's *site* rule came from.
// `engine/independence.test.js` runs every engine test this way, so the tier cannot quietly
// need the engine it replaces again.
process.env.VT_BROWSER_ENGINE = 'native';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const realmHost = require('../../realm-host.js');
const { RealmRegistry, mainContext } = require('../../realm-policy.cjs');
const { createRealmMap } = require('./realm-map.js');

// The page's address book for realm hosts, tested against the *real* digest and the real
// registry rather than against a string someone typed: the whole claim is that a page and
// the door agree on which host an origin's bytes live on, and a hand-written host would
// pass even if the two had drifted. `realm-host.test.cjs` pins the HMAC itself; this pins
// the rules about when the page may use it.

const DOCUMENT = 'https://shop.example';
function context(overrides = {}) {
  const registry = new RealmRegistry({ uid: 7, profile: 'a'.repeat(32), secret: 'test', domain: 'example.test' });
  const realm = mainContext(DOCUMENT);
  const self = registry.describe(DOCUMENT + '/', realm);
  return Object.assign({
    registry, realm,
    config: {
      realmHost,
      key: registry.resourceKey(realm).toString('base64url'),
      affixes: registry.hostAffixes(),
      documentOrigin: DOCUMENT,
      self: { physical: self.physical, windowId: 'window-1' },
    },
  }, overrides);
}

test('the document\'s own origin is answered by its own realm, without a digest or a round trip', () => {
  const { config, registry, realm } = context();
  let lookups = 0;
  const map = createRealmMap({ ...config, lookup: () => { lookups++; return null; } });
  const mine = map.forOrigin(DOCUMENT);
  assert.equal(mine.physical, config.self.physical, 'a page is served from the host it is standing on');
  assert.equal(mine.windowId, 'window-1', 'and its window is its own');
  assert.equal(lookups, 0, 'the answer the page already had is not asked for again');
  assert.equal(mine.physical, registry.describe(DOCUMENT + '/x', realm).physical, 'which is the host the door serves it from');
});

test('a third-party origin is named locally, and named as the registry names it', () => {
  const { config, registry, realm } = context();
  const map = createRealmMap(config);
  for (const origin of ['https://cdn.example', 'https://ads.tracker.example:8443', 'http://plain.example']) {
    const named = map.forOrigin(origin);
    assert.equal(named.physical, registry.describe(origin + '/app.js', realm).physical,
      origin + ': the page and the door must agree, or the door refuses before dialling');
    assert.notEqual(named.physical, config.self.physical, origin + ': a second origin is a second host');
    assert.equal(named.windowId, 'window-1', 'the tab is the same tab, whoever owns the bytes');
  }
});

test('a named origin is remembered, because a page asks a thousand times', () => {
  const { config } = context();
  let digests = 0;
  const map = createRealmMap({ ...config, realmHost: (...args) => { digests++; return realmHost(...args); } });
  const first = map.forOrigin('https://cdn.example');
  const second = map.forOrigin('https://cdn.example');
  assert.equal(digests, 1, 'one digest per origin: ' + digests);
  assert.equal(second, first, 'and the same object back, so a page cannot see two hosts for one origin');
  assert.equal(map.size(), 1, 'the book holds one entry');
});

test('without a context key the page asks the door once, and remembers what it was told', () => {
  const { config } = context();
  let asked = [];
  const map = createRealmMap({ ...config, key: null,
    lookup: origin => { asked.push(origin); return { physical: 'https://bl-u7-from-the-door.example.test', windowId: 'window-9' }; } });
  assert.equal(map.local(), false, 'no key, no local naming');
  assert.equal(map.forOrigin('https://cdn.example').physical, 'https://bl-u7-from-the-door.example.test');
  map.forOrigin('https://cdn.example');
  assert.deepEqual(asked, ['https://cdn.example'], 'the round trip happens once per origin: ' + asked.join(','));
});

test('a page with neither a key nor a way to ask behaves as it did before this map existed', () => {
  const { config } = context();
  const map = createRealmMap({ ...config, key: null });
  assert.equal(map.forOrigin('https://cdn.example').physical, config.self.physical,
    'the document realm is the old answer, so the failure stays the known 403 rather than becoming a new one');
});

test('a locally named realm still needs a document to belong to', () => {
  const { config } = context();
  const map = createRealmMap({ ...config, self: null, documentOrigin: null });
  assert.equal(map.forOrigin('https://cdn.example').windowId, null, 'no document, no window to carry');
  assert.match(map.forOrigin('https://cdn.example').physical, /^https:\/\/bl-u7-[0-9a-f]{32}\.example\.test$/);
  assert.throws(() => createRealmMap({}), /realm-host digest/);
});
