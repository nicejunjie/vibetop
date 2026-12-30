'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../url-codec.cjs');
const { createRealm } = require('./realm.js');
const { createDocumentUri, READS } = require('./document-uri.js');

// The three reads are answered from two places — this document from the realm, every other document
// by reading the proxy URL the browser has — so the fixture builds both: a realm at a real proxy
// address (the codec's own builder, not a hand-written string), and documents whose raw getters
// answer what a browser sitting on that address would answer.
const REALM_HOST = 'bl-u1000-3f.vt-proxy.example';
const PHYSICAL = codec.proxyUrl('https://site.example/docs/readme', {
  sessionId: 'sess1', windowId: '1~2~3',
  proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
});
const url = (destination, options = {}) =>
  codec.proxyUrl(destination, Object.assign({ sessionId: 'sess1', windowId: '1~2~3',
    proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443 }, options));

function realm({ destination = 'https://site.example/docs/readme' } = {}) {
  return createRealm({ physical: PHYSICAL, destination, proxy: d => url(d), navigate: () => {} });
}

/**
 * A window with the four reads in the shape a browser has them: on the prototypes, with the raw
 * answers a realm document's browser gives (the proxy URL, and the realm origin), and a setter on
 * none of them.
 */
function documentWindow({ raw = PHYSICAL, over = {} } = {}) {
  // `Document.prototype` under `Node.prototype`, as a browser has them: that is what makes
  // `document.baseURI` a read of the *node* accessor, and why patching `Node` reaches the document.
  // Each document's raw answer is held on the object (`__raw`), because a real frame document has no
  // own accessors — it inherits the ones this sink patches, and only its *value* differs.
  const Node = function () {};
  Node.prototype = { get baseURI() { return this.__raw === undefined ? raw : this.__raw; } };
  const Document = function () {};
  Document.prototype = Object.create(Node.prototype);
  Object.defineProperties(Document.prototype, {
    URL: { get() { return this.__raw === undefined ? raw : this.__raw; }, configurable: true, enumerable: true },
    documentURI: { get() { return this.__raw === undefined ? raw : this.__raw; }, configurable: true, enumerable: true },
  });
  // The window, as a browser has it: `origin` on `Window.prototype`, answering the *physical* origin
  // (the realm host, for a realm document), and the global object being the window itself — which is
  // what the sink compares `this` against.
  const Window = function () {};
  Object.defineProperty(Window.prototype, 'origin', {
    get() {
      const value = this.__origin === undefined ? new URL(this.__raw === undefined ? raw : this.__raw).origin : this.__origin;
      return this.__throws ? (() => { throw new Error('a cross-origin window'); })() : value;
    },
    configurable: true, enumerable: true,
  });
  const globals = Object.create(Window.prototype);
  Object.assign(globals, {Document, Node, Window});
  if (over.ownOrigin) {
    // WebKit's shape, measured 2026-12-30: no `origin` on the prototype to find, an own accessor on
    // the window object — which shadows whatever the prototype holds, so a sink that patches only the
    // prototype reports success and changes nothing.
    delete globals.Window;
    Object.defineProperty(globals, 'origin', {
      get() { return new URL(this.__raw === undefined ? raw : this.__raw).origin; },
      configurable: true, enumerable: true,
    });
  }
  const document = Object.create(Document.prototype);
  globals.document = document;
  const node = Object.create(Node.prototype);
  node.ownerDocument = document;
  globals.node = node;
  globals.window = globals;
  return Object.assign(globals, over);
}

const sink = (options = {}) => createDocumentUri(Object.assign(
  { realm: realm(), parse: codec.parseProxyUrl }, options));

