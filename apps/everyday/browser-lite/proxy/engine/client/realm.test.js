'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRealm, LOCATION_PROPERTIES, LOCATION_METHODS } = require('./realm.js');

const PHYSICAL = 'https://bl-u1000-0123456789abcdef0123456789abcdef.vt-proxy.example.com/sess1*tab2/https://site.example/a/b?x=1';
const DESTINATION = 'https://site.example/a/b?x=1#frag';
// A realm host that leaked into anything the page reads is the bug this file exists
// to prevent, so the fake builder hands back something that cannot be mistaken for
// the site's own address.
const proxy = url => 'https://bl-u1000-0123.vt-proxy.example.com/sess1/' + url;

function realm(options = {}) {
  const sent = [];
  const instance = createRealm({
    physical: PHYSICAL,
    destination: DESTINATION,
    proxy,
    navigate: (url, info) => sent.push({ url, info }),
    ...options,
  });
  return { realm: instance, sent, location: instance.location };
}

test('a document with a <base href> resolves its relatives against the base', () => {
  // The angular.dev case, measured 2026-12-30: `<base href="/">` served at
  // `/guide/components`, where a plain browser and the engine being replaced both land
  // `probe.png` at the root and a document-only resolver built `/a/probe.png`.
  const { realm: instance } = realm({base: () => 'https://site.example/'});
  assert.equal(instance.baseHref(), 'https://site.example/');
  assert.equal(instance.resolve('probe.png'), 'https://site.example/probe.png');
  assert.equal(instance.resolve('https://cdn.example/x'), 'https://cdn.example/x', 'an absolute value ignores the base');
  assert.equal(instance.resolve(''), 'https://site.example/', 'an empty value is the base, as the browser has it');
  assert.equal(instance.resolve('x', 'https://other.example/d/'), 'https://other.example/d/x',
    'an explicit base still outranks the document base');
  instance.record('next');
  assert.equal(instance.resolve('probe.png'), 'https://site.example/probe.png',
    'and a pushed route does not outrank it either — `pushState` resolves against the base too');
  const thrown = realm({base: () => { throw new Error('no document'); }}).realm;
  assert.equal(thrown.baseHref(), null, 'a base getter that throws is a document with no base');
  assert.equal(thrown.resolve('probe.png'), 'https://site.example/a/probe.png');
});

test('a URL written in realm currency is answered in the site\'s', () => {
  // The measured shape: `location.origin + '/youtubei/v1/att/log?prettyPrint=false'` from code the
  // rewrite never saw. `window.location` is unforgeable and WebKit's `Location` instance keeps its
  // `origin` non-configurable, so this is the one address a realm document cannot virtualise at
  // runtime — which makes writing the door's host where the site's belongs a thing pages do.
  const { realm: instance } = realm();
  const host = new URL(PHYSICAL).origin;
  assert.equal(instance.siteAddress(host + '/youtubei/v1/att/log?prettyPrint=false'),
    'https://site.example/youtubei/v1/att/log?prettyPrint=false');
  assert.equal(instance.siteAddress(host + '/api/log#frag'), 'https://site.example/api/log#frag',
    'the fragment travels, because a composed address can name a place in the page');
  assert.equal(instance.siteAddress('https://site.example/a/b?x=1'), 'https://site.example/a/b?x=1',
    'a site address is left exactly as written');
  assert.equal(instance.siteAddress('https://cdn.example/x.js'), 'https://cdn.example/x.js',
    "and so is a stranger's — this rule is about the door's host, not about any host");
  assert.equal(instance.siteAddress(PHYSICAL), PHYSICAL, 'a proxy URL already carries its destination');
  assert.equal(instance.siteAddress('/not-a-url'), '/not-a-url',
    'and a value the parser cannot place stays the page\'s own');
  // A realm with no physical address (a bare realm, a worker the door bannered without one) has no
  // currency to recognise, so it answers everything as written rather than guessing.
  const homeless = createRealm({ destination: DESTINATION, proxy });
  assert.equal(homeless.siteAddress('https://bl-u1000-0123.vt-proxy.example.com/x'),
    'https://bl-u1000-0123.vt-proxy.example.com/x');
});

