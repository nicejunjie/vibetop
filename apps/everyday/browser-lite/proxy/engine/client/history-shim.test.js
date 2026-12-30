'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../url-codec.cjs');
const { createRealm } = require('./realm.js');
const { createHistoryShim } = require('./history-shim.js');

// The router's address book, with the real codec on both sides — the same builder and
// reader the bundle hands it — over a window that has the three things the shim asks
// of one: a `history` instance of a `History.prototype` with the native methods, an
// `addEventListener` a `popstate` can arrive through, and a `location` whose `href`
// the browser (here: the test) moves on a traverse.
const REALM = { proxyProtocol: 'https:', proxyHostname: 'bl-u1000-3f.vt-proxy.example', proxyPort: 443 };
const url = destination => codec.proxyUrl(destination, { sessionId: 'sess1', windowId: '1~2~3', ...REALM });

function harness({ destination = 'https://site.example/a/b?x=1' } = {}) {
  const realm = createRealm({ physical: url(destination), destination, proxy: d => url(d, { resourceType: null }) });
  const calls = [];
  const History = function FakeHistory() {};
  History.prototype = {
    pushState(state, title, address) { calls.push({ kind: 'pushState', state, title, address }); },
    replaceState(state, title, address) { calls.push({ kind: 'replaceState', state, title, address }); },
  };
  const globals = {
    History,
    history: Object.create(History.prototype),
    location: { href: url(destination) },
    listeners: {},
    addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); },
  };
  const shim = createHistoryShim({ realm, url, parse: codec.parseProxyUrl, globals });
  const report = shim.patch(globals);
  return { realm, shim, globals, calls, report };
}

test('pushState takes the site path and hands the browser a proxy URL of it', () => {
  const { realm, globals, calls } = harness();
  globals.history.pushState({ v: 1 }, 'next', '/next');
  assert.equal(calls.length, 1, 'the native method answered');
  const parsed = codec.parseProxyUrl(calls[0].address);
  assert.ok(parsed && parsed.destUrl, 'what the browser was told is one of ours: ' + calls[0].address);
  assert.equal(parsed.destUrl, 'https://site.example/next', 'and it carries the pushed site address: ' + calls[0].address);
  assert.ok(!parsed.resourceType, 'a pushed address is a document, not an ajax request: ' + JSON.stringify(parsed.resourceType));
  assert.equal(parsed.sessionId, 'sess1', 'and it stays in this session and tab: ' + calls[0].address);
  assert.equal(realm.location.href, 'https://site.example/next',
    'location.href reads back the site address afterwards: ' + realm.location.href);
  assert.equal(realm.location.pathname, '/next');
});

test('the state rides to the native call untouched, so history.state needs no map', () => {
  const { globals, calls } = harness();
  const state = { scroll: { x: 0, y: 40 } };
  globals.history.pushState(state, '', '/next');
  assert.equal(calls[0].state, state, 'the very object the page passed, not a copy or a wrapper');
  assert.equal(calls[0].title, '', 'and the title is passed along as the browser wants it');
});

test('replaceState moves the realm and the browser alike', () => {
  const { realm, globals, calls } = harness();
  globals.history.replaceState(null, '', '/other?q=2');
  assert.equal(calls[0].kind, 'replaceState', 'the native replace answered');
  assert.equal(codec.parseProxyUrl(calls[0].address).destUrl, 'https://site.example/other?q=2',
    'the browser holds a proxy URL of it: ' + calls[0].address);
  assert.equal(realm.location.href, 'https://site.example/other?q=2', 'and the realm moved the same way: ' + realm.location.href);
});

test('a relative address resolves against the document, not the realm', () => {
  const { realm, globals, calls } = harness({ destination: 'https://site.example/a/b?x=1' });
  globals.history.pushState(null, '', 'c.html');
  assert.equal(codec.parseProxyUrl(calls[0].address).destUrl, 'https://site.example/a/c.html',
    'the document\'s folder, as `new URL` and the realm agree: ' + calls[0].address);
  assert.ok(!realm.location.href.includes('bl-u1000'), 'and the page never sees the realm: ' + realm.location.href);
});

test('pushState with no URL leaves the browser address exactly as it is', () => {
  const { realm, globals, calls } = harness();
  const before = globals.location.href;
  globals.history.pushState({ s: 2 }, '');
  assert.equal(calls[0].address, undefined, 'the native method got no third argument: ' + JSON.stringify(calls[0].address));
  assert.equal(globals.location.href, before, 'the physical address is untouched: ' + globals.location.href);
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1', 'and the realm stayed put: ' + realm.location.href);
});

test('a cross-origin address throws SecurityError and moves nothing', () => {
  const { realm, globals, calls } = harness();
  assert.throws(() => globals.history.pushState(null, '', 'https://elsewhere.test/x'),
    error => error.name === 'SecurityError',
    'a browser refuses it, and `realm.record` names the refusal as the caller\'s job to raise');
  assert.equal(calls.length, 0, 'the native method was not reached: ' + JSON.stringify(calls));
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1', 'the realm stayed: ' + realm.location.href);
});