test('this document answers the realm address, all three times', () => {
  // The measured case: `document.baseURI` handing a page a realm host where the engine being
  // replaced hands it the site.
  const globals = documentWindow();
  const page = sink({ globals });
  assert.deepEqual(page.patch(), { patched: READS.map(([i, n]) => i + '.' + n), skipped: [] });
  assert.equal(globals.document.URL, 'https://site.example/docs/readme');
  assert.equal(globals.document.documentURI, 'https://site.example/docs/readme');
  assert.equal(globals.document.baseURI, 'https://site.example/docs/readme',
    '`baseURI` is on `Node.prototype`, so patching there reaches the document too');
  assert.equal(globals.node.baseURI, 'https://site.example/docs/readme', 'and any node inside it');
});

test('the address follows the realm, because a pushed entry is a new address', () => {
  // Measured against the engine being replaced: after `history.pushState({}, '', '/pushed-page')`
  // both `document.URL` and `baseURI` answer `…/pushed-page`. The browser's own document URL does
  // not move on a push, so an answer translated from the raw value would be stuck on the address the
  // document was loaded with.
  const globals = documentWindow();
  const live = realm();
  sink({ globals, realm: live }).patch();
  assert.equal(globals.document.baseURI, 'https://site.example/docs/readme');
  live.assign('https://site.example/other');
  assert.equal(globals.document.URL, 'https://site.example/other', 'a navigation: ' + globals.document.URL);
  assert.equal(globals.node.baseURI, 'https://site.example/other', 'and the nodes with it');
});

test('the window\'s own origin is the realm\'s, in site currency', () => {
  // Measured against the engine being replaced on YouTube: `window.origin` and `self.origin` answer
  // `https://www.youtube.com` there and `https://bl-u1000-…` here, and a page that composes
  // `origin + '/youtubei/v1/att/log'` then asks the door for a realm host as if it were a site.
  const globals = documentWindow();
  assert.equal(globals.origin, new URL(PHYSICAL).origin, 'what the browser alone answers: ' + globals.origin);
  sink({ globals }).patch();
  assert.equal(globals.origin, 'https://site.example', 'the realm\'s origin, path and all: ' + globals.origin);
  assert.equal(globals.window.origin, 'https://site.example', 'and read through `window`, the same object');
  // A frame's window is not this realm's window, and a realm host is a digest of the origin and the
  // context rather than an origin spelled out — so the honest answer is the one the browser gave.
  const frameWindow = Object.create(globals.Window.prototype);
  frameWindow.__origin = 'https://bl-u9-9.vt-proxy.example';
  assert.equal(frameWindow.origin, 'https://bl-u9-9.vt-proxy.example', 'passed through: ' + frameWindow.origin);
  const unreadable = Object.create(globals.Window.prototype);
  unreadable.__throws = true;
  assert.throws(() => unreadable.origin, /cross-origin/, 'a window this page cannot read still throws');
});

test('a browser that keeps `origin` on the window itself is patched there', () => {
  // The bug this pins: the first version of this read patched `Window.prototype` and nothing else,
  // which is where Chrome keeps `origin` and where WebKit does not. The report said the read was
  // patched, the page kept answering `https://bl-u1000-…`, and only the phone showed it.
  const globals = documentWindow({ ownOrigin: true });
  const report = sink({ globals }).patch();
  assert.ok(report.patched.includes('Window.origin'), JSON.stringify(report));
  assert.equal(globals.origin, 'https://site.example', 'the site origin, off the window itself: ' + globals.origin);
  assert.deepEqual(sink({ globals: {} }).patch({}), {patched: [], skipped: READS.map(([i, n]) => i + '.' + n)},
    'and a context with neither home still reports all four as skipped');
});

test('a document that is not this one is translated, not answered', () => {
  // A frame's document — served or not — has its own address, and the realm's answer would be a
  // lie about a different page. What the browser holds is a proxy URL, so the destination is the
  // honest reading of it.
  const globals = documentWindow();
  sink({ globals }).patch();
  const frame = Object.create(globals.Document.prototype);
  frame.__raw = url('https://cdn.example/app.js');
  assert.equal(frame.URL, 'https://cdn.example/app.js');
  assert.equal(frame.baseURI, 'https://cdn.example/app.js');
});

