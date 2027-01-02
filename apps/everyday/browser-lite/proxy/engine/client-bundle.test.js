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
  // Entries are spelled relative to `engine/client/`, and the codec is the one that
  // names a directory (`../url-codec.cjs`, shared with the door — `adapter.cjs` says
  // why), so this resolves rather than joining strings.
  for (const name of CLIENT_BUNDLE)
    assert.ok(fs.existsSync(path.join(CLIENT, name)), name + ' is in the bundle but not on disk');
});

test('every file in engine/client/ is named by the bundle', () => {
  // The other direction, and the one that bites: a new shim that nobody added to the
  // list is tested on every host and shipped to no page. There is no exception list here
  // on purpose — a file may be excluded only by not being in `client/`. The comparison is
  // against the entries that *resolve* inside `client/`, because the codec is in the
  // bundle and lives one directory up: shared with the door, not a file the directory
  // owes anyone.
  const onDisk = fs.readdirSync(CLIENT).filter(name => name.endsWith('.js') && !name.endsWith('.test.js')).sort();
  const named = CLIENT_BUNDLE
    .map(name => path.resolve(CLIENT, name))
    .filter(where => path.dirname(where) === path.resolve(CLIENT))
    .map(where => path.basename(where))
    .sort();
  assert.deepEqual(onDisk, named,
    'a file in `client/` that the bundle does not name is a shim no page ever loads');
});

