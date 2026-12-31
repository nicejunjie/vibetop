'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createReferrerShim } = require('./referrer-shim.js');
const codec = require('../url-codec.cjs');

// Measured through the door on Wikipedia 2026-12-30: after a same-site click the browser answers
// the referring page's whole proxy address — session and signed relay capability in the path, five
// hundred-odd characters — and the engine being replaced answers the site address. These are the
// two currencies, spelled out so every assertion below says which one it expects.
const REALM = { sessionId: 'sess1', windowId: '1~2~3', proxyProtocol: 'https:',
  proxyHostname: 'bl-u1000-3f.vt-proxy.example', proxyPort: 443 };
const proxied = (destination, options = {}) => codec.proxyUrl(destination, { ...REALM, ...options });

/**
 * A document with the browser's own shape: `referrer` as a getter on the *prototype*, where a real
 * `Document` has it, and a `globals` object whose `document` is this one. `nativeReferrer` is what
 * the browser would answer, which the tests set to each of the shapes a referrer arrives in.
 */
function fakeDocument(nativeReferrer = '') {
  function Document() {}
  Object.defineProperty(Document.prototype, 'referrer', {
    configurable: true, enumerable: true,
    get() { return this.nativeReferrer; },
  });
  const document = new Document();
  document.nativeReferrer = nativeReferrer;
  const globals = { document };
  return { document, globals, state: document };
}

test('a referrer that is one of ours answers the page it stands for', () => {
  const { document } = fakeDocument(proxied('https://en.wikipedia.org/wiki/Ada_Lovelace'));
  const shim = createReferrerShim({ document, parse: codec.parseProxyUrl });
  assert.equal(shim.read(), 'https://en.wikipedia.org/wiki/Ada_Lovelace',
    'the site address, which is what the engine being replaced answers and what a page compares against `location.origin`');
  assert.ok(shim.raw().includes('bl-u1000-3f'), 'the realm answer is still there underneath, for a diagnostics read');
  assert.equal(shim.read().includes('vt-proxy'), false, 'and Lite\'s own host name does not reach the page');
  const typed = createReferrerShim({ document: fakeDocument(proxied('https://site.example/a', { resourceType: 'i' })).document,
    parse: codec.parseProxyUrl });
  assert.equal(typed.read(), 'https://site.example/a', 'a frame\'s referrer is read the same way, type token or not');
});

test('a referrer that is not one of ours answers nothing', () => {
  const read = value => createReferrerShim({ document: fakeDocument(value).document, parse: codec.parseProxyUrl }).read();
  assert.equal(read('https://ui.vt-proxy.example.com/'), '',
    'the tab was opened by Lite\'s UI, and a top-level tab reads like a typed address — which is why claude.ai keeps its sidebar');
  assert.equal(read('https://bl-u1000-3f.vt-proxy.example/'), '',
    'a cross-site referrer arrives as a bare realm origin with no destination in it: a realm names a site, and this cannot name a page');
  assert.equal(read('https://elsewhere.example/page'), '', 'a stranger is not a page of this site\'s either');
  assert.equal(read(''), '', 'and no referrer at all stays the empty string the browser already answers');
  assert.equal(read('not a url'), '', 'a value the reader cannot look at answers nothing rather than throwing');
});

test('the patch shadows the browser, and the report says what it did', () => {
  const { document, globals, state } = fakeDocument(proxied('https://en.wikipedia.org/wiki/Ada_Lovelace'));
  const shim = createReferrerShim({ document, parse: codec.parseProxyUrl });
  assert.deepEqual(shim.patch(globals), { patched: ['document.referrer'], skipped: [] });
  assert.equal(document.referrer, 'https://en.wikipedia.org/wiki/Ada_Lovelace',
    'the page reads the site address off `document.referrer` itself, not off a helper it was told to call');
  state.nativeReferrer = proxied('https://en.wikipedia.org/wiki/Charles_Babbage');
  assert.equal(document.referrer, 'https://en.wikipedia.org/wiki/Charles_Babbage',
    'the read follows the browser, because a referrer is fixed at load and this must not be a snapshot');
  // The accessor goes on the instance, over the prototype's — so the browser's own getter is still
  // reachable, which is how `raw()` and any other engine code reading the prototype still work.
  assert.ok(Object.getOwnPropertyDescriptor(document, 'referrer'), 'shadowed on the document');
  assert.ok(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(document), 'referrer'),
    'and the browser keeps its own, unedited');
});

test('a document that cannot be read is reported, not thrown at', () => {
  const worker = { location: {} };                          // a worker's global: no `document` at all
  const shim = createReferrerShim({ document: fakeDocument().document, parse: codec.parseProxyUrl });
  assert.deepEqual(shim.patch(worker), { patched: [], skipped: ['document.referrer'] },
    'the same shape `cookie.js` reports, so a diagnostics panel has one thing to read');
  assert.throws(() => createReferrerShim({ parse: codec.parseProxyUrl }), /needs a document/);
  assert.throws(() => createReferrerShim({ document: {}, parse: codec.parseProxyUrl }),
    /needs a document with a referrer accessor/);
  assert.throws(() => createReferrerShim({ document: fakeDocument().document }), /needs the codec reader/);
});

test('assigning the referrer still drops, as it does in a browser', () => {
  const { document } = fakeDocument(proxied('https://en.wikipedia.org/wiki/Ada_Lovelace'));
  const shim = createReferrerShim({ document, parse: codec.parseProxyUrl });
  shim.patch({ document });
  // Sloppy mode, which is what a page's script is in unless the module says otherwise: the
  // browser's own accessor has no setter either, so the write is dropped rather than kept in a
  // property the page then reads back differently from every other document.
  new Function('d', 'd.referrer = "https://elsewhere.example/";')(document);
  assert.equal(document.referrer, 'https://en.wikipedia.org/wiki/Ada_Lovelace',
    'a write that the browser would drop does not become a value only this page can see');
});

test('an embed of another site is told its embedder\'s origin', () => {
  const physical = 'https://bl-u1000-3f.vt-proxy.example';
  const shim = createReferrerShim({ document: fakeDocument(physical + '/').document, parse: codec.parseProxyUrl });
  assert.equal(shim.read(), '', 'nothing, until the bridge says whose realm that is');
  shim.embedder = { physical, original: 'https://blog.example' };
  assert.equal(shim.read(), 'https://blog.example/');
  shim.embedder = { physical: 'https://bl-u1000-77.vt-proxy.example', original: 'https://other.example' };
  assert.equal(shim.read(), '', 'and never another site');
});