test('every address a page can read is the site\'s, never the realm\'s', () => {
  const { realm: instance, location } = realm();
  const site = new URL(DESTINATION);
  for (const name of LOCATION_PROPERTIES) {
    assert.ok(name in location, 'a location has a ' + name);
    assert.doesNotMatch(String(location[name]), /vt-proxy|bl-u1000/, 'location.' + name + ' leaked the realm host');
  }
  assert.equal(location.href, DESTINATION);
  assert.equal(location.origin, 'https://site.example', 'a site\'s own same-origin check compares against this');
  assert.equal(location.hostname, 'site.example');
  assert.equal(location.pathname, '/a/b');
  assert.equal(location.search, '?x=1');
  assert.equal(location.hash, '#frag');
  assert.equal(String(location), DESTINATION, 'a location is a string as far as a page is concerned');
  assert.equal('' + location, DESTINATION);
  assert.equal(instance.destination, DESTINATION);
  assert.equal(instance.physical, PHYSICAL, 'and the physical address is still there for the bridge to compare against');
});

test('a relative write is resolved against the document, not the realm', () => {
  const { realm: instance, sent, location } = realm();
  location.pathname = '/next';
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, proxy('https://site.example/next?x=1#frag'),
    'the navigator is handed a proxy URL, which is the only address the physical window understands');
  assert.equal(sent[0].info.destination, 'https://site.example/next?x=1#frag');
  assert.equal(location.pathname, '/next', 'and the page reads the new address back in the site\'s terms');
  assert.equal(instance.resolve('../up'), 'https://site.example/up',
    'the resolver the rest of the bundle will share is the same one the setters use');
  assert.equal(instance.resolve(''), instance.location.href, 'an empty value is the document itself, wherever it is now');
});

test('a cross-origin URL a page computed is proxied, whatever the realm it was computed in', () => {
  const { realm: instance, sent } = realm();
  instance.assign('https://api.other.test/v2/items?page=2');
  assert.equal(sent[0].info.destination, 'https://api.other.test/v2/items?page=2');
  assert.match(sent[0].url, /api\.other\.test/, 'the destination rides inside the proxy URL rather than replacing it');
  instance.replace('https://other.test/');
  assert.equal(sent[1].info.replace, true, 'a replace says so, or the tab grows a history entry the page never asked for');
});

test('a hash change is not a navigation', () => {
  const { realm: instance, sent, location } = realm();
  location.hash = '#/route/2';
  assert.equal(sent.length, 0, 'a proxy that re-fetched here would reload a hash-routing SPA on every link click');
  assert.equal(location.href, 'https://site.example/a/b?x=1#/route/2');
  assert.equal(location.hash, '#/route/2');
  assert.equal(instance.location.search, '?x=1', 'and the rest of the address is untouched');
});

test('a search may be written with or without its mark', () => {
  for (const written of ['?y=2', 'y=2']) {
    const { realm: instance, sent } = realm();
    instance.location.search = written;
    assert.equal(sent[0].info.destination, 'https://site.example/a/b?y=2#frag', written);
  }
  const { realm: instance, sent } = realm();
  instance.location.search = '';
  assert.equal(sent[0].info.destination, 'https://site.example/a/b#frag', 'clearing it removes the query');
});

test('without a navigator a write says so and changes nothing', () => {
  const { realm: instance, location } = realm({ navigate: null });
  assert.equal(location.href, DESTINATION, 'a read-only realm is still useful: the page sees the right address');
  assert.throws(() => { location.pathname = '/gone'; }, /no navigator/);
  assert.equal(location.pathname, '/a/b', 'and the address is where it was, not half-moved');
  assert.throws(() => instance.reload(), /no navigator/);
});

test('without a proxy-URL builder a read still works and a write is named', () => {
  const { realm: instance } = realm({ proxy: null });
  assert.equal(instance.location.origin, 'https://site.example');
  assert.throws(() => instance.assign('https://other.test/'), /no proxy-URL builder/);
});

test('a reload is a navigation even when the address has a fragment', () => {
  const { realm: instance, sent } = realm();
  instance.reload();
  assert.equal(sent.length, 1, 'move() would have called this a same-document change, which is why reload is not move');
  assert.equal(sent[0].info.reload, true);
  assert.equal(sent[0].url, proxy(DESTINATION));
});

test('the location itself can navigate, because a page holds a location and not a realm', () => {
  // `window.location` cannot be replaced, so the only way a page reaches this object through that
  // property is for the server to edit the read (`rewrite-js.cjs`) — and an object that answered
  // `href` while throwing at `assign` would hand the page an address it could read and not act on.
  const { realm: instance, sent, location } = realm();
  for (const name of LOCATION_METHODS) assert.equal(typeof location[name], 'function', 'a location has a ' + name);
  location.assign('/next');
  assert.equal(location.pathname, '/next');
  assert.equal(sent[0].url, proxy('https://site.example/next'),
    'assign is the realm\'s own address change, so it leaves through the same door as a link click');
  assert.equal(sent[0].info.replace, undefined);
  location.replace('https://site.example/replaced?y=2');
  assert.equal(location.search, '?y=2');
  assert.equal(location.hash, '', 'a whole new address replaces the fragment rather than keeping it');
  assert.equal(sent[1].info.replace, true, 'and the browser\'s distinction between the two survives');
  location.reload();
  assert.equal(sent[2].info.reload, true);
  assert.equal(sent[2].url, proxy('https://site.example/replaced?y=2'));
  assert.equal(instance.destination, location.href, 'the realm and the location it handed out are one address');
  const { location: stranded } = realm({ navigate: null });
  assert.throws(() => stranded.reload(), /no navigator/, 'a realm that cannot navigate says so rather than doing nothing');
});

