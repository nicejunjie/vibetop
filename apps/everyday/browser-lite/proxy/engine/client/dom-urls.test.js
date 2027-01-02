'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRealm } = require('./realm.js');
const { createDomUrls } = require('./dom-urls.js');
const codec = require('../url-codec.cjs');
// The door's own candidate-list scanner, the same module the bundle loads ahead of this one
// (`engine/adapter.cjs`'s `CLIENT_BUNDLE`) and the same one the server's HTML pass reads. The
// harness hands it over by default, because that is what a page gets; the tests that care about
// its absence say so.
const SRCSET = require('../srcset.cjs');

// The translation between what an attribute holds and what a page may read, with the
// real codec on both sides: the bundle hands the shim the same `proxyUrl` and
// `parseProxyUrl` these tests do, so a test that passes here is not passing against a
// stub the browser never sees.
const REALM = { proxyProtocol: 'https:', proxyHostname: 'bl-u1000-3f.vt-proxy.example', proxyPort: 443 };
const HOST = 'https://bl-u1000-3f.vt-proxy.example:443';
const url = (destination, options) => codec.proxyUrl(destination, { sessionId: 'sess1', ...REALM, ...(options || {}) });
const parse = value => codec.parseProxyUrl(value);
// The codec's own word for a frame, quoted rather than typed in: a test that spelled `'i'` by
// hand would still pass on a codec that had changed its alphabet, and the door reads that alphabet.
const FRAME = codec.resourceTypeString({ isIframe: true });
// What kind a URL says it is, in one spelling for both answers the codec gives: a URL with no
// type segment reads back `undefined`, and "no kind" is what the door's own readers treat it as
// (`native-request.cjs`'s `parsed.resourceType || ''`).
const kindOf = value => parse(value).resourceType || '';

function harness({ destination = 'https://site.example/a/b?x=1#top', iframeType = null, tagName = null,
  srcset = SRCSET, code, selector } = {}) {
  const realm = createRealm({ physical: HOST, destination, proxy: url });
  const shim = createDomUrls({ realm, url, parse, iframeType, srcset, code, selector });
  // A stand-in for `HTMLAnchorElement.prototype` and friends: accessors over a
  // content-attribute map, the way a browser's prototype reads and writes attributes
  // — and `Element.prototype`'s attribute pair underneath, because the attribute half
  // of the contract runs through those, not through the accessors.
  const attrs = {};
  const proto = {
    setAttribute(name, value) { attrs[String(name)] = String(value); },
    getAttribute(name) { const value = attrs[String(name)]; return value === undefined ? null : value; },
  };
  // A browser answers the empty string for a candidate list nobody wrote and `null` for a URL
  // attribute nobody wrote, and the list getter has to keep that difference rather than resolve
  // `''` against the document.
  const LIST_PROPERTIES = new Set(['srcset', 'imagesrcset']);
  for (const name of ['href', 'src', 'action', 'poster', 'formaction', 'data', 'srcset', 'imagesrcset']) {
    Object.defineProperty(proto, name, {
      get() {
        const value = attrs[name];
        return value === undefined ? (LIST_PROPERTIES.has(name) ? '' : null) : value;
      },
      set(value) { attrs[name] = String(value); },
      configurable: true, enumerable: true,
    });
  }
  const element = Object.create(proto);
  if (tagName) element.tagName = tagName;   // what `setAttribute` reads to decide a frame's URL is a frame
  return { realm, shim, attrs, proto, element };
}

test('a page reads the site\'s address where the attribute holds one of ours', () => {
  const { shim, proto, attrs, element } = harness();
  assert.equal(shim.patch(proto, 'href'), true);
  attrs.href = url('https://site.example/next');
  assert.equal(element.href, 'https://site.example/next', 'the whole point: no realm host in a page-visible URL');
  assert.ok(attrs.href.startsWith(HOST), 'and the browser still has the address it must request: ' + attrs.href);
});

test('a relative attribute is resolved against the document, not the realm', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  attrs.href = '/next';
  assert.equal(element.href, 'https://site.example/next', 'a root-relative link belongs to the site');
  attrs.href = 'x.html';
  assert.equal(element.href, 'https://site.example/a/x.html', 'and a path-relative one to the document\'s folder');
  assert.ok(!element.href.includes('bl-u1000'), 'unpatched, the browser would answer with the realm host for both');
});

test('no attribute is the empty string, and so is every part of it', () => {
  const { shim, proto, element } = harness();
  shim.patch(proto, 'href');
  assert.equal(element.href, '', 'a browser answers "" for an anchor with no href, not the document');
  for (const part of shim.URL_PARTS) assert.equal(shim.partDescriptorFor(proto, 'href', part).get.call(element),
    part === 'protocol' ? ':' : '', part + ', which is what a browser answers');
});

