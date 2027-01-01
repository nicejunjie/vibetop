'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const codec = require('../url-codec.cjs');
const realmHost = require('../../realm-host.js');
const { createRealm } = require('./realm.js');
const { createRealmMap } = require('./realm-map.js');
const { createDomUrls } = require('./dom-urls.js');
const { createFetchShim } = require('./fetch-shim.js');
const { createCookieShim } = require('./cookie.js');
const { createReferrerShim } = require('./referrer-shim.js');
const { createDocumentUri } = require('./document-uri.js');
const { createPerformanceShim } = require('./performance-shim.js');
const { createJsHelpers } = require('./js-helpers.js');
const { createHistoryShim } = require('./history-shim.js');
const { createWorkerShim } = require('./worker-shim.js');
const { createHtmlSink } = require('./html-sink.js');
const { createCssSink } = require('./css-sink.js');
const { createMessageShim } = require('./message-shim.js');
const { createSocketShim } = require('./socket-shim.js');
const { createSriShim } = require('./sri-shim.js');
const { createCodeSink } = require('./code-sink.js');
const { rewriteHtml, encodeAttributeValue } = require('../rewrite-html.cjs');
const { rewriteCss } = require('../rewrite-css.cjs');
const { createClientBundle } = require('./bootstrap.js');

// The whole client, in a window made of the pieces a page actually touches. This is the
// closest thing to the first milestone that runs without a browser: a document arrives at
// a proxy address, the bundle installs itself, and afterwards the page reads and writes
// the *site's* addresses — which is the claim the milestone was written to test.
const REALM_HOST = 'bl-u1000-3f.vt-proxy.example';
const PHYSICAL = codec.proxyUrl('https://site.example/a/b?x=1', {
  sessionId: 'sess1', windowId: '1~2~3',
  proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
});