// `window.location` is unforgeable, so the server's span edits virtualise a bare `location` and
// cannot reach `window.location.href` — which a page can therefore read as one of our proxy URLs
// and hand straight back. GitHub does exactly that when it normalises its address on load, and the
// refusal was a page error on every GitHub navigation: our own currency, read as another origin.
test('an address in our own encoding is the same site, decoded before it is compared', () => {
  const { realm, globals, calls } = harness();
  globals.history.replaceState(null, '', url('https://site.example/next'));
  assert.equal(calls.length, 1, 'the native method answered: ' + JSON.stringify(calls));
  assert.equal(codec.parseProxyUrl(calls[0].address).destUrl, 'https://site.example/next',
    'and what the browser was told is a proxy URL of the site address, not of the realm path');
  assert.equal(realm.location.href, 'https://site.example/next', 'the realm read it back: ' + realm.location.href);

  // The permission is not widened: a *different* site is still refused, whether the page names it
  // plainly or hands us ours with their destination inside it.
  const refused = harness();
  assert.throws(() => refused.globals.history.replaceState(null, '', url('https://elsewhere.test/x')),
    error => error.name === 'SecurityError',
    'encoding is not a licence: this is the same cross-origin pushState the test above refuses');
  assert.equal(refused.calls.length, 0, 'and nothing moved: ' + JSON.stringify(refused.calls));
});

test('an address the shim cannot place keeps the URL and still takes the state', () => {
  // The browser would throw SyntaxError; the conservative answer is the one the other
  // shims give: rewrite nothing you cannot read back, and let the entry happen.
  const { realm, globals, calls } = harness();
  globals.history.pushState({ s: 3 }, '', 'http://[::1');
  assert.equal(codec.parseProxyUrl(calls[0].address).destUrl, 'https://site.example/a/b?x=1',
    'the entry carries the current address, proxied: ' + calls[0].address);
  assert.deepEqual(calls[0].state, { s: 3 }, 'and the state the page wanted stored');
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1', 'the realm did not move: ' + realm.location.href);
});

test('a popstate re-reads the realm from the browser address', () => {
  const { realm, globals, calls } = harness();
  const start = globals.location.href;
  globals.history.pushState(null, '', '/next');
  assert.equal(realm.location.href, 'https://site.example/next', 'pushed first: ' + realm.location.href);
  // Back: the browser restores the previous physical URL and fires popstate. The realm
  // has no journal, so re-reading its own address is how it keeps up.
  globals.location.href = start;
  assert.equal(globals.listeners.popstate.length, 1, 'the shim registered exactly one listener');
  globals.listeners.popstate[0]();
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1',
    'the realm re-read the address the browser moved to: ' + realm.location.href);
  assert.equal(calls.length, 1, 'and the listener did not re-enter the native method: ' + calls.length);
});

test('a popstate to an address that is not ours leaves the realm alone', () => {
  const { realm, shim } = harness();
  shim.onPopState.call(null); // no move happened: the physical address is still this document's
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1', 'a re-read of our own address is a no-op: ' + realm.location.href);
  // A document that genuinely left the realm reloads anyway; the shim must not invent
  // a destination out of an address the codec does not recognise.
  const other = harness();
  other.globals.location.href = 'https://service.example/browser-lite.html';
  other.shim.onPopState();
  assert.equal(other.realm.location.href, 'https://site.example/a/b?x=1',
    'a foreign address left the realm where it was: ' + other.realm.location.href);
});

test('another frame\'s history is passed through untouched', () => {
  // The shape `frame-history-guard.test.cjs` pins for the old engine: a history that
  // is not this window's own belongs to that frame's realm, so the site spelling
  // reaches the native method exactly as the page wrote it.
  const { realm, globals, calls } = harness();
  const other = Object.create(globals.History.prototype);
  other.pushState(null, '', '/elsewhere');
  assert.equal(calls[0].address, '/elsewhere', 'nothing was rewritten for a foreign history: ' + calls[0].address);
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1', 'and this realm did not record it: ' + realm.location.href);
});

test('a window without History reports the skip by name, and a window without addEventListener names the listener', () => {
  const { realm } = harness();
  const bare = createHistoryShim({ realm, url });
  const report = bare.patch({});
  assert.deepEqual(report.patched, [], 'nothing to patch on an empty object: ' + JSON.stringify(report.patched));
  assert.deepEqual(report.skipped, ['History.pushState', 'History.replaceState', 'popstate'],
    'each skip by name, the rule every shim follows: ' + report.skipped.join(', '));
  const History = function () {};
  History.prototype = { pushState() {}, replaceState() {} };
  const noEvents = createHistoryShim({ realm, url }).patch({ History, history: {}, location: { href: 'https://x.test/' } });
  assert.deepEqual(noEvents.patched, ['History.pushState', 'History.replaceState'],
    'the methods still install where they exist: ' + noEvents.patched.join(', '));
  assert.deepEqual(noEvents.skipped, ['popstate'], 'and the missing listener is a line in the report: ' + noEvents.skipped.join(', '));
});

test('the shim says what it is missing', () => {
  assert.throws(() => createHistoryShim({}), /needs a realm/);
  const realm = createRealm({ destination: 'https://site.example/' });
  assert.throws(() => createHistoryShim({ realm }), /needs a proxy-URL builder/);
});
