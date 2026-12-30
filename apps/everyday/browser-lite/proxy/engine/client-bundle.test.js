'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { CLIENT_BUNDLE } = require('./adapter.cjs');
const codec = require('./url-codec.cjs');

// The client bundle is a list of files concatenated into a page, with no module system
// and no build step to catch a mistake. So these tests are about the seams between the
// files: is every file listed, is every listed file there, does each publish the global
// the next one looks for, and does the whole thing work when it is run the way a browser
// runs it — which is the one path no `require` in a Node test exercises.
const CLIENT = path.join(__dirname, 'client');
const read = name => fs.readFileSync(path.join(CLIENT, name), 'utf8');

test('every file the bundle names is on disk', () => {
  for (const name of CLIENT_BUNDLE)
    assert.ok(fs.existsSync(path.join(CLIENT, name)), name + ' is in the bundle but not in engine/client/');
});

test('every file in engine/client/ is named by the bundle', () => {
  // The other direction, and the one that bites: a new shim that nobody added to the
  // list is tested on every host and shipped to no page. There is no exception list here
  // on purpose — a file may be excluded only by not being in `client/`.
  const onDisk = fs.readdirSync(CLIENT).filter(name => name.endsWith('.js') && !name.endsWith('.test.js')).sort();
  assert.deepEqual(onDisk, [...CLIENT_BUNDLE].sort(),
    'a file in `client/` that the bundle does not name is a shim no page ever loads');
});

test('each file publishes the global the next one looks for', () => {
  const published = new Map(CLIENT_BUNDLE.map(name => {
    const source = read(name);
    const match = source.match(/root\.(vibetop\w+)\s*=\s*factory\(\)/);
    assert.ok(match, `${name} is not a UMD factory in the shape the bundle is concatenated from: ${source.slice(0, 80)}`);
    return [name, match[1]];
  }));
  assert.deepEqual([...published.values()],
    ['vibetopRealm', 'vibetopDomUrls', 'vibetopFetchShim', 'vibetopCookie', 'vibetopJsHelpers',
      'vibetopHistory', 'vibetopEngineApi', 'vibetopClient'],
    'each file owns a namespace, and the bundle is the order they arrive in');

  // The installer's own dependency list, read off its source: every global it looks for
  // must be published by an *earlier* entry, or the page throws on load.
  const bootstrap = read('bootstrap.js');
  const wanted = bootstrap.match(/const SHIMS = \[([\s\S]*?)\];/);
  assert.ok(wanted, 'bootstrap.js should name the shims it needs, so a missing script tag is a named error');
  const needs = [...wanted[1].matchAll(/\['(vibetop\w+)',\s*'(\w+)'\]/g)].map(m => [m[1], m[2]]);
  assert.equal(needs.length, 6, 'realm, dom-urls, fetch-shim, cookie, js-helpers and history: ' + JSON.stringify(needs));
  const earlier = CLIENT_BUNDLE.slice(0, CLIENT_BUNDLE.length - 1).map(name => published.get(name));
  needs.forEach(([namespace, factoryName], index) => {
    const name = CLIENT_BUNDLE[index];
    assert.equal(published.get(name), namespace,
      `bootstrap.js looks for ${namespace} at position ${index}, but ${name} publishes ${published.get(name)}`);
    assert.ok(read(name).includes(factoryName), `${namespace} should publish ${factoryName}`);
  });
});

const PROXY = {
  sessionId: 'sess1', windowId: '1~2~3', proxyProtocol: 'https:',
  proxyHostname: 'bl-u1000-3f.vt-proxy.example', proxyPort: 443,
};
const proxied = destination => codec.proxyUrl(destination, PROXY);

