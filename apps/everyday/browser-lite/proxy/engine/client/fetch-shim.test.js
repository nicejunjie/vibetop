'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRealm } = require('./realm.js');
const { createFetchShim } = require('./fetch-shim.js');
const codec = require('../url-codec.cjs');

// The same codec the server reads with, so a test that a request carries `a` is a test
// that the server will classify it as data — not a test against a stub.
const REALM = { proxyProtocol: 'https:', proxyHostname: 'bl-u1000-3f.vt-proxy.example', proxyPort: 443 };
const HOST = 'https://bl-u1000-3f.vt-proxy.example:443';
const url = (destination, options = {}) => codec.proxyUrl(destination, { sessionId: 'sess1', ...REALM, ...options });
const parse = value => codec.parseProxyUrl(value);

function harness({ destination = 'https://site.example/a/b' } = {}) {
  const realm = createRealm({ physical: HOST, destination, proxy: d => url(d) });
  const shim = createFetchShim({ realm, url, parse, Credentials: codec.Credentials });
  return { realm, shim };
}

test('a request composed out of the realm host asks the door for the site it stands for', () => {
  // Measured on YouTube: the attribution transport POSTs `location.origin + '/youtubei/v1/att/log'`,
  // and `location.origin` is the read a realm document cannot virtualise at runtime, so the value that
  // arrives here carries the door's host. The engine being replaced sends the site and hears 200;
  // without this the door is asked for `https://bl-u1000-…/youtubei/v1/att/log` and answers 400.
  const { shim } = harness();
  const request = shim.translate(HOST + '/youtubei/v1/att/log?prettyPrint=false', { method: 'POST' });
  assert.equal(request.destination, 'https://site.example/youtubei/v1/att/log?prettyPrint=false',
    'the address the door will dial: ' + request.destination);
  assert.equal(parse(request.url).destUrl, request.destination, 'and the proxy URL carries it, session and all');
  assert.equal(shim.translate('/api/log').destination, 'https://site.example/api/log',
    "a path is still this document's, untouched by the rule");
});

function fakeGlobals() {
  const calls = [];
  const globals = {
    calls,
    fetch(input, init) { calls.push({ via: 'fetch', input, init }); return Promise.resolve('answered'); },
    Request: function FakeRequest(url_, init) { this.url = url_; this.init = init; this.clone = () => this; },
    XMLHttpRequest: function FakeXhr() {},
    Navigator: function FakeNavigator() {},
  };
  const nav = globals.Navigator.prototype;
  nav.sendBeacon = function (address, data) { calls.push({via: 'beacon', address, data}); return true; };
  const proto = globals.XMLHttpRequest.prototype;
  proto.withCredentials = false;
  proto.open = function (method, address, async, user, password) {
    this.method = method; this.address = address; this.async = async; this.opens = (this.opens || 0) + 1;
    calls.push({ via: 'open', method, address, async, user, password });
  };
  proto.send = function (body) { calls.push({ via: 'send', body }); };
  return globals;
}

test('a page\'s relative fetch leaves the page as a proxy URL marked as data', () => {
  const { shim } = harness();
  const request = shim.translate('/api/x');
  assert.equal(request.destination, 'https://site.example/api/x', 'resolved against the document, not the realm');
  assert.ok(request.url.startsWith(HOST), 'and the browser is given something it can request: ' + request.url);
  const parsed = parse(request.url);
  assert.equal(parsed.destUrl, 'https://site.example/api/x');
  assert.equal(parsed.resourceType, 'a', 'the ajax flag, which is how the server knows not to rewrite the answer as a page');
});

test('the resource type is the codec\'s own, not a string this module invented', () => {
  assert.equal(codec.resourceTypeString({ isAjax: true }), 'a');
  const { shim } = harness();
  assert.equal(shim.resourceType, 'a');
  const other = createFetchShim({ realm: createRealm({ physical: HOST, destination: 'https://site.example/', proxy: d => url(d) }),
    url, parse, Credentials: codec.Credentials, resourceType: 'sa' });
  assert.equal(parse(other.translate('/app.js').url).resourceType, 'sa', 'a caller may ask for a different kind, verbatim');
});

test('credentials are translated once, in the browser\'s own spellings', () => {
  const { shim } = harness();
  const C = codec.Credentials;
  assert.equal(shim.credentialsFor('include'), C.include);
  assert.equal(shim.credentialsFor('omit'), C.omit);
  assert.equal(shim.credentialsFor('same-origin'), C.sameOrigin);
  assert.equal(shim.credentialsFor(undefined), C.sameOrigin, 'the browser\'s default, so the default is what an absent option means');
  assert.equal(shim.credentialsFor(true), C.include, 'xhr.withCredentials');
  assert.equal(shim.credentialsFor(false), C.sameOrigin);
  assert.equal(shim.credentialsFor('yes-please'), C.unknown, 'a value the shim does not recognise is reported as unknown, not guessed at');
});

