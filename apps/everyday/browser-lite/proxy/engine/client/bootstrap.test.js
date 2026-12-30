'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../url-codec.cjs');
const { createRealm } = require('./realm.js');
const { createDomUrls } = require('./dom-urls.js');
const { createFetchShim } = require('./fetch-shim.js');
const { createCookieShim } = require('./cookie.js');
const { createJsHelpers } = require('./js-helpers.js');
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
    // report `document.cookie` as skipped rather than to throw. The window that *is* a page —
    // and therefore gets a `document.cookie` decoded out of the mirror — is
    // `engine/client-bundle.test.js`, which runs the concatenated files the way a browser does.
    vibetopRealm: {createRealm},
    vibetopDomUrls: {createDomUrls},
    vibetopFetchShim: {createFetchShim},
    vibetopCookie: {createCookieShim},
    vibetopJsHelpers: {createJsHelpers},
  };
  globals.XMLHttpRequest.prototype = {
    withCredentials: false,
    open(method, address, async) { calls.push({ via: 'open', method, address, async }); },
    send(body) { calls.push({ via: 'send', body }); },
  };
  // The two prototypes a page really reaches for, with the accessors a browser has.
  for (const [name, attribute] of [['HTMLAnchorElement', 'href'], ['HTMLImageElement', 'src']]) {
    const klass = proto(name);
    Object.defineProperty(klass.prototype, attribute, {
      get() { return attrs[attribute] === undefined ? null : attrs[attribute]; },
      set(value) { attrs[attribute] = String(value); },
      configurable: true, enumerable: true,
    });
    globals[name] = klass;
  }
  globals.HTMLTrackElement = proto('HTMLTrackElement');     // declared, but with no prototype property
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

test('a navigation is a proxy URL without the data type', () => {
  const { globals, realm } = installed();
  realm.assign('/next');
  assert.equal(globals.writes.length, 1, 'the realm handed the browser an address to go to');
  const parsed = codec.parseProxyUrl(globals.writes[0]);
  assert.equal(parsed.destUrl, 'https://site.example/next');
  assert.ok(!parsed.resourceType, 'a document is not an ajax request: ' + JSON.stringify(parsed.resourceType));
  assert.equal(parsed.windowId, '1~2~3', 'and it stays in the same tab');
});

test('the report says what was installed and what was not', () => {
  const { installed: names, skipped } = installed();
  for (const name of ['fetch', 'XMLHttpRequest.open', 'XMLHttpRequest.send', 'HTMLAnchorElement.href', 'HTMLImageElement.src'])
    assert.ok(names.includes(name), name + ' should be installed: ' + names.join(', '));
  assert.ok(skipped.includes('HTMLTrackElement.src'),
    'an interface without the property is reported rather than faked: ' + skipped.join(', '));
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