// The browser's branch of the UMD: no `module`, so each file assigns onto the global
// object. Run in a fresh context, in order, with nothing from Node but the codec handed
// in — which is exactly what the spliced `<script>` tags do.
function asAPage() {
  // A page's globals are not just the language: `URL` is a web API, and the shims parse
  // with it. The VM has the builtins and none of the web, so the ones the bundle needs
  // are handed in — which is also the honest statement of what the client depends on.
  const sandbox = { URL, location: { href: proxied('https://site.example/a/b') } };
  // A page has a `window`, and one file in the bundle installs itself only when it sees one
  // (`engine-api.js`, which is the seam Lite's own page code asks of an engine). Handing the
  // sandbox its own `window` is what lets this test prove that self-install rather than prove
  // only that the file concatenates.
  sandbox.window = sandbox;
  // The web APIs the shims stand on, in the shapes the browser gives them: attributes as
  // a content map behind `Element.prototype` and one interface that reflects `href`, and
  // history as methods on `History.prototype` with the window's own `history` an instance
  // of it. A fixture that only ever had the anchor property could not see a shim that
  // forgot the attribute pair, nor one that patched `pushState` onto nothing.
  const attrs = {};
  sandbox.attrs = attrs;
  const Element = function () {};
  Element.prototype = {
    setAttribute(name, value) { attrs[String(name)] = String(value); },
    getAttribute(name) { const value = attrs[String(name)]; return value === undefined ? null : value; },
  };
  sandbox.Element = Element;
  const anchor = function () {};
  anchor.prototype = Object.create(Element.prototype);
  Object.defineProperty(anchor.prototype, 'href', {
    get() { return attrs.href === undefined ? null : attrs.href; },
    set(value) { attrs.href = String(value); },
    configurable: true, enumerable: true,
  });
  sandbox.HTMLAnchorElement = anchor;
  sandbox.anchor = Object.create(anchor.prototype);
  sandbox.historyCalls = [];
  const History = function () {};
  History.prototype = {
    pushState(state, title, address) { sandbox.historyCalls.push({ kind: 'pushState', state, title, address }); },
    replaceState(state, title, address) { sandbox.historyCalls.push({ kind: 'replaceState', state, title, address }); },
  };
  sandbox.History = History;
  sandbox.history = Object.create(History.prototype);
  sandbox.popstate = [];
  sandbox.addEventListener = (type, handler) => { if (type === 'popstate') sandbox.popstate.push(handler); };
  // One source, joined in bundle order — because that is what the gateway serves and
  // what the page runs. Running the files one at a time would let a top-level leak
  // between them pass here and fail in a browser.
  vm.runInNewContext(CLIENT_BUNDLE.map(read).join('\n'), sandbox, { filename: 'client.js' });
  return sandbox;
}

test('the bundle loads in a page, and installs itself', () => {
  const page = asAPage();
  for (const [namespace, factoryName] of [['vibetopRealm','createRealm'],['vibetopDomUrls','createDomUrls'],
    ['vibetopFetchShim','createFetchShim'],['vibetopCookie','createCookieShim'],
    ['vibetopJsHelpers','createJsHelpers'],['vibetopHistory','createHistoryShim'],
    ['vibetopEngineApi','createEngineApi'],['vibetopClient','createClientBundle']])
    assert.equal(typeof (page[namespace] || {})[factoryName], 'function', namespace + '.' + factoryName + ' did not reach the global object');
  // The seam is not a namespace a caller has to ask: a page that loads the bundle has
  // `__vtEngine` on it before its first script runs, which is the whole claim a bridge
  // written against either engine rests on.
  assert.ok(page.__vtEngine, 'the engine seam installed itself, unprompted, on a page');
  for (const part of ['nativeMethods', 'utils', 'processors'])
    assert.ok(page.__vtEngine[part], 'and carries the surface the bridge reads: no ' + part);
  const calls = [];
  page.fetch = (input, init) => { calls.push(input); return Promise.resolve('answered'); };
  page.XMLHttpRequest = function () {};
  page.XMLHttpRequest.prototype = { withCredentials: false, open() {}, send() {} };

  const bundle = page.vibetopClient.createClientBundle({ globals: page, codec });
  assert.equal(bundle.destination, 'https://site.example/a/b', 'the document read out of its own address');
  page.attrs.href = proxied('https://site.example/next');
  assert.equal(page.anchor.href, 'https://site.example/next', 'a rewritten link reads as the site\'s address, in a page');
  page.fetch('/api/x');
  assert.equal(codec.parseProxyUrl(calls[0]).destUrl, 'https://site.example/api/x', 'and a fetch asks for the site, not the realm');
  // This sandbox has no `document`, which is what a worker looks like: the cookie shim is
  // skipped by name rather than the bundle throwing at a window that is simply not a page.
  assert.equal(bundle.cookies, null, 'no document, no cookie shim');
  assert.ok(bundle.skipped.includes('document.cookie'), 'and the report says so: ' + JSON.stringify(bundle.skipped));
});

