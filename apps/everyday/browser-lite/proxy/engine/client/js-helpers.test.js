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
 * The parent comes first. `sandboxed` makes that one a sandboxed frame, whose origin is `null`.
 */
function frame({ depth = 0, ancestors = true, sandboxed = false } = {}) {
  // A window is not a plain object: it has a prototype (`Window.prototype`), and the helpers are
  // defined on that too — `patch` shares them one level up so a frame the bundle never ran in
  // still resolves the names. A fixture whose windows were plain objects would define them on
  // `Object.prototype` instead, which hands them to every object in the test process.
  const realmProto = {}, shellProto = {};
  const shell = Object.create(shellProto);
  shell.location = { host: 'service.example.com', hostname: 'service.example.com' };
  const chain = [];
  for (let level = 0; level <= depth; level++) {
    const win = Object.create(realmProto);
    win.location = { host: REALM_HOST, hostname: REALM_HOST };
    chain.push(win);
  }
  chain.forEach((win, index) => {
    win.parent = index === 0 ? shell : chain[index - 1];
    win.top = shell;
  });
  const leaf = chain[chain.length - 1];
  const origins = [...Array.from({ length: depth }, () => 'https://' + REALM_HOST), SHELL_ORIGIN];
  if (sandboxed) origins[0] = 'null';
  if (ancestors) leaf.location.ancestorOrigins = origins;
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
  assert.deepEqual(JS_HELPERS, ['__vt$loc', '__vt$top', '__vt$parent', '__vt$get', '__vt$win', '__vt$ref', '__vt$moduleUrl', '__vt$code', '__vt$to']);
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

test('a sandboxed frame on the way up is counted', () => {
  const { leaf, root, helpers } = harness({ depth: 2, sandboxed: true });
  assert.equal(helpers.top(leaf.top), root);
});

test('the climb of Google\'s video ads ends, from a frame of another site', () => {
  // There every window above is met through its stand-in, the one of Lite's own window too.
  const { leaf, root, shell, helpers } = harness({ depth: 1 });
  const made = new Map(), behind = new Map();
  const standIn = real => {
    if (!made.has(real)) {
      const proxy = new Proxy(real, { get: (target, name) => name === 'top' || name === 'parent' ? standIn(target[name]) : target[name] });
      made.set(real, proxy); behind.set(proxy, real);
    }
    return made.get(real);
  };
  leaf.vibetopUnwrapWindow = window => behind.get(window) || window;
  helpers.handWindowsOut(standIn, () => false, null, standIn);
  let at = leaf, steps = 0;
  do { at = helpers.parent(at === leaf ? standIn(leaf.parent) : at.parent); steps++; } while (at !== helpers.top(at === leaf ? leaf.top : at.top) && steps < 9);
  assert.equal(steps, 1);
  assert.equal(at, standIn(root)); assert.equal(at, helpers.top(shell), 'the same window however it was reached');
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
  assert.equal(helpers.moduleUrl('./chunk.js', 'https://site.example/a/b?x=1'), 'PROXY(https://site.example/a/chunk.js)',
    'a query on the base does not leak into the resolved specifier');
  assert.equal(helpers.moduleUrl('web-mobile:entry'), 'web-mobile:entry',
    'a scheme the door does not serve is an import-map key: ChatGPT\'s entry module was refused with a 403');
});

test('without the pass, `code` hands the string back', () => {
  const { helpers } = harness();
  const source = 'window.location.href = "https://site.example/x"';
  assert.equal(helpers.code(source), source, 'an eval\'d body is left as written');
  assert.equal(helpers.code(7), 7, 'and a non-string eval argument is untouched, as eval would leave it');
});

test('patch defines the helpers without showing them to the page', () => {
  const { leaf, helpers } = harness();
  const report = helpers.patch();
  assert.deepEqual(report.patched, JS_HELPERS, 'all of them, on a real window');
  assert.deepEqual(report.skipped, []);
  assert.equal(leaf.__vt$loc, helpers.loc, 'and they are the same functions the shim answers with');
  assert.deepEqual(Object.keys(leaf).filter(name => name.startsWith('__vt$')), [],
    'a page enumerating its own window must not find the rewrite in it');
  assert.deepEqual(helpers.patch(null), { patched: [], skipped: JS_HELPERS, shared: [], frames: 0 },
    'no target, all skipped');
});

test('a frame the page creates is handed the names before it can run a script', () => {
  // The GeoGebra case, as a unit: the door served the bytes, the page ran them in a frame it
  // made itself, and `Can't find variable: __vt$loc` killed a 7.9 MB program. The page has to
  // read `contentWindow`/`contentDocument` to reach that frame's document at all, so that read
  // is where the names get handed over — synchronously, before the script is appended.
  const { leaf, helpers } = harness();
  const inner = {};
  const frameProto = () => ({
    get contentWindow() { return inner; },
    get contentDocument() { return { defaultView: inner }; },
  });
  leaf.HTMLIFrameElement = { prototype: frameProto() };
  leaf.HTMLFrameElement = { prototype: frameProto() };
  const report = helpers.patch();
  assert.equal(report.frames, 4, 'both getters on both frame interfaces');
  const iframe = Object.create(leaf.HTMLIFrameElement.prototype);
  assert.equal(iframe.contentWindow, inner, 'the patched getter still answers the frame\'s window');
  assert.equal(inner.__vt$loc, helpers.loc, 'and reading it adopted the frame');
  const frame2 = Object.create(leaf.HTMLFrameElement.prototype);
  assert.equal(frame2.contentDocument.defaultView, inner, 'the document getter answers the document as before');
  const foreign = { host: 'elsewhere.example' };
  assert.equal(inner.__vt$loc(foreign), foreign, 'a foreign frame gets its own location back, not a wrong one');
  assert.deepEqual(Object.keys(inner).filter(name => name.startsWith('__vt$')), [],
    'the frame enumerating its own window does not trip over them either');
});

test('adoption leaves a window that already has a name alone', () => {
  // A cross-origin frame runs its own bundle, and a realm frame's own install may land after
  // this one; neither may be overwritten by a second realm's answers.
  const { leaf, helpers } = harness();
  const inner = { __vt$loc: 'its own' };
  leaf.HTMLIFrameElement = {
    prototype: { get contentWindow() { return inner; }, get contentDocument() { return null; } },
  };
  helpers.patch();
  const iframe = Object.create(leaf.HTMLIFrameElement.prototype);
  assert.equal(iframe.contentWindow, inner, 'the read that adopts it');
  assert.equal(inner.__vt$loc, 'its own', 'an existing answer is kept');
  assert.equal(inner.__vt$code, helpers.code, 'and the missing ones are filled in');
});

test('a frame the page reaches is handed to whoever asked to see it, once', () => {
  // The mechanism behind the Sentry case, without a network in the way: a library that does not
  // trust the `fetch` it was handed reads a native one off a throwaway iframe's window, so the
  // `contentWindow` read is the last moment a sink can still be installed there. It has to fire
  // once per frame rather than once per read (a page reads it in a loop), and a hook that throws
  // — a cross-origin window throws on its first property read — must not cost the page the window
  // it asked for.
  const { leaf, helpers } = harness();
  const inner = {}, other = {};
  const seen = [];
  leaf.HTMLIFrameElement = {
    prototype: { get contentWindow() { return this.which; }, get contentDocument() { return null; } },
  };
  helpers.patch(leaf, win => {
    seen.push(win);
    if (win === other) throw new Error('a cross-origin window throws on the first read');
  });
  const iframe = Object.create(leaf.HTMLIFrameElement.prototype);
  iframe.which = inner;
  assert.equal(iframe.contentWindow, inner);
  assert.equal(iframe.contentWindow, inner, 'the second read answers the same window');
  assert.deepEqual(seen, [inner], 'and the hook saw it once, not once per read');
  iframe.which = other;
  assert.equal(iframe.contentWindow, other, 'a hook that throws still hands the page its window');
  assert.deepEqual(seen, [inner, other], 'and the throw did not stop the next frame being seen');
  assert.equal(harness().helpers.patch(null, () => {}).frames, 0, 'no target, no hook, no frames');
});

test('a document Lite never served still resolves the helper names', () => {
  // GeoGebra's `web3d.nocache.js` is the reason this exists: a script the door served, running in
  // a same-origin document the page made for itself, where no bundle had run — so the served
  // `__vt$loc(…)` was a ReferenceError and the file died at top level.
  const { leaf, helpers } = harness();
  const report = helpers.patch();
  assert.deepEqual(report.shared, JS_HELPERS, 'the names go on the window prototype as well as the window');
  const blank = Object.create(Object.getPrototypeOf(leaf));   // a frame the page created, same realm
  assert.equal(blank.__vt$loc, helpers.loc, 'so a script running there finds the helper instead of throwing');
  assert.deepEqual(Object.keys(blank).filter(name => name.startsWith('__vt$')), [],
    'and it is still nowhere a page enumerating a window would trip over');
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, '__vt$loc'), false,
    'the definitions went to the window prototype, not to every object in the process');
  const foreign = { host: 'somewhere-else.example' };
  assert.equal(blank.__vt$loc(foreign), foreign,
    'a foreign window\'s location is handed back untouched: the conservative answer, not a wrong one');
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

test('another window\'s location is answered by its realm, or by this one when it has none', () => {
  const went = [];
  const native = href => ({ get href() { return href; }, set href(value) { went.push(value); }, replace(value) { went.push('replace ' + value); } });
  const leaf = { location: { host: 'bl-u1-0123456789abcdef0123456789abcdef.lite.example' }, length: 2 };
  const make = extra => { const w = Object.assign(Object.create({}), { length: 0, parent: leaf }, extra); w.window = w.self = w;
    Object.setPrototypeOf(w.location, { kind: 'Location' }); return w; };
  const served = make({ location: native('https://realm.example/x'), __vtClient: { realm: { location: { href: 'https://site.example/child' } } } });
  const blank = make({ location: native('about:blank') });
  leaf[0] = served; leaf[1] = blank; leaf.window = leaf.self = leaf.top = leaf.parent = leaf;
  const realm = createRealm({ physical: PHYSICAL, destination: 'https://site.example/a/b', proxy: d => 'PROXY(' + d + ')' });
  const helpers = createJsHelpers({ realm, url: (d, how) => 'PROXY(' + d + ')' + (how ? how.resourceType : ''), globals: leaf, frameType: 'i' });
  assert.equal(helpers.loc(served.location).href, 'https://site.example/child');
  assert.equal(helpers.loc(blank.location).href, 'about:blank');
  helpers.loc(blank.location).replace('/next');
  helpers.loc(blank.location).href = 'other';
  helpers.win(blank).location = 'https://cdn.example/f';
  assert.deepEqual(went, ['replace PROXY(https://site.example/next)i', 'PROXY(https://site.example/a/other)i', 'PROXY(https://cdn.example/f)i'],
    'resolved against the page that wrote it, and typed as the frame it is');
  const mine = Object.create({ kind: 'router' });
  assert.equal(helpers.loc(mine), mine);
});

test('a frame that got a new document behind the same window object is handed over again', () => {
  const { helpers } = harness();
  const seen = [];
  let inside = {};
  // A browser's WindowProxy: one identity, whatever document is behind it.
  const proxy = new Proxy({}, { get: (_t, name) => inside[name], defineProperty: (_t, name, d) => Reflect.defineProperty(inside, name, { ...d, configurable: true }),
    getOwnPropertyDescriptor: (_t, name) => Object.getOwnPropertyDescriptor(inside, name) });
  class Frame { get contentWindow() { return proxy; } }
  helpers.patch({ HTMLIFrameElement: Frame }, win => seen.push(win));
  const frame = new Frame();
  frame.contentWindow; frame.contentWindow;
  assert.equal(seen.length, 1);
  inside = {};
  frame.contentWindow;
  assert.equal(seen.length, 2, 'BBC\'s ad script found a native fetch in the second document');
});

test('a window read out of `frames` is handed over like any other', () => {
  const { helpers } = harness();
  const seen = [];
  helpers.patch({}, win => seen.push(win));
  const win = Object.create({}); win.window = win;
  assert.equal(helpers.get(win), win);
  assert.deepEqual(seen, [win]);
  assert.equal(typeof win.__vt$loc, 'function');
  for (const other of [{ window: 1 }, [], Object.create(null), new Map()]) assert.equal(helpers.get(other), other);
  assert.equal(seen.length, 1);
});

test('import.meta.resolve looks the proxied name up and answers with the site address', () => {
  const { leaf, realm } = harness();
  const helpers = createJsHelpers({ realm, globals: leaf, url: d => 'https://' + REALM_HOST + '/s/' + d,
    parse: value => value.startsWith('https://' + REALM_HOST) ? { destUrl: value.slice(('https://' + REALM_HOST + '/s/').length) } : null });
  const asked = [];
  const resolve = helpers.moduleUrl(name => { asked.push(name); return name.replace('old.js', 'new.js'); }, 'https://site.example/a/b.js');
  assert.equal(resolve('./old.js'), 'https://site.example/a/new.js');
  assert.deepEqual(asked, ['https://' + REALM_HOST + '/s/https://site.example/a/old.js'], 'the map is keyed by proxy addresses');
  assert.equal(helpers.moduleUrl('react', 'https://site.example/'), 'react', 'a bare name stays the map\'s key');
});

test('a page that lists the properties of a window does not find the helpers, in its own or in a frame', () => {
  const { leaf, helpers } = harness();
  leaf.Reflect = { ownKeys: Reflect.ownKeys }; leaf.Object = { getOwnPropertyNames: Object.getOwnPropertyNames };
  helpers.patch(leaf);
  const win = Object.fromEntries(Array.from({ length: 600 }, (_, n) => ['p' + n, n]));
  for (const name of JS_HELPERS) win[name] = 1;
  win[Symbol.iterator] = 1;
  assert.equal(leaf.Reflect.ownKeys(win).length, 601);
  assert.equal(leaf.Object.getOwnPropertyNames(win).length, 600);
  assert.deepEqual(leaf.Reflect.ownKeys({ __vt$loc: 1, a: 1 }), ['__vt$loc', 'a'], 'no window');
});

test('an empty frame, which has no host of its own, finds the tab root, and the root is its own parent', () => {
  const { leaf, root, shell, helpers } = harness({ depth: 1 });
  leaf.location.host = leaf.location.hostname = '';
  assert.equal(helpers.top(leaf.top), root);
  assert.equal(helpers.parent(leaf.parent), root, 'its parent is the root');
  assert.equal(helpers.parent(root.parent), root, 'not the window of Browser Lite');
  shell.window = shell;
  assert.equal(helpers.get(root.parent), root, 'also under a name known only at run time');
});
