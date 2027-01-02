'use strict';
// The native engine, seen from the gateway: one object with the four jobs an engine
// has, so the gateway can hold either this or the old one without knowing which.
//
//   url(destination, options)            — the proxy URL a page should be sent to
//   kind(headers) / charsetOf(...) /     — what a response is, and how to read it
//   decode(bytes, charset)
//   rewrite({kind, text, baseUrl})       — the body, with its URLs rewritten
//   injectables() / fetch(request)       — the client bundle, and the upstream call
//
// All four have a real answer now: `gateway.cjs`'s `serveNative()` binds the URL builder,
// hands the engine `native-upstream.cjs` for `fetch`, and takes `clientBundle()` as the
// script to splice into a document. What is thin rather than missing is the *content* of
// two of them: `rewrite` reaches a named list of JavaScript constructs rather than the whole
// grammar (see `rewrite-js.cjs`), and the bundle virtualises `location`, the DOM URL
// properties and their attribute pair, `fetch`, `document.cookie` and
// `pushState`/`replaceState`, not workers and not the tab's history journal. A caller that
// supplies no `fetch` still gets a failure by name rather than a silent empty body.
//
// WHAT THIS FILE OWNS
//
// The resolver. Every rewriting module in this directory takes a function that turns
// a URL as written into the URL to write back, and each of them could decide for
// itself what is not a request. That is how two passes end up disagreeing about
// `data:` URIs, so the decision lives here once:
//
//   * an empty value and a bare `#fragment` name something the browser already
//     resolves — the document itself, or a place in it;
//   * a scheme that is not http(s) is not this proxy's to fetch (`data:` is already
//     the bytes, `mailto:` is the mail client, `javascript:` is a script);
//   * everything else is resolved against the document's own destination and handed
//     to the codec.
//
// That policy is one place where the native engine differs from the one it replaces,
// and the difference is in CSS: the old pass proxies `url(data:…)` and `url(#blur)`,
// so an inline icon becomes a request and an SVG filter becomes a cross-document URL
// that silently stops applying. Both are left alone here. For HTML attributes the
// answer matches the old engine except for `about:`, which is no longer proxied — see
// `PROXIED_SCHEME` below for what measuring it found.

const codec = require('./url-codec.cjs');
const {spliceFirst} = require('./client/frame-runtime.js');
const {rewriteHtml, firstBaseHref, DATA_SCRIPT, dataText} = require('./rewrite-html.cjs');
const {resourceTypeFor} = require('./resource-type.cjs');
const {rewriteCss} = require('./rewrite-css.cjs');
const {rewriteJs} = require('./rewrite-js.cjs');
const {resourceKind, charsetOf, decoderFor, isTextual} = require('./request-path.cjs');

const ABSOLUTE = /^[a-z][a-z0-9+.-]*:/i;
// The schemes this proxy will take a body for. `about:` is not one of them, though this
// table used to carry it in order to match the engine being replaced, and the fixture
// that was waiting for has arrived:
//
//   * the door cannot *serve* one in realm mode. `realm-url.cjs` already declines to map
//     an `about:` destination (it hands it to the codec on the caller's own host), and
//     the gate then asks the realm registry to recover an origin out of the URL — which
//     `about:` has none of — so the frame's document comes back as the 27-byte
//     `Browser request unavailable`. Measured 2026-12-30 on the same request,
//     `<realm>/…/about:blank`: 403 on both engines, so proxying it bought a page of
//     refusal text rather than a blank frame;
//   * the engine being replaced does not *ask* for one at runtime. A page that writes
//     `iframe.src = 'about:blank'` to have a frame to write into was measured on the
//     same site: no request at all, `contentWindow.location.href === 'about:blank'`,
//     same-origin with its creator. Wrapping it put the frame on a realm host of its
//     own, and a cross-origin `contentWindow` is a SecurityError for exactly the
//     read-the-native-`fetch`-off-a-blank-frame pattern this client exists to support.
const PROXIED_SCHEME = /^https?:/i;

// True when a URL as written needs no proxy: the document itself, a place in it, or
// a scheme that is somebody else's to serve.
function isNonRequest(value) {
  if (!value) return true;
  if (value[0] === '#') return true;
  return ABSOLUTE.test(value) && !PROXIED_SCHEME.test(value);
}

// A URL found in an HTML attribute says what it is (`<iframe src>` is a frame, `<script
// src>` is a script) and the proxy URL has to carry that; a URL found in a style, an HLS
// playlist or a `Location` header does not, and takes the document's own type. That is
// what the old engine's style and playlist passes do too, and `resource-type.cjs` is the
// measured table behind it.
function typeFor(where) {
  if (!where || where.css || !where.tag) return {};
  const resourceType = resourceTypeFor(where);
  return resourceType ? {resourceType} : {};
}