test('a framework that writes the attribute gets the same answer as one that writes the property, in a page', () => {
  // The bundle-level claim, not the unit's: `setAttribute`/`getAttribute` arrive in a
  // page and install over `Element.prototype`, so the pair a framework uses agrees with
  // the pair `dom-urls.js` already patched — in a page, not just in Node.
  const page = asAPage();
  const bundle = page.vibetopClient.createClientBundle({ globals: page, codec });
  assert.ok(bundle.installed.includes('Element.setAttribute') && bundle.installed.includes('Element.getAttribute'),
    'the bundle installs the attribute pair: ' + JSON.stringify(bundle.installed));
  page.anchor.setAttribute('href', '/next');
  assert.equal(codec.parseProxyUrl(page.attrs.href).destUrl, 'https://site.example/next',
    'the attribute holds a proxy URL the door can serve: ' + page.attrs.href);
  assert.equal(page.anchor.getAttribute('href'), 'https://site.example/next',
    'the read answers the site address the proxy carries');
  assert.equal(page.anchor.href, page.anchor.getAttribute('href'),
    'the attribute pair agrees with the property pair: ' + page.anchor.href + ' vs ' + page.anchor.getAttribute('href'));
  page.attrs.href = proxied('https://site.example/next');   // what the server's rewrite leaves
  assert.equal(page.anchor.getAttribute('href'), 'https://site.example/next',
    'and a rewritten attribute reads back as the site\'s address through the attribute door too');
});

test('a router\'s pushState leaves the browser a reloadable proxy URL and the page the site address', () => {
  const page = asAPage();
  const bundle = page.vibetopClient.createClientBundle({ globals: page, codec });
  assert.ok(bundle.installed.includes('History.pushState'), 'the bundle installs it: ' + JSON.stringify(bundle.installed));
  assert.equal(bundle.installed.includes('popstate'), true, 'and listens for the browser moving on its own');
  const start = page.location.href;
  page.history.pushState({ scroll: 0 }, '', '/next');
  assert.equal(page.historyCalls.length, 1, 'the native History method answered the call');
  assert.equal(codec.parseProxyUrl(page.historyCalls[0].address).destUrl, 'https://site.example/next',
    'the browser was told a proxy URL of the site address: ' + page.historyCalls[0].address);
  assert.deepEqual(page.historyCalls[0].state, { scroll: 0 }, 'the state rides to the native call untouched');
  assert.equal(bundle.realm.location.href, 'https://site.example/next',
    'and location.href reads back the site address afterwards: ' + bundle.realm.location.href);
  // Back: the browser moves the physical address itself and fires popstate. The realm
  // has no journal, so re-reading its own address is how it keeps up.
  page.location.href = start;
  page.popstate.forEach(fn => fn());
  assert.equal(bundle.realm.location.href, 'https://site.example/a/b',
    'the realm re-read the address the browser moved to: ' + bundle.realm.location.href);
});

