'use strict';
// The engine's own units: no dependency on node_modules, so these run in the
// hermetic tier (./run-tests.sh) as well as in a release build.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('./url-codec.cjs');

const REALM = { proxyProtocol: 'https:', proxyHostname: 'bl-u1000-3f.vt-proxy.example.com', proxyPort: 443 };
const build = (destination, options = {}) => codec.proxyUrl(destination, { sessionId: 'S1', ...REALM, ...options });

test('a bare destination carries only the session', () => {
  assert.equal(build('https://example.com/a/b'),
    'https://bl-u1000-3f.vt-proxy.example.com:443/S1/https://example.com/a/b');
});

test('window, resource kind and charset are appended in order', () => {
  const url = build('https://example.com/app.js',
    { windowId: 'CTX~TAB~RELAY', resourceType: 'sm', charset: 'UTF-8' });
  assert.equal(url,
    'https://bl-u1000-3f.vt-proxy.example.com:443/S1*CTX~TAB~RELAY!sm!utf-8/https://example.com/app.js');
});

test('the destination is never re-encoded, so a query and a fragment survive', () => {
  for (const destination of [
    'https://example.com/search?q=a%20b&c={d}#results',
    'https://example.com/a!b*c/d?p=1',
    'https://example.com/100%/x',
  ]) assert.equal(parse(build(destination)).destUrl, destination, destination);
});

test('scheme and host are lowercased, because one site must not get two realms', () => {
  assert.match(build('HTTPS://Example.COM/A/B'), /\/S1\/https:\/\/example\.com\/A\/B$/);
  assert.match(build('https://Example.COM/A'), /\/\/bl-u1000-3f[^/]*\/S1\/https:\/\/example\.com\/A$/);
});

test('a destination that names its own default port reads back without it', () => {
  assert.equal(parse(build('https://example.com:443/x')).destUrl, 'https://example.com/x');
  assert.equal(parse(build('http://example.com:80/x')).destUrl, 'http://example.com/x');
  // A non-default port is the site's own address and must stay.
  assert.equal(parse(build('http://example.com:8080/x')).destUrl, 'http://example.com:8080/x');
});

test('a line break from a template literal cannot split a request', () => {
  assert.equal(parse(build('https://example.com/a\nb')).destUrl, 'https://example.com/ab');
});

test('about: pages survive, everything else the proxy cannot serve is not a proxy URL', () => {
  assert.equal(parse(build('about:blank')).destUrl, 'about:blank');
  // The hash is part of the address the page asked for; the special-page check
  // ignores it, the answer keeps it.
  assert.equal(parse(build('about:blank#x')).destUrl, 'about:blank#x');
  assert.equal(parse(build('data:text/html,<p>hi')), null, 'a data: URL never reaches the upstream');
  assert.equal(parse(build('mailto:someone@example.com')), null);
  // A scheme the format cannot carry (`blob:` has no //host) is dropped on the
  // way in, leaving the inner http address. Nothing in Lite relies on it: a
  // blob: worker source is uploaded, and an object URL is created in the page.
  assert.equal(parse(build('blob:https://example.com/uuid')).destUrl, 'https://example.com/uuid');
});

test('a WebSocket is named by its descriptor, with an http destination', () => {
  // The upgrade carries the scheme; the address inside stays the http spelling
  // the proxy understands (a `wss:` destination is not a proxy URL at all).
  const socket = parse(build('https://example.com/ws', { resourceType: 'w' }));
  assert.equal(socket.resourceType, 'w');
  assert.equal(codec.parseProxyUrl(build('wss://example.com/ws')), null);
});

test('a path on the realm host is not a proxy URL', () => {
  assert.equal(codec.parseProxyUrl('https://bl-u1000-3f.vt-proxy.example.com/__vt/bridge.js'), null);
  assert.equal(codec.parseProxyUrl('https://bl-u1000-3f.vt-proxy.example.com/'), null);
});

test('only the kinds that need them decode their trailing field', () => {
  assert.equal(parse(build('https://example.com/a.js', { resourceType: 's', charset: 'utf-8' })).charset, 'utf-8');
  assert.equal(parse(build('https://example.com/a.js', { resourceType: 'sm', charset: 'utf-8' })).charset, 'utf-8');
  const socket = parse(build('https://example.com/ws', { resourceType: 'w', reqOrigin: 'https://a.example' }));
  assert.equal(socket.reqOrigin, 'https://a.example');
  const ajax = parse(build('https://example.com/api', { resourceType: 'a', credentials: codec.Credentials.include, reqOrigin: 'https://a.example' }));
  assert.equal(ajax.credentials, codec.Credentials.include);
  assert.equal(ajax.reqOrigin, 'https://a.example');
  // A null origin shortens to an empty field, which reads back as the word.
  assert.equal(parse(build('https://example.com/ws', { resourceType: 'w', reqOrigin: 'null' })).reqOrigin, 'null');
});

test('a resource type is a set of flags, listed in one fixed order', () => {
  assert.equal(codec.resourceTypeString({ isScript: true, isWorkerModule: true }), 'sm');
  assert.equal(codec.resourceTypeString({ isIframe: true }), 'i');
  assert.equal(codec.resourceTypeString({}), null);
  assert.deepEqual(codec.parseResourceType('sm'), { isScript: true, isWorkerModule: true });
  assert.deepEqual(codec.parseResourceType(''), {});
  assert.deepEqual(codec.parseResourceType(null), {});
});

test('a missing session is a bug, not a URL', () => {
  assert.throws(() => codec.proxyUrl('https://example.com/', REALM), /session/);
});

test('an origin is shortened for the URL and restored from it', () => {
  // Only the scheme is shortened; the host is the rest of the field.
  assert.equal(codec.encodeOrigin('https://a.example'), 's*a.example');
  assert.equal(codec.decodeOrigin('s*a.example'), 'https://a.example');
  assert.equal(codec.encodeOrigin('http://a.example'), 'a.example');
  assert.equal(codec.decodeOrigin('a.example'), 'http://a.example');
  assert.equal(codec.encodeOrigin('null'), '');
  assert.equal(codec.decodeOrigin(''), 'null');
});

test('a host-and-port address already carries the slash a browser would add', () => {
  assert.equal(codec.ensureOriginTrailingSlash('http://example.com:8080'), 'http://example.com:8080/');
  assert.equal(codec.ensureOriginTrailingSlash('http://example.com:8080/x'), 'http://example.com:8080/x');
});

function parse(url) { return codec.parseProxyUrl(url); }

test('no port, no colon: a site that takes an address apart puts it together without one', () => {
  const url = codec.proxyUrl('https://site.example/a', {...REALM, proxyPort: '', sessionId: 's'});
  assert.equal(url, 'https://bl-u1000-3f.vt-proxy.example.com/s/https://site.example/a');
});