test('the browser\'s own empty answer stays empty', () => {
  // The native getter has already resolved the attribute, so `''` is `new Image().src`, not a page.
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  attrs.href = '';
  assert.equal(element.href, '');
});

test('writing a relative href stores a proxy URL and reads back the destination', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  element.href = 'next.html';
  assert.ok(attrs.href.startsWith(HOST), 'the browser gets something it can request: ' + attrs.href);
  assert.equal(parse(attrs.href).destUrl, 'https://site.example/a/next.html',
    'and the proxy reads the destination back out of what the browser will send: ' + attrs.href);
  assert.equal(element.href, 'https://site.example/a/next.html', 'the page gets the address it wrote');
});

test('an absolute destination written by a page is proxied too, and reads back unchanged', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  element.href = 'https://other.example/x?q=1';
  assert.equal(element.href, 'https://other.example/x?q=1');
  assert.ok(attrs.href.startsWith(HOST), 'even a cross-origin link goes through the proxy: ' + attrs.href);
});

test('a proxy URL written back is not wrapped in a proxy URL', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  attrs.href = url('https://site.example/next');
  const before = attrs.href;
  element.href = element.href;          // the copy a page does when it clones a link
  assert.equal(attrs.href, before, 'idempotent, or every round trip would nest another layer');
  element.href = attrs.href;            // and the same when a page copies the attribute itself
  assert.equal(attrs.href, before);
});

test('the parts of a URL property read the destination', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  attrs.href = url('https://site.example:8443/a/b?q=1#h');
  const read = part => shim.partDescriptorFor(proto, 'href', part).get.call(element);
  assert.equal(read('protocol'), 'https:');
  assert.equal(read('hostname'), 'site.example', 'a router that compares hostnames must never see the realm');
  assert.equal(read('port'), '8443');
  assert.equal(read('pathname'), '/a/b');
  assert.equal(read('search'), '?q=1');
  assert.equal(read('hash'), '#h');
  assert.equal(read('origin'), 'https://site.example:8443');
});

test('writing a part recomposes the destination and stores a proxy URL', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  attrs.href = url('https://site.example/a/b?q=1');
  shim.partDescriptorFor(proto, 'href', 'pathname').set.call(element, '/c/d');
  assert.equal(element.href, 'https://site.example/c/d?q=1', 'the query survives, because the part was changed on the destination');
  assert.ok(attrs.href.startsWith(HOST), 'and what the browser holds is still a proxy URL: ' + attrs.href);
});

test('a part written onto an element with no attribute starts from the document', () => {
  const { shim, proto, attrs, element } = harness({ destination: 'https://site.example/a/b' });
  shim.patch(proto, 'href');
  shim.partDescriptorFor(proto, 'href', 'pathname').set.call(element, '/y');
  assert.equal(element.href, 'https://site.example/y', 'dropping the write would leave a page silently failing to build a link');
  assert.ok(attrs.href.startsWith(HOST));
});

test('origin is read-only, and the native descriptor\'s flags are kept', () => {
  const { shim, proto } = harness();
  const origin = shim.partDescriptorFor(proto, 'href', 'origin', { readOnly: true });
  assert.equal(origin.set, undefined, 'a browser has no setter for it, and a shim that invented one would differ');
  const href = shim.descriptorFor(proto, 'href');
  assert.equal(href.enumerable, true, 'the property was enumerable on the prototype, and patching it is not a reason to hide it');
  assert.equal(href.configurable, true);
});

test('an interface without the property is skipped rather than faked', () => {
  const { shim } = harness();
  assert.equal(shim.patch({}, 'href'), false, 'no native accessor to stand on');
  const WithHref = function () {}; WithHref.prototype = Object.create(Object.prototype);
  Object.defineProperty(WithHref.prototype, 'href', { get() { return null; }, set() {}, configurable: true, enumerable: true });
  const WithoutHref = function () {}; WithoutHref.prototype = {};
  const result = shim.patchAll({ HTMLAnchorElement: WithHref, HTMLBaseElement: WithoutHref },
    [['HTMLAnchorElement', ['href']], ['HTMLBaseElement', ['href']], ['HTMLTrackElement', ['src']]]);
  assert.deepEqual(result.patched, ['HTMLAnchorElement.href']);
  assert.deepEqual(result.skipped, ['HTMLBaseElement.href', 'HTMLTrackElement.src'],
    'reported, because a silently missing interface shows up as a broken site and not as a missing prototype');
});

