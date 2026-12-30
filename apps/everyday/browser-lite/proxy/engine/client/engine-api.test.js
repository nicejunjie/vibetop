'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createEngineApi, captureNativeMethods, ENGINE_READS, NATIVE_METHOD_READS, URL_READS } = require('./engine-api.js');

// The seam has two ends: `proxy/client-bridge.js` reads it, and this file answers it.
// `proxy/engine-seam.test.cjs` proves the three lists below against the bridge's own
// reads; what is pinned here is that the answer exists for every name, that a name the
// installer has not bound yet fails by name rather than quietly, and that the capture
// happens at load — the one moment before this bundle's own shims patch the window.

/** A window with every browser API the capture looks for, and nothing else. */
function fakeWindow() {
  function XMLHttpRequest() {}
  XMLHttpRequest.prototype = { open() {}, send() {}, setRequestHeader() {}, overrideMimeType() {} };
  function EventTarget() {}
  EventTarget.prototype = { addEventListener() {} };
  function Window() {}
  Window.prototype = { postMessage() {} };
  function MessageEvent() {}
  Object.defineProperty(MessageEvent.prototype, 'origin', { get() { return ''; }, configurable: true });
  function HTMLAnchorElement() {}
  Object.defineProperty(HTMLAnchorElement.prototype, 'href', { get() { return ''; }, set() {}, configurable: true });
  function HTMLAreaElement() {}
  Object.defineProperty(HTMLAreaElement.prototype, 'href', { get() { return ''; }, set() {}, configurable: true });
  function Element() {}
  Element.prototype = { setAttribute() {} };
  return {
    XMLHttpRequest, EventTarget, Window, MessageEvent, HTMLAnchorElement, HTMLAreaElement, Element,
    setTimeout() {}, URL: function URL() {}, Blob: function Blob() {}, Worker: function Worker() {},
  };
}

test('the seam answers every name the bridge reads', () => {
  const globals = {};
  const api = createEngineApi({ globals });
  assert.equal(globals.__vtEngine, api, 'and it is the window\'s seam');
  for (const name of ENGINE_READS) assert.ok(name in api, name + ' is read by the bridge and missing from the seam');
  const full = createEngineApi({ globals: fakeWindow() });
  for (const name of NATIVE_METHOD_READS)
    assert.ok(name in full.nativeMethods, name + ' is read by the bridge and not captured from a full window');
  assert.deepEqual(Object.keys(full.nativeMethods).sort(), NATIVE_METHOD_READS,
    'and the capture answers no name the bridge does not read');
  for (const name of URL_READS)
    if (name !== 'handleUrlsSet') assert.equal(typeof api.utils.url[name], 'function', name);
  // `handleUrlsSet` is optional by contract — the bridge feature-detects it — so it is
  // absent until an engine can answer it, rather than a delegate that would hide the
  // bridge's own srcset fallback.
  assert.equal(api.utils.url.handleUrlsSet, undefined);
  assert.deepEqual(api.processors, {}, 'the bridge guards on processors.domProcessor and skips the pass without one');
  assert.equal(api.vtChildFrame, null);
});

test('a native window missing browser APIs still gets a seam', () => {
  const api = createEngineApi({ globals: {} });
  assert.deepEqual(api.nativeMethods, {}, 'a bare VM captures nothing, and throws at nothing');
  assert.throws(() => createEngineApi({}), /needs a window/);
});

test('nativeMethods are captured at load, before any shim patches the window', () => {
  const window = fakeWindow();
  const originalOpen = window.XMLHttpRequest.prototype.open;
  const api = createEngineApi({ globals: window });
  window.XMLHttpRequest.prototype.open = function patched() {};
  assert.equal(api.nativeMethods.xhrOpen, originalOpen,
    'the bridge calls the originals so its own requests are never rewritten');
  assert.equal(api.nativeMethods.messageEventOriginGetter,
    Object.getOwnPropertyDescriptor(window.MessageEvent.prototype, 'origin').get);
  assert.equal(api.nativeMethods.anchorHrefGetter,
    Object.getOwnPropertyDescriptor(window.HTMLAnchorElement.prototype, 'href').get);
});