function fakeWindow({ href = PHYSICAL } = {}) {
  const attrs = {};
  const writes = [];
  const calls = [];
  const proto = name => {
    const klass = function () {};
    klass.prototype = {};
    return klass;
  };
  const globals = {
    location: {
      get href() { return href; },
      set href(value) { href = value; writes.push(value); },
    },
    calls, writes,
    fetch(input, init) { calls.push({ via: 'fetch', input, init }); return Promise.resolve('answered'); },
    Request: function FakeRequest(url, init) { this.url = url; this.init = init; this.clone = () => this; },
    XMLHttpRequest: function FakeXhr() {},
    // The namespaces the installer looks for. This window has no `document`, which is not an
    // oversight: it models a global that is not a page, and the bundle's answer to that is to
    // report `document.cookie` as skipped rather than to throw — the same answer its `Node` gives
    // to `baseURI`, and the reason the document-address sink is constructed even here. The window
    // that *is* a page —
    // and therefore gets a `document.cookie` decoded out of the mirror — is
    // `engine/client-bundle.test.js`, which runs the concatenated files the way a browser does.
    vibetopRealm: {createRealm},
    vibetopDomUrls: {createDomUrls},
    vibetopFetchShim: {createFetchShim},
    vibetopCookie: {createCookieShim},
    vibetopReferrer: {createReferrerShim},
    vibetopDocumentUri: {createDocumentUri},
    vibetopJsHelpers: {createJsHelpers},
    vibetopHistory: {createHistoryShim},
    vibetopWorker: {createWorkerShim},
    // The door's HTML scanner, which the client bundle ships so that one rule reads a served
    // document and a fragment the page assigns at runtime (`html-sink.js`).
    vibetopRewriteHtml: {rewriteHtml, encodeAttributeValue},
    vibetopHtmlSink: {createHtmlSink},
    // …and the CSS one, over the strings the page hands the browser after the sheets were served
    // (`css-sink.js`).
    vibetopRewriteCss: {rewriteCss},
    vibetopCssSink: {createCssSink},
    vibetopMessageShim: {createMessageShim},
    vibetopPerformance: {createPerformanceShim},
    vibetopSocketShim: {createSocketShim},
    vibetopSri: {createSriShim},
    vibetopFrameRuntime: require('./frame-runtime.js'),
    vibetopCodeSink: {createCodeSink},
    // The window's own history, and the listener registry a `popstate` arrives
    // through: what the history shim compares `this` against, and what it must not
    // throw at when a context has neither.
    History: function FakeHistory() {},
    listeners: {},
    addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); },
  };
  globals.XMLHttpRequest.prototype = {
    withCredentials: false,
    open(method, address, async) { calls.push({ via: 'open', method, address, async }); },
    send(body) { calls.push({ via: 'send', body }); },
  };
  // The socket surface, in the shape a browser has it: a constructor that records the
  // address it was dialled at, and prototype accessors behind a brand check.
  globals.WebSocket = function FakeWebSocket(address) {
    if (new.target === undefined) throw new TypeError('Failed to construct');
    this._address = address; calls.push({ via: 'websocket', input: address });
  };
  globals.WebSocket.OPEN = 1;
  globals.WebSocket.prototype = {};
  Object.defineProperty(globals.WebSocket.prototype, 'url', {
    get() { if (this._address === undefined) throw new TypeError('Illegal invocation'); return this._address; },
    configurable: true, enumerable: true,
  });
  globals.History.prototype = {
    pushState(state, title, address) { calls.push({ via: 'pushState', state, title, address }); },
    replaceState(state, title, address) { calls.push({ via: 'replaceState', state, title, address }); },
  };
  globals.history = Object.create(globals.History.prototype);
  // The prototypes a page really reaches for, with the accessors a browser has — and
  // `Element.prototype` under them, because `setAttribute`/`getAttribute` live there
  // and `patchAttributes` refuses to invent them where the browser has none.
  for (const [name, attribute] of [['HTMLAnchorElement', 'href'], ['HTMLImageElement', 'src']]) {
    const klass = proto(name);
    Object.defineProperty(klass.prototype, attribute, {
      get() { return attrs[attribute] === undefined ? null : attrs[attribute]; },
      set(value) { attrs[attribute] = String(value); },
      configurable: true, enumerable: true,
    });
    globals[name] = klass;
  }
  globals.Element = proto('Element');
  globals.Element.prototype = {
    setAttribute(name, value) { attrs[String(name)] = String(value); },
    getAttribute(name) { const value = attrs[String(name)]; return value === undefined ? null : value; },
    // The markup sink needs an accessor pair to wrap, and this is the browser's shape: the
    // string goes in, the string comes back. Whether what arrives is the *site's* markup or
    // the proxy's is the sink's claim, tested in `html-sink.test.js` and
    // `client-bundle.test.js`, where a parser runs.
    get innerHTML() { return attrs.innerHTML === undefined ? '' : attrs.innerHTML; },
    set innerHTML(value) { attrs.innerHTML = String(value); },
  };
  // The CSS surfaces, in the shapes a browser has them: a constructor, a sheet, a declaration and
  // a node. A window without them is a worker, and the sink's answer to that is a line in the
  // report; this window is the page, so what a test here can prove is the installer's wiring —
  // the sink's own rules are `css-sink.test.js`.
  globals.FontFace = function FakeFontFace(family, source) { this.family = family; this.source = source; };
  globals.CSSStyleSheet = proto('CSSStyleSheet');
  globals.CSSStyleSheet.prototype = {
    insertRule(rule, index) { calls.push({ via: 'insertRule', rule, index }); return 0; },
    replaceSync(text) { calls.push({ via: 'replaceSync', text }); },
  };
  globals.CSSStyleDeclaration = proto('CSSStyleDeclaration');
  globals.CSSStyleDeclaration.prototype = {
    get background() { return attrs.background === undefined ? '' : attrs.background; },
    set background(value) { attrs.background = String(value); },
    getPropertyValue(name) { return attrs[name] === undefined ? '' : attrs[name]; },
    setProperty(name, value) { attrs[name] = String(value); },
  };
  globals.Node = proto('Node');
  globals.Node.prototype = {
    get textContent() { return attrs.textContent === undefined ? '' : attrs.textContent; },
    set textContent(value) { attrs.textContent = String(value); },
  };
  globals.HTMLTrackElement = proto('HTMLTrackElement');     // declared, but with no prototype property
  // A frame the page made for itself: another realm, with its own `fetch`, and no Lite runtime in
  // it because the door never served this document. Reading `contentWindow` is what hands it over
  // (`js-helpers.js`'s adoption), so the fixture is a getter over a window rather than a window.
  const frame = {
    calls: [],
    fetch(input, init) { frame.calls.push({ via: 'fetch', input, init }); },
    XMLHttpRequest: function FrameXhr() {},
    Navigator: function FrameNavigator() {},
  };
  frame.XMLHttpRequest.prototype = {
    withCredentials: false,
    open(method, address) { frame.calls.push({ via: 'open', method, address }); },
    send(body) { frame.calls.push({ via: 'send', body }); },
  };
  frame.Navigator.prototype = { sendBeacon(address) { frame.calls.push({ via: 'beacon', address }); return true; } };
  globals.HTMLIFrameElement = proto('HTMLIFrameElement');
  // The `src` the page writes is a URL the door has to see (`dom-urls.js` types it a frame),
  // so the fixture has the accessor a browser has.
  Object.defineProperty(globals.HTMLIFrameElement.prototype, 'src', {
    get() { return attrs.src === undefined ? '' : attrs.src; },
    set(value) { attrs.src = String(value); },
    configurable: true, enumerable: true,
  });
  Object.defineProperty(globals.HTMLIFrameElement.prototype, 'contentWindow',
    { get() { return frame; }, configurable: true, enumerable: true });
  Object.defineProperty(globals.HTMLIFrameElement.prototype, 'contentDocument',
    { get() { return null; }, configurable: true, enumerable: true });
  globals.innerFrame = frame;
  globals.attrs = attrs;
  globals.anchor = Object.create(globals.HTMLAnchorElement.prototype);
  return globals;
}