test('the table holds URL properties and nothing else', () => {
  const { shim } = harness();
  const names = new Set(shim.table.flatMap(([, list]) => list));
  for (const notAUrl of ['target', 'formtarget', 'rel', 'ping', 'type'])
    assert.ok(!names.has(notAUrl), notAUrl + ' is not a URL property, and the table is what says so');
  for (const shouldBeThere of ['href', 'src', 'action', 'formAction', 'data', 'poster'])
    assert.ok(names.has(shouldBeThere), shouldBeThere);
  // `srcset` and `imagesrcset` are in the table as *candidate lists*, and the two sets are the
  // difference: the generic path would otherwise wrap `a.png 1x, b.png 2x` as one destination
  // the door cannot serve.
  for (const property of ['srcset', 'imageSrcset']) {
    const list = property.toLowerCase();
    assert.ok(names.has(property), list + ' is in the table, as a list');
    assert.ok(shim.URL_LIST_ATTRIBUTE_NAMES.has(list), list + ' is in the list set');
    assert.ok(!shim.URL_ATTRIBUTE_NAMES.has(list), list + ' is not in the single-URL set');
  }
  assert.ok(!shim.table.some(([iface]) => /^SVG/.test(iface)),
    'SVG\'s href is an SVGAnimatedString rather than a string, so it is patched elsewhere or not at all');
});

// — the candidate list —
//
// `img.srcset` is the URL a JavaScript-rendered page writes and the server's HTML pass never
// saw. Left as the browser's own, every candidate in it is a raw site address: the door answers
// 403 to a request it never admitted, which is what Figma's Community thumbnails did on the
// native engine while the engine being replaced served them (measured 2026-12-30).
const LISTS = table => table.filter(([, names]) => names.includes('srcset'));

test('a candidate list the page assigns is translated candidate by candidate', () => {
  const { shim, proto, attrs, element } = harness();
  const { patched, skipped } = shim.patchAll({ HTMLImageElement: { prototype: proto } }, LISTS(shim.table));
  assert.deepEqual(patched, ['HTMLImageElement.srcset'], 'the entry exists to patch: ' + JSON.stringify(skipped));
  element.srcset = 'thumb.png 1x, https://cdn.example/b.png 2x';
  const stored = SRCSET.splitCandidates(attrs.srcset);
  assert.deepEqual(stored.map(([, descriptor]) => descriptor), ['1x', '2x'], 'the descriptors ride along: ' + attrs.srcset);
  assert.deepEqual(stored.map(([candidate]) => parse(candidate).destUrl),
    ['https://site.example/a/thumb.png', 'https://cdn.example/b.png'],
    'and every candidate is a URL the door can serve: ' + attrs.srcset);
  assert.ok(attrs.srcset.startsWith(HOST), 'the browser has addresses it can request: ' + attrs.srcset);
  assert.equal(element.srcset, 'https://site.example/a/thumb.png 1x, https://cdn.example/b.png 2x',
    'the page reads the list it wrote back, in site currency');
});

test('a candidate URL that contains a comma stays one candidate', () => {
  // Why the splitter is the door's own module and not a `split(',')`: a CDN URL carries its own
  // commas (`/cdn-cgi/image/w=100,h=50,c_fill/…`), and cutting on each one turned a single
  // thumbnail into three URLs the door had never heard of — the lesson `srcset-patch.cjs`
  // records the vendored engine learning the hard way.
  const { shim, proto, attrs, element } = harness();
  shim.patchAll({ HTMLImageElement: { prototype: proto } }, LISTS(shim.table));
  const cdn = 'https://cdn.example/cdn-cgi/image/w=100,h=50,c_fill/https://site.example/x.png';
  element.srcset = cdn + ' 1x';
  assert.deepEqual(SRCSET.splitCandidates(attrs.srcset).map(([candidate]) => parse(candidate).destUrl), [cdn],
    attrs.srcset);
  assert.equal(element.srcset, cdn + ' 1x');
});

test('a candidate list round-trips, and an unwritten one stays empty', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patchAll({ HTMLImageElement: { prototype: proto } }, LISTS(shim.table));
  assert.equal(element.srcset, '', 'a browser answers the empty string for a list nobody wrote, not the document');
  element.srcset = 'thumb.png 1x';
  const once = attrs.srcset;
  element.srcset = element.srcset;          // the copy a page does when it clones an image
  assert.equal(attrs.srcset, once, 'idempotent, or every round trip would nest another proxy layer');
  assert.equal(element.srcset, 'https://site.example/a/thumb.png 1x');
});