test('the credentials travel in the descriptor, where the server reads them', () => {
  const { shim } = harness();
  const request = shim.translate('/api/x', { credentials: 'include' });
  assert.equal(parse(request.url).credentials, codec.Credentials.include);
  assert.equal(parse(shim.translate('/api/x').url).credentials, codec.Credentials.sameOrigin);
});

test('a URL the page read from a previous response is not wrapped twice', () => {
  const { shim } = harness();
  const first = shim.translate('/api/x').url;
  const again = shim.translate(first);
  assert.equal(again.url, first, 're-fetching `response.url` is ordinary page behaviour, and nesting would break the proxy\'s own parse');
  assert.equal(again.destination, 'https://site.example/api/x');
});

test('response.url answers with the site\'s address', () => {
  const { shim } = harness();
  assert.equal(shim.responseUrl(url('https://site.example/api/x')), 'https://site.example/api/x');
  assert.equal(shim.responseUrl('/api/x'), 'https://site.example/api/x', 'and a relative answer is still resolved against the document');
});

test('fetch is wrapped, a string stays a string, and a Request stays a Request', () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  assert.deepEqual(shim.patch(globals).patched,
    ['fetch', 'XMLHttpRequest.open', 'XMLHttpRequest.send', 'Navigator.sendBeacon']);
  globals.fetch('/api/x');
  assert.equal(globals.calls[0].input, url('https://site.example/api/x', { resourceType: 'a', credentials: codec.Credentials.sameOrigin }),
    'the native fetch is handed the proxy URL of the resolved address: ' + globals.calls[0].input);
  const request = new globals.Request('PROXY-URL');
  globals.fetch(request);
  assert.equal(globals.calls[1].input.constructor, globals.Request, 'a Request is rebuilt around the new address, not flattened to a string');
  assert.ok(globals.calls[1].input.url.startsWith(HOST), 'and the address it carries is a proxy URL: ' + globals.calls[1].input.url);
});

test('an interface that is not there is reported rather than faked', () => {
  const { shim } = harness();
  const result = shim.patch({});
  assert.deepEqual(result.patched, []);
  assert.deepEqual(result.skipped, ['fetch', 'XMLHttpRequest.open', 'XMLHttpRequest.send', 'Navigator.sendBeacon']);
});

test('a beacon built from a <meta> the door never rewrote goes through the door', () => {
  // GitHub's analytics read `<meta name="octolytics-url" content="https://collector.github.com/…">`:
  // `content` is not a URL attribute, so the only thing standing between that address and the
  // open internet is this patch. Measured on the real page: 1 escaped POST on the native engine,
  // 0 on the one being replaced.
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const navigator = Object.create(globals.Navigator.prototype);
  const site = 'https://collector.github.com/github/collect';
  assert.equal(navigator.sendBeacon(site, new Uint8Array([1])), true, 'the browser\'s own answer is handed back');
  assert.equal(parse(globals.calls[0].address).destUrl, site, 'the beacon asked the door for the site address');
  assert.equal(parse(globals.calls[0].address).resourceType, 'a', 'and asked as a data request, so a text/html answer is not a page');
  assert.ok(globals.calls[0].data instanceof Uint8Array, 'the body travels untouched');

  navigator.sendBeacon('/collect');
  assert.equal(parse(globals.calls[1].address).destUrl, 'https://site.example/collect',
    'a relative beacon resolves against the document, not the realm');

  navigator.sendBeacon(globals.calls[1].address);
  assert.equal(globals.calls[2].address, globals.calls[1].address, 'and one that is already ours is not wrapped twice');
});

test('an XHR\'s credentials are corrected at send, and only then does it re-open', () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const xhr = new globals.XMLHttpRequest();
  xhr.open('GET', '/api/x');
  xhr.withCredentials = true;
  xhr.send();
  const opens = globals.calls.filter(call => call.via === 'open');
  assert.equal(opens.length, 2, 'open built the address before `withCredentials` was set, so send corrects it');
  assert.equal(parse(opens[1].address).credentials, codec.Credentials.include, 'and the corrected address says so');
  assert.equal(opens[1].method, 'GET', 'with the method and the mode the page asked for');
  assert.equal(opens[1].async, true);
});

test('an XHR that never touches credentials is opened once', () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const xhr = new globals.XMLHttpRequest();
  xhr.open('GET', '/api/x');
  xhr.send();
  assert.equal(globals.calls.filter(call => call.via === 'open').length, 1, 'no second open for a request that needed no correction');
});

test('a page\'s own absolute destination is proxied too', () => {
  const { shim } = harness();
  const request = shim.translate('https://api.other.example/y?q=1');
  assert.equal(request.destination, 'https://api.other.example/y?q=1');
  assert.equal(parse(request.url).destUrl, 'https://api.other.example/y?q=1');
  assert.equal(parse(request.url).resourceType, 'a');
});

test('the shim says what it is missing', () => {
  assert.throws(() => createFetchShim({}), /needs a realm/);
  const realm = createRealm({ physical: HOST, destination: 'https://site.example/', proxy: d => url(d) });
  assert.throws(() => createFetchShim({ realm }), /proxy-URL builder/);
  assert.throws(() => createFetchShim({ realm, url }), /credential modes/);
});