test('each file publishes the global the next one looks for', () => {
  const published = new Map(CLIENT_BUNDLE.map(name => {
    const source = read(name);
    // `factory()` for a file with no dependencies and `factory(a, b, c)` for one whose helpers
    // arrive as arguments — which is the only way a file shared by the door and the page can
    // have them in both runtimes with no module system (`rewrite-html.cjs`).
    const match = source.match(/root\.(vibetop\w+)\s*=\s*factory\(/);
    assert.ok(match, `${name} is not a UMD factory in the shape the bundle is concatenated from: ${source.slice(0, 80)}`);
    return [name, match[1]];
  }));
  assert.deepEqual([...published.values()],
    ['vibetopFrameRuntime', 'vibetopUrlCodec', 'vibetopRealmHost', 'vibetopRealm', 'vibetopDomUrls', 'vibetopFetchShim', 'vibetopCookie',
      'vibetopReferrer', 'vibetopDocumentUri',
      'vibetopJsHelpers', 'vibetopRealmMap', 'vibetopHistory', 'vibetopWorker',
      'vibetopSrcset', 'vibetopRewriteCss', 'vibetopRewriteHtml', 'vibetopHtmlSink', 'vibetopCssSink', 'vibetopCodeSink',
      'vibetopMessageShim', 'vibetopPerformance', 'vibetopSocketShim', 'vibetopSri', 'vibetopFunctionSource', 'vibetopEngineApi', 'vibetopClient'],
    'each file owns a namespace, and the bundle is the order they arrive in');
  // Four of these are not shims the installer patches over the window: `vibetopRealmHost` and
  // `vibetopRealmMap` are the digest and the address book built on it, read *optionally* by
  // `bootstrap.js` (a page with no config keeps its old single-host answer), and
  // `vibetopSrcset` is the scanner's own dependency, which nothing but `vibetopRewriteHtml`
  // looks at, and `vibetopRewriteCss` is looked at by two: the HTML pass for a `<style>` inside
  // markup, and the CSS sink for a string the page hands the browser directly. They are in the
  // list above because the order still binds —
  // the map is built from the host function and the scanner from its passes, so what they need
  // has to have arrived — and not because the installer requires them.

  // The installer's own dependency list, read off its source: every global it looks for
  // must be published by an *earlier* entry, or the page throws on load. Expressed as
  // order, not position: the bundle leads with the codec, so a shim no longer sits at
  // the index of the need that names it, and asserting positions would just pin the
  // codec's slot rather than the contract.
  const bootstrap = read('bootstrap.js');
  const wanted = bootstrap.match(/const SHIMS = \[([\s\S]*?)\];/);
  assert.ok(wanted, 'bootstrap.js should name the shims it needs, so a missing script tag is a named error');
  const needs = [...wanted[1].matchAll(/\['(vibetop\w+)',\s*'(\w+)'\]/g)].map(m => [m[1], m[2]]);
  assert.equal(needs.length, 20,
    'realm, dom-urls, fetch-shim, cookie, the referrer, the document addresses, js-helpers, history, workers, '
      + 'the HTML and CSS passes, the two sinks, the message shim, the performance shim, the socket shim and SRI: ' + JSON.stringify(needs));
  const installerIndex = CLIENT_BUNDLE.indexOf('bootstrap.js');
  needs.forEach(([namespace, factoryName]) => {
    const index = CLIENT_BUNDLE.findIndex(name => published.get(name) === namespace);
    assert.ok(index > -1 && index < installerIndex,
      `bootstrap.js looks for ${namespace}, but ` +
      (index < 0 ? 'no entry in the bundle publishes it'
        : `${CLIENT_BUNDLE[index]} publishes it at ${index}, not before the installer`));
    assert.ok(read(CLIENT_BUNDLE[index]).includes(factoryName), `${namespace} should publish ${factoryName}`);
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
function asAPage({ href = proxied('https://site.example/a/b'), worker = false, config = null, referrer = '' } = {}) {
  // A page's globals are not just the language: `URL` is a web API, and the shims parse
  // with it. The VM has the builtins and none of the web, so the ones the bundle needs
  // are handed in — which is also the honest statement of what the client depends on.
  const sandbox = { URL, location: { href } };
  // The door's per-realm config, on the window *before* the bundle runs — the order
  // `gateway.cjs`'s `nativeInject` implements (config first, then the bundle) because the
  // installer reads it while it installs. A fixture that set it afterwards could only prove
  // the no-config case, which is a separate page below.
  if (config) sandbox.__vtClientConfig = config;
  // A page has a `window`, and the files that install themselves do so only when they
  // see one (`engine-api.js`, which is the seam Lite's own page code asks of an engine,
  // and `bootstrap.js`, the installer). Handing the sandbox its own `window` is what
  // lets this test prove those self-installs rather than prove only that the files
  // concatenate.
  sandbox.window = sandbox;
  // …and the other two names the same object has in a browser, which is what lets a test read an
  // address through the alias a library actually reached for (`self.origin`).
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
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
    // Markup, as the browser keeps it: a string in, the same string back out. What the sink
    // below has to get right is *which* string — the one the parser should request, and the
    // one the page should read.
    get innerHTML() { return attrs.innerHTML === undefined ? '' : attrs.innerHTML; },
    set innerHTML(value) { attrs.innerHTML = String(value); },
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
  // …and an image, because one element carries both URL shapes: `src` is a single address and
  // `srcset` is a candidate list. The list is translated by a module the bundle has to have
  // loaded *before* the installer ran, so this fixture is the only place that can prove the
  // order rather than assert it.
  const image = function () {};
  image.prototype = Object.create(Element.prototype);
  for (const name of ['src', 'srcset'])
    Object.defineProperty(image.prototype, name, {
      // A browser answers `null` for a URL attribute nobody wrote and the empty string for a
      // list nobody wrote; the shim has to keep that difference.
      get() { const value = attrs[name]; return value === undefined ? (name === 'srcset' ? '' : null) : value; },
      set(value) { attrs[name] = String(value); },
      configurable: true, enumerable: true,
    });
  sandbox.HTMLImageElement = image;
  sandbox.image = Object.create(image.prototype);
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
  // The APIs the installer patches, in the fixture *before* the bundle runs, because a
  // page has them the moment it loads and the claim under test is that the bundle
  // installs itself as it runs — a fixture that added `fetch` afterwards could only
  // ever prove a manual install. `nativeFetch` is the original the patched one is
  // compared against afterwards. A worker-shaped window has none of them: no
  // `document`, no `fetch`, and the bundle's answer is to skip by name, not to throw.
  if (!worker) {
    sandbox.calls = [];
    sandbox.fetch = (input, init) => { sandbox.calls.push(input); return Promise.resolve('answered'); };
    sandbox.nativeFetch = sandbox.fetch;
    sandbox.XMLHttpRequest = function () {};
    sandbox.XMLHttpRequest.prototype = { withCredentials: false, open() {}, send() {} };
    // A cookie jar that behaves like a browser's about one thing: a write whose
    // attributes say "expired" is a *delete*, not a set. A jar that only ever sets
    // would let a shim pass by never actually removing anything — which is exactly the
    // mistake this fixture made first.
    const jar = new Map();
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
    sandbox.jar = jar;
    // `cookie` on the *prototype*, as a browser has it: the shim reads the native pair
    // off the chain before shadowing it, and refuses to invent an accessor over thin air.
    const Document = function () {};
    Object.defineProperty(Document.prototype, 'cookie', {
      get() { return [...jar].map(([name, value]) => name + '=' + value).join('; '); },
      set(line) { put(line); },
      configurable: true, enumerable: true,
    });
    // `referrer` the same way, and getter-only as a browser has it: the shim stands on the
    // browser's answer rather than inventing one, and `nativeReferrer` is what the browser says.
    Object.defineProperty(Document.prototype, 'referrer', {
      get() { return this.nativeReferrer || ''; },
      configurable: true, enumerable: true,
    });
    // The document's own three addresses, in the shape a browser keeps them and answering what a
    // browser sitting on a realm address answers: the proxy URL. `__raw` per document is what lets
    // one fixture be both *this* document (which the sink answers from the realm) and a frame's
    // (which it can only translate).
    const rawAddress = function () { return this.__raw === undefined ? href : this.__raw; };
    for (const name of ['URL', 'documentURI'])
      Object.defineProperty(Document.prototype, name, { get: rawAddress, configurable: true, enumerable: true });
    // `document.domain` in the shape WebKit has it (measured 2026-12-30): an accessor answering the host
    // the document is *really* on and accepting only a narrowing of it. The fixture carries it because a
    // bundle suite that leaves it off reports `Document.domain` as skipped and never runs the sink's patch
    // of it through a real install — the rule itself is pinned in `document-uri.test.js`.
    const rawDomain = function () {
      return this.__domain === undefined ? new URL(rawAddress.call(this)).hostname : this.__domain;
    };
    Object.defineProperty(Document.prototype, 'domain', {
      get: rawDomain,
      set(value) {
        const host = rawDomain.call(this), claimed = String(value).replace(/^\.+/, '');
        if (claimed && (host === claimed || host.endsWith('.' + claimed))) { this.__domain = claimed; return; }
        throw new Error('Attempted to use a non-registrable domain.');
      },
      configurable: true, enumerable: true,
    });
    // The interface as well as the instance: a page has both, and `document-uri.js` patches the
    // prototype it reads off the window. (Exposing it also lets `html-sink.js` find
    // `Document.prototype.write`, which the fixture does not implement — a skip either way.)
    sandbox.Document = Document;
    sandbox.document = Object.create(Document.prototype);
    sandbox.document.nativeReferrer = referrer;
    // The CSS surfaces (`css-sink.js`), in the shapes a browser has them: a constructor, a sheet,
    // a declaration and a node. The worker-shaped window has none of them, which is a line in the
    // report rather than a throw — the same answer a real worker gets.
    sandbox.cssCalls = [];
    sandbox.cssBox = {};
    sandbox.FontFace = function FontFace(family, source) { this.family = family; this.source = source; };
    const Sheet = function () {};
    Sheet.prototype = {
      insertRule(rule, index) { sandbox.cssCalls.push({ via: 'insertRule', rule, index }); return 0; },
      replaceSync(text) { sandbox.cssCalls.push({ via: 'replaceSync', text }); },
    };
    sandbox.CSSStyleSheet = Sheet;
    const Declaration = function () {};
    Declaration.prototype = {
      get background() { return sandbox.cssBox.background === undefined ? '' : sandbox.cssBox.background; },
      set background(value) { sandbox.cssBox.background = String(value); },
      getPropertyValue(name) { return sandbox.cssBox[name] === undefined ? '' : sandbox.cssBox[name]; },
      setProperty(name, value) { sandbox.cssBox[name] = String(value); },
    };
    sandbox.CSSStyleDeclaration = Declaration;
    const Node = function () {};
    Node.prototype = {
      get textContent() { return sandbox.cssBox.textContent === undefined ? '' : sandbox.cssBox.textContent; },
      set textContent(value) { sandbox.cssBox.textContent = String(value); },
    };
    // `baseURI` is a node read, not a document one, and `Document.prototype` sits *under* it — the
    // shape `document-uri.js` depends on to reach `document.baseURI` by patching `Node`, and the
    // reason a fixture with the accessor only on `Document` would prove nothing about a `<div>`.
    Object.defineProperty(Node.prototype, 'baseURI', { get: rawAddress, configurable: true, enumerable: true });
    Object.setPrototypeOf(Document.prototype, Node.prototype);
    sandbox.Node = Node;
    // A frame the page made for itself: another realm (its own `fetch`, its own prototypes) with no
    // Lite runtime in it, because the door never served this document. Sentry's transport is the
    // measured tenant — it reads a native `fetch` off a throwaway `about:blank` iframe precisely to
    // escape monkey-patching, which on Excalidraw meant its envelopes left the door.
    const frame = { calls: [], fetch: null };
    frame.nativeFetch = frame.fetch = (input, init) => { frame.calls.push(input); return Promise.resolve('answered'); };
    frame.XMLHttpRequest = function FrameXhr() {};
    frame.XMLHttpRequest.prototype = { withCredentials: false, open() {}, send() {} };
    frame.Navigator = function FrameNavigator() {};
    frame.Navigator.prototype = { sendBeacon() { return true; } };
    sandbox.innerFrame = frame;
    const IFrame = function () {};
    IFrame.prototype = {};
    Object.defineProperty(IFrame.prototype, 'contentWindow', { get() { return frame; }, configurable: true, enumerable: true });
    Object.defineProperty(IFrame.prototype, 'contentDocument', { get() { return null; }, configurable: true, enumerable: true });
    sandbox.HTMLIFrameElement = IFrame;
    // `origin`, where this browser keeps it: an **own accessor on the window**, answering the physical
    // origin (the realm host, for a realm document). That is WebKit's shape, measured 2026-12-30 in
    // iPhone mode, and the reason the sink looks at the target as well as at the prototype — Chrome
    // answers the same read off `Window.prototype`, which is the other fixture's shape
    // (`client/document-uri.test.js`).
    const Window = function () {};
    sandbox.Window = Window;
    Object.defineProperty(sandbox, 'origin', {
      get() { return new URL(href).origin; },
      configurable: true, enumerable: true,
    });
  }
  // One source, joined in bundle order — because that is what the gateway serves and
  // what the page runs. Running the files one at a time would let a top-level leak
  // between them pass here and fail in a browser.
  vm.runInNewContext(CLIENT_BUNDLE.map(read).join('\n'), sandbox, { filename: 'client.js' });
  // Read an expression the way the page does, from inside the context. A property read from Node lands
  // on the sandbox object, which is not the object a page's `window` is: the vm's global proxy and the
  // sandbox are two identities for one object, and a sink that asks "is `this` the window I was
  // installed over?" can tell them apart. Everything else here reads through the sandbox, because
  // those sinks compare against a document or an attribute — one object on both sides of that mirror.
  sandbox.vtRead = expression => vm.runInContext('(' + expression + ')', sandbox);
  return sandbox;
}

test('the bundle loads in a page, and installs itself', () => {
  const page = asAPage();
  for (const [namespace, factoryName] of [['vibetopUrlCodec','proxyUrl'],['vibetopRealm','createRealm'],
    ['vibetopDomUrls','createDomUrls'],['vibetopFetchShim','createFetchShim'],['vibetopCookie','createCookieShim'],
    ['vibetopReferrer','createReferrerShim'],
    ['vibetopJsHelpers','createJsHelpers'],['vibetopHistory','createHistoryShim'],
    ['vibetopWorker','createWorkerShim'],
    ['vibetopEngineApi','createEngineApi'],['vibetopClient','createClientBundle']])
    assert.equal(typeof (page[namespace] || {})[factoryName], 'function', namespace + '.' + factoryName + ' did not reach the global object');
  // The seam is not a namespace a caller has to ask: a page that loads the bundle has
  // `__vtEngine` on it before its first script runs, which is the whole claim a bridge
  // written against either engine rests on.
  assert.ok(page.__vtEngine, 'the engine seam installed itself, unprompted, on a page');
  for (const part of ['nativeMethods', 'utils', 'processors'])
    assert.ok(page.__vtEngine[part], 'and carries the surface the bridge reads: no ' + part);
  // The installer is the same claim, and the one the real fixture page could not make:
  // its bundle loaded, `__vtEngine` existed, and `fetch` was still `[native code]`,
  // because nothing ever called `createClientBundle`. Nothing calls it here either.
  const report = page.__vtClient;
  assert.ok(report && !report.error, 'the installer ran on a page that never called it: ' + JSON.stringify(report && report.error));
  assert.equal(report.destination, 'https://site.example/a/b', 'the document read out of its own address');
  assert.notEqual(page.fetch, page.nativeFetch, 'window.fetch is no longer the native function');
  for (const name of ['fetch', 'XMLHttpRequest.open', 'document.cookie', 'document.referrer',
    'Element.setAttribute', 'History.pushState'])
    assert.ok(report.installed.includes(name), name + ' should be installed: ' + JSON.stringify(report.installed));
  page.attrs.href = proxied('https://site.example/next');
  assert.equal(page.anchor.href, 'https://site.example/next', 'a rewritten link reads as the site\'s address, in a page');
  page.fetch('/api/x');
  assert.equal(codec.parseProxyUrl(page.calls[0]).destUrl, 'https://site.example/api/x', 'and a fetch asks for the site, not the realm');
  // A worker-shaped window — no `document`, no `fetch` — is not a failure of the
  // bundle: the same self-install runs there and reports what it skipped by name.
  const worker = asAPage({ worker: true });
  assert.equal(worker.__vtClient.cookies, null, 'no document, no cookie shim');
  assert.equal(worker.__vtClient.referrer, null, 'and no referrer shim, for the same reason');
  // The document addresses skip too, for the same reason and with the same answer: a worker has
  // neither `Document` nor `Node`, and "this context has no document" is a line in a report.
  for (const name of ['document.cookie', 'document.referrer', 'Document.URL', 'Document.documentURI',
    'Node.baseURI', 'Window.origin', 'Document.domain'])
    assert.ok(worker.__vtClient.skipped.includes(name), name + ' should be reported as skipped: '
      + JSON.stringify(worker.__vtClient.skipped));
});

test('the installed bundle answers the URL questions Lite\'s own page code asks', () => {
  // `proxy/client-bridge.js` is spliced after this bundle and asks four questions of
  // `__vtEngine.utils.url`, plus one that runs on the window. A bundle that patched the
  // window and never told the seam about the codec left the bridge reading named errors —
  // which is a page whose media artwork, `poster` and link targets quietly stopped being
  // rewritten, with no page error to show for it.
  const page = asAPage();
  const url = page.__vtEngine.utils.url;
  assert.equal(url.resolveUrlAsDest('/cdn/a.png'), 'https://site.example/cdn/a.png',
    'a relative reference means this document\'s site, not its realm host');
  assert.equal(url.resolveUrlAsDest('//cdn.example/b.png'), 'https://cdn.example/b.png');
  assert.equal(url.resolveUrlAsDest('https://cdn.example/b.png'), 'https://cdn.example/b.png');
  const built = url.getProxyUrl('https://cdn.example/b.png');
  assert.equal(codec.parseProxyUrl(built).destUrl, 'https://cdn.example/b.png');
  assert.equal(new URL(built).hostname, PROXY.proxyHostname, 'built on this document\'s own realm');
  assert.equal(codec.parseProxyUrl(url.getProxyUrl('/relative')).destUrl, 'https://site.example/relative',
    'and a relative value is resolved before it is built, as the old engine\'s builder resolves it');
  assert.equal(url.parseResourceType('s').isScript, true);
  // The bridge registers its start listener through the window global, after the runtime has
  // installed — the order the seam has to serve. Nothing runs it here but the seam itself.
  let ran = 0;
  page.rammerheadStartListeners.push(() => { ran++; });
  assert.equal(ran, 1, 'the bridge would run, on a page that only loaded the bundle');
  page.overrideGetProxyUrl(original => address => 'wrapped:' + original(address));
  assert.match(url.getProxyUrl('https://cdn.example/c.png'), /^wrapped:/,
    'and a wrapper registered the bridge\'s way wraps the read the bridge uses');
});

test('a window that is not on a proxy URL reports the refusal instead of losing its scripts', () => {
  // The address is the whole decision (see `bootstrap.js`), and Lite's own shell loads
  // scripts too — so a non-realm window must get a report, not an exception: a
  // self-install that propagated its throw would take the rest of that page's scripts
  // down with it, which is the opposite of what a shim is for.
  const page = asAPage({ href: 'https://service.example/browser-lite.html' });
  assert.ok(page.__vtClient.error, 'the installer refused: ' + JSON.stringify(page.__vtClient));
  assert.match(page.__vtClient.error, /needs a proxied document address/);
  assert.equal(page.fetch, page.nativeFetch, 'and nothing was patched over the page\'s own fetch');
});

test('a framework that writes the attribute gets the same answer as one that writes the property, in a page', () => {
  // The bundle-level claim, not the unit's: `setAttribute`/`getAttribute` arrive in a
  // page and install over `Element.prototype`, so the pair a framework uses agrees with
  // the pair `dom-urls.js` already patched — in a page, not just in Node. And what this
  // reads is the report the page itself got, because the bundle installed itself; a
  // second manual install here would double-patch the pair and test the fixture.
  const page = asAPage();
  const bundle = page.__vtClient;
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

test('a candidate list the page assigns is translated in the page, not only in the served bytes', () => {
  // The wiring a unit test cannot make: `dom-urls.js` splits a list with a module the bundle has
  // to have loaded *before* the installer ran, and hands it over itself. Without it a page that
  // renders in JavaScript leaves every thumbnail a raw site address — Figma's Community grid,
  // 403 by the dozen, measured 2026-12-30 on the engine this one is replacing.
  const page = asAPage();
  assert.ok(page.__vtClient.installed.includes('HTMLImageElement.srcset'),
    'the list property is installed, which it is only if the splitter was already loaded: '
      + JSON.stringify(page.__vtClient.skipped));
  page.image.srcset = 'thumb.png 1x, https://cdn.example/b.png 2x';
  // Spread, because the list was split inside the VM and a cross-context `Array` is not the
  // prototype `deepEqual` compares against.
  assert.deepEqual([...page.vibetopSrcset.splitCandidates(page.attrs.srcset)
      .map(([candidate, descriptor]) => [codec.parseProxyUrl(candidate).destUrl, descriptor])],
    [['https://site.example/a/thumb.png', '1x'], ['https://cdn.example/b.png', '2x']],
    'every candidate proxied, every descriptor kept: ' + page.attrs.srcset);
  assert.equal(page.image.srcset, 'https://site.example/a/thumb.png 1x, https://cdn.example/b.png 2x',
    'and the page reads back the list it wrote, in site currency');
  page.image.setAttribute('srcset', 'thumb.png 1x');
  assert.equal(page.image.getAttribute('srcset'), 'https://site.example/a/thumb.png 1x',
    'the attribute pair answers the same way as the property: ' + page.attrs.srcset);
});

test('markup the page assigns at runtime is rewritten by the door\'s own pass, in a page', () => {
  // The bundle-level claim behind task #42: the scanner that rewrites the served bytes is
  // *in* the page, so `el.innerHTML = markdown(text)` cannot hand the parser a URL the door
  // never saw. Measured on GitHub's repo root before this existed: one 24 KB `innerHTML`
  // assignment, four images fetched from the open internet, and 0 on the engine being
  // replaced. What is under test is the concatenation — that the page build has the scanner,
  // that the sink found it, and that the pair agrees with the attribute pair above.
  const page = asAPage();
  const bundle = page.__vtClient;
  assert.ok(page.vibetopRewriteHtml && typeof page.vibetopRewriteHtml.rewriteHtml === 'function',
    'the door\'s HTML pass ships in the client bundle');
  assert.equal(page.vibetopRewriteJs, undefined,
    'and the JS pass does not: a page fetches its parser when it has a string to run');
  assert.ok(bundle.installed.includes('Element.innerHTML'),
    'the bundle installs the markup sink: ' + JSON.stringify(bundle.installed));
  const host = Object.create(page.Element.prototype);
  host.innerHTML = '<p><img src="https://cdn.example/a.png"><a href="#x">x</a></p>';
  assert.equal(codec.parseProxyUrl(page.attrs.innerHTML.match(/ src="([^"]+)"/)[1]).destUrl,
    'https://cdn.example/a.png', 'the parser is handed a proxy URL: ' + page.attrs.innerHTML);
  assert.equal(host.innerHTML, '<p><img src="https://cdn.example/a.png"><a href="#x">x</a></p>',
    'and the page reads back the site\'s markup, not the realm\'s');
});

test('CSS the page hands the browser is rewritten by the door\'s own pass, in a page', () => {
  // The same rule as the markup above, one format over: the door rewrote the sheets it fetched,
  // and everything the page hands the CSS engine afterwards goes through the same scanner.
  // Measured on Excalidraw before this existed: 230 `new FontFace` calls naming a font on the
  // site's own CDN, none of them reaching the door, while the engine being replaced answered
  // zero escapes on the same page.
  const page = asAPage();
  const bundle = page.__vtClient;
  assert.ok(page.vibetopRewriteCss && typeof page.vibetopRewriteCss.rewriteCss === 'function',
    'the door\'s CSS pass ships in the client bundle');
  for (const name of ['FontFace', 'CSSStyleSheet.replaceSync', 'CSSStyleDeclaration.background',
    'CSSStyleDeclaration.getPropertyValue', 'Node.textContent'])
    assert.ok(bundle.installed.includes(name), name + ' should be installed: ' + JSON.stringify(bundle.installed));

  const face = new page.FontFace('Excalifont', "url(/fonts/f.woff2) format('woff2')");
  assert.equal(codec.parseProxyUrl(face.source.match(/url\(([^)]+)\)/)[1]).destUrl,
    'https://site.example/fonts/f.woff2', 'a font the page builds is asked of the door: ' + face.source);
  assert.match(face.source, /format\('woff2'\)/, 'and the descriptors around the URL are left as text');

  const style = Object.create(page.CSSStyleDeclaration.prototype);
  style.background = 'url(/x.png)';
  assert.equal(codec.parseProxyUrl(page.cssBox.background.match(/url\(([^)]+)\)/)[1]).destUrl,
    'https://site.example/x.png', 'a relative reference means this document\'s site, not its realm');
  assert.equal(style.background, 'url(https://site.example/x.png)', 'and the page reads its own address back');

  const sheet = Object.create(page.CSSStyleSheet.prototype);
  sheet.replaceSync('.a{background:url(/y.png)}');
  assert.match(page.cssCalls.pop().text, /^\.a\{background:url\(https:\/\/bl-u1000-3f/, 'a constructed sheet too');

  const styleEl = Object.create(page.Node.prototype);
  styleEl.tagName = 'STYLE';
  styleEl.textContent = '.b{background:url(/z.png)}';
  assert.match(page.cssBox.textContent, /url\(https:\/\/bl-u1000-3f/, 'and a <style> the page fills itself');
});

test('a frame the page makes for itself asks the door, in a page', () => {
  // The published bundle, not the module: the claim is that the *page's* install reaches a frame
  // the door never served, because Sentry reads `fetch` off such a frame and its envelopes were
  // walking out of the door (3 per load on Excalidraw, `DIRECT`) while the engine being replaced —
  // whose client runs in every frame — sent none.
  const page = asAPage();
  const frame = page.innerFrame;
  assert.equal(frame.fetch, frame.nativeFetch, 'before the frame is reached, its fetch is its own');
  const iframe = Object.create(page.HTMLIFrameElement.prototype);
  assert.equal(iframe.contentWindow, frame, 'the read answers the frame\'s window, not a Lite wrapper');
  assert.notEqual(frame.fetch, frame.nativeFetch, 'and the read installed the door over the frame\'s own fetch');
  frame.fetch('/envelope/');
  const asked = codec.parseProxyUrl(frame.calls[0]);
  assert.equal(asked.destUrl, 'https://site.example/envelope/',
    'a relative reference in a blank frame means the document that made it: ' + frame.calls[0]);
  assert.equal(asked.sessionId, 'sess1', 'and it carries this tab\'s session, or the door cannot route it');
  assert.equal(asked.windowId, '1~2~3');
  assert.equal(asked.resourceType, 'a', 'and it is typed as data, like the page\'s own fetch');
  assert.ok(page.__vtClient.frames.patched.includes('fetch'),
    'the report says so: ' + JSON.stringify(page.__vtClient.frames));
  // `equal`, not `deepEqual`: the report's arrays were built inside the vm, so a host `[]` is a
  // different prototype and a deep comparison across realms never matches.
  assert.ok(!page.__vtClient.frames.skipped.some(name => /^(?:fetch|XMLHttpRequest\.(?:open|send)|Navigator)/.test(name)),
    'a frame with the three network sinks skips none of them: ' + JSON.stringify(page.__vtClient.frames.skipped));
  const second = Object.create(page.HTMLIFrameElement.prototype);
  assert.equal(second.contentWindow, frame, 'the same frame reached through another element');
  assert.equal(page.__vtClient.frames.patched.filter(name => name === 'fetch').length, 1,
    'and it was wrapped once, not once per read: ' + JSON.stringify(page.__vtClient.frames.patched));
});

test('a router\'s pushState leaves the browser a reloadable proxy URL and the page the site address', () => {
  const page = asAPage();
  const bundle = page.__vtClient;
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
  // and this proves the self-installing bundle actually installs it and that a page
  // therefore never sees a `__Host-…` name. The name below is the wire format the door
  // already sends — nine `|`-fields after `__Host-`, the same shape
  // `cookie-wire.test.cjs` pins for the old engine.
  const page = asAPage();
  assert.ok(page.__vtClient.installed.includes('document.cookie'),
    'the bundle installs it: ' + JSON.stringify(page.__vtClient.installed));

  const FLAGS = encodeURIComponent(JSON.stringify({ secure: false, sameSite: '', hostOnly: false }));
  page.jar.set(['__Host-s', 'sess1', 'sid', 'site.example', '%2F', '', '1600000000', '', FLAGS].join('|'), 'abc123');
  page.jar.set('vt-session-cookie', 'keepme');
  assert.equal(page.document.cookie, 'sid=abc123',
    'a server copy reads as the site\'s own name, and Lite\'s own cookie stays invisible');

  page.document.cookie = 'theme=dark; Path=/';
  assert.equal(page.document.cookie, 'sid=abc123; theme=dark', 'and a write is readable in the same document');
  // The names in the jar are the interesting part. Lite's own cookie may live on a realm
  // host — that is exactly why a site's cookie has to be encoded rather than written bare —
  // but the *site's* names must never appear bare, or two sites sharing a realm host would
  // read each other's `sid`. The server copy is also gone, re-spelled as a window copy: an
  // unconsumed `s` copy is what resurrects a value the page has since overwritten.
  const bare = [...page.jar.keys()].filter(name => !name.startsWith('__Host-'));
  assert.deepEqual(bare, ['vt-session-cookie'], 'only Lite\'s own cookie is bare: ' + bare.join(', '));
  assert.ok(!page.jar.has('sid') && !page.jar.has('theme'), 'a site name never reaches the physical jar bare');
  assert.ok(![...page.jar.keys()].some(name => name.startsWith('__Host-s|')),
    'the server copy was consumed: ' + [...page.jar.keys()].join(', '));
});

test('a page reads its referrer as a page, not as a realm address', () => {
  // The wiring, not the rule: `referrer-shim.test.js` proves the shim converts. What this pins is
  // that the self-installing bundle installs it, because the browser's answer here is the measured
  // one from Wikipedia — the referring page's whole proxy address, session and signed capability
  // included — and a page that compares it against `location.origin` is comparing a realm host with
  // a site origin and finding every internal link to be a stranger.
  const referring = proxied('https://en.wikipedia.org/wiki/Ada_Lovelace');
  const page = asAPage({ referrer: referring });
  assert.ok(page.__vtClient.installed.includes('document.referrer'),
    'the bundle installs it: ' + JSON.stringify(page.__vtClient.installed));
  assert.equal(page.document.referrer, 'https://en.wikipedia.org/wiki/Ada_Lovelace',
    'the site address, in a page that never asked for a helper');
  assert.equal(page.document.referrer.includes('bl-u1000'), false, 'and no realm host leaks into it');
  // The other half of the rule is the one that keeps a site's chrome: a tab opened by Lite's UI is
  // not embedded in anything, so it reads like a typed address.
  assert.equal(asAPage({ referrer: 'https://ui.vt-proxy.example.com/' }).document.referrer, '',
    'the UI that opened the tab is not a page of the site\'s');
});

test('a page reads its own address and origin as the site\'s, and composes endpoints out of them', () => {
  // The wiring, not the rule: `client/document-uri.test.js` proves the sink answers. What this pins is
  // that the self-installing bundle installs it, because the browser's answer for a document it
  // opened at a proxy URL *is* that proxy URL, and a page that writes `new URL('/api/log',
  // document.baseURI)` then takes the path as absolute and drops the session token along with the
  // rest of the realm address — measured on YouTube as an `att/log` telemetry POST the door refused.
  const page = asAPage();
  const bundle = page.__vtClient;
  for (const name of ['Document.URL', 'Document.documentURI', 'Node.baseURI', 'Window.origin', 'Document.domain'])
    assert.ok(bundle.installed.includes(name), name + ' should be installed: ' + JSON.stringify(bundle.installed));
  // The host a page *writes cookies with*: GitHub takes the `Domain=` of every cookie it sets out of this
  // read, and on the native engine the answer was the realm's host, so every one of those writes was
  // discarded. Through the installed bundle — concatenation order and all — it is the site's.
  assert.equal(page.document.domain, 'site.example', 'the site host, in a page: ' + page.document.domain);
  assert.throws(() => { page.document.domain = 'vt-proxy.example'; }, /non-registrable/,
    'and a realm-family name is refused, so the read cannot drift onto a host the page was never told');
  assert.equal(page.document.domain, 'site.example', 'afterwards, still the site host: ' + page.document.domain);
  assert.equal(page.vtRead('window.origin'), 'https://site.example',
    'the window\'s own origin, which is what a page composes an endpoint out of when it does not reach '
      + 'for `baseURI`: ' + page.vtRead('window.origin'));
  assert.equal(page.vtRead('self.origin'), 'https://site.example', 'and under every name the window has');
  assert.equal(page.document.URL, 'https://site.example/a/b', 'document.URL, in a page: ' + page.document.URL);
  assert.equal(page.document.documentURI, 'https://site.example/a/b');
  assert.equal(page.document.baseURI, 'https://site.example/a/b',
    '`baseURI` is patched where a browser keeps it, on `Node`, so the document reads through it');
  const div = Object.create(page.Node.prototype);
  div.ownerDocument = page.document;
  assert.equal(div.baseURI, 'https://site.example/a/b', 'and so does a node inside it');
  assert.equal(new URL('/youtubei/v1/att/log', page.document.baseURI).href,
    'https://site.example/youtubei/v1/att/log', 'the endpoint a page composes is one the door can route');
  // A pushed entry is a new address for the same document, which is why the answer is read off the
  // realm rather than translated from what the browser holds: the browser's own document URL does not
  // move on a `pushState`, and a translated answer would be stuck on the address it loaded with.
  page.history.pushState({}, '', '/pushed-page');
  assert.equal(page.document.baseURI, 'https://site.example/pushed-page',
    'the address a page reads next is the one its router pushed: ' + page.document.baseURI);
  assert.equal(div.baseURI, 'https://site.example/pushed-page', 'and the nodes move with it');
});

test('a page handed its realm config asks a stranger for the stranger\'s bytes', () => {
  // The address book, wired. `client/realm-map.test.js` proves the map answers and
  // `realm-host.test.cjs` proves the digest agrees with the registry's; this proves the
  // bundle *uses* them — that a cross-origin `fetch` from a configured page is addressed at
  // the realm whose bytes it wants. That is the one thing the door refuses otherwise:
  // `recover()`'s `Wrong realm host`, measured as the native column's CORS 403.
  const realmHost = require('../realm-host.js');
  const key = Buffer.from('a sixteen byte context key').toString('base64url');
  const affixes = { prefix: 'https://bl-u1000-', suffix: '.vt-proxy.example:8080' };
  const OWN_HOST = 'bl-u1000-3f.vt-proxy.example';
  const config = {
    realmMode: true, sessionId: 'sess1', documentOrigin: 'https://site.example',
    self: { physical: 'https://' + OWN_HOST + ':443', windowId: '1~2~3' },
    realmHost: affixes, resourceKey: key,
  };
  const page = asAPage({ config });
  assert.equal(page.__vtClient.realmMap && page.__vtClient.realmMap.local(), true,
    'a configured page can name a stranger without asking: ' + JSON.stringify(page.__vtClient.realmMap && page.__vtClient.realmMap.local()));
  page.fetch('https://cdn.example/app.js');
  const asked = codec.parseProxyUrl(page.calls[0]);
  assert.equal(asked.destUrl, 'https://cdn.example/app.js', 'the destination is the stranger');
  assert.equal(asked.proxy.hostname, new URL(realmHost(key, 'https://cdn.example', affixes)).hostname,
    'and the host it was asked of is the stranger\'s own realm: ' + page.calls[0]);
  assert.notEqual(asked.proxy.hostname, OWN_HOST, 'which is not the host the page is standing on');
  assert.equal(asked.windowId, '1~2~3', 'the tab travels: the same window, whoever owns the bytes');
  // The document's own origin is served by the host it is already on, so the URL class a page
  // writes most stays exactly as it was — no second digest, and no `:443` nobody asked for.
  page.fetch('/api/x');
  assert.equal(codec.parseProxyUrl(page.calls[1]).proxy.hostname, OWN_HOST,
    'a same-origin URL keeps the page\'s own host: ' + page.calls[1]);
  // A destination with no origin has no realm of its own either. `about:blank`'s `origin` is the
  // string `'null'`, and digesting *that* as if it named a site invented a host the registry had
  // never heard of — measured 2026-12-30 as a blank frame refused with 27 bytes of text.
  page.fetch('about:blank');
  assert.equal(codec.parseProxyUrl(page.calls[2]).proxy.hostname, OWN_HOST,
    'an opaque origin is addressed where the page is standing: ' + page.calls[2]);
  // And without a config the page keeps the answer it had before the map existed — its own
  // host for everything, which the door refuses for a stranger (the known 403) rather than
  // inventing a digest of nothing.
  const bare = asAPage();
  assert.equal(bare.__vtClient.realmMap.local(), false, 'a page with no config cannot answer locally');
  bare.fetch('https://cdn.example/app.js');
  assert.equal(codec.parseProxyUrl(bare.calls[0]).proxy.hostname, OWN_HOST,
    'and still stands where it is: ' + bare.calls[0]);
});

test('the bundle is spliced as one script, not as a module graph', () => {
  // The gateway concatenates `CLIENT_BUNDLE` and serves the result, so a page gets one
  // `<script src>` — and the order above is the order the files were joined in.
  const { clientBundle } = require('./adapter.cjs');
  assert.deepEqual(clientBundle({ prefix: '/__vt/engine' }), ['/__vt/engine/client.js']);
  assert.deepEqual(clientBundle(), clientBundle({}), 'and the default prefix is the one the gateway answers');
});