test('the attribute pair translates a candidate list the same way the property does', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patchAll({ HTMLImageElement: { prototype: proto } }, LISTS(shim.table));
  shim.patchAttributes({ Element: { prototype: proto } });
  element.setAttribute('srcset', 'thumb.png 1x, thumb2x.png 2x');
  assert.ok(attrs.srcset.startsWith(HOST), 'the attribute holds proxy URLs, not site paths: ' + attrs.srcset);
  assert.equal(element.getAttribute('srcset'),
    'https://site.example/a/thumb.png 1x, https://site.example/a/thumb2x.png 2x');
  assert.equal(element.srcset, element.getAttribute('srcset'), 'the pairs agree — the whole point of installing both');
  attrs.srcset = url('https://cdn.example/s.png') + ' 320w';   // exactly what the server rewrite leaves
  assert.equal(element.getAttribute('srcset'), 'https://cdn.example/s.png 320w',
    'a list the server wrote reads back in site currency through the attribute door too: ' + element.getAttribute('srcset'));
});

test('without the scanner the candidate-list entries skip, rather than wrapping the list as one URL', () => {
  // Both prototypes are handed over, so the only reason left to skip is the missing splitter:
  // `a.png 1x, b.png 2x` wrapped as one destination would be a worse answer than a page that
  // reads the list as the browser wrote it.
  const img = harness({ srcset: null }), source = harness({ srcset: null });
  const { patched, skipped } = img.shim.patchAll(
    { HTMLImageElement: { prototype: img.proto }, HTMLSourceElement: { prototype: source.proto } },
    LISTS(img.shim.table));
  assert.deepEqual(patched, [], 'the native accessors are there to stand on, and nothing was patched');
  assert.deepEqual(skipped, ['HTMLImageElement.srcset', 'HTMLSourceElement.srcset'],
    'reported, the way every other skip is: ' + JSON.stringify(skipped));
});

test('the URL-taking constructors go through the door too', () => {
  // `new EventSource(url)` and `new Audio(src)` are read by the browser's constructor
  // itself — no patched setter runs first — and on 2026-12-30 the sweep measured the
  // consequence: LaunchDarkly's stream asked `clientstream.launchdarkly.com` directly and
  // its wall answered 403, where the engine being replaced (which overrides the same
  // constructor and types the URL `e`) carries it through.
  const realm = createRealm({ physical: HOST, destination: 'https://site.example/a/b', proxy: url });
  const EVENTSOURCE = codec.resourceTypeString({ isEventSource: true });
  const shim = createDomUrls({ realm, url, parse, eventsourceType: EVENTSOURCE });
  class NativeEventSource {
    constructor(address, options) { this._address = address; this.options = options; }
    get url() { return this._address; }
  }
  NativeEventSource.CONNECTING = 0;
  class NativeAudio { constructor(src) { this._src = src; } }
  const globals = { EventSource: NativeEventSource, Audio: NativeAudio, HTMLAudioElement: NativeAudio };
  const report = shim.patchConstructors(globals);
  assert.deepEqual(report.patched, ['EventSource', 'EventSource.url', 'Audio'], report.patched.join(', '));

  const stream = new globals.EventSource('/stream', { withCredentials: true });
  assert.ok(stream instanceof NativeEventSource && stream instanceof globals.EventSource,
    'the page still has one instanceof EventSource, and the wrapper is what the name now means');
  assert.equal(kindOf(stream._address), EVENTSOURCE, 'the request says it is a stream');
  assert.equal(parse(stream._address).destUrl, 'https://site.example/stream',
    'the relative resolved against the realm, not against the realm host');
  assert.equal(stream.url, 'https://site.example/stream', 'and the read answers the address the page named');
  assert.equal(stream.options.withCredentials, true, 'the options ride through');
  assert.equal(globals.EventSource.CONNECTING, 0, 'and so do the statics');

  class MySource extends globals.EventSource {}
  assert.ok(new MySource('https://site.example/s') instanceof MySource, 'subclassing keeps its prototype');
  const again = new globals.EventSource(stream.url);
  assert.equal(parse(again._address).destUrl, 'https://site.example/stream',
    'a url read back and handed in again wraps once, not twice');

  const audio = new globals.Audio('/a.mp3');
  assert.equal(parse(audio._src).destUrl, 'https://site.example/a.mp3', 'media is proxied…');
  assert.equal(kindOf(audio._src), '', '…and asks for no type, exactly as the server gives an <audio src>');
  assert.equal(globals.Audio, globals.HTMLAudioElement, 'the browser’s identity between the two names survives');
  assert.equal(new globals.Audio()._src, undefined, 'no argument, nothing to build');

  const worker = shim.patchConstructors({});   // a worker has neither constructor
  assert.deepEqual(worker.skipped, ['EventSource', 'Audio']);
});

test('the shim says what it is missing, and can live without a reader', () => {
  assert.throws(() => createDomUrls({}), /needs a realm/);
  const realm = createRealm({ physical: HOST, destination: 'https://site.example/a/', proxy: url });
  assert.throws(() => createDomUrls({ realm }), /needs a proxy-URL builder/);
  const writeOnly = createDomUrls({ realm, url });
  assert.equal(writeOnly.destinationOf('/x'), 'https://site.example/x', 'without `parse` a value is only resolved, which is enough to write URLs');
  assert.equal(writeOnly.attributeFor(url('https://site.example/x')).startsWith(HOST), true,
    'but it cannot recognise one of ours, so a round trip of a proxied value would nest — which is why the bundle passes `parse`');
});

