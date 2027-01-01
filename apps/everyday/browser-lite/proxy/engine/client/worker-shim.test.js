'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRealm } = require('./realm.js');
const { createDomUrls } = require('./dom-urls.js');
const { createWorkerShim } = require('./worker-shim.js');
const codec = require('../url-codec.cjs');

// The same codec the door reads with, so "the worker URL carries no type" is a claim
// about the wire (`native-request.cjs` reads a classic worker from `Sec-Fetch-Dest`, not
// from the URL) and not about a stub.
const REALM = { proxyProtocol: 'https:', proxyHostname: 'bl-u1000-3f.vt-proxy.example', proxyPort: 443 };
const HOST = 'https://bl-u1000-3f.vt-proxy.example:443';
const url = (destination, options = {}) => codec.proxyUrl(destination, { sessionId: 'sess1', ...REALM, ...options });
const parse = value => codec.parseProxyUrl(value);

function harness({ destination = 'https://site.example/a/b', bundleUrl = null, config, code } = {}) {
  const physical = url(destination);
  const realm = createRealm({ physical, destination, proxy: d => url(d) });
  const domUrls = createDomUrls({ realm, url, parse });
  const shim = createWorkerShim({
    realm, url, parse, isProxiable: domUrls.isProxiable,
    moduleType: codec.resourceTypeString({ isScript: true, isWorkerModule: true }),
    scriptType: codec.resourceTypeString({ isScript: true }),
    bundleUrl, config, code,
  });
  return { realm, shim, physical };
}

// The web APIs the blob half reads: a synchronous XHR over the blob URL, and a Blob
// factory that remembers what it was handed so a test can read the banner back out.
function blobGlobals({ status = 200, text = 'postMessage(1)', type = 'text/javascript' } = {}) {
  const blobs = [];
  const globals = {
    blobs,
    XMLHttpRequest: function FakeXhr() {},
    Blob: function FakeBlob(parts, options) { this.parts = parts; this.type = (options || {}).type; blobs.push(this); },
    URL: { createObjectURL: blob => 'blob:made/' + blobs.length },
  };
  globals.XMLHttpRequest.prototype = {
    open(method, address, async) { Object.assign(this, { method, address, async }); },
    overrideMimeType(value) { this.mimeType = value; },
    send() { this.status = status; this.responseText = text; },
    getResponseHeader(name) { return name.toLowerCase() === 'content-type' ? type : null; },
  };
  return globals;
}

test('a page\'s relative worker URL leaves the page as a proxy URL', () => {
  const { shim } = harness();
  const proxied = shim.workerScriptURL('/worker.js', undefined, {});
  const parsed = parse(proxied);
  assert.equal(parsed.destUrl, 'https://site.example/worker.js', 'resolved against the document, not the realm');
  assert.ok(!parsed.resourceType, 'a classic worker carries no type: the door reads it from Sec-Fetch-Dest');
});

test('a module worker URL says so, in the type the door admits', () => {
  const { shim } = harness();
  const parsed = parse(shim.workerScriptURL('/m.js', { type: 'module' }, {}));
  assert.equal(parsed.resourceType, codec.resourceTypeString({ isScript: true, isWorkerModule: true }),
    'the exact `sm` the door\'s admission requires, not a near miss');
});

test('a worker URL that is already one of ours is not wrapped again', () => {
  const { shim } = harness();
  const ours = url('https://site.example/worker.js');
  assert.equal(shim.workerScriptURL(ours, undefined, {}), ours, 'a realm inside a realm is how double-wrapping starts');
});

test('the not-a-request guard is the attribute shim\'s, not a copy', () => {
  const { shim } = harness();
  for (const raw of ['javascript:void(0)', '#frag', 'data:text/javascript,postMessage(1)', '', 'mailto:a@b'])
    assert.equal(shim.workerScriptURL(raw, undefined, {}), raw, raw + ' stays as written');
  // Pinned against `dom-urls.js` itself: the guard arrives from the installer, and this
  // is the assertion that notices if a future caller starts handing it a private table.
  const domUrls = createDomUrls({ realm: createRealm({ destination: 'https://site.example/a' }), url, parse });
  assert.equal(typeof domUrls.isProxiable, 'function', 'the guard is exported for exactly this');
});