function installed(options = {}) {
  const globals = fakeWindow(options);
  return Object.assign({ globals }, createClientBundle(Object.assign({ globals, codec }, options.bundle || {})));
}

test('the bundle finds the document in its own address', () => {
  const { realm, destination, session, window } = installed();
  assert.equal(destination, 'https://site.example/a/b?x=1', 'parsed out of `location.href`, not asked for');
  assert.equal(session, 'sess1');
  assert.equal(window, '1~2~3');
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1', 'and the page reads that, not the realm host');
  assert.ok(!realm.location.hostname.includes('bl-'), 'the realm host never reaches a page: ' + realm.location.hostname);
});

test('a link the server rewrote reads back as the site\'s address', () => {
  const { globals } = installed();
  globals.attrs.href = codec.proxyUrl('https://site.example/next', {
    sessionId: 'sess1', windowId: '1~2~3', proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
  });
  assert.equal(globals.anchor.href, 'https://site.example/next',
    'the composition, not the two modules: the rewrite leaves a proxy URL, the bundle makes the page read a destination');
});

test('a page\'s fetch carries the document\'s session, window and type', () => {
  const { globals } = installed();
  globals.fetch('/api/x');
  const call = globals.calls.find(entry => entry.via === 'fetch');
  const parsed = codec.parseProxyUrl(call.input);
  assert.equal(parsed.destUrl, 'https://site.example/api/x');
  assert.equal(parsed.sessionId, 'sess1', 'so the gateway routes it to this session');
  assert.equal(parsed.windowId, '1~2~3', 'and to this tab, which is what the door authorises against');
  assert.equal(parsed.resourceType, 'a', 'and knows it is data, not a document');
});

