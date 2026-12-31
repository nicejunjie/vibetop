'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRealm } = require('./realm.js');
const { createFetchShim, streamBody, readStream, requestFields } = require('./fetch-shim.js');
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

test('an address the browser reads by itself is asked as the page wrote it', () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const own = ['blob:' + HOST + '/7f47364c-685a-4ba4-a58f-e96d660ff2b8', 'blob:https://site.example/x', 'data:text/plain,a%20b'];
  for (const address of own) {
    globals.calls.length = 0;
    globals.fetch(address, { method: 'GET' });
    globals.fetch({ url: address, clone() {} });
    const xhr = new globals.XMLHttpRequest();
    xhr.open('GET', address); xhr.withCredentials = true; xhr.send();
    assert.equal(globals.calls[0].input, address);
    assert.equal(globals.calls[1].input.url, address);
    assert.deepEqual(globals.calls.filter(call => call.via === 'open').map(call => call.address), [address], 'and is opened once');
  }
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
  proto.setRequestHeader = function (name, value) { this.sent.push([name, value]); };
  proto.open = function (method, address, async, user, password) {
    this.method = method; this.address = address; this.async = async; this.opens = (this.opens || 0) + 1; this.sent = [];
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
  assert.deepEqual(result.skipped, ['fetch', 'Response.url', 'Request.url', 'XMLHttpRequest.responseURL', 'XMLHttpRequest.open', 'XMLHttpRequest.send', 'Navigator.sendBeacon']);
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

// A `ReadableStream` with the one shape this shim cares about: readable once, in order, and lockable.
// The real thing is a browser class the fixture cannot carry, and nothing here depends on which it is.
function streamOf(chunks, { failAfter = null } = {}) {
  const encoder = new TextEncoder();
  const stream = { locked: false, getReader() {
    stream.locked = true;
    let at = 0;
    return {
      read() {
        if (at >= chunks.length) {
          return failAfter ? Promise.reject(failAfter) : Promise.resolve({ done: true, value: undefined });
        }
        const value = encoder.encode(chunks[at++]);
        return Promise.resolve({ done: false, value });
      },
      releaseLock() { stream.locked = false; },
    };
  } };
  return stream;
}

test('which body is a stream this browser cannot send', () => {
  const stream = streamOf(['a']);
  assert.equal(streamBody(null, undefined), null, 'no body, nothing to do');
  assert.equal(streamBody(null, { body: 'text' }), null, "a string body is the browser's own");
  assert.equal(streamBody(null, { body: stream }), stream, 'a stream in the init');
  const request = { body: stream };
  assert.equal(streamBody(request, undefined), stream, 'or on the request, when the caller passed no init');
  assert.equal(streamBody(request, { body: 'text' }), null, 'and `init` wins, as it does in the browser');
  stream.locked = true;
  assert.equal(streamBody(request, undefined), null, 'a stream somebody else is reading is left alone');
  stream.locked = false;
});

test('a drained stream arrives as one buffer, in order', async () => {
  const bytes = await readStream(streamOf(['ab', 'cde', '']));
  assert.equal(new TextDecoder().decode(bytes), 'abcde');
  assert.equal(bytes.byteLength, 5, 'and not a chunk list a `BodyInit` would have to interpret');
});

test('a stream that errors mid-read is the page\'s error to receive', async () => {
  await assert.rejects(() => readStream(streamOf(['a'], { failAfter: new Error('stream went wrong') })),
    /stream went wrong/);
});

test('the fields a request carries are copied as a dictionary, because its `body` would come back a stream', () => {
  const bytes = new Uint8Array([1, 2]);
  const request = { method: 'POST', mode: 'cors', credentials: 'include', headers: undefined, signal: undefined };
  assert.deepEqual(requestFields(request, bytes),
    { method: 'POST', mode: 'cors', credentials: 'include', body: bytes },
    'present fields carried, absent ones left absent, and the body replaced');
});

test('a stream body is read here, because this browser cannot put one on the wire', async () => {
  // Measured with this WebKit and no proxy in front of it: a `fetch` whose body is a stream rejects with
  // `Load failed` and the server receives nothing. YouTube's player writes exactly this shape for every
  // stream segment (`new Request(streamUrl, {method: 'POST', body: <stream>, duplex: 'half'})`), so every
  // one of them failed, `MediaSource` was never fed, and `video.play()` never settled.
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const request = new globals.Request('PROXY-URL');
  Object.assign(request, { method: 'POST', mode: 'cors', credentials: 'include', body: streamOf(['hel', 'lo']) });
  const answered = globals.fetch(request);
  assert.equal(globals.calls.length, 0, 'reading the body first means the call is one step later, as it is under the engine being replaced');
  await answered;
  assert.equal(globals.calls.length, 1, 'and the request does go out');
  const sent = globals.calls[0].input;
  assert.equal(sent.constructor, globals.Request, 'a Request stays a Request');
  assert.ok(sent.url.startsWith(HOST), 'with the proxy address: ' + sent.url);
  assert.deepEqual(sent.init.body, new TextEncoder().encode('hello'), 'and the body is the bytes the stream carried');
  assert.equal(sent.init.method, 'POST');
  assert.equal(sent.init.mode, 'cors', 'mode survives, or the door answers a CORS request as if it were no-cors');
  assert.equal(sent.init.credentials, 'include', 'and the credential mode the door needs for CORS');
  assert.equal(sent.init.cache, undefined, 'a field the request never carried is not invented');
});

test('a stream handed in the init is buffered the same way, and the rest of the init survives', async () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const body = streamOf(['{}']);
  await globals.fetch('/api/log', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const call = globals.calls[0];
  assert.equal(typeof call.input, 'string', 'a string input stays a string');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(call.init.headers, { 'content-type': 'application/json' });
  assert.deepEqual(call.init.body, new TextEncoder().encode('{}'));
  assert.equal(body.locked, false, 'reading the stream leaves it released rather than half-held');
});

test('a body the browser can send is untouched, and the call stays synchronous', () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const init = { method: 'POST', body: 'hello' };
  globals.fetch('/api/log', init);
  assert.equal(globals.calls.length, 1, 'no promise step is inserted when there is nothing to read');
  assert.equal(globals.calls[0].init.body, 'hello', "the caller's own body, by reference");
});

test('a stream that errors never becomes a half-read request', async () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const answered = globals.fetch('/api/log',
    { method: 'POST', body: streamOf(['a'], { failAfter: new Error('stream went wrong') }) });
  await assert.rejects(() => answered, /stream went wrong/);
  assert.equal(globals.calls.length, 0, 'nothing was dialed with a body that did not finish');
});

test('headers set before the credentials survive the second open', () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const xhr = new globals.XMLHttpRequest();
  xhr.open('POST', '/api/x');
  xhr.setRequestHeader('Authorization', 'Bearer t');
  xhr.withCredentials = true;
  xhr.setRequestHeader('X-Two', '2');
  xhr.send('body');
  assert.equal(xhr.opens, 2);
  assert.deepEqual(xhr.sent, [['Authorization', 'Bearer t'], ['X-Two', '2']], '`open` empties the list, so it is filled again');
});

test('what a page says beside a Request overrides it', () => {
  const { shim } = harness();
  const globals = fakeGlobals();
  shim.patch(globals);
  const init = { method: 'POST', headers: { a: 'b' } };
  globals.fetch(new globals.Request('/api/x'), init);
  assert.equal(globals.calls[0].init, init);
});