test('a blob worker gets the runtime in front of its own source', () => {
  const { shim, physical } = harness({ bundleUrl: HOST + '/__vt/engine/client.js?v=etag' });
  const globals = blobGlobals({ text: 'postMessage("hi");' });
  const wrapped = shim.workerScriptURL('blob:https://site.example/uuid', undefined, globals);
  assert.match(wrapped, /^blob:made\/1$/, 'the native constructor is handed a fresh blob URL');
  const [part, source] = globals.blobs[0].parts;
  assert.ok(part.startsWith('self.__vtWorker='), 'the identity line comes first: the bundle reads it as it installs');
  assert.ok(part.includes('"physical":"' + physical + '"'),
    'the banner names the document, because the blob URL is not an address the codec can read back');
  const importLine = 'importScripts("' + HOST + '/__vt/engine/client.js?v=etag");';
  assert.ok(part.endsWith(importLine),
    'the banner ends with the import (absolute: a relative reference against a blob: base resolves into the blob scheme)');
  assert.equal(source, 'postMessage("hi");', 'and the site source follows it untouched');
  assert.equal(globals.blobs[0].type, 'text/javascript', 'the blob\'s own MIME type is preserved');
});

test('the blob read is synchronous, and a failed read passes the URL through', () => {
  const { shim } = harness({ bundleUrl: HOST + '/__vt/engine/client.js' });
  // The synchronous claim, asserted rather than commented: `open(..., false)`, because
  // the page may revoke the URL the moment `new Worker` returns — the same reason
  // `client-bridge.js` reads the blob synchronously.
  let sawAsync = true;
  const strict = blobGlobals();
  strict.XMLHttpRequest.prototype.open = function (method, address, async) { sawAsync = async; };
  shim.workerScriptURL('blob:https://site.example/uuid', undefined, strict);
  assert.equal(sawAsync, false, 'the blob read must not be async');
  assert.equal(strict.blobs.length, 1, 'and the read produced the wrapped blob');
});

test('a blob the read refuses and a shim without a bundle URL all pass through', () => {
  const { shim } = harness({ bundleUrl: HOST + '/__vt/engine/client.js' });
  assert.equal(shim.workerScriptURL('blob:x', undefined, blobGlobals({ status: 404 })), 'blob:x');
  const bare = harness();
  assert.equal(bare.shim.workerScriptURL('blob:x', undefined, blobGlobals()), 'blob:x',
    'without a bundle URL the blob worker is exactly what an unpatched page would build');
});

test('the blob read uses the seam\'s native XHR, not the fetch shim\'s patched one', () => {
  const { shim } = harness({ bundleUrl: HOST + '/__vt/engine/client.js' });
  // A page has the fetch shim over `XMLHttpRequest.prototype.open` by the time its own
  // code runs, and that translation would wrap `blob:` in a proxy URL the door cannot
  // serve. The seam captured the originals before the patching; the read must use them.
  const globals = blobGlobals();
  globals.XMLHttpRequest.prototype.open = () => { throw new Error('the patched open would re-proxify the blob URL'); };
  const seam = blobGlobals();
  globals.__vtEngine = { nativeMethods: {
    XMLHttpRequest: seam.XMLHttpRequest,
    xhrOpen: seam.XMLHttpRequest.prototype.open,
    xhrOverrideMimeType: seam.XMLHttpRequest.prototype.overrideMimeType,
    xhrSend: seam.XMLHttpRequest.prototype.send,
  } };
  assert.match(shim.workerScriptURL('blob:https://site.example/uuid', undefined, globals), /^blob:made\/1$/,
    'the native pair answered, so the read succeeded and the blob was wrapped');
});

