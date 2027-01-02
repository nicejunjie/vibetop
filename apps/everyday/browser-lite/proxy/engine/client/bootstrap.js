(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopClient=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The client bundle, as an installer: given a window and the codec, put the realm
  // in front of the page and say what was installed.
  //
  // WHY THE DOCUMENT'S OWN ADDRESS IS ENOUGH
  //
  // A browser that opened a proxied page is sitting on a proxy URL — that is what the
  // wire format is: `https://<realm>:<port>/<session~tab~relay>[!type]…/<destination>`.
  // So the bundle does not need to be told where it is: it parses its own
  // `location.href`, and out come the document's destination, its session and its
  // window. Almost everything the shims need is built from those three, and that is the
  // difference from the engine being replaced, whose client asks the server for a
  // payload before it can answer a question about its own address.
  //
  // ONE FACT IS NOT IN THE ADDRESS: whose bytes a *second* origin's URL names. A realm
  // host is a digest of the context and the origin, so the host the page is standing on
  // answers "where am I" and not "where does the CDN live" — and the door refuses a URL
  // that asks the second question of the first answer. So the door sends one small config
  // (`/__vt/engine/config.js`, read as `window.__vtClientConfig`) and `realm-map.js` does
  // the rest locally. A page with no config still works exactly as it did: every URL on
  // its own realm, which is what a page wrote before any of this existed.
  //
  // WHEN IT RUNS, AND WHAT IT DOES NOT DO
  //
  // It decides *when* to run, by running: the foot of this file calls itself on the
  // window that carries the codec. The measured failure this closes is a page where
  // the bundle had loaded and `__vtEngine` existed while `fetch` was still
  // `[native code]` — an installer that only exports itself installs nothing, and a
  // page has no codec to call it with. The *where* is still decided for it: the
  // `<script>` tags that `engine/inject.cjs` splices before the page's own first
  // script are what order this against the document; by the time this runs, `window`
  // is real and the page has read nothing yet. Whether *this* window is a realm
  // document at all is the address read argued a few lines above — the same
  // `location.href` answers "where am I" and "install here?" — and a window sitting
  // on any other address (Lite's own shell) is reported, not thrown at.
  //
  // Workers *are* installed here (`engine/client/worker-shim.js`): the construction half
  // wherever `Worker` exists, the `importScripts` half wherever a classic worker runs —
  // which includes this bundle itself, since the door puts it in front of a classic
  // worker's bytes and a blob worker imports it before its own code. It is installed
  // here rather than somewhere else so that "what the bundle does" has one answer.
  // `history.pushState`/`replaceState` *are* installed
  // here (`engine/client/history-shim.js`), and so is the attribute pair
  // (`Element.prototype.setAttribute`/`getAttribute` from `dom-urls.js`), because a
  // framework that writes `setAttribute('href', …)` or routes with `pushState` is not
  // doing anything exotic. `document.cookie` *is* installed here: a realm's cookies
  // live in the server's jar, so a page's view of them is a shim's job and not the
  // browser's, and a window with no `document` (a worker, or a bare VM) is reported as
  // skipping it rather than being thrown at. `document.referrer` is installed for the same
  // reason and with the same guard: the browser answers it in realm currency — the whole proxy
  // address of the referring page — and a page comparing that with `location.origin` is
  // comparing a realm host with a site origin (`engine/client/referrer-shim.js`). And so are the
  // document's own three addresses (`document.URL`, `documentURI`, `baseURI`), realm-currency for the
  // same reason and answered from the realm so that a `pushState` moves them; a page composes API
  // endpoints out of those, so a realm host in one comes back as a URL the door refuses
  // (`engine/client/document-uri.js`). And so is `postMessage`, in both directions
  // (`engine/client/message-shim.js`): the address a page posts to and the origin it reads
  // back are realm-currency values wearing site-currency clothes, and an iframe that
  // compares the two is an iframe that never gets its program.
  //
  // The return value is a report, not a handle to hold: `installed` and `skipped` are
  // what a diagnostics panel and a failing page both read, and a shim that silently
  // missed an interface should show up as a line in that report rather than as a site
  // that behaves oddly on one browser.

  // The door's JavaScript pass, for text the page is about to run (`js-helpers.js`, `code`). The
  // page is blocked inside its own `eval` when it is asked for, so the request is synchronous —
  // once per document at most, and cached by the browser after the first. The natives are taken now, before
  // the network shim patches them: this address is Lite's own and has no site behind it.
  function rewriterLoader(globals, physical, cap) {
    const Request = globals.XMLHttpRequest, compile = globals.Function;
    if (typeof Request !== 'function' || typeof compile !== 'function') return null;
    // A sandboxed frame is an origin of its own: the door's cookie does not travel with what it asks,
    // so it shows the tab's capability instead. Read now, because the bridge answers `origin` with the site's.
    const opaque = globals.origin === 'null';
    const {open, send} = Request.prototype;
    let loaded;
    return () => {
      if (loaded) return loaded;
      const request = new Request(), at = new URL('/__vt/engine/rewriter.js', physical);
      if (opaque) at.searchParams.set('cap', cap || '');
      open.call(request, 'GET', at.href, false);
      send.call(request);
      return request.status === 200 ? loaded = compile(request.responseText)() : null;
    };
  }

  /**
   * `parent` is given for a frame the page made (`about:blank`, `srcdoc`): what the document that
   * made it hands over instead of the door — `{kit, physical, site, config, bundleUrl, loadRewriter}`.
   */
  function createClientBundle({globals, codec, sessionId, windowId, parent = null} = {}) {
    const kit = parent ? parent.kit : globals;
    if (!globals || !globals.location) throw new Error('the client bundle needs a window with a location');
    if (!codec || typeof codec.proxyUrl !== 'function' || typeof codec.parseProxyUrl !== 'function')
      throw new Error('the client bundle needs the URL codec');
    // Each shim publishes a namespace (`root.vibetopRealm = {createRealm, …}`), because
    // the bundle is these files concatenated in order and a page has no module system.
    // The namespaces are named in the failure, because the failure is a missing
    // `<script>` and the message should say which one.
    const SHIMS = [['vibetopRealm', 'createRealm'], ['vibetopDomUrls', 'createDomUrls'],
      ['vibetopFetchShim', 'createFetchShim'], ['vibetopCookie', 'createCookieShim'],
      ['vibetopJsHelpers', 'createJsHelpers'], ['vibetopHistory', 'createHistoryShim'],
      ['vibetopWorker', 'createWorkerShim'],
      // Not a shim with a `create`, but the same kind of dependency: the door's scanners, which
      // the two sinks below run over the markup and the CSS a page hands the browser at runtime.
      ['vibetopRewriteHtml', 'rewriteHtml'], ['vibetopHtmlSink', 'createHtmlSink'],
      ['vibetopRewriteCss', 'rewriteCss'], ['vibetopCssSink', 'createCssSink'],
      ['vibetopMessageShim', 'createMessageShim'], ['vibetopReferrer', 'createReferrerShim'],
      ['vibetopCodeSink', 'createCodeSink'], ['vibetopDocumentUri', 'createDocumentUri'], ['vibetopPerformance', 'createPerformanceShim'],
      ['vibetopSocketShim', 'createSocketShim'], ['vibetopSri', 'createSriShim'], ['vibetopFunctionSource', 'patch'],
      ['vibetopFrameRuntime', 'starter']];
    const missing = SHIMS.filter(([namespace, name]) => typeof (kit[namespace] || {})[name] !== 'function')
      .map(([namespace]) => namespace);
    if (missing.length) throw new Error('the client bundle needs its shims loaded first: ' + missing.join(', '));
    const createRealm = kit.vibetopRealm.createRealm;
    const createDomUrls = kit.vibetopDomUrls.createDomUrls;
    const createFetchShim = kit.vibetopFetchShim.createFetchShim;
    const createCookieShim = kit.vibetopCookie.createCookieShim;
    const createJsHelpers = kit.vibetopJsHelpers.createJsHelpers;
    const createHistoryShim = kit.vibetopHistory.createHistoryShim;
    const createWorkerShim = kit.vibetopWorker.createWorkerShim;
    const createHtmlSink = kit.vibetopHtmlSink.createHtmlSink;
    const createCssSink = kit.vibetopCssSink.createCssSink;
    const createMessageShim = kit.vibetopMessageShim.createMessageShim;
    const createReferrerShim = kit.vibetopReferrer.createReferrerShim;
    const createDocumentUri = kit.vibetopDocumentUri.createDocumentUri;
    const createPerformanceShim = kit.vibetopPerformance.createPerformanceShim;
    const createSocketShim = kit.vibetopSocketShim.createSocketShim;
    const createSriShim = kit.vibetopSri.createSriShim;
    const createCodeSink = kit.vibetopCodeSink.createCodeSink;
    const frames = kit.vibetopFrameRuntime;
    const rewriteHtml = kit.vibetopRewriteHtml.rewriteHtml;
    const rewriteCss = kit.vibetopRewriteCss.rewriteCss;

    // A blob worker's own `location` is the blob URL, which the codec cannot read back,
    // so the banner `worker-shim.js` puts in front of its source names the document
    // instead — that address wins over `location`, and everything else (a page, a
    // classic worker the door served at a proxy URL) still reads its own address.
    const ownAddress = String((globals.__vtWorker && globals.__vtWorker.physical) || globals.location.href);
    // A frame the page made has no address of its own. It stands where its parent does, and a frame
    // that may not see its parent still knows its base, which is the parent's.
    const unaddressed = /^about:/.test(ownAddress);
    const physical = parent ? parent.physical : unaddressed ? String(globals.document.baseURI) : ownAddress;
    const parsed = codec.parseProxyUrl(physical);
    if (!parsed || !parsed.destUrl)
      throw new Error('the client bundle needs a proxied document address, not ' + physical);
    const session = sessionId || parsed.sessionId;
    // An address is ours only with our session in it. Picture services write others the same way,
    // `https://images.example/400x,sig=/https://main.example/cover.jpg`, and those are a site's own.
    const readAny = codec.parseProxyUrl;
    codec = Object.assign({}, codec, {parseProxyUrl: value => {
      const read = readAny(value);
      return read && read.sessionId === session ? read : null;
    }});
    const window = windowId || parsed.windowId;
    const proxy = parsed.proxy || {};
    // The type string a frame's `src` carries (`dom-urls.js` passes it, `url` below reads it).
    const frameType = codec.resourceTypeString({isIframe: true});

    // Which realm host *another* origin's bytes live on. The address above is enough to know
    // where this document is served; it says nothing about a second origin, and a realm host is
    // a claim about whose bytes a request wants — so a cross-origin URL written on this page's
    // own host is refused by the door before it dials (`recover()`'s `Wrong realm host`,
    // measured as the fixture's CORS 403 and as a worker's cross-origin `importScripts`). The
    // door hands a document realm the digest ingredients once, at `/__vt/engine/config.js`, and
    // `realm-map.js` names hosts locally from then on: rewriting is synchronous, and asking per
    // origin is what blocked weather.com for ~14 s on the engine being replaced.
    //
    // Absent config (a worker the door bannered but did not configure, a realm the door gave no
    // key to, an already-open tab holding an older bundle) the map is not built and every URL
    // keeps today's answer: the document's own host. That is the known 403, not a new one.
    const config = (parent ? parent.config : globals.__vtClientConfig) || null;
    // The door builds `config.self` from the config request's own window, and that request's
    // `Referer` can reach the door trimmed to a bare origin — leaving the mapping's window with
    // no tab token. The tab is the one part of a `windowId` that is the same for this document
    // and every realm it names, and this document's own address always carries it, so fill it
    // in here rather than trust the config to have kept it. Without it a cross-origin link
    // built from `self` reaches the door with an empty tab, which the navigation gate reads as
    // an unknown tab and refuses: measured 2026-12-30 as a Google search result (a `/url` bounce
    // to another site) landing on `Browser request unavailable`, while the same site opened from
    // the toolbar opened fine because the toolbar's own address carried the tab.
    let self = config && config.self;
    if (self && self.windowId && window) {
      const own = String(window).split('~')[1];
      const parts = String(self.windowId).split('~');
      if (own && !parts[1]) self = {...self, windowId: [parts[0], own, ...parts.slice(2)].join('~')};
    }
    const realms = kit.vibetopRealmMap && typeof kit.vibetopRealmHost === 'function'
      ? kit.vibetopRealmMap.createRealmMap({realmHost: kit.vibetopRealmHost,
        key: config && config.resourceKey, affixes: config && config.realmHost,
        documentOrigin: config && config.documentOrigin, self})
      : null;

    // The realm to address `destination` at, or null for "the one this page is standing on" —
    // which includes this page's own origin, where the parsed address is already exact and
    // re-writing it from the config could only add a `:443` nobody asked for.
    function realmOf(destination) {
      if (!realms || !config || !config.documentOrigin) return null;
      let target = null;
      try { target = new URL(destination); } catch { return null; }
      // A destination the registry cannot speak about has no realm of its own, which is the
      // door's rule too (`realm-url.cjs` hands an `about:` destination to the codec unmapped,
      // and `WEB_SCHEME` there is the same list). It matters because `origin` answers the
      // *string* `'null'` for a URL with an opaque origin — `about:blank` above all — and
      // digesting that string as if it named a site invented a realm host the door had never
      // heard of: measured 2026-12-30 as a blank frame refused with 27 bytes of text, on a
      // host absent from the registry's own state file.
      if (!/^https?:$|^wss?:$/.test(target.protocol)) return null;
      if (target.origin === config.documentOrigin) return null;
      const mapped = realms.forOrigin(target.origin);
      if (!mapped || !mapped.physical) return null;
      let host = null;
      try { host = new URL(mapped.physical); } catch { return null; }
      const addressed = {proxyHostname: host.hostname, proxyPort: host.port || (host.protocol === 'https:' ? '443' : '80')};
      // The tab is the same tab whoever owns the bytes, so the window travels — but a map that
      // has no document to belong to (no `self`) must not answer the door's window with `null`.
      if (mapped.windowId) addressed.windowId = mapped.windowId;
      return addressed;
    }

    // The one place a destination becomes an address the browser can request. Every
    // shim gets this, so every shim's URLs carry the same session and window — and a
    // cross-origin one carries the realm it belongs to.
    //
    // A frame's `src` is the exception, and is named on *this* page's host instead. The
    // child realm's address is not the destination origin alone: it is the destination
    // digested with the child context — this document's context, plus the trip across
    // site — and the context token is signed, so the page cannot compute that host
    // synchronously. It hands the frame to the door standing on its own realm; the door
    // mints the child address and 302s the frame to it (`bindChildFrame`, gateway.cjs),
    // admitting the follow-up on the grant it just recorded. Measured 2026-12-30 the
    // other way: CodePen's Result pane names `cdpn.io` from a script, and digested at
    // the destination's own realm it arrived as a cross-site iframe the gate refused —
    // five frames on this engine where the engine being replaced loads six.
    function url(destination, options) {
      const framed = !!(options && options.resourceType === frameType);
      return codec.proxyUrl(destination, Object.assign({
        sessionId: session,
        windowId: window,
        proxyProtocol: physical.split(':')[0] + ':',
        proxyHostname: proxy.hostname,
        proxyPort: proxy.port,
      }, (framed ? null : realmOf(destination)) || {}, options || {}));
    }

    // The same address read the other way: what a URL written on this page *means* as a site
    // address. The codec cannot answer it alone, because the answer needs this document's own
    // destination — which is why it is the installer's job and not the codec's. A value that
    // is not a URL is returned as written, because the caller that reads it (`client-bridge.js`
    // rewriting a `poster` or a media-artwork `src`) treats a failure as "leave this attribute
    // alone", and inventing an address for `#blur` would be worse than leaving it.
    function resolveUrlAsDest(value) {
      try { return new URL(String(value), parsed.destUrl).href; } catch { return String(value); }
    }

    // One step further than the read above: an address that is *ours* — one this bundle built —
    // answers the site address it stands for. The DOM URL getters read through this every day;
    // the performance shim gets it too, because the browser's own record of how the document
    // arrived is a proxy URL and the page reading it has never heard of realms
    // (`engine/client/performance-shim.js`).
    function readAsDestination(value) {
      try {
        const proxied = codec.parseProxyUrl(String(value));
        if (proxied && proxied.destUrl) return proxied.destUrl;
      } catch { /* not one of ours, and not a URL — the read below decides */ }
      return resolveUrlAsDest(value);
    }

    // The document's base URL, which a `<base href>` moves. The capture is the browser's own
    // `Node.baseURI` getter, taken here because `document-uri` shadows that read further down
    // and the realm's resolver is built on the native one. A served `<base href>` reaches the
    // browser already proxied (the HTML pass rewrites `base.href`), so the browser's answer is
    // one of ours and translates to the site address the base stands for; a document with no
    // base answers this document's own *loaded* address, which is reported as no base at all —
    // `pushState` moves the site address and not the realm's physical one, and with no base in
    // play it is the address `resolve` must keep following.
    const nativeBaseURI = (() => {
      const proto = globals.Node && globals.Node.prototype;
      const found = proto && Object.getOwnPropertyDescriptor(proto, 'baseURI');
      return found && typeof found.get === 'function' ? found.get : null;
    })();
    function documentBaseHref() {
      if (!nativeBaseURI || !globals.document) return null;
      let raw = null;
      try { raw = nativeBaseURI.call(globals.document); } catch { return null; }
      if (!raw) return null;
      let site = String(raw);
      try { const ours = codec.parseProxyUrl(site); if (ours && ours.destUrl) site = ours.destUrl; } catch { /* not one of ours */ }
      return site === parsed.destUrl && !unaddressed && !parent ? null : site;
    }

    // Where a frame the page made really is: `about:srcdoc`, or after `document.open()` its parent's address.
    function liveAddress() {
      const raw = String(globals.location.href), ours = codec.parseProxyUrl(raw);
      return ours && ours.destUrl ? ours.destUrl : raw;
    }
    const pageMade = unaddressed || !!parent;
    // A frame that moves itself is still a frame: without the type the door takes it for the tab.
    const framed = pageMade || String(parsed.resourceType || '').includes(frameType);

    const realm = createRealm({
      physical,
      destination: pageMade ? liveAddress() : parsed.destUrl,
      live: pageMade ? liveAddress : null,
      site: () => parent ? parent.site() : parsed.destUrl,
      proxy: destination => url(destination, {resourceType: framed ? frameType : null}),
      // `replace` keeps the entry it stands on and `reload` fetches even an address that carries a
      // fragment, neither of which assigning `href` does.
      navigate: (address, how = {}) => {
        if (how.reload) globals.location.reload();
        else if (how.replace) globals.location.replace(address);
        else globals.location.href = address;
      },
      // The physical address keeps everything but its fragment, so the browser stays put.
      fragment: (hash, how = {}) => {
        const here = globals.location;
        if (how.replace) here.replace(String(here.href).split('#')[0] + hash);
        else here.hash = hash;
      },
      base: documentBaseHref,
    });

    // The options are threaded rather than dropped because they carry a construct's type:
    // a frame's `src` has to say a frame is coming (`engine/client/dom-urls.js` says when).
    const domUrls = createDomUrls({realm, url: (destination, options) => url(destination, options),
      parse: codec.parseProxyUrl, iframeType: codec.resourceTypeString({isIframe: true}),
      eventsourceType: codec.resourceTypeString({isEventSource: true}),
      scriptType: codec.resourceTypeString({isScript: true}),
      srcset: kit.vibetopSrcset, code: (text, how) => jsHelpers.code(text, how),
      selector: kit.vibetopRewriteCss && kit.vibetopRewriteCss.rewriteSelector,
      frameDocument: value => htmlSink.frameDocument(value), withoutStarter: frames.withoutStarter,
      // A page in a `blob:` never passed the door: the bridge gives the frame the same page as `srcdoc`.
      frameAttribute: (element, name, value) => { if (typeof globals.vibetopFrameAttribute === 'function') globals.vibetopFrameAttribute(element, name, value); }});
    // Cookies need a `document`, which a worker does not have: the shim reads the native
    // accessor in order to shadow it, so it is constructed only where there is one to read.
    // Skipping is a line in the report, not an exception — the bundle runs in a worker-ish
    // context too, and "this window has no document" is not a failure of the bundle.
    // A sandboxed document has no cookies, and the browser is the one to say so.
    const cookies = globals.document && globals.origin !== 'null' ? createCookieShim({realm, document: globals.document, sessionId: session,
      thirdParty: !!(config && config.thirdParty), registrable: config ? config.registrable : undefined}) : null;
    const fetchShim = createFetchShim({realm, url, parse: codec.parseProxyUrl, Credentials: codec.Credentials, cookies});

    // `document.referrer`, which the browser answers in realm currency: the referring page's whole
    // proxy address, session and signed capability included. The rule is Lite's own and the same on
    // both engines — a proxied referrer reads as the page it stands for, anything else as nothing,
    // so a tab opened from Lite's UI reads like a typed address (`engine/client/referrer-shim.js`).
    // Like the cookie shim it needs a `document`, and a worker is a skipped line rather than a throw.
    const referrer = globals.document ? createReferrerShim({document: globals.document, parse: codec.parseProxyUrl}) : null;

    // The document's own three addresses (`document.URL`, `documentURI`, and `Node.baseURI`), which
    // the browser answers in realm currency for a document it opened at a proxy URL. Unlike the two
    // above this is constructed even where there is no `document`, because the reads are patched on
    // `Document`/`Node` prototypes and a worker has neither — which arrives as three skipped lines
    // rather than as a bundle that refuses to install. It answers from the realm rather than by
    // translating the raw value, so a `pushState` moves the address a page reads next
    // (`engine/client/document-uri.js`).
    const documentUri = createDocumentUri({globals, realm, parse: codec.parseProxyUrl, registrable: config ? config.registrable : undefined});

    // What the browser remembers about how this document arrived (`engine/client/performance-shim.js`).
    // The navigation timing entry is the browser's own record of the address it navigated to — the
    // whole proxy URL for a realm document — and analytics code validates it as the site's entry
    // address: measured 2026-12-30, ChatGPT's `page-view` telemetry answered `400 Invalid app entry
    // URL` to the realm host where the engine being replaced, recording the site address, got a 204.
    // Only the navigation entry is translated; resource entries answer proxy URLs on both engines.
    const performanceShim = createPerformanceShim({resolve: readAsDestination});

    // Subresource Integrity (`engine/client/sri-shim.js`). The door's HTML pass has already renamed
    // a served `integrity` out of the browser's way — the hash describes bytes the rewrite changed,
    // and WebKit refuses the script outright (measured on cloudflare.com and epicgames.com) — and
    // this shim is the runtime half: an `s.integrity = …` or `setAttribute('integrity', …)` from a
    // CDN loader lands on the stored attribute instead of re-arming enforcement of a stale hash.
    // It patches after `domUrls.patchAttributes`, so its wrappers sit on top of that module's.
    const sriShim = createSriShim({globals});

    // The globals a rewritten script body names. Installed unconditionally, because the
    // rewrite is a server-side decision the page cannot see: if this document's script was
    // rewritten, `__vt$top(top)` is already in it, and a missing helper is a ReferenceError on
    // the page's first statement rather than a graceful nothing.
    const loadRewriter = parent ? parent.loadRewriter : rewriterLoader(globals, physical, String(window).split('~')[2]);
    const jsHelpers = createJsHelpers({realm, url, globals, parse: codec.parseProxyUrl, frameType,
      scriptType: codec.resourceTypeString({isScript: true}), loadRewriter,
      moduleText: address => /^\s*data:/i.test(address) ? kit.vibetopWorker.dataText(address)
        : (held => held && held.text)(kit.vibetopWorker.blobText(globals, address.trim()))});

    // The router's address book. It gets the bundle's plain builder — the same one a
    // clicked link uses, so a pushed address reloads through the same door — and the
    // codec's reader, so a browser-side traverse can be read back into the realm.
    const historyShim = createHistoryShim({realm, url, parse: codec.parseProxyUrl, globals});

    // Worker construction and `importScripts`. The bundle's own address goes in for the
    // blob banner: while this file runs, `document.currentScript` is the bundle's single
    // `<script src>`, and its `src` is already absolute — the one place the absolute URL
    // of the runtime is knowable without another route or another request. A context
    // without it (a worker, a bare VM) constructs blob workers unpatched rather than
    // guessing an origin.
    const bundleUrl = parent ? parent.bundleUrl : (globals.document && globals.document.currentScript && globals.document.currentScript.src)
      || (globals.__vtWorker && globals.__vtWorker.bundle) || null;
    const workerShim = createWorkerShim({
      realm, url, parse: codec.parseProxyUrl, isProxiable: domUrls.isProxiable,
      moduleType: codec.resourceTypeString({isScript: true, isWorkerModule: true}),
      scriptType: codec.resourceTypeString({isScript: true}),
      bundleUrl, config, code: (text, how) => jsHelpers.code(text, how), capability: String(window).split('~')[2] || '',
    });

    // Markup the page hands the parser *after* the door served the document
    // (`el.innerHTML = markdown(text)`). It gets the attribute builder rather than the plain
    // URL builder on purpose: a fragment's relative reference resolves against this document,
    // a `#fragment` is not a request, and a value that is already one of ours stays as it is —
    // which is what makes reading `innerHTML` back and assigning it again wrap nothing twice.
    // The scanner's `where` travels with it, so an `<iframe src>` written into a fragment says
    // it is a frame, exactly as the same tag in served markup does.
    const htmlSink = createHtmlSink({
      globals, rewriteHtml, rewriteCss, encodeAttributeValue: kit.vibetopRewriteHtml.encodeAttributeValue,
      url: (value, where) => domUrls.attributeFor(value, where), parse: codec.parseProxyUrl,
      code: jsHelpers.code,
      framePage: address => typeof globals.vibetopFramePage === 'function' ? globals.vibetopFramePage(address) : null,
      // The document of a frame starts with the script that gives it a runtime.
      startFrame: html => config && config.frame ? frames.spliceFirst(html, frames.starter(frames.frameLoaders({
        origin: new URL(physical).origin, document: realm.site, windowId: window, paths: config.frame}))) : html,
      firstBaseHref: kit.vibetopRewriteHtml.firstBaseHref,
    });

    // Script text the page puts into a `<script>` element itself (`engine/client/code-sink.js`).
    const codeSink = createCodeSink({code: jsHelpers.code,
      importMap: text => kit.vibetopRewriteHtml.rewriteImportMap(text, value => jsHelpers.moduleUrl(value))});

    // CSS the page hands the browser *after* the door served the stylesheets
    // (`new FontFace(name, src)`, `sheet.replaceSync(css)`, `el.style.background = …`, a
    // `<style>` filled with `textContent`). It gets the HTML sink's attribute builder for the
    // same reasons — a relative `url(/x.png)` has to resolve against this document and not
    // against the realm's address, and a value that is already ours stays as it is, which is
    // what makes reading a computed value back and writing it again wrap nothing twice — and
    // `{css: true}` travels with every value because a URL in a style says nothing about what
    // kind of resource it is (`adapter.cjs`'s `typeFor`), so it takes the document's own type
    // exactly as the same `url()` in a served sheet does.
    const cssSink = createCssSink({
      globals, rewriteCss, url: (value, where) => domUrls.attributeFor(value, where),
      parse: codec.parseProxyUrl,
    });

    // The page's `WebSocket` (`engine/client/socket-shim.js`). It gets the bundle's builder
    // like every other network sink — so a socket to a stranger's origin is addressed at the
    // stranger's realm and the door dials it — plus one thing no other sink needs: the
    // *connect* scheme, which is the realm's (`wss:` on an https page) whatever the
    // destination's socket scheme is, because the CSP lets sockets through only to realm
    // hosts and the plain-or-secure choice downstream is the door's `upgrade()` to make.
    const socketShim = createSocketShim({ownBase: !/^blob:/.test(String(globals.location.href)), 
      realm, url, parse: codec.parseProxyUrl,
      socketType: codec.resourceTypeString({ isWebSocket: true }),
      proxyProtocol: physical.split(':')[0] === 'https' ? 'wss:' : 'ws:',
    });

    // Both ends of `postMessage` (`engine/client/message-shim.js`). It is constructed with the
    // window alone and asked for nothing else, because the conversions belong to the bridge —
    // which realm, which relationship — and the bridge is spliced *after* this bundle. So the
    // shim patches the browser and then, at call time, asks the window whether the bridge has
    // defined its hooks yet: `vibetopPostMessage` for the address going out,
    // `vibetopMessageOrigin` for the one coming back, `vibetopMessageGate` to hold a dispatch
    // while a stranger's origin is looked up rather than block the page for it.
    const messageShim = createMessageShim({ globals, frame: !!parent });

    /**
     * The network sinks for a frame the page made for itself — the same `patch` over that frame's
     * own `fetch`, `XMLHttpRequest.prototype` and `Navigator.prototype`, which are that realm's
     * objects and so can be wrapped without touching this one's.
     *
     * WHY A FRAME THE PAGE MADE NEEDS THIS
     *
     * A library that does not trust the `fetch` it was handed goes and gets a native one, and the
     * way to get one is a throwaway `about:blank` iframe: `document.createElement('iframe')`,
     * append it, read `contentWindow.fetch`, remove it. Sentry's SDK does, which is how its
     * transport works, and on Excalidraw that meant every envelope POST left the door — measured
     * three per load, `DIRECT`, with no page call behind them in this document's `fetch` — while
     * the engine being replaced sent none, because its client runs in every frame rather than
     * only in the one the door served. The address is resolved against *this* document, which is
     * right: a blank frame inherits its base URL from the document that made it, so a relative
     * reference in it means the same page a relative reference here means.
     *
     * The markup, style and attribute sinks go with it: an editor writes its whole document into
     * such a frame (`contentDocument.write(html)`), and unpatched every link in it named the
     * realm's bare host and every script in it read the realm's `location`.
     */
    const foreign = {patched: [], skipped: [], failed: []};
    const adoptSinks = win => {
      // A frame the door served has its own runtime — or is on its way to have one, in which case
      // its bundle will wrap this `fetch` again, which is harmless: `translate` answers a URL that
      // is already ours unchanged, so a wrapped wrapper changes nothing.
      if (!win || adoptFrame(win) || win.__vtClient) return;
      const reports = [fetchShim, htmlSink, cssSink, codeSink].map(sink => sink.patch(win));
      reports.push(domUrls.patchAll(win), domUrls.patchAttributes(win));
      const report = {patched: [].concat(...reports.map(r => r.patched)), skipped: [].concat(...reports.map(r => r.skipped))};
      foreign.patched = foreign.patched.concat(report.patched);
      foreign.skipped = foreign.skipped.concat(report.skipped);
    };

    /**
     * Give a frame without an address of its own this whole runtime, as its own document would have
     * had it from the door. True when the frame has one: from here, or one it arrived with.
     */
    function adoptFrame(value) {
      const win = typeof globals.vibetopUnwrapWindow === 'function' ? globals.vibetopUnwrapWindow(value) : value;
      if (!win || win === globals) return false;
      try { if (!win.document || !/^about:/.test(String(win.location.href)) && !frames.marked(win)) return !!win.__vtClient; }
      catch { return false; }   // another origin's
      if (frames.marked(win)) return true;
      frames.reset(win);   // the blank document's, when this one took over its window
      if (win.__vtClient) return true;
      try {
        frames.installed(win, () => {
          for (const name of ['vibetopPostMessage', 'vibetopMessageOrigin', 'vibetopMessageGate', 'vibetopFrameAttribute'])
            win[name] = (...args) => typeof globals[name] === 'function' ? globals[name](...args) : fallback[name](...args);
          win.__vtClient = createClientBundle({globals: win, codec, sessionId, windowId,
            parent: {kit, physical, config, bundleUrl, loadRewriter, site: () => realm.site}});
          pageServices(win);
        });
        return true;
      } catch (error) {
        frames.reset(win);
        foreign.failed.push(String((error && error.message) || error));
        return false;
      }
    }
    // Until the bridge has loaded, what each hook stands in front of is the browser's own answer.
    const fallback = {vibetopMessageOrigin: physicalOrigin => physicalOrigin, vibetopMessageGate: () => false, vibetopFrameAttribute() {},
      vibetopPostMessage: (target, args, origin, send) => send.call(null, nativePost, target, ...args)};
    const nativePost = globals.__vtEngine && globals.__vtEngine.nativeMethods.postMessage;

    // What the bridge does for a served document and can do for this one too: new tabs, `_top` links.
    function pageServices(win) {
      const engine = () => globals.__vtEngine;
      if (typeof globals.open === 'function') win.open = function open(...args) { return globals.open(...args); };
      if (win.CookieStore) try {
        Object.defineProperty(win, 'cookieStore', {configurable: true, enumerable: true, get: () => globals.cookieStore});
      } catch { /* the browser's stays */ }
      // `document.open()` takes every listener off the window and its document, these included.
      const PROBE = 'vt-listening';
      let heard = false;
      const watch = () => {
        heard = false;
        win.dispatchEvent(new win.Event(PROBE));
        if (heard) return;
        win.addEventListener(PROBE, () => { heard = true; });
        win.__vtClient.watchMoves();
        const child = engine() && engine().vtChildFrame;
        if (typeof child === 'function') child(win);
      };
      watch();
      const proto = win.Document && win.Document.prototype;
      for (const name of ['open', 'write', 'writeln', 'close']) {
        const native = proto && proto[name];
        if (typeof native === 'function') proto[name] = {[name](...args) {
          const answer = native.apply(this, args);
          if (this === win.document) watch();
          return answer;
        }}[name];
      }
    }

    /**
     * A link or a form that moves a *frame* to another site: this one, or one it names. The door puts a
     * frame's new site in a realm of its own when the address says a frame is coming (`url` above), and
     * only the click knows which window its target is, so the address is written just before the browser
     * reads it and put back after.
     */
    const nativeSetAttribute = globals.Element && globals.Element.prototype && globals.Element.prototype.setAttribute;
    const nativeGetAttribute = globals.Element && globals.Element.prototype && globals.Element.prototype.getAttribute;
    const nativeListen = globals.EventTarget && globals.EventTarget.prototype && globals.EventTarget.prototype.addEventListener;
    const later = globals.setTimeout;
    function addressFrame(element, attribute, destination, target) {
      const document = globals.document, name = String(target || (document.querySelector('base[target]') || {}).target || '');
      const intoFrame = !name || /^_self$/i.test(name) ? framed
        : Array.prototype.some.call(document.querySelectorAll('iframe[name],frame[name]'), frame => frame.name === name);
      let to = null;
      try { to = new URL(destination); } catch { return; }
      if (!intoFrame || !/^https?:$/.test(to.protocol) || to.origin === new URL(realm.site).origin) return;
      const held = nativeGetAttribute.call(element, attribute);
      nativeSetAttribute.call(element, attribute, url(to.href, {resourceType: frameType}));
      later.call(globals, () => { if (held !== null) nativeSetAttribute.call(element, attribute, held); }, 0);
    }
    function addressForm(form, submitter) {
      const by = submitter && submitter.hasAttribute('formaction') ? submitter : form;
      addressFrame(by, by === form ? 'action' : 'formaction', domUrls.destinationOf(nativeGetAttribute.call(by, by === form ? 'action' : 'formaction')),
        submitter && submitter.getAttribute('formtarget') || form.getAttribute('target'));
    }
    function watchMoves() {
      if (!nativeListen || !globals.document) return;
      nativeListen.call(globals, 'click', event => {
        const link = event.defaultPrevented ? null : (event.composedPath ? event.composedPath() : [event.target])
          .find(node => node && node.nodeType === 1 && /^(?:a|area)$/.test(node.localName) && node.hasAttribute('href'));
        if (link) addressFrame(link, 'href', domUrls.destinationOf(nativeGetAttribute.call(link, 'href')), link.getAttribute('target'));
      });
      nativeListen.call(globals, 'submit', event => {
        if (!event.defaultPrevented && event.target && event.target.localName === 'form') addressForm(event.target, event.submitter);
      });
    }
    const formProto = globals.HTMLFormElement && globals.HTMLFormElement.prototype;
    const nativeSubmit = formProto && formProto.submit;   // fires no event
    if (typeof nativeSubmit === 'function') formProto.submit = function submit() {
      try { addressForm(this, null); } catch { /* as written */ }
      return nativeSubmit.apply(this, arguments);
    };
    if (!parent) watchMoves();

    // `hashchange` names both addresses, and the browser knows the realm's.
    const hashEvent = globals.HashChangeEvent && globals.HashChangeEvent.prototype;
    for (const name of ['oldURL', 'newURL']) {
      const found = hashEvent && Object.getOwnPropertyDescriptor(hashEvent, name);
      if (found && typeof found.get === 'function') Object.defineProperty(hashEvent, name, {
        configurable: true, enumerable: found.enumerable,
        get() { return readAsDestination(found.get.call(this)); },
      });
    }

    const dom = domUrls.patchAll(globals);
    const attrs = domUrls.patchAttributes(globals);
    const ctors = domUrls.patchConstructors(globals);   // EventSource/Audio read their URL argument natively
    const integrity = sriShim.patch(globals);   // after `attrs`: it wraps the attribute API that patched
    const net = fetchShim.patch(globals);
    const jar = cookies ? cookies.patch(globals) : {patched: [], skipped: ['document.cookie']};
    // The line the door puts before a script that came with cookies for this page (`native-cookie.cjs`).
    if (cookies) Object.defineProperty(globals, '__vt$cookies', {configurable: true, writable: true, value: copies => cookies.take(copies)});
    const names = jsHelpers.patch(globals, adoptSinks);
    if (!globals.document && typeof globals.importScripts === 'function') kit.vibetopWorker.hideNames(globals);
    const hist = historyShim.patch(globals);
    const workers = workerShim.patch(globals);
    const sockets = socketShim.patch(globals);
    const markup = htmlSink.patch(globals);
    const styles = cssSink.patch(globals);
    const code = codeSink.patch(globals);   // after both: its accessors shadow theirs on a script element
    const messages = messageShim.patch(globals);
    jsHelpers.handWindowsOut(messageShim.window, messageShim.managed, messageShim.to, messageShim.ancestor);
    const refs = referrer ? referrer.patch(globals) : {patched: [], skipped: ['document.referrer']};
    const uris = documentUri.patch(globals);
    const timings = performanceShim.patch(globals);
    const sources = kit.vibetopFunctionSource.patch(globals);

    // The seam Lite's own page code asks of an engine (`engine/client/engine-api.js`). The
    // bridge is spliced after this bundle and reads four URL names off it; until they are
    // bound each answers with a named error, so an installer that patched the window and
    // forgot the seam leaves a page whose media artwork, `poster` and link targets are still
    // being asked of a codec that never got told where it is.
    //
    // The builder handed over is the bundle's own `url`, not `codec.proxyUrl`: a URL the bridge
    // builds then carries this document's session, window and realm exactly as a rewritten
    // `<img src>` does. The bridge's own wrapper (`window.overrideGetProxyUrl`) is applied on
    // top of it at call time, which is what the old engine does to the same read — its
    // `utils.url.getProxyUrl` is a getter over a function whose last step is the very binding
    // that global reassigns — so the two engines answer a wrapped call the same way.
    const seam = parent ? null : globals.__vtEngine;
    if (seam && typeof seam.bindUrl === 'function') seam.bindUrl({
      // Resolved first, because the old engine's builder resolves too: the codec reads a
      // destination as written, and `/x/y` handed to it would come out as a proxy URL whose
      // destination is `/x/y` — a URL the door would refuse rather than a mistake.
      getProxyUrl: (destination, options) => url(resolveUrlAsDest(destination), options),
      parseProxyUrl: codec.parseProxyUrl,
      resolveUrlAsDest,
      parseResourceType: codec.parseResourceType,
    });

    const report = {
      realm, domUrls, fetchShim, cookies, jsHelpers, historyShim, workerShim, socketShim, htmlSink, cssSink, messageShim, referrer,
      documentUri, performanceShim, sriShim, adoptFrame, watchMoves,
      // A page worth reading, in two different ways: `realmMap === null` means the bundle did
      // not arrive complete (no map, no host digest), and `realmMap.local() === false` means
      // it did but no config reached this document — either way every stranger's URL is being
      // asked of this realm, and the door will refuse it. A diagnostics question, not a
      // failure to throw.
      realmMap: realms,
      destination: parsed.destUrl,
      session, window,
      installed: dom.patched.concat(attrs.patched, ctors.patched, integrity.patched, net.patched, jar.patched, names.patched, hist.patched,
        workers.patched, sockets.patched, markup.patched, styles.patched, code.patched, messages.patched, refs.patched, uris.patched, timings.patched, sources.patched),
      skipped: dom.skipped.concat(attrs.skipped, ctors.skipped, integrity.skipped, net.skipped, jar.skipped, names.skipped, hist.skipped,
        workers.skipped, sockets.skipped, markup.skipped, styles.skipped, code.skipped, messages.skipped, refs.skipped, uris.skipped, timings.skipped, sources.skipped),
      // Not a snapshot: frames are adopted as the page reaches them, so this object's two arrays
      // grow after the report is built, and a diagnostics read of `__vtClient.frames.patched`
      // answers what the page's own frames have been given *so far*. (`names.frames` is the
      // different number: how many getters the adoption is hooked on in this document.)
      frames: foreign,
    };

    // The engine has started, which on the path this replaces is the moment that engine's
    // client drains `window.rammerheadStartListeners` — after its own runtime is in place,
    // before the page's first script. Lite's page code waits for exactly this to install the
    // tab's history journal, hook link targets and report the first `{action:'ready'}`, so an
    // installer that installed everything and never said so left a page that worked and told
    // nobody: measured on GitHub, the realm moved, the page rendered, and the toolbar's address
    // box sat where it was while the frame posted nothing at all.
    if (seam && typeof seam.started === 'function') seam.started();
    return report;
  }

  // On a page — and now in a classic worker too, whose bundle the door prepends — the
  // installer runs the moment this file has run. Gated on the codec namespace, because
  // only the bundle's first entry puts one on the global: in Node (the `module` branch
  // above) and in a bare VM, nothing is defined. The global is `window` where there is
  // one and `self` where there is not, which is the same root every file in this bundle
  // publishes its namespace on — a dedicated worker has no `window`, and its realm is
  // exactly as real as a page's.
  // `createClientBundle` *throws* when the document's address is not a proxied one,
  // and a page must never lose its scripts to a shim bug, so the throw is caught and
  // the outcome published rather than propagated. The name is `__vtClient`:
  // `__vt`-prefixed like `__vtEngine` because it is Lite's own global and must not
  // collide with a page's, and deliberately not hung off `__vtEngine` because the
  // two answer different questions — `__vtEngine` says the seam exists, `__vtClient`
  // says what this bundle did to this document (`{installed, skipped}`, or `{error}`
  // when the installer refused) — so a diagnostics panel and the e2e check read the
  // second without re-deriving it from the first.
  const host = typeof window === 'object' ? window : (typeof globalThis === 'object' ? globalThis : null);
  if (host && typeof host.vibetopUrlCodec === 'object') {
    try {
      host.__vtClient = createClientBundle({ globals: host, codec: host.vibetopUrlCodec });
    } catch (error) {
      host.__vtClient = { error: String((error && error.message) || error) };
    }
  }

  return {createClientBundle};
});