// — the attribute pair —
//
// `a.setAttribute('href','/next')` is what frameworks and hand-written code actually
// do, so the attribute door has to give the same answers as the property one: a write
// stores what the browser must request, a read answers what the page may see.

test('setAttribute stores a proxy URL the door can serve, and both doors read back the site address', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  shim.patchAttributes({ Element: { prototype: proto } });
  element.setAttribute('href', '/next');
  assert.ok(attrs.href.startsWith(HOST), 'the attribute holds a proxy URL, not the site path: ' + attrs.href);
  assert.equal(parse(attrs.href).destUrl, 'https://site.example/next', 'and the destination is readable from it: ' + attrs.href);
  assert.equal(element.getAttribute('href'), 'https://site.example/next', 'getAttribute answers the site address');
  assert.equal(element.href, 'https://site.example/next', 'and so does the property');
  assert.equal(element.href, element.getAttribute('href'), 'the pairs agree — the whole point of installing both');
});

test('a server-rewritten attribute reads back as the site address through getAttribute too', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  shim.patchAttributes({ Element: { prototype: proto } });
  attrs.href = url('https://site.example/next');          // exactly what the server rewrite leaves
  assert.equal(element.getAttribute('href'), 'https://site.example/next',
    'no realm host through the attribute door either: ' + element.getAttribute('href'));
  assert.equal(element.href, element.getAttribute('href'), 'and the two answers are one answer: ' + element.href);
});

test('a missing attribute answers null, not the document', () => {
  const { shim, proto, element } = harness();
  shim.patch(proto, 'href');
  shim.patchAttributes({ Element: { prototype: proto } });
  assert.equal(element.getAttribute('href'), null,
    'a shim that answered the document would invent a URL the page never wrote: ' + element.getAttribute('href'));
});

test('an attribute the element does not reflect stays exactly as written', () => {
  const { shim, attrs } = harness();
  // `<div data="x">` is a string; only `<object data>` is a URL. The gate is the
  // property the browser put on *this* element, so a div — which reflects neither
  // `data` nor `href` — keeps its own text.
  const bare = {
    setAttribute(name, value) { attrs[String(name)] = String(value); },
    getAttribute(name) { const value = attrs[String(name)]; return value === undefined ? null : value; },
  };
  shim.patchAttributes({ Element: { prototype: bare } });
  const div = Object.create(bare);
  div.setAttribute('data', 'x');
  assert.equal(attrs.data, 'x', 'not proxied, because a div reflects no `data` property: ' + attrs.data);
  assert.equal(div.getAttribute('data'), 'x', 'and it reads back as written: ' + div.getAttribute('data'));
  div.setAttribute('href', '/case');
  assert.equal(attrs.href, '/case', 'a name the element does not reflect is left alone even when the table knows it: ' + attrs.href);
});

test('attribute names are matched case-insensitively and the table\'s names are all lower-case', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  shim.patchAttributes({ Element: { prototype: proto } });
  element.setAttribute('HREF', '/next');                  // HTML: `setAttribute('SRC', …)` sets the one `src`
  assert.ok(attrs.HREF.startsWith(HOST), 'the write was translated: ' + attrs.HREF);
  assert.equal(element.getAttribute('HREF'), 'https://site.example/next', 'and the read was: ' + element.getAttribute('HREF'));
  for (const name of shim.URL_ATTRIBUTE_NAMES)
    assert.equal(name, name.toLowerCase(), 'the set matches lower-cased names, so an upper-case name here is a name nothing matches: ' + name);
  assert.ok(shim.URL_ATTRIBUTE_NAMES.has('formaction') && shim.URL_ATTRIBUTE_NAMES.has('poster'),
    'the names are the table\'s: ' + [...shim.URL_ATTRIBUTE_NAMES].join(', '));
});

test('a value the door cannot serve stays as written, through both doors', () => {
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'href');
  shim.patchAttributes({ Element: { prototype: proto } });
  for (const value of ['javascript:void(0)', 'mailto:a@b.c', '#top', '']) {
    element.setAttribute('href', value);
    assert.equal(attrs.href, value, JSON.stringify(value) + ' is not a request, so the attribute keeps it verbatim: ' + attrs.href);
    assert.equal(element.getAttribute('href'), value, 'and getAttribute answers it as written: ' + element.getAttribute('href'));
  }
  // The property pair honours the same guard — agreement is the contract — while still
  // reading a URL where a browser would: `#top` resolves, `javascript:` does not move.
  element.setAttribute('href', '#top');
  assert.equal(element.href, 'https://site.example/a/b?x=1#top', 'the property resolves it like a browser: ' + element.href);
});