test('a frame the page made for itself asks the door, not the internet', () => {
  // The Sentry case: its transport does not trust the `fetch` it was handed, so it reads a native
  // one off a throwaway `about:blank` iframe — and on Excalidraw every envelope POST left the door
  // that way (3 per load, `DIRECT`, with no call in this document's `fetch` behind them) while the
  // engine being replaced sent none, because its client runs in every frame. Lite's bundle cannot
  // run there, so the `contentWindow` read is what hands the frame the sinks, and the address is
  // resolved against the document that made the frame — which is what a blank frame's base URL is.
  const page = installed();
  const iframe = Object.create(page.globals.HTMLIFrameElement.prototype);
  const frame = iframe.contentWindow;
  assert.deepEqual(page.globals.innerFrame.calls, [], 'the read adopted the frame, it did not fetch anything');
  frame.fetch('/envelope/');
  const parsed = codec.parseProxyUrl(page.globals.innerFrame.calls[0].input);
  assert.equal(parsed.destUrl, 'https://site.example/envelope/', 'resolved against the document, not the realm');
  assert.equal(parsed.sessionId, 'sess1', 'and it carries this tab\'s session, or the door cannot route it');
  assert.equal(parsed.windowId, '1~2~3');
  assert.equal(parsed.resourceType, 'a', 'and it is typed as data, like this document\'s own fetch');
  assert.ok(page.frames.patched.includes('fetch'), 'the install is in the report: ' + page.frames.patched.join(', '));
  frame.fetch('/envelope/again');
  assert.equal(page.frames.patched.filter(name => name === 'fetch').length, 1,
    'and the frame was patched once, not once per read: ' + page.frames.patched.join(', '));
  iframe.contentWindow.fetch('https://sentry.io/api/x');
  assert.equal(codec.parseProxyUrl(page.globals.innerFrame.calls[2].input).destUrl, 'https://sentry.io/api/x',
    'a second read of the same frame goes through the same wrapper, once');
});

test('a navigation is a proxy URL without the data type', () => {
  const { globals, realm } = installed();
  realm.assign('/next');
  assert.equal(globals.writes.length, 1, 'the realm handed the browser an address to go to');
  const parsed = codec.parseProxyUrl(globals.writes[0]);
  assert.equal(parsed.destUrl, 'https://site.example/next');
  assert.ok(!parsed.resourceType, 'a document is not an ajax request: ' + JSON.stringify(parsed.resourceType));
  assert.equal(parsed.windowId, '1~2~3', 'and it stays in the same tab');
});

test('a frame the page names is handed to the door on this page\'s own realm', () => {
  // The CodePen case. A realm host digests origin *and* context, and a child frame's
  // context — this document's context plus the trip across site — carries the signed
  // context token, so the page cannot compute the child realm's address synchronously.
  // It names the frame on the host it is standing on, and the door mints the child
  // address and 302s the frame there (`bindChildFrame`, gateway.cjs). Measured
  // 2026-12-30 the other way: digested at the destination's own realm, the frame
  // arrived as a cross-site iframe the gate refused — CodePen's Result pane left the
  // page with five frames where the engine being replaced loads six.
  const KEY = 'dGVzdA';
  const AFFIXES = {prefix: 'https://bl-u1000-', suffix: '.vt-proxy.example'};
  const globals = fakeWindow();
  globals.__vtClientConfig = {
    documentOrigin: 'https://site.example', resourceKey: KEY, realmHost: AFFIXES,
    self: {physical: 'https://' + REALM_HOST, windowId: '1~2~3'},
  };
  globals.vibetopRealmMap = {createRealmMap};
  globals.vibetopRealmHost = realmHost;
  createClientBundle({globals, codec});
  const frame = Object.create(globals.HTMLIFrameElement.prototype);
  frame.src = 'https://cdpn.io/pen/debug/abc';
  const parsed = codec.parseProxyUrl(globals.attrs.src);
  assert.equal(parsed.destUrl, 'https://cdpn.io/pen/debug/abc', 'the frame still asks for the site\'s document');
  assert.equal(parsed.resourceType, codec.resourceTypeString({isIframe: true}), 'and says a frame is coming');
  assert.equal(parsed.proxy.hostname, REALM_HOST,
    'on the realm this page is standing on, where the door can bind it: ' + parsed.proxy.hostname);
  assert.equal(frame.src, 'https://cdpn.io/pen/debug/abc', 'and the page reads back the site address');
  globals.fetch('https://cdn.example/x.js');
  const asset = codec.parseProxyUrl(globals.calls.find(entry => entry.via === 'fetch').input);
  assert.equal(asset.proxy.hostname, realmHost(KEY, 'https://cdn.example', AFFIXES).slice('https://'.length),
    'while an asset of another origin is digested as usual — the frame rule is the frame\'s: ' + asset.proxy.hostname);
});