// True when a value is already one of this proxy's own URLs, so a pass can leave it alone
// rather than wrap a realm inside a realm. The codec is the only thing that knows the shape.
function alreadyProxied(value) {
  if (typeof value !== 'string' || !value) return false;
  try { return !!(codec.parseProxyUrl(value) || {}).destUrl; } catch { return false; }
}

// `url` is a bound codec.proxyUrl: the gateway's session, realm and window are
// already in it, because a rewriting pass has no business deriving them.
function createResolver({baseUrl, url, documentUrl = null}) {
  const base = baseUrl;
  const doc = documentUrl || baseUrl;
  return function resolve(value, where = {}) {
    if (isNonRequest(value)) return value;
    // Resolved against the document's *own* destination — never against the proxy URL
    // it is served from, which is the realm's address and not the site's. One call
    // covers the three shapes: an absolute URL passes through, a protocol-relative
    // one takes the document's scheme, a relative one its directory. A value the URL
    // parser cannot place is left exactly as the author wrote it.
    //
    // `baseUrl` is the document's *base* when the page has one (`rewrite` below); the one
    // value still resolved against the document is the base tag's own href, because
    // `<base href="sub/">` says where the base sits relative to the page, not relative to
    // itself — resolving it against the base would double it (`/guide/sub/sub/`).
    const against = String((where && where.tag) || '').toLowerCase() === 'base' ? doc : base;
    let destination;
    try { destination = new URL(value, against).href; } catch { return value; }
    return url(destination, {where, ...typeFor(where)});
  };
}

// What a module's address is built for, wherever it is written.
const MODULE = {tag: 'script', attribute: 'src'};

// The body, rewritten according to what it is. A body whose kind is not a text
// format comes back as it went in — the caller decides what to do with bytes.
function rewrite({kind, text, baseUrl, url, style, frameStarter = ''}) {
  if (!isTextual(kind) || text === null || text === undefined) return text;
  const resolve = createResolver({baseUrl, url});
  // One extra rule for a script body, external or inline: it can name a proxy URL it read back at
  // runtime, and wrapping that again would build a realm inside a realm. `rewrite-js.cjs`
  // documents "the resolver declines its own output" as the contract, and this is where it is
  // honoured — as one function handed to both bodies, so an inline module and the same module
  // served as a file cannot disagree about it.
  // A module is one module however it is reached, and the browser tells modules apart by address:
  // `import './a.js'` has to be spelled exactly as `<script type="module" src="a.js">`, a
  // `modulepreload` and an import map spell it, or the page runs the file twice.
  const scriptResolve = value => alreadyProxied(value) ? value
    : /^data:/i.test(value) ? dataModule(value) : resolve(value, MODULE);
  // A module that is its own address: nobody fetches it from us, and its imports are addresses too.
  const dataModule = value => {
    const found = DATA_SCRIPT.exec(value), written = found && dataText(value.slice(found[0].length), !!found[1]);
    if (!written) return value;
    const running = rewriteJs(written, {baseUrl, sourceType: 'module', resolve: scriptResolve});
    return running === written ? value : 'data:text/javascript;charset=utf-8,' + encodeURIComponent(running);
  };
  if (kind === 'page') {
    // A `<base href>` moves where every relative in the document lands: a browser resolves them
    // against the base URL, and the engine being replaced resolves a served page the same way
    // (`PageProcessor` takes the first base element's href as the page's `baseUrl`). Measured on
    // angular.dev — `<base href="/">` at `/guide/components` — a served relative rewritten
    // against the document asked the door for `/guide/x.png` where the site means `/x.png`.
    // Inline *scripts* stay on the document: an inline module's own address is the document's
    // URL, base or not, which is what `baseUrl` has always meant here.
    const baseHref = firstBaseHref(text);
    let pageResolve = resolve;
    if (baseHref) {
      try {
        pageResolve = createResolver({baseUrl: new URL(baseHref, baseUrl).href, documentUrl: baseUrl, url});
      } catch { /* a base the URL parser cannot place leaves the document as the base */ }
    }
    // The document's own inline scripts resolve against the *document*, which is what `baseUrl`
    // is here, and are told which grammar they are (`type="module"`) by `rewrite-html.cjs`, which
    // is the only thing that has read the tag.
    const options = {style, baseUrl, keep: true,
      script: (js, where) => rewriteJs(js, {baseUrl, sourceType: where.sourceType, resolve: scriptResolve})};
    // A frame whose document is written in the attribute: its base is this document's unless it names
    // one, and it opens with the script that gives it a runtime (`engine/client/frame-runtime.js`).
    const frameDocument = (at, html) => {
      let inner = at;
      const base = firstBaseHref(html);
      if (base) try { inner = createResolver({baseUrl: new URL(base, baseUrl).href, documentUrl: baseUrl, url}); } catch { /* as above */ }
      return spliceFirst(rewriteHtml(html, {...options, url: inner, srcdoc: nested => frameDocument(inner, nested)}), frameStarter);
    };
    return rewriteHtml(text, {...options, url: pageResolve, srcdoc: frameStarter ? html => frameDocument(pageResolve, html) : null});
  }
  if (kind === 'css') return rewriteCss(text, resolve);
  if (kind === 'script') return rewriteJs(text, {baseUrl, resolve: scriptResolve});
  // text and manifest are not URL-bearing formats.
  return text;
}

