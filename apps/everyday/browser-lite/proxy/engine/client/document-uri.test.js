'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../url-codec.cjs');
const { createRealm } = require('./realm.js');
const { createDocumentUri, READS } = require('./document-uri.js');

// These reads are answered from two places — this document from the realm, every other document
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

function realm({ destination = 'https://site.example/docs/readme', ...rest } = {}) {
  return createRealm({ physical: PHYSICAL, destination, proxy: d => url(d), navigate: () => {}, ...rest });
}

/**
 * A window with the reads in the shape a browser has them: on the prototypes, with the raw
 * answers a realm document's browser gives (the proxy URL, the realm host and origin), and a setter
 * on all but `domain`.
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
    // `document.domain`, in the shape WebKit has it (measured 2026-12-30 on en.wikipedia.org): an
    // accessor on `Document.prototype`, configurable, answering the host the document is *really* on and
    // accepting only a narrowing of it — `SecurityError: Attempted to use a non-registrable domain` for
    // a claim outside that family. The host a realm document is really on is the realm's, so the
    // browser's own setter refuses the site's name; that refusal is what the sink stands in front of.
    domain: {
      get() {
        const host = this.__domain !== undefined ? this.__domain : new URL(this.__raw === undefined ? raw : this.__raw).hostname;
        return this.__domainThrows ? (() => { throw new Error('a cross-origin document'); })() : host;
      },
      set(value) {
        const host = this.__domain === undefined ? new URL(this.__raw === undefined ? raw : this.__raw).hostname : this.__domain;
        const claimed = String(value).replace(/^\.+/, '');
        if (claimed && (host === claimed || host.endsWith('.' + claimed))) { this.__domain = claimed; return; }
        throw new Error('Attempted to use a non-registrable domain.');
      },
      configurable: true, enumerable: true,
    },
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

test('this document answers the realm address every way it reads it', () => {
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

test('a document with a <base href> answers baseURI with the base, not the route', () => {
  // Measured on angular.dev 2026-12-30: `<base href="/">` at `/guide/components`, where a plain
  // browser answers `https://angular.dev/` for `document.baseURI` and this sink answered the
  // document — so every endpoint a page composed out of `baseURI` gained the route's directory.
  const globals = documentWindow();
  const live = realm({ base: () => 'https://site.example/' });
  sink({ globals, realm: live }).patch();
  assert.equal(globals.document.baseURI, 'https://site.example/',
    'the base wins over the document, as it does in a browser');
  live.assign('https://site.example/guide/other');
  assert.equal(globals.document.URL, 'https://site.example/guide/other', 'URL still follows the document');
  assert.equal(globals.document.baseURI, 'https://site.example/', 'and the base still outranks it');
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
    'and a context with neither home still reports every read as skipped');
});

test('`document.domain` answers the host the page believes it is on', () => {
  // GitHub takes the `Domain=` of every cookie it writes out of this read (`core-*.js`, module 389901),
  // and `cookie.js` discards a write whose domain the site cannot claim. Measured on
  // github.com/nodejs/node: the engine being replaced writes `tz`, `cpu_bucket` and
  // `preferred_color_mode` about 600 ms into the load, this engine wrote none of them — the read had
  // answered `bl-u1000-…`, so every write was thrown away before it reached the jar.
  const globals = documentWindow();
  assert.equal(globals.document.domain, REALM_HOST, 'what the browser alone answers: ' + globals.document.domain);
  sink({ globals }).patch();
  assert.equal(globals.document.domain, 'site.example', 'the site host, not the realm\'s: ' + globals.document.domain);
  // The write a page reaches for is the name it was just given, and that is the write the browser's own
  // rule refuses, because the host the document is really on is the realm's.
  const before = documentWindow();
  assert.throws(() => { before.document.domain = 'site.example'; }, /non-registrable/,
    'the browser alone refuses it: ' + REALM_HOST);
  const page = documentWindow();
  sink({ globals: page }).patch();
  page.document.domain = 'site.example';
  assert.equal(page.document.domain, 'site.example', 'the shim accepts its own answer back: ' + page.document.domain);
  // A stranger is refused, as the browser refuses it…
  assert.throws(() => { page.document.domain = 'elsewhere.example'; }, /non-registrable/,
    'a domain of nobody\'s: ' + page.document.domain);
  // …and so is a name from the *realm's* family, which is the case the browser's own rule gets wrong
  // rather than ours: the document really is on `bl-u1000-3f.vt-proxy.example`, so the browser would
  // accept `vt-proxy.example` and move an origin the page was never told about, while the read went on
  // answering the site's. Refusing it is what keeps one hostname per site.
  assert.throws(() => { page.document.domain = 'vt-proxy.example'; }, /non-registrable/,
    'a realm-family name is not the site\'s family: ' + page.document.domain);
  assert.equal(page.document.domain, 'site.example', 'and a refused write changed nothing: ' + page.document.domain);
});

test('narrowing follows the browser, including where the browser is reading a public-suffix list', () => {
  // The browser checks a claim against the *registrable* domain, which it knows from a public-suffix
  // list this bundle does not carry. What it costs to approximate that with "a suffix, and a dot": a
  // page walking its way down to its eTLD+1 (`www.site.example` → `site.example` → `example`) is
  // refused at the bare TLD here exactly as a browser refuses it, and the imprecision left over is a
  // `co.uk`-shaped suffix of a site host, which is accepted here and refused there.
  const globals = documentWindow();
  const live = realm({ destination: 'https://www.site.example/docs/readme' });
  sink({ globals, realm: live }).patch();
  assert.equal(globals.document.domain, 'www.site.example');
  globals.document.domain = 'site.example';
  assert.equal(globals.document.domain, 'site.example', 'a suffix of the site host: ' + globals.document.domain);
  globals.document.domain = 'site.example';
  assert.equal(globals.document.domain, 'site.example', 'the same value again is a no-op, as in a browser');
  assert.throws(() => { globals.document.domain = 'www.site.example'; }, /non-registrable/,
    'a page cannot widen the domain back out, as in a browser');
  assert.throws(() => { globals.document.domain = 'example'; }, /non-registrable/,
    'and a bare TLD is refused here as a browser refuses it off its suffix list');
});

test('a foreign document keeps the browser\'s answer and the browser\'s rule', () => {
  // Another site's frame lives on another realm host — realms are per origin — so the host its browser
  // answers for `domain` is not this realm's, this sink has no answer for it, and until that frame's own
  // bundle runs the honest reading is the one the browser gave. Its writes are the browser's too.
  const globals = documentWindow();
  sink({ globals }).patch();
  const frame = Object.create(globals.Document.prototype);
  frame.__raw = url('https://cdn.example/app.js', {proxyHostname: 'bl-u9-9.vt-proxy.example'});
  assert.equal(frame.domain, 'bl-u9-9.vt-proxy.example', 'passed through, not answered from this realm: ' + frame.domain);
  frame.domain = 'vt-proxy.example';
  assert.equal(frame.domain, 'vt-proxy.example', 'the browser\'s own narrowing still applies: ' + frame.domain);
  assert.throws(() => { frame.domain = 'site.example'; }, /non-registrable/, 'and its refusal');
  const unreadable = Object.create(globals.Document.prototype);
  unreadable.__domainThrows = true;
  assert.throws(() => unreadable.domain, /cross-origin/, 'a document this page cannot read still throws');
});

test('a frame the page made for itself shares this realm\'s domain', () => {
  // The leak this pins: an `about:blank` or `srcdoc` frame inherits its creator's origin and runs no
  // bundle of its own, so the browser answers its `domain` with the host the document is really on —
  // the realm's. A page reading `iframe.contentDocument.domain` inside its own origin got a hostname no
  // other read in that origin answers, and a page that had narrowed the domain in the parent did not see
  // the narrowing in the frame. One origin, one `domain`, as browsers have it.
  const globals = documentWindow();
  const live = realm({ destination: 'https://www.site.example/docs/readme' });
  sink({ globals, realm: live }).patch();
  const blank = Object.create(globals.Document.prototype);
  blank.__raw = 'about:blank';
  // A browser answers an inherited-origin frame with its creator's host; the fixture derives a raw
  // domain from a URL, so the frame has to be told outright that it stands on the realm.
  blank.__domain = REALM_HOST;
  assert.equal(blank.domain, 'www.site.example', 'one origin, one domain: ' + blank.domain);
  globals.document.domain = 'site.example';
  assert.equal(blank.domain, 'site.example', 'and a narrowed domain reads back inside the frame: ' + blank.domain);
  assert.throws(() => { blank.domain = 'www.site.example'; }, /non-registrable/,
    'the frame\'s write is the realm\'s rule, refusal included');
  blank.domain = 'site.example';
  assert.equal(blank.domain, 'site.example', 'accepted from the frame, and shared back out: ' + globals.document.domain);
  // The frame's *addresses* are still its own — this is about the origin, not about the URL.
  assert.equal(blank.URL, 'about:blank', 'a frame the page made for itself: ' + blank.URL);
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
  assert.deepEqual(report.patched, ['Document.URL', 'Node.baseURI', 'Window.origin', 'Document.domain'],
    JSON.stringify(report));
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
  // The browser has no setter on the addresses; an assignment must still fail (strict) or drop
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
