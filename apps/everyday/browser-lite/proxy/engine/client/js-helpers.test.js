'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createJsHelpers, JS_HELPERS } = require('./js-helpers.js');
const { createRealm } = require('./realm.js');
const { rewriteJs, JS_HELPERS: SERVER_NAMES } = require('../rewrite-js.cjs');
const codec = require('../url-codec.cjs');

// The helpers are an ABI with two ends: `rewrite-js.cjs` emits calls that name them, and this
// file answers them. So most of what is pinned here is either "the two ends agree" or "the
// answer is the realm's, and only where it should be" — a helper that fires too broadly
// rewrites a page's own variables, which is worse than not rewriting at all.
const REALM_HOST = 'bl-u1000-3f.vt-proxy.example';
const PHYSICAL = codec.proxyUrl('https://site.example/a/b', {
  sessionId: 'sess1', windowId: '1~2~3',
  proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
});
const SHELL_ORIGIN = 'https://service.example.com';

/**
 * A realm frame, its parent chain, and the ancestor origins a Chrome would report.
 * `depth` is how many realm frames Lite put above this one, so `depth: 0` is the tab root.
 * `reversed` hands `ancestorOrigins` back-to-front, which is the other browser convention and
 * must not change the answer.
 */
function frame({ depth = 0, ancestors = true, reversed = false } = {}) {
  const shell = { location: { host: 'service.example.com', hostname: 'service.example.com' } };
  const chain = [];
  for (let level = 0; level <= depth; level++)
    chain.push({ location: { host: REALM_HOST, hostname: REALM_HOST } });
  chain.forEach((win, index) => {
    win.parent = index === 0 ? shell : chain[index - 1];
    win.top = shell;
  });
  const leaf = chain[chain.length - 1];
  const origins = [SHELL_ORIGIN, ...Array.from({ length: depth }, () => 'https://' + REALM_HOST)];
  if (ancestors) leaf.location.ancestorOrigins = reversed ? origins.slice().reverse() : origins;
  return { leaf, root: chain[0], shell };
}

function harness(options = {}) {
  const { leaf, root, shell } = frame(options);
  const asked = [];
  const realm = createRealm({
    physical: PHYSICAL, destination: 'https://site.example/a/b',
    proxy: d => 'PROXY(' + d + ')',
  });
  const helpers = createJsHelpers({ realm, url: d => { asked.push(d); return 'PROXY(' + d + ')'; }, globals: leaf });
  return { leaf, root, shell, realm, helpers, asked };
}

test('the client answers exactly the names the rewriter emits', () => {
  assert.deepEqual(JS_HELPERS, SERVER_NAMES,
    'rewrite-js.cjs emits calls that name these globals; a name changed on one side is a page that throws on load');
  assert.deepEqual(JS_HELPERS, ['__vt$loc', '__vt$top', '__vt$parent', '__vt$moduleUrl', '__vt$code']);
});

test('a bare `location` read becomes the realm location, and nothing else does', () => {
  const { leaf, realm, helpers } = harness();
  assert.equal(helpers.loc(leaf.location), realm.location, 'the window\'s own location is the one to swap');
  assert.equal(helpers.loc(realm.location), realm.location, 'and a second pass is harmless');
  const mine = { href: 'https://site.example/own' };
  assert.equal(helpers.loc(mine), mine, 'a page object called `location` is the page\'s own object');
  assert.equal(helpers.loc(null), null, 'and a null is a null');
  assert.equal(helpers.loc('https://site.example/x'), 'https://site.example/x', 'as is a string');
  assert.equal(String(helpers.loc(leaf.location)), 'https://site.example/a/b',
    'the realm location is the site\'s address when a page does `location + ""`');
});

test('a bare `top` read is the tab root, found by counting realm ancestors', () => {
  const nested = harness({ depth: 2 });
  assert.equal(nested.helpers.top(nested.leaf.top), nested.root,
    'two realm ancestors means two frames up, and Lite\'s shell is not one of them');
  assert.equal(nested.helpers.top(nested.shell), nested.root, 'the native `top` IS the shell, which is the point');
  const root = harness({ depth: 0 });
  assert.equal(root.helpers.top(root.leaf.top), root.root,
    'a top-level realm page is its own root, which is what makes a `for (o = window; o !== top; o = o.parent)` loop end');
  assert.equal(nested.helpers.top('something else'), 'something else', 'a bound `top` survives untouched');
});

test('the answer does not depend on which end `ancestorOrigins` starts at', () => {
  const forwards = harness({ depth: 2 });
  const backwards = harness({ depth: 2, reversed: true });
  assert.equal(backwards.helpers.top(backwards.leaf.top), backwards.root,
    'the two browser conventions order the list differently, and a page should not notice');
  assert.equal(backwards.helpers.findTabRoot(), backwards.root);
  assert.equal(forwards.helpers.findTabRoot(), forwards.root);
});