test('the not-a-request policy is the server pass\'s policy, copied honestly', () => {
  // `engine/adapter.cjs` decides this once for every server pass; the client cannot
  // `require` it, so it keeps a copy — and this is the pin that keeps the copy honest.
  const { isNonRequest } = require('../adapter.cjs');
  const { shim } = harness();
  for (const value of ['', '#frag', 'javascript:void(0)', 'mailto:a@b.c', 'data:image/png;base64,AAA',
    'about:blank', 'https://site.example/x', 'http://site.example/x', '/rel/x', 'x.html', '//other.example/y'])
    assert.equal(shim.isProxiable(value), !isNonRequest(value),
      JSON.stringify(value) + ': client ' + shim.isProxiable(value) + ' vs server ' + !isNonRequest(value));
});

test('a frame the page made for itself keeps the browser\'s own blank document', () => {
  // The measured case: a library appends `<iframe src="about:blank">` and reaches into its
  // `contentWindow` — for a native `fetch` (Sentry's transport) or somewhere to put a script
  // (GeoGebra's). Wrapping the address gave the frame a realm host of its own, which made that
  // read a SecurityError and made the door answer the frame with `Browser request unavailable`.
  const { shim, proto, attrs, element } = harness();
  shim.patch(proto, 'src');
  element.src = 'about:blank';
  assert.equal(attrs.src, 'about:blank', 'nothing to request, so nothing to address: ' + attrs.src);
  assert.equal(element.src, 'about:blank', 'and the page reads back the address it wrote');
});

test('patchAttributes reports the skip when the window has no Element', () => {
  const { shim } = harness();
  const report = shim.patchAttributes({});
  assert.deepEqual(report.patched, []);
  assert.deepEqual(report.skipped, ['Element.setAttribute', 'Element.getAttribute'],
    'reported by name, because a silently missing pair shows up as a site bug: ' + report.skipped.join(', '));
});

// — what a written URL says about itself —
//
// A proxy URL carries the *kind* of thing it points at, and the door reads that before it has
// fetched anything: it is what makes the document that arrives know it is a frame (`nested=1`),
// what binds a cross-origin frame to its own realm, and what a redirect out of it inherits. The
// server's HTML pass has always said so; a URL a script wrote said nothing, which is how
// codemirror.net/try/'s sandbox — `document.createElement('iframe')`, `frame.src = 'sandbox.html'`
// — was served believing it owned the tab.

test('a frame\'s src says a frame is coming, and reads back the address the page wrote', () => {
  const { shim, proto, attrs, element } = harness({ iframeType: FRAME });
  shim.patch(proto, 'src', { iframe: true });
  element.src = 'sandbox.html';
  assert.equal(kindOf(attrs.src), FRAME, 'the kind is in the URL the browser will send: ' + attrs.src);
  assert.equal(parse(attrs.src).destUrl, 'https://site.example/a/sandbox.html', 'next to the destination, not instead of it');
  assert.equal(element.src, 'https://site.example/a/sandbox.html', 'and the page never sees the kind: ' + element.src);
});

test('a src that is not a frame\'s stays the document\'s own kind', () => {
  const { shim, proto, attrs, element } = harness({ iframeType: FRAME });
  shim.patch(proto, 'src');                              // patched without a construct: an image's src
  element.src = 'cat.png';
  assert.equal(kindOf(attrs.src), '', 'an image asks for nothing, exactly as the server pass has it: ' + attrs.src);
  assert.equal(element.src, 'https://site.example/a/cat.png');
});

test('setAttribute types a frame by its tag, and leaves every other element alone', () => {
  const frame = harness({ iframeType: FRAME, tagName: 'IFRAME' });
  frame.shim.patch(frame.proto, 'src', { iframe: true });
  frame.shim.patchAttributes({ Element: { prototype: frame.proto } });
  frame.element.setAttribute('src', 'sandbox.html');
  assert.equal(kindOf(frame.attrs.src), FRAME, 'the same tag says the same thing whichever door wrote it: ' + frame.attrs.src);
  assert.equal(frame.element.getAttribute('src'), 'https://site.example/a/sandbox.html', 'and the kind is read back off, not read through');
  assert.equal(frame.element.src, frame.element.getAttribute('src'), 'the pairs still agree, kind included');

  const image = harness({ iframeType: FRAME, tagName: 'IMG' });
  image.shim.patch(image.proto, 'src');
  image.shim.patchAttributes({ Element: { prototype: image.proto } });
  image.element.setAttribute('src', 'cat.png');
  assert.equal(kindOf(image.attrs.src), '', 'a tag the server does not type is a tag this file does not type: ' + image.attrs.src);
});

