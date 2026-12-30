'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRealm } = require('./realm.js');
const { createSocketShim } = require('./socket-shim.js');
const codec = require('../url-codec.cjs');

// The same harness shape `dom-urls.test.js` set: the real codec on both sides, so what the
// shim writes is exactly what the door reads, and a stand-in native `WebSocket` that keeps
// the two reads (`url`, `origin`) as prototype accessors the way a browser does.
const REALM = { proxyProtocol: 'https:', proxyHostname: 'bl-u1000-3f.vt-proxy.example', proxyPort: 443 };
const HOST = 'https://bl-u1000-3f.vt-proxy.example:443';
const url = (destination, options) => codec.proxyUrl(destination, { sessionId: 'sess1', ...REALM, ...(options || {}) });
const parse = value => codec.parseProxyUrl(value);
const SOCKET = codec.resourceTypeString({ isWebSocket: true });

function harness({ destination = 'https://site.example/a/b' } = {}) {
  const realm = createRealm({ physical: HOST, destination, proxy: url });
  const shim = createSocketShim({ realm, url, parse, socketType: SOCKET, proxyProtocol: 'wss:' });
  class NativeWebSocket {
    constructor(...args) {
      if (new.target === undefined) throw new TypeError('Failed to construct');
      // The browser's own refusals, kept in the stand-in so the passthrough assertions
      // below test the shim's honesty rather than the fake's indulgence.
      if (!args.length) throw new TypeError('Not enough arguments');
      this._address = args[0]; this.protocols = args[1];
    }
    get url() { if (this._address === undefined) throw new TypeError('Illegal invocation'); return this._address; }
    get origin() { if (this._address === undefined) throw new TypeError('Illegal invocation'); return new URL(this._address).origin; }
  }
  NativeWebSocket.CONNECTING = 0; NativeWebSocket.OPEN = 1; NativeWebSocket.CLOSING = 2; NativeWebSocket.CLOSED = 3;
  const globals = { WebSocket: NativeWebSocket };
  const report = shim.patch(globals);
  return { realm, shim, globals, NativeWebSocket, report };
}

test('a socket is dialled through the door: web destination, `w` flag, realm scheme', () => {
  const { globals } = harness();
  const socket = new globals.WebSocket('wss://ws.chatgpt.com/p3/user/1');
  const proxied = parse(socket._address);
  assert.ok(proxied, 'the address the browser connects to is one of ours: ' + socket._address);
  assert.ok(socket._address.startsWith('wss://bl-u1000-3f.'), 'the browser connects over the realm’s own secure scheme: ' + socket._address);
  assert.equal(proxied.destUrl, 'https://ws.chatgpt.com/p3/user/1',
    'the destination slot says https, because the codec cannot read a socket scheme back');
  assert.equal(proxied.resourceType, SOCKET, 'and the URL says it is a socket, which is what the gate demands');
  assert.equal(proxied.reqOrigin, 'https://site.example', 'the descriptor carries the requesting origin, as the format says');
  assert.equal(socket.url, 'wss://ws.chatgpt.com/p3/user/1', 'the page reads back the socket address it named, not the realm');
});

test('a plain ws: destination from a secure page still connects securely, and reads back plain', () => {
  const { globals } = harness();
  const socket = new globals.WebSocket('ws://a.source-one.test/socket');
  const proxied = parse(socket._address);
  assert.ok(socket._address.startsWith('wss://'), 'mixed content is the browser’s rule; the door is https');
  assert.equal(proxied.destUrl, 'http://a.source-one.test/socket', 'an insecure site keeps an insecure destination slot');
  assert.equal(socket.url, 'ws://a.source-one.test/socket', 'and the read answers the scheme the page wrote');
});

test('a relative socket resolves against the document, not the realm host', () => {
  const { globals } = harness({ destination: 'https://site.example/app/page' });
  const socket = new globals.WebSocket('/socket');
  assert.equal(parse(socket._address).destUrl, 'https://site.example/socket');
  assert.equal(socket.url, 'https://site.example/socket'.replace('https:', 'wss:'),
    'a scheme-relative read… answers the socket scheme the door dialled it as');
});

test('a url read back and handed in again wraps once, not twice', () => {
  const { globals } = harness();
  const first = new globals.WebSocket('wss://ws.example.test/s');
  const second = new globals.WebSocket(first.url);
  assert.equal(parse(second._address).destUrl, 'https://ws.example.test/s');
  assert.equal(second.url, 'wss://ws.example.test/s');
});

test('the page still has one instanceof WebSocket, the statics, and the subclass prototype', () => {
  const { globals, NativeWebSocket } = harness();
  const socket = new globals.WebSocket('wss://ws.example.test/s');
  assert.ok(socket instanceof NativeWebSocket && socket instanceof globals.WebSocket);
  assert.equal(globals.WebSocket.OPEN, 1, 'the statics ride the chain');
  class MySocket extends globals.WebSocket {}
  assert.ok(new MySocket('wss://ws.example.test/s') instanceof MySocket, 'subclassing keeps its prototype');
  const withProtocols = new globals.WebSocket('wss://ws.example.test/s', ['chat', 'v1']);
  assert.deepEqual(withProtocols.protocols, ['chat', 'v1'], 'the protocols ride through to the native constructor');
});

test('the constructor keeps the browser’s refusals', () => {
  const { globals } = harness();
  assert.throws(() => globals.WebSocket('wss://ws.example.test/s'), TypeError,
    'WebSocket is [NewObject]: called bare it throws before it converts anything');
  assert.throws(() => new globals.WebSocket(Symbol('s')), TypeError, 'a Symbol throws on conversion, natively-named');
  // Not sockets, or malformed: the native constructor is the one that answers, so these
  // arrive at it exactly as written.
  const data = new globals.WebSocket('data:text/plain,a');
  assert.equal(data._address, 'data:text/plain,a', 'a `data:` URL is the native SyntaxError’s to give');
  const fragment = new globals.WebSocket('ws://a.test/socket#x');
  assert.equal(fragment._address, 'ws://a.test/socket#x', 'and so is a fragment');
  assert.throws(() => new globals.WebSocket(), TypeError, 'no argument at all is the native constructor’s too');
});

test('the brand check survives the translated reads', () => {
  const { globals } = harness();
  const urlGet = Object.getOwnPropertyDescriptor(globals.WebSocket.prototype, 'url').get;
  assert.throws(() => urlGet.call({}), TypeError, 'a `url` read on a non-socket still throws the browser’s TypeError');
});

test('`origin` answers the socket’s origin, in socket currency', () => {
  const { globals } = harness();
  const socket = new globals.WebSocket('wss://ws.chatgpt.com/p3/user/1');
  assert.equal(socket.origin, 'wss://ws.chatgpt.com');
});

test('the shim skips a context with no WebSocket, and says so', () => {
  const { shim } = harness();
  const worker = shim.patch({});
  assert.deepEqual(worker.skipped, ['WebSocket']);
  assert.throws(() => createSocketShim({}), /needs a realm/);
  assert.throws(() => createSocketShim({ realm: { resolve() {} } }), /needs a proxy-URL builder/);
});