test('a bare `parent` read is only answered from the tab root', () => {
  const root = harness({ depth: 0 });
  assert.equal(root.helpers.parent(root.leaf.parent), root.root,
    'from the root the native parent is Lite\'s shell, so it is a lie worth correcting');
  const nested = harness({ depth: 2 });
  assert.equal(nested.helpers.parent(nested.leaf.parent), nested.leaf.parent,
    'below the root the native parent is another frame of the same tree, and frame lookups need it');
});

test('without ancestorOrigins the helpers hand the value back rather than guess', () => {
  // Safari and Firefox: no `ancestorOrigins`, so the frame count is unknown. The conservative
  // answer is what the page saw before any of this existed — Lite's real frame — not a wrong window.
  const { leaf, shell, helpers } = harness({ depth: 2, ancestors: false });
  assert.equal(helpers.findTabRoot(), null, 'the tab root is unknown');
  assert.equal(helpers.top(leaf.top), shell, 'so `top` stays the shell');
  assert.equal(helpers.parent(leaf.parent), leaf.parent, 'and `parent` stays the native parent');
});

test('a dynamic import specifier becomes a proxy URL, or stays as it was', () => {
  const { helpers, asked } = harness();
  assert.equal(helpers.moduleUrl('./chunk-2.js', 'https://site.example/a/b'), 'PROXY(https://site.example/a/chunk-2.js)');
  assert.equal(helpers.moduleUrl('https://cdn.example/lib.mjs'), 'PROXY(https://cdn.example/lib.mjs)',
    'and with no base it resolves against the document');
  assert.deepEqual(asked, ['https://site.example/a/chunk-2.js', 'https://cdn.example/lib.mjs'],
    'so it goes through the bundle\'s URL builder and carries the session like every other request');
  const proxied = codec.proxyUrl('https://site.example/a/chunk-2.js', {
    sessionId: 'sess1', proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443 });
  assert.equal(helpers.moduleUrl(proxied), proxied, 'an already-proxied address is handed back, not wrapped again');
  assert.equal(helpers.moduleUrl(''), '', 'an empty specifier is not our business');
  assert.equal(helpers.moduleUrl(null), null, 'nor is a non-string');
  assert.equal(helpers.moduleUrl('http://'), 'http://',
    'and one the URL parser refuses reaches the browser to fail in, rather than being rewritten to nothing');
  assert.equal(helpers.moduleUrl('chunk.js', 'https://site.example/a/b?x=1'), 'PROXY(https://site.example/a/chunk.js)',
    'a query on the base does not leak into the resolved specifier');
  assert.equal(helpers.moduleUrl('weird::path'), 'PROXY(weird::path)',
    'a scheme-looking specifier is what `new URL` says it is — no host — and the door gets to refuse it by name');
});

test('`code` is the named seam, not a promise to rewrite', () => {
  const { helpers } = harness();
  const source = 'window.location.href = "https://site.example/x"';
  assert.equal(helpers.code(source), source, 'a page has no parser, so an eval\'d body is left as written');
  assert.equal(helpers.code(7), 7, 'and a non-string eval argument is untouched, as eval would leave it');
});

test('patch defines the helpers without showing them to the page', () => {
  const { leaf, helpers } = harness();
  const report = helpers.patch();
  assert.deepEqual(report.patched, JS_HELPERS, 'all five, on a real window');
  assert.deepEqual(report.skipped, []);
  assert.equal(leaf.__vt$loc, helpers.loc, 'and they are the same functions the shim answers with');
  assert.deepEqual(Object.keys(leaf).filter(name => name.startsWith('__vt$')), [],
    'a page enumerating its own window must not find the rewrite in it');
  assert.deepEqual(helpers.patch(null), { patched: [], skipped: JS_HELPERS }, 'no target, five skips');
});

test('a rewritten script runs against the installed helpers', () => {
  // The end-to-end half of the ABI: not that the names match, but that the text the server
  // emits evaluates in a page that installed them. This is the test a renamed helper fails.
  const { leaf, root, helpers } = harness({ depth: 1 });
  helpers.patch();
  const source = rewriteJs('var t = top; var here = location.href; var same = (t === here) ? 1 : 2;', { sourceType: 'script' });
  assert.match(source, /__vt\$top\(top\)/, 'the rewriter did rewrite it: ' + source);
  const context = vm.createContext({ __vt$loc: leaf.__vt$loc, __vt$top: leaf.__vt$top, __vt$parent: leaf.__vt$parent,
    __vt$moduleUrl: leaf.__vt$moduleUrl, __vt$code: leaf.__vt$code,
    location: leaf.location, top: leaf.top, parent: leaf.parent });
  vm.runInContext(source + ' out = { t: t, here: here, same: same };', context);
  assert.equal(context.out.t, root, 'the rewritten `top` is the tab root, not Lite\'s shell');
  assert.equal(context.out.here, 'https://site.example/a/b', 'and the rewritten `location.href` is the site\'s address');
  assert.equal(context.out.same, 2, 'which is a different window from either, as the page expects');
});
