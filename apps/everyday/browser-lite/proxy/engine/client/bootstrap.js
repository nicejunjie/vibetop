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
  // window. Everything else the shims need is built from those three. That is the
  // difference from the engine being replaced, whose client asks the server for a
  // payload before it can answer a question about its own address.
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
  // skipping it rather than being thrown at.
  //
  // The return value is a report, not a handle to hold: `installed` and `skipped` are
  // what a diagnostics panel and a failing page both read, and a shim that silently
  // missed an interface should show up as a line in that report rather than as a site
  // that behaves oddly on one browser.

  function createClientBundle({globals, codec, sessionId, windowId} = {}) {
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
      ['vibetopWorker', 'createWorkerShim']];
    const missing = SHIMS.filter(([namespace, name]) => typeof (globals[namespace] || {})[name] !== 'function')
      .map(([namespace]) => namespace);
    if (missing.length) throw new Error('the client bundle needs its shims loaded first: ' + missing.join(', '));
    const createRealm = globals.vibetopRealm.createRealm;
    const createDomUrls = globals.vibetopDomUrls.createDomUrls;
    const createFetchShim = globals.vibetopFetchShim.createFetchShim;
    const createCookieShim = globals.vibetopCookie.createCookieShim;
    const createJsHelpers = globals.vibetopJsHelpers.createJsHelpers;
    const createHistoryShim = globals.vibetopHistory.createHistoryShim;
    const createWorkerShim = globals.vibetopWorker.createWorkerShim;

    // A blob worker's own `location` is the blob URL, which the codec cannot read back,
    // so the banner `worker-shim.js` puts in front of its source names the document
    // instead — that address wins over `location`, and everything else (a page, a
    // classic worker the door served at a proxy URL) still reads its own address.
    const physical = String((globals.__vtWorker && globals.__vtWorker.physical) || globals.location.href);
    const parsed = codec.parseProxyUrl(physical);
    if (!parsed || !parsed.destUrl)
      throw new Error('the client bundle needs a proxied document address, not ' + physical);
    const session = sessionId || parsed.sessionId;
    const window = windowId || parsed.windowId;
    const proxy = parsed.proxy || {};

    // The one place a destination becomes an address the browser can request. Every
    // shim gets this, so every shim's URLs carry the same session and window.
    function url(destination, options) {
      return codec.proxyUrl(destination, Object.assign({
        sessionId: session,
        windowId: window,
        proxyProtocol: physical.split(':')[0] + ':',
        proxyHostname: proxy.hostname,
        proxyPort: proxy.port,
      }, options || {}));
    }

    const realm = createRealm({
      physical,
      destination: parsed.destUrl,
      proxy: destination => url(destination, {resourceType: null}),
      navigate: address => { globals.location.href = address; },
    });

    const domUrls = createDomUrls({realm, url: destination => url(destination), parse: codec.parseProxyUrl});
    const fetchShim = createFetchShim({realm, url, parse: codec.parseProxyUrl, Credentials: codec.Credentials});
    // Cookies need a `document`, which a worker does not have: the shim reads the native
    // accessor in order to shadow it, so it is constructed only where there is one to read.
    // Skipping is a line in the report, not an exception — the bundle runs in a worker-ish
    // context too, and "this window has no document" is not a failure of the bundle.
    const cookies = globals.document ? createCookieShim({realm, document: globals.document, sessionId: session}) : null;

    // The globals a rewritten script body names. Installed unconditionally, because the
    // rewrite is a server-side decision the page cannot see: if this document's script was
    // rewritten, `__vt$top(top)` is already in it, and a missing helper is a ReferenceError on
    // the page's first statement rather than a graceful nothing.
    const jsHelpers = createJsHelpers({realm, url, globals});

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
    const workerShim = createWorkerShim({
      realm, url, parse: codec.parseProxyUrl, isProxiable: domUrls.isProxiable,
      moduleType: codec.resourceTypeString({isScript: true, isWorkerModule: true}),
      scriptType: codec.resourceTypeString({isScript: true}),
      bundleUrl: (globals.document && globals.document.currentScript && globals.document.currentScript.src) || null,
    });

    const dom = domUrls.patchAll(globals);
    const attrs = domUrls.patchAttributes(globals);
    const net = fetchShim.patch(globals);
    const jar = cookies ? cookies.patch(globals) : {patched: [], skipped: ['document.cookie']};
    const names = jsHelpers.patch(globals);
    const hist = historyShim.patch(globals);
    const workers = workerShim.patch(globals);

    return {
      realm, domUrls, fetchShim, cookies, jsHelpers, historyShim, workerShim,
      destination: parsed.destUrl,
      session, window,
      installed: dom.patched.concat(attrs.patched, net.patched, jar.patched, names.patched, hist.patched, workers.patched),
      skipped: dom.skipped.concat(attrs.skipped, net.skipped, jar.skipped, names.skipped, hist.skipped, workers.skipped),
    };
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