test('an unbound URL read fails by name, and bindUrl answers it', () => {
  const api = createEngineApi({ globals: {} });
  for (const name of ['getProxyUrl', 'parseProxyUrl', 'resolveUrlAsDest', 'parseResourceType'])
    assert.throws(() => api.utils.url[name]('x'), new RegExp(name + ' is not bound yet'),
      name + ' should say what is missing, not answer undefined');
  const bound = api.bindUrl({
    getProxyUrl: u => 'proxy:' + u,
    parseProxyUrl: u => ({ destUrl: u }),
    resolveUrlAsDest: u => new URL(u, 'https://site.example/').href,
    parseResourceType: t => ({ isIframe: t === 'iframe' }),
  });
  assert.equal(bound, api, 'bindUrl chains');
  assert.equal(api.utils.url.getProxyUrl('https://a/'), 'proxy:https://a/');
  assert.equal(api.utils.url.parseProxyUrl('https://a/').destUrl, 'https://a/');
  assert.equal(api.utils.url.resolveUrlAsDest('/x'), 'https://site.example/x');
  assert.equal(api.utils.url.parseResourceType('iframe').isIframe, true);
});

test('an override registered before the codec exists survives the binding', () => {
  // The order the old engine's global cannot serve — its original only exists once the
  // engine does — and the order the bridge will need here: it registers when it loads,
  // and the installer binds whenever the bundle installs.
  const api = createEngineApi({ globals: {} });
  api.overrideGetProxyUrl(original => url => 'P(' + original(url) + ')');
  assert.throws(() => api.utils.url.getProxyUrl('https://a/'), /getProxyUrl is not bound yet/,
    'wrapping an unbound answer keeps the named failure');
  api.bindUrl({ getProxyUrl: u => 'proxy:' + u });
  assert.equal(api.utils.url.getProxyUrl('https://a/'), 'P(proxy:https://a/)');
  api.overrideGetProxyUrl(original => url => '[' + original(url) + ']');
  assert.equal(api.utils.url.getProxyUrl('https://a/'), '[P(proxy:https://a/)]', 'and wrappers nest in registration order');
});

test('bindUrl can hand over the optional srcset answer', () => {
  const api = createEngineApi({ globals: {} });
  api.bindUrl({ handleUrlsSet: (fn, value) => String(value).split(',').map(part => fn(part.trim())).join(',') });
  assert.equal(api.utils.url.handleUrlsSet(u => 'P(' + u + ')', 'a, b'), 'P(a),P(b)');
});

test('the seam installs itself on a page, before anything else can ask', () => {
  const source = fs.readFileSync(path.join(__dirname, 'engine-api.js'), 'utf8');
  const window = {};
  vm.runInNewContext(source, { window });
  assert.equal(typeof window.vibetopEngineApi.createEngineApi, 'function', 'the namespace the bundle order publishes');
  assert.ok(window.__vtEngine, 'the seam is on the window the moment the file has run');
  for (const name of ENGINE_READS) assert.ok(name in window.__vtEngine);
});

test('the file is the UMD shape the bundle concatenates', () => {
  // So that adding it to `CLIENT_BUNDLE` is the one-line change the TODO says it is:
  // these are the two shapes `native-client.cjs` and `engine/client-bundle.test.js` ask
  // every bundled file to have.
  const source = fs.readFileSync(path.join(__dirname, 'engine-api.js'), 'utf8');
  assert.ok(source.startsWith('(function(root,factory){'), 'the UMD prefix the served bundle requires');
  assert.match(source, /root\.vibetopEngineApi\s*=\s*factory\(\)/, 'and the namespace the bundle test greps for');
  assert.equal(globalThis.__vtEngine, undefined, 'requiring it in Node defines no page global');
});