test('a shim built without the codec\'s alphabet writes what it always wrote', () => {
  const { shim, proto, attrs, element } = harness();          // no `iframeType`
  shim.patch(proto, 'src', { iframe: true });
  element.src = 'sandbox.html';
  assert.equal(kindOf(attrs.src), '', 'no type segment at all — the old behaviour, not a wrong one: ' + attrs.src);
  assert.equal(element.src, 'https://site.example/a/sandbox.html', 'and the address is unaffected either way');
});

test('a frame is a frame whoever wrote its src: one rule, three write paths', () => {
  // The server's rule is by tag (`engine/resource-type.cjs`), and this file has to agree with
  // it rather than invent a second answer: the property table names an interface, `setAttribute`
  // reads an element's `tagName`, and the HTML scanner sees a tag.
  const { resourceTypeFor } = require('../resource-type.cjs');
  const { shim } = harness({ iframeType: FRAME });
  assert.equal(resourceTypeFor({ tag: 'iframe' }), FRAME, 'what the server pass writes for `<iframe src>`');
  assert.equal(resourceTypeFor({ tag: 'frame' }), FRAME);
  for (const where of [{ iframe: true }, { tag: 'iframe' }, { tag: 'FRAME' }, { tag: 'frame' }])
    assert.equal(kindOf(shim.attributeFor('sandbox.html', where)), FRAME,
      JSON.stringify(where) + ': ' + shim.attributeFor('sandbox.html', where));
  for (const where of [undefined, {}, { tag: 'img' }, { tag: 'a' }, { css: true }, { candidate: true }])
    assert.equal(shim.frameConstruct(where), false, JSON.stringify(where) + ' is nobody\'s frame');
  // And the table's typed interfaces are exactly the tags the server types — a drift here is a
  // page whose static frame works and whose script-made one does not.
  const typed = new Set(shim.table.filter(([, , where]) => where && where.iframe).map(([iface]) => iface));
  assert.deepEqual([...typed], ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLEmbedElement', 'HTMLObjectElement']);
  const serverFrames = new Set(shim.table.filter(([iface]) => typed.has(iface))
    .map(([iface]) => (iface === 'HTMLIFrameElement' ? 'iframe' : 'frame')));
  for (const tag of serverFrames) assert.equal(resourceTypeFor({ tag }), FRAME, tag);
  for (const [iface, names, where] of shim.table)
    for (const name of names)
      assert.equal(!!(where && where.iframe), typed.has(iface),
        iface + '.' + name + ' is typed exactly when it is a frame');
});

// An element that keeps its attributes the way a document does, for the reads that ask what was
// *written* rather than what the browser requests.
function markup() {
  const { shim } = harness({ code: text => text.replace(/location/g, 'L(location)'), selector: text => 'S(' + text + ')' });
  class NamedNodeMap { constructor(list) { list.forEach((entry, i) => { this[i] = entry; }); this.length = list.length; } }
  class Element {
    constructor(tagName) { this.tagName = tagName; this.held = new Map(); if (tagName === 'A' || tagName === 'X-PART') this.href = null; }
    setAttribute(name, value) { this.held.set(String(name).toLowerCase(), String(value)); }
    getAttribute(name) { const key = String(name).toLowerCase(); return this.held.has(key) ? this.held.get(key) : null; }
    removeAttribute(name) { this.held.delete(String(name).toLowerCase()); }
    setAttributeNS(_namespace, name, value) { this.held.set(name, String(value)); }
    getAttributeNS(_namespace, name) { return this.held.get(name) ?? this.held.get('xlink:' + name) ?? null; }
    getAttributeNames() { return [...this.held.keys()]; }
    get attributes() { return new NamedNodeMap([...this.held].map(([name, value]) => ({name, value}))); }
    querySelector(selector) { return selector; }
  }
  const report = shim.patchAttributes({ Element });
  return { a: new Element('A'), div: new Element('DIV'), part: new Element('X-PART'), report };
}

test('an attribute answers what the page wrote, not the address it became', () => {
  const { a } = markup();
  a.setAttribute('href', '/next');
  assert.match(a.held.get('href'), /bl-u1000/, 'the browser still has the address to follow');
  assert.equal(a.getAttribute('href'), '/next', 'a router compares it with its own route table');
  assert.deepEqual(a.getAttributeNames(), ['href']);
  assert.equal(a.attributes.length, 1);
  assert.equal(a.attributes[0].name, 'href');
  assert.deepEqual([...a.attributes].map(entry => entry.name), ['href']);
  a.setAttribute('href', '#top');
  assert.deepEqual([...a.held], [['href', '#top']], 'a value nobody changed keeps no copy, and drops the old one');
  a.setAttribute('href', 'x');
  a.removeAttribute('href');
  assert.equal(a.held.size, 0);
});

test('a component with an `href` property of its own keeps what the page wrote', () => {
  const { part } = markup();
  part.setAttribute('href', '/next');
  assert.equal(part.held.get('href'), '/next', 'nothing loads it, and the component builds on the value');
});

test('a handler written as an attribute is script, and an SVG icon has two spellings of href', () => {
  const { a, div } = markup();
  div.setAttribute('onclick', 'go(location)');
  assert.equal(div.held.get('onclick'), 'go(L(location))');
  assert.equal(div.getAttribute('onclick'), 'go(location)');
  div.setAttribute('data-href', '/x');
  assert.deepEqual([div.held.get('data-href'), div.held.size], ['/x', 3], 'an ordinary attribute is only itself');
  a.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '/i.svg#k');
  assert.match(a.held.get('xlink:href'), /bl-u1000/);
  assert.equal(a.getAttributeNS('http://www.w3.org/1999/xlink', 'href'), '/i.svg#k');
  assert.equal(a.querySelector('[href="/x"]'), 'S([href="/x"])', 'and a selector is asked in the written currency');
});