test('a same-document address change can be applied without leaving the document', () => {
  const { realm: instance, sent } = realm();
  const applied = instance.record('/a/b?x=2');
  assert.equal(applied.sameDocument, true);
  assert.equal(sent.length, 0, 'this is the half history.pushState will call; the history itself is the bridge\'s');
  assert.equal(instance.location.search, '?x=2');
  const elsewhere = instance.record('/somewhere/else');
  assert.equal(elsewhere.sameDocument, true, 'a pushState to another path is still the same document, and never a fetch');
  const away = instance.record('https://elsewhere.test/');
  assert.equal(away.sameDocument, false, 'another origin is what a browser refuses to pushState');
  assert.equal(sent.length, 0, 'recording is never a navigation, even across origins — that is what makes it record');
});

test('the navigator can be wired after the realm exists', () => {
  const { realm: instance, location } = realm({ navigate: null });
  const sent = [];
  assert.equal(instance.navigator((url, info) => sent.push(url + ' ' + info.destination)), null);
  location.href = 'https://site.example/late';
  assert.deepEqual(sent, [proxy('https://site.example/late') + ' https://site.example/late']);
  assert.equal(typeof instance.navigator(null), 'function', 'and it can be taken away again, returning the previous one');
  assert.throws(() => { location.href = 'https://site.example/later'; }, /no navigator/);
});

test('a realm is built from a destination, and says what it was not given', () => {
  assert.throws(() => createRealm({}), /needs the destination URL/);
  assert.throws(() => createRealm({ destination: 'not a url' }), /not a URL/);
  assert.throws(() => { const r = createRealm({ destination: 'https://site.example/' }); r.navigator(() => {}); r.location.href = '/x'; }, /no proxy-URL builder/);
});

test('an unparseable value leaves the page where it is', () => {
  const { realm: instance, sent } = realm();
  instance.assign('http://');
  assert.equal(sent.length, 0, 'a browser would not navigate either, and the realm does not throw at the caller');
  assert.equal(instance.destination, DESTINATION);
});

test('the ancestors a realm does not have are still the shape a page can spread', () => {
  // WebKit has no `location.ancestorOrigins` at all; the realm answers the *shape* so a
  // Chrome-shaped feature test does not stop at `!!` and then throw on the spread — Figma's
  // boot did exactly that to a `{length:0}` object (measured 2026-12-30).
  const { realm: instance } = realm();
  const ancestors = instance.location.ancestorOrigins;
  assert.equal(ancestors.length, 0);
  assert.deepEqual([...ancestors], [], 'truthy is not enough: the page that checked it goes on to iterate it');
});

test('a fragment change is the browser\'s to make, and a navigation is not', () => {
  // `:target`, the scroll, the history entry and `hashchange` all come from the real address.
  const moved = [];
  const { location, sent } = realm({ fragment: (hash, how) => moved.push([hash, !!how.replace]) });
  location.hash = 'two';
  location.href = '#three';
  location.replace('#four');
  assert.deepEqual(moved, [['#two', false], ['#three', false], ['#four', true]]);
  assert.equal(location.href, 'https://site.example/a/b?x=1#four');
  assert.equal(sent.length, 0);
  location.href = '/c#five';
  assert.deepEqual([moved.length, sent.length], [3, 1]);
});

test('an address that is not the web\'s goes to the browser as written, and the document stays where it is', () => {
  const went = [];
  const realm = createRealm({ physical: 'https://bl-u1-aa.example', destination: 'https://site.example/a',
    proxy: destination => 'https://bl-u1-aa.example/p/' + destination, navigate: address => went.push(address) });
  for (const address of ['mailto:a@b.example', 'blob:https://bl-u1-aa.example/7f47364c']) realm.assign(address);
  realm.location.href = 'tel:123';
  assert.deepEqual(went, ['mailto:a@b.example', 'blob:https://bl-u1-aa.example/7f47364c', 'tel:123']);
  assert.equal(realm.destination, 'https://site.example/a');
});