test('a cross-origin link keeps the tab even when the config\'s self lost it', () => {
  // The door builds `config.self` from the config request's own window, whose `Referer` can
  // arrive trimmed to a bare origin — so `self.windowId` can come back with an empty tab token.
  // The tab is the document's own identity, and the document's address always carries it, so the
  // bundle fills it in from there. Without that, a link to another origin built from `self`
  // reaches the door with an empty tab, which the navigation gate reads as an unknown tab and
  // refuses: measured 2026-12-30 as a Google search result (a `/url` bounce) landing on
  // `Browser request unavailable` while the same site opened from the toolbar opened fine.
  const KEY = 'dGVzdA';
  const AFFIXES = {prefix: 'https://bl-u1000-', suffix: '.vt-proxy.example'};
  const globals = fakeWindow();
  globals.__vtClientConfig = {
    documentOrigin: 'https://site.example', resourceKey: KEY, realmHost: AFFIXES,
    self: {physical: 'https://' + REALM_HOST, windowId: '1~~3'},   // the door's self, tab trimmed away
  };
  globals.vibetopRealmMap = {createRealmMap};
  globals.vibetopRealmHost = realmHost;
  createClientBundle({globals, codec});
  globals.fetch('https://cdn.example/x.js');
  const asset = codec.parseProxyUrl(globals.calls.find(entry => entry.via === 'fetch').input);
  assert.equal(asset.windowId, '1~2~3',
    'the cross-origin URL carries the tab the document itself is on, not the config\'s empty one: ' + asset.windowId);
});

test('the browser\'s own record of how the document arrived answers the site address', () => {
  // The wiring the shim's own file cannot make: it translates with the reader the installer
  // hands it, and the installer holds the only copy of what this document's address *means*.
  // Give the shim the plain resolver and every entry still reads as the realm — ChatGPT's
  // telemetry validator, measured 2026-12-30, answers that `400 Invalid app entry URL`.
  const globals = fakeWindow();
  globals.performance = {
    entries: [{name: PHYSICAL, entryType: 'navigation',
      toJSON() { return {name: this.name, entryType: this.entryType}; }}],
    getEntriesByType(type) { return this.entries.filter(entry => entry.entryType === type); },
    getEntries() { return this.entries.slice(); },
    getEntriesByName(name) { return this.entries.filter(entry => entry.name === name); },
  };
  const report = createClientBundle({globals, codec});
  assert.ok(report.installed.includes('performance.getEntriesByType'),
    'the performance shim is part of the install: ' + report.installed.join(', '));
  assert.equal(globals.performance.getEntriesByType('navigation')[0].name, 'https://site.example/a/b?x=1',
    'the entry the browser recorded in realm currency reads to the page in site currency');
});

test('CSS the page hands the browser after the sheets were served goes through the door', () => {
  // The installer's wiring for `css-sink.js`: a font and a background the page builds for itself
  // are asked of the door, and the page reads its own address back. Measured on Excalidraw before
  // this existed: 230 `new FontFace` calls that never reached the door.
  const page = installed();
  assert.ok(page.installed.includes('FontFace'), 'the CSS sink is part of the install: ' + page.installed.join(', '));
  const face = new page.globals.FontFace('Excalifont', 'url(/fonts/f.woff2)');
  assert.equal((codec.parseProxyUrl(face.source.match(/url\(([^)]+)\)/)[1]) || {}).destUrl,
    'https://site.example/fonts/f.woff2', face.source);
  const style = Object.create(page.globals.CSSStyleDeclaration.prototype);
  style.background = 'url(/x.png)';
  assert.equal((codec.parseProxyUrl(page.globals.attrs.background.match(/url\(([^)]+)\)/)[1]) || {}).destUrl,
    'https://site.example/x.png', page.globals.attrs.background);
  assert.equal(style.background, 'url(https://site.example/x.png)', 'and the read answers the site address');
});