test('importScripts asks the door, in the type a script is', () => {
  const { shim } = harness();
  const proxied = shim.importURL('http://c.source-three.test/worker-import.js');
  const parsed = parse(proxied);
  assert.equal(parsed.destUrl, 'http://c.source-three.test/worker-import.js',
    'a bare site URL from an HTTPS worker is mixed content; a proxy URL is not');
  assert.equal(parsed.resourceType, codec.resourceTypeString({ isScript: true }), 'importScripts is a script fetch');
  const ours = url('https://site.example/x.js', { resourceType: codec.resourceTypeString({ isScript: true }) });
  assert.equal(shim.importURL(ours), ours, 'one of ours stays one of ours');
  assert.equal(shim.importURL('data:text/javascript,postMessage(1)'), 'data:text/javascript,postMessage(1)');
  const trusted = { toString: () => 'http://c.source-three.test/worker-import.js' };
  assert.equal(shim.importURL(trusted), proxied, 'a TrustedScriptURL is an object, and Monaco passes one');
  const symbol = Symbol('dep');
  assert.equal(shim.importURL(symbol), symbol, 'the native call refuses a Symbol, in its own words');
});

test('patch reports by name, and wraps only what the context has', () => {
  const { shim } = harness();
  const empty = shim.patch({});
  assert.deepEqual(empty.skipped, ['Worker', 'importScripts'], 'a bare VM skips both by name');
  assert.deepEqual(empty.patched, []);

  const constructed = [];
  function NativeWorker(scriptURL, options) { constructed.push({ scriptURL, options }); this.url = scriptURL; }
  NativeWorker.prototype = {};
  const workerOnly = shim.patch({ Worker: NativeWorker });
  assert.deepEqual(workerOnly.patched, ['Worker']);
  assert.deepEqual(workerOnly.skipped, ['importScripts']);

  const imported = [];
  const workerAndImport = shim.patch({
    Worker: NativeWorker,
    importScripts: (...urls) => { imported.push(urls); },
  });
  assert.deepEqual(workerAndImport.patched, ['Worker', 'importScripts']);
});

test('the replacement Worker keeps the browser\'s contract', () => {
  const { shim } = harness();
  const constructed = [];
  function NativeWorker(scriptURL, options) { constructed.push({ scriptURL, options }); this.marker = 'worker'; }
  NativeWorker.prototype = {};
  // Patched onto a stand-in global, because Node has no `Worker`: the shim installs
  // where the name exists, and a browser's `window.Worker` is the same slot.
  const globals = { Worker: NativeWorker };
  shim.patch(globals);
  const w = new globals.Worker('/worker.js', { credentials: 'omit' });
  assert.ok(w instanceof NativeWorker, 'instanceof the native constructor still holds');
  assert.equal(Object.getPrototypeOf(w), NativeWorker.prototype, 'and so does the prototype chain');
  assert.equal(constructed[0].options.credentials, 'omit', 'options ride along untouched');
  assert.throws(() => globals.Worker('/worker.js'), TypeError, 'called without new, it still throws the constructor\'s TypeError');
  assert.throws(() => new globals.Worker(Symbol('worker')), TypeError, 'a Symbol is refused before anything is built');
  const missing = new globals.Worker();
  assert.equal(missing.marker, 'worker', 'the missing-argument case reaches the native constructor');
  assert.equal(constructed[1].scriptURL, undefined, 'which is the one to refuse it');
  assert.equal(w.constructor, globals.Worker);

  const read = [];
  new globals.Worker({ toString() { read.push('url'); return '/w.js'; } }, {
    get type() { read.push('type'); return 'module'; }, get name() { read.push('name'); return 7; },
    get credentials() { read.push('credentials'); return undefined; } });
  assert.deepEqual(read, ['url', 'credentials', 'name', 'type'], 'each option once, in the browser\'s order');
  assert.deepEqual(constructed.at(-1).options, { name: '7', type: 'module' });
  assert.throws(() => new globals.Worker('/w.js', { credentials: 'never', get name() { throw new Error('read'); } }), TypeError);

  class Sub extends globals.Worker {}
  const s = new Sub('/worker.js');
  assert.ok(s instanceof Sub && s instanceof NativeWorker, 'a subclass still gets its own prototype');
});