test('a window with a document gets `document.cookie`, decoded out of the mirror', () => {
  // The wiring, not the shim: `cookie.test.js` proves the shim reads and writes the mirror,
  // and this proves the bundle actually installs it and that a page therefore never sees a
  // `__Host-…` name. The name below is the wire format the door already sends — nine
  // `|`-fields after `__Host-`, the same shape `cookie-wire.test.cjs` pins for the old engine.
  const page = asAPage();
  const jar = new Map();
  // A jar that behaves like a browser's about one thing: a write whose attributes say
  // "expired" is a *delete*, not a set. A jar that only ever sets would let a shim pass by
  // never actually removing anything — which is exactly the mistake this fixture made first.
  const put = line => {
    const [pair, ...attrs] = String(line).split(';');
    const at = pair.indexOf('=');
    const name = (at < 0 ? pair : pair.slice(0, at)).trim();
    if (!name) return;
    const expired = attrs.some(attr => {
      const text = attr.trim().toLowerCase();
      if (text.startsWith('max-age=')) { const n = Number(text.slice(8)); return Number.isFinite(n) && n <= 0; }
      if (text.startsWith('expires=')) { const d = Date.parse(text.slice(8)); return !Number.isNaN(d) && d <= Date.now(); }
      return false;
    });
    if (expired) jar.delete(name); else jar.set(name, at < 0 ? '' : pair.slice(at + 1));
  };
  const proto = {};
  Object.defineProperty(proto, 'cookie', {
    get() { return [...jar].map(([name, value]) => name + '=' + value).join('; '); },
    set(line) { put(line); },
    configurable: true, enumerable: true,
  });
  page.document = Object.create(proto);
  const bundle = page.vibetopClient.createClientBundle({ globals: page, codec });
  assert.ok(bundle.installed.includes('document.cookie'), 'the bundle installs it: ' + JSON.stringify(bundle.installed));

  const FLAGS = encodeURIComponent(JSON.stringify({ secure: false, sameSite: '', hostOnly: false }));
  jar.set(['__Host-s', 'sess1', 'sid', 'site.example', '%2F', '', '1600000000', '', FLAGS].join('|'), 'abc123');
  jar.set('vt-session-cookie', 'keepme');
  assert.equal(page.document.cookie, 'sid=abc123',
    'a server copy reads as the site\'s own name, and Lite\'s own cookie stays invisible');

  page.document.cookie = 'theme=dark; Path=/';
  assert.equal(page.document.cookie, 'sid=abc123; theme=dark', 'and a write is readable in the same document');
  // The names in the jar are the interesting part. Lite's own cookie may live on a realm
  // host — that is exactly why a site's cookie has to be encoded rather than written bare —
  // but the *site's* names must never appear bare, or two sites sharing a realm host would
  // read each other's `sid`. The server copy is also gone, re-spelled as a window copy: an
  // unconsumed `s` copy is what resurrects a value the page has since overwritten.
  const bare = [...jar.keys()].filter(name => !name.startsWith('__Host-'));
  assert.deepEqual(bare, ['vt-session-cookie'], 'only Lite\'s own cookie is bare: ' + bare.join(', '));
  assert.ok(!jar.has('sid') && !jar.has('theme'), 'a site name never reaches the physical jar bare');
  assert.ok(![...jar.keys()].some(name => name.startsWith('__Host-s|')),
    'the server copy was consumed: ' + [...jar.keys()].join(', '));
});

test('the bundle is spliced as one script, not as a module graph', () => {
  // The gateway concatenates `CLIENT_BUNDLE` and serves the result, so a page gets one
  // `<script src>` — and the order above is the order the files were joined in.
  const { clientBundle } = require('./adapter.cjs');
  assert.deepEqual(clientBundle({ prefix: '/__vt/engine' }), ['/__vt/engine/client.js']);
  assert.deepEqual(clientBundle(), clientBundle({}), 'and the default prefix is the one the gateway answers');
});