test('the report says what was installed and what was not', () => {
  const { installed: names, skipped } = installed();
  for (const name of ['fetch', 'XMLHttpRequest.open', 'XMLHttpRequest.send', 'HTMLAnchorElement.href', 'HTMLImageElement.src',
    'Element.setAttribute', 'Element.getAttribute', 'History.pushState', 'History.replaceState', 'popstate', 'WebSocket'])
    assert.ok(names.includes(name), name + ' should be installed: ' + names.join(', '));
  assert.ok(skipped.includes('HTMLTrackElement.src'),
    'an interface without the property is reported rather than faked: ' + skipped.join(', '));
});

test('a socket the page constructs is dialled through the door, and reads back as a socket', () => {
  const { globals } = installed();
  assert.equal(globals.WebSocket.OPEN, 1, 'the statics ride the wrapper');
  const socket = new globals.WebSocket('wss://ws.chatgpt.com/p3/1');
  const parsed = codec.parseProxyUrl(socket._address);
  assert.ok(parsed, 'the address the browser dials is one of ours: ' + socket._address);
  assert.ok(socket._address.startsWith('wss://' + REALM_HOST), 'on the realm’s own secure scheme: ' + socket._address);
  assert.equal(parsed.destUrl, 'https://ws.chatgpt.com/p3/1');
  assert.equal(parsed.resourceType, codec.resourceTypeString({ isWebSocket: true }), 'and it says it is a socket');
  assert.equal(socket.url, 'wss://ws.chatgpt.com/p3/1', 'the page reads back the socket address it named');
});

test('pushState takes the site address and leaves the browser a proxy URL', () => {
  const { globals, realm } = installed();
  globals.history.pushState({ page: 2 }, '', '/next');
  const call = globals.calls.find(entry => entry.via === 'pushState');
  assert.ok(call, 'the native History method was reached');
  const parsed = codec.parseProxyUrl(call.address);
  assert.equal(parsed.destUrl, 'https://site.example/next',
    'what the browser holds is the pushed site address, proxied: ' + call.address);
  assert.ok(!parsed.resourceType, 'a pushed address is a document, not an ajax request: ' + JSON.stringify(parsed.resourceType));
  assert.deepEqual(call.state, { page: 2 }, 'the state reaches the native call untouched');
  assert.equal(realm.location.href, 'https://site.example/next',
    'and the page reads back the site address: ' + realm.location.href);
});

test('replaceState replaces the realm address the same way', () => {
  const { globals, realm } = installed();
  globals.history.replaceState(null, '', '/now');
  assert.equal(realm.location.href, 'https://site.example/now', 'the realm moved: ' + realm.location.href);
  const call = globals.calls.find(entry => entry.via === 'replaceState');
  assert.equal(codec.parseProxyUrl(call.address).destUrl, 'https://site.example/now',
    'and the browser holds a proxy URL: ' + call.address);
});

test('a popstate re-reads the realm from the browser address, and a foreign one leaves it alone', () => {
  const { globals, realm, historyShim } = installed();
  globals.history.pushState(null, '', '/next');
  // The browser moves back on its own: the physical address is the previous proxy URL.
  const back = codec.proxyUrl('https://site.example/a/b?x=1', {
    sessionId: 'sess1', windowId: '1~2~3', proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
  });
  globals.location.href = back;
  for (const handler of globals.listeners.popstate) handler();
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1',
    'the realm re-read the address the browser moved to: ' + realm.location.href);
  // A traverse to an address that is not ours (a real cross-document move) is not the
  // shim's to interpret: the realm keeps what it had rather than inventing one.
  globals.location.href = 'https://service.example/browser-lite.html';
  historyShim.onPopState();
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1',
    'a foreign address left the realm where it was: ' + realm.location.href);
});