// The client bundle, in the order a page needs it. Each file publishes a UMD global
// and the next one looks for it, so the order is a contract rather than a preference:
// the codec first, then the shims, then `engine-api.js` — which installs
// `window.__vtEngine` the moment it runs, so the seam exists before the installer and
// the page's first script do — then `bootstrap.js`, which is the installer: it looks
// for its shims, takes the codec off the window, and installs itself. Five entries live
// outside `engine/client/` (`native-client.cjs` reads every entry from that directory, hence
// the `../`), and every one of them is there because the door and the page share it: the codec
// is one implementation of the wire format for two runtimes, so a descriptor change cannot reach
// one side and miss the other; `realm-host.js` is one implementation of the realm digest — the
// registry's `recover()` and a page's address book must disagree about nothing, which is what
// the `Wrong realm host` refusal depends on; and the HTML scanner is one implementation of the
// URL-attribute rule for served bytes and runtime markup alike. `engine/client-bundle.test.js` pins
// this against the files themselves — including running them the way a browser does,
// with no module system — because a renamed global breaks a page in a browser and no
// Node test would notice.
//
// The three that arrive for the HTML sink sit next to each other, dependencies first, because
// concatenation order *is* load order. `rewrite-js` is deliberately not among them: it carries a
// parser, so a page fetches it only when it is about to run a string (`native-client.cjs`,
// `rewriterSource`).
const CLIENT_BUNDLE = ['frame-runtime.js', '../url-codec.cjs', '../../realm-host.js', 'realm.js', 'dom-urls.js', 'fetch-shim.js', 'cookie.js',
  'referrer-shim.js', 'document-uri.js',
  'js-helpers.js', 'realm-map.js', 'history-shim.js', 'worker-shim.js',
  '../srcset.cjs', '../rewrite-css.cjs', '../rewrite-html.cjs', 'html-sink.js', 'css-sink.js', 'code-sink.js', 'message-shim.js',
  'performance-shim.js', 'socket-shim.js', 'sri-shim.js', 'function-source.js', 'engine-api.js', 'bootstrap.js'];

/**
 * The `<script>` sources to splice into a document: **one** URL, because the gateway
 * concatenates `CLIENT_BUNDLE` and serves it the way it already serves `/__vt/bridge.js`
 * — one request instead of one per file on a phone over a tunnel, and the concatenation order is
 * the contract above rather than a list to keep in step with it. `prefix` is where the
 * gateway answers it (Lite's own `/__vt/…` routes, at the door); the bundle's order is not
 * the gateway's to decide.
 */
function clientBundle({prefix = '/__vt/engine'} = {}) {
  return [prefix + '/client.js'];
}

// `url` is required: the gateway owns the session, the realm host and the window, so it
// binds its own proxy-URL builder rather than having this one guess.
function createNativeEngine({url, injectables, fetch} = {}) {
  if (typeof url !== 'function') throw new Error('the native engine needs a proxy-URL builder');
  return {
    name: 'native',
    // The address every import of this module is given, so the module is one wherever it is named.
    moduleUrl: destination => url(destination, {where: MODULE, ...typeFor(MODULE)}),
    // Part 1 of the four: the wire format, so a caller can also read a proxy URL
    // back (a tab's address, a probe, a URL a page handed back to us).
    codec,
    url,
    kind: resourceKind,
    charsetOf,
    decode: (bytes, charset) => decoderFor(charset).decode(bytes),
    rewrite: options => rewrite({...options, url}),
    // The client bundle that has to exist before a page can run: the realm shim that
    // virtualises `location`, the URL properties and their attribute pair,
    // `fetch`/`XMLHttpRequest`, `document.cookie`, `pushState`/`replaceState`, worker
    // construction and both ends of `postMessage` in place of the old engine's in-page
    // sandbox. A classic worker gets
    // the bundle by a banner the door puts in front of its bytes (`native-serve.cjs`), a
    // blob worker by one the construction shim puts in front of its source; the module
    // worker's runtime is still the door's old coupling.
    injectables: injectables ?? (() => clientBundle()),
    // Upstream I/O through Lite's own guarded egress, which is the other half of
    // request-path.cjs and lands with the adapter that owns a connection.
    fetch: fetch ?? (request => {
      throw new Error(`the native engine cannot fetch ${request && request.url} yet (engine/adapter.cjs)`);
    }),
  };
}

module.exports = {createNativeEngine, createResolver, rewrite, isNonRequest, codec, CLIENT_BUNDLE, clientBundle};