test('a foreign address that is not ours is the browser\'s own answer', () => {
  const globals = documentWindow();
  sink({ globals }).patch();
  const blank = Object.create(globals.Document.prototype);
  blank.__raw = 'about:blank';
  assert.equal(blank.baseURI, 'about:blank', 'a frame the page made for itself: ' + blank.baseURI);
  blank.__raw = 'https://elsewhere.example/x';
  assert.equal(blank.baseURI, 'https://elsewhere.example/x', 'and a page Lite never served');
});

test('a composing page gets an address the door can route', () => {
  // The failure this exists for, as a page would write it: an absolute path resolved against
  // `baseURI` keeps only the host — so a realm baseURI loses the session token on the way, and the
  // door refuses the result.
  const globals = documentWindow();
  assert.equal(new URL('/youtubei/v1/att/log', new URL(PHYSICAL).href).href,
    'https://' + REALM_HOST + '/youtubei/v1/att/log', 'what the browser alone gives: ' + PHYSICAL.slice(0, 40));
  sink({ globals }).patch();
  const composed = new URL('/youtubei/v1/att/log', globals.document.baseURI);
  assert.equal(composed.href, 'https://site.example/youtubei/v1/att/log');
  assert.equal(composed.origin, 'https://site.example', 'and it compares equal to `location.origin`');
});

test('a browser without one of the reads is a skip, not a throw', () => {
  const globals = documentWindow();
  delete globals.Document.prototype.documentURI;      // an engine that never exposed it
  const report = sink({ globals }).patch();
  assert.deepEqual(report.patched, ['Document.URL', 'Node.baseURI', 'Window.origin'], JSON.stringify(report));
  assert.deepEqual(report.skipped, ['Document.documentURI']);
  const worker = sink({ globals: {} }).patch({});
  assert.deepEqual(worker.patched, [], 'a worker has neither prototype');
  assert.deepEqual(worker.skipped, READS.map(([i, n]) => i + '.' + n), 'and says which: ' + worker.skipped);
  assert.deepEqual(sink({ globals: {} }).patch(undefined), worker, 'no target is the same answer');
});

test('patching twice still answers once', () => {
  const globals = documentWindow();
  const page = sink({ globals });
  page.patch();
  page.patch();
  assert.equal(globals.document.URL, 'https://site.example/docs/readme');
  assert.equal(globals.node.baseURI, 'https://site.example/docs/readme');
});

test('a read-only property stays read-only', () => {
  // The browser has no setter on any of the three; an assignment must still fail (strict) or drop
  // (sloppy) exactly as it did, rather than acquiring a setter Lite invented.
  const globals = documentWindow();
  sink({ globals }).patch();
  const descriptor = Object.getOwnPropertyDescriptor(globals.Document.prototype, 'URL');
  assert.equal(descriptor.set, undefined, 'no setter was added');
  assert.throws(() => { 'use strict'; globals.document.URL = 'https://elsewhere.example/'; }, TypeError);
});

test('a reader that throws is answered as not ours', () => {
  const globals = documentWindow();
  sink({ globals, parse: () => { throw new Error('a codec having a bad day'); } }).patch();
  const foreign = Object.create(globals.Document.prototype);
  foreign.__raw = 'https://elsewhere.example/x';
  assert.equal(foreign.baseURI, 'https://elsewhere.example/x', 'the browser\'s answer, unchanged');
});

test('the sink needs what it answers from', () => {
  assert.throws(() => createDocumentUri({ globals: {}, parse: codec.parseProxyUrl }),
    /realm address/, 'without the realm there is no address to answer');
  assert.throws(() => createDocumentUri({ globals: {}, realm: realm() }),
    /codec reader/, 'and without the reader a foreign document cannot be translated');
});