test('a script the page adds, and a link that preloads one, are spelled as an import of it is', () => {
  const script = codec.resourceTypeString({ isScript: true });
  const realm = createRealm({ physical: HOST, destination: 'https://site.example/a/', proxy: url });
  const attributes = names => {
    const proto = {};
    for (const name of names) Object.defineProperty(proto, name, { configurable: true, enumerable: true,
      get() { return this.held[name] || ''; }, set(value) { this.held[name] = String(value); } });
    return proto;
  };
  const element = { setAttribute(name, value) { this.held[name] = String(value); },
    getAttribute(name) { return name in this.held ? this.held[name] : null; }, removeAttribute(name) { delete this.held[name]; } };
  const kinds = { SCRIPT: ['src'], LINK: ['href', 'rel', 'as'] };
  const globals = { Element: { prototype: element } };
  for (const [tag, names] of Object.entries(kinds))
    globals[tag === 'LINK' ? 'HTMLLinkElement' : 'HTMLScriptElement'] = { prototype: Object.setPrototypeOf(attributes(names), element) };
  const shim = createDomUrls({ realm, url, parse, srcset: SRCSET, scriptType: script });
  shim.patchAttributes(globals); shim.patchAll(globals);
  const make = tag => Object.assign(Object.create(globals[tag === 'LINK' ? 'HTMLLinkElement' : 'HTMLScriptElement'].prototype), { held: {}, tagName: tag });
  const imported = url('https://site.example/a/m.js', { resourceType: script });

  const written = make('SCRIPT'); written.src = 'm.js';
  assert.equal(written.held.src, imported);
  const set = make('SCRIPT'); set.setAttribute('src', 'm.js');
  assert.equal(set.held.src, imported);

  const last = make('LINK'); last.href = 'm.js';
  assert.equal(kindOf(last.held.href), '', 'nothing yet says what it is for');
  last.rel = 'modulepreload';
  assert.equal(last.held.href, imported, 'and the address follows when something does');
  const attribute = make('LINK'); attribute.setAttribute('href', 'm.js'); attribute.setAttribute('rel', 'preload');
  assert.equal(kindOf(attribute.held.href), '');
  attribute.setAttribute('as', 'script');
  assert.equal(attribute.held.href, imported);
  const sheet = make('LINK'); sheet.rel = 'stylesheet'; sheet.href = 'm.css';
  assert.equal(kindOf(sheet.held.href), '');
});

test('a policy the page puts in itself does not take hold, and reads back as written', () => {
  const element = { setAttribute(name, value) { this.held[String(name).toLowerCase()] = String(value); },
    getAttribute(name) { const value = this.held[String(name).toLowerCase()]; return value === undefined ? null : value; },
    removeAttribute(name) { delete this.held[String(name).toLowerCase()]; } };
  const realm = createRealm({ physical: HOST, destination: 'https://site.example/a/', proxy: url });
  const shim = createDomUrls({ realm, url, parse, srcset: SRCSET });
  shim.patchAttributes({ Element: { prototype: element } });
  const make = tagName => Object.assign(Object.create(element), { held: {}, tagName });
  const meta = make('META');
  meta.setAttribute('http-equiv', 'Content-Security-Policy');
  assert.equal(meta.held['http-equiv'], 'x-policy');
  assert.equal(meta.getAttribute('http-equiv'), 'Content-Security-Policy');
  meta.setAttribute('http-equiv', 'Content-Type');
  assert.equal(meta.held['http-equiv'], 'Content-Type');
  assert.equal(meta.getAttribute('http-equiv'), 'Content-Type');
});