test('importScripts translates every argument and keeps the native call one', () => {
  const { shim } = harness();
  const calls = [];
  const globals = { importScripts: (...urls) => { calls.push(urls); } };
  shim.patch(globals);
  globals.importScripts('a.js', 'data:text/javascript,x', url('https://site.example/b.js'));
  assert.equal(calls.length, 1, 'one native call, in order, like the real thing');
  assert.equal(parse(calls[0][0]).destUrl, 'https://site.example/a/a.js',
    'a relative dependency resolves against the document, not the realm');
  assert.equal(calls[0][1], 'data:text/javascript,x');
  assert.equal(calls[0][2], url('https://site.example/b.js'));
});

test('a blob module gets its state and its runtime as imports, and its own specifiers rewritten', () => {
  const { shim } = harness({ bundleUrl: HOST + '/client.js', config: { sites: 1 },
    code: (text, how) => { assert.deepEqual(how, { module: true }); return text.replace('http://a/', 'PROXY/'); } });
  const globals = blobGlobals({ text: 'import "http://a/x.js"' });
  shim.workerScriptURL('blob:x', { type: 'module' }, globals);
  assert.equal(globals.blobs.length, 2);
  assert.match(globals.blobs[0].parts[0], /^self\.__vtWorker=.*self\.__vtClientConfig=\{"sites":1\};$/);
  assert.equal(globals.blobs[1].parts.join('|'),
    'import "blob:made/1";import "' + HOST + '/client.js";|import "PROXY/x.js"');
});

test('a classic blob worker carries the document\'s config, or every other site is asked for at this realm', () => {
  const { shim } = harness({ bundleUrl: HOST + '/client.js', config: { sites: 1 } });
  assert.match(shim.banner(), /self\.__vtClientConfig=\{"sites":1\};importScripts\(/);
});

test('a data: worker that asks for something runs like a blob worker, and any other as written', () => {
  const { dataText } = require('./worker-shim.js');
  assert.equal(dataText('data:text/javascript,postMessage(%22%E4%BD%A0%22)#x'), 'postMessage("\u4f60")');
  assert.equal(dataText('data:text/javascript;base64,' + Buffer.from('a="\u4f60"').toString('base64')), 'a="\u4f60"');
  assert.equal(dataText('data:text/javascript'), null);
  const { shim } = harness();
  assert.equal(shim.workerScriptURL('data:text/javascript,postMessage(1)', {}, {}), 'data:text/javascript,postMessage(1)');
});

test('a worker that lists its globals does not find Lite\'s names among them', () => {
  const vm = require('node:vm');
  const { hideNames } = require('./worker-shim.js');
  const context = vm.createContext({});
  vm.runInContext('globalThis.hide=' + hideNames.toString() + ';globalThis.__vt$get=1;globalThis.vibetopX=1;globalThis.mine=1;hide(globalThis)', context);
  const names = vm.runInContext('[Reflect.ownKeys(globalThis),Object.getOwnPropertyNames(globalThis),Object.keys(globalThis),Object.keys(Object.getOwnPropertyDescriptors(globalThis))]', context);
  for (const list of names) {
    assert.ok(list.includes('mine'));
    assert.ok(!list.some(name => typeof name === 'string' && /^(?:__vt|vibetop)/.test(name)));
  }
  assert.deepEqual([...vm.runInContext('Object.keys({vibetopX:1})', context)], ['vibetopX'], 'a site\'s own object is its own');
});