test('a cross-origin pushState throws SecurityError and moves nothing', () => {
  const { globals, realm } = installed();
  assert.throws(() => globals.history.pushState(null, '', 'https://elsewhere.test/x'),
    error => error.name === 'SecurityError',
    'a browser refuses it, and a router that expects the throw would re-push forever on a silent move');
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1', 'the realm stayed: ' + realm.location.href);
  assert.equal(globals.calls.filter(entry => entry.via === 'pushState').length, 0, 'the native call was not made either');
});

test('pushState without a URL leaves the browser address exactly as it is', () => {
  const { globals } = installed();
  const before = globals.location.href;
  globals.history.pushState({ s: 1 }, '');
  const call = globals.calls.find(entry => entry.via === 'pushState');
  assert.equal(call.address, undefined, 'no third argument reached the native method: ' + JSON.stringify(call.address));
  assert.equal(globals.location.href, before, 'and the physical address is untouched: ' + globals.location.href);
});

test('another frame\'s history is passed through untouched', () => {
  const { globals, realm } = installed();
  const other = Object.create(globals.History.prototype);
  other.pushState(null, '', '/elsewhere');
  const call = globals.calls.find(entry => entry.via === 'pushState');
  assert.equal(call.address, '/elsewhere', 'the site spelling reaches the native method as written: ' + call.address);
  assert.equal(realm.location.href, 'https://site.example/a/b?x=1', 'and this realm did not record it: ' + realm.location.href);
});

test('a window without History reports the skip rather than throwing', () => {
  const globals = fakeWindow();
  delete globals.History;
  delete globals.history;
  const report = createClientBundle({ globals, codec });
  for (const name of ['History.pushState', 'History.replaceState'])
    assert.ok(report.skipped.includes(name), name + ' should be skipped: ' + report.skipped.join(', '));
  assert.ok(!report.installed.includes('History.pushState'), 'and not claimed installed: ' + report.installed.join(', '));
});

test('a page that is not proxied is refused by name', () => {
  assert.throws(() => installed({ bundle: {}, href: 'https://service.example/browser-lite.html' }),
    /the client bundle needs a proxied document address, not https:\/\/service.example\/browser-lite.html/,
    'Lite\'s own shell is not a realm document, and silently installing there would virtualise the wrong address');
});

test('a shim that did not load is named, because the failure is a missing script tag', () => {
  const globals = fakeWindow();
  delete globals.vibetopDomUrls;
  delete globals.vibetopFetchShim;
  assert.throws(() => createClientBundle({ globals, codec }),
    /needs its shims loaded first: vibetopDomUrls, vibetopFetchShim/,
    'the namespaces are named, because the fix is a `<script>` tag and the page cannot say which one');
});

test('the bundle says what it is missing', () => {
  assert.throws(() => createClientBundle({ codec }), /needs a window with a location/);
  assert.throws(() => createClientBundle({ globals: fakeWindow() }), /needs the URL codec/);
});

test('a session given by the caller outranks the document\'s own', () => {
  const { session } = installed({ bundle: { sessionId: 'sess9' } });
  assert.equal(session, 'sess9', 'the gateway can hand the bundle the session it authorised, rather than trusting the address');
});

test('requiring it in Node defines no page installer, and a bare VM gets no more', () => {
  // The self-install at the foot of `bootstrap.js` is gated on a `window` carrying the
  // codec namespace — and this file is the proof that the gate matters: every test here
  // calls `createClientBundle` directly (the unit seam stays), and a window with no
  // codec, however page-like, must not have an installer run into it.
  assert.equal(globalThis.__vtClient, undefined, 'Node (the `module` branch) defines no page global');
  const bare = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'bootstrap.js'), 'utf8'), bare);
  assert.equal(bare.__vtClient, undefined, 'a bare VM has no window, so nothing installs');
  assert.equal(typeof bare.vibetopClient.createClientBundle, 'function', 'but the namespace still publishes');
});
