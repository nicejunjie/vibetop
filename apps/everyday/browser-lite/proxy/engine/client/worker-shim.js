(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopWorker=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // Worker construction and `importScripts`, seen from inside a realm.
  //
  // WHAT THIS IS FOR
  //
  // A page's `new Worker('/worker.js')` is a relative reference, and unpatched the
  // browser resolves it against the realm — the request arrives at the door as the bare
  // path `/worker.js` on the realm host, which is not a proxy URL, and the door refuses
  // it (measured 2026-12-30: the worker 403s were the last 403s in the native column's
  // log). Same rule `fetch-shim.js` follows for `fetch`: translate on the way out, read
  // the site address back on the way in. And a worker script that gets past the door
  // still runs untranslated bytes: `importScripts('http://site/dep.js')` inside it is a
  // bare site URL asked for by an HTTPS worker, which the browser blocks as mixed
  // content — so the worker global needs the same translation, and that is the second
  // half of this file.
  //
  // THE TWO HALVES, AND WHERE EACH RUNS
  //
  // The construction half installs where `Worker` exists — a page, and a worker that
  // spawned another worker. The `importScripts` half installs where `importScripts`
  // exists — a classic worker. A realm page has the first and not the second; a classic
  // worker the door served has both (its own `new Worker` is that worker-lab case where
  // a worker spawns a child by a relative URL). A module worker has neither, and that
  // is by choice, below.
  //
  // HOW THE WORKER GLOBAL GETS THE BUNDLE — THE MEASURED CHOICE
  //
  // The door injects the bundle into documents of kind `page` only, so a worker script
  // arrived with no shim at all. Two ways to fix that were on the table, and the
  // fixture decided between them because it contains both shapes:
  //
  //   * a **classic worker by URL** is fetched through the door, so the door can put a
  //     one-line banner in front of the bytes (`native-serve.cjs`): a relative
  //     `importScripts` of the bundle, which resolves against the worker's own proxy URL
  //     and lands on the door's static bundle route. No upload, no new route, and the
  //     bundle keeps one answer for "what does the bundle do".
  //   * a **blob worker** never reaches the door at all — the browser reads the blob
  //     from the page's own memory — so the construction shim wraps it here instead:
  //     read the source synchronously (the blob is local, and pages revoke the URL right
  //     after `new Worker` — the same reason `client-bridge.js` reads it synchronously),
  //     and re-blob it behind the same banner, plus the document's proxy address, which
  //     the worker needs because its own `location` is the blob URL and the realm cannot
  //     be read out of that.
  //
  // Construction-only was measured and is not enough: the fixture's worker source is
  // `importScripts("http://c.source-three.test/worker-import.js")`, an absolute site URL
  // the server pass does not touch (rewrite-js edits constructs, not string URLs), so a
  // worker that got its bytes but no shim still died on the mixed-content block.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // **`data:` workers.** ChatGPT's answer worker is one, and the old engine reads and
  // uploads its source; on this path a `data:` worker runs without the runtime until a
  // fixture asks for more. The guard that leaves it alone is `dom-urls.js`'s — passed in
  // by the installer rather than re-declared, because a third copy of the not-a-request
  // table is exactly the drift `dom-urls.test.js` exists to catch.
  //
  // **Option validation.** `credentials`, `name`, `type` validity and the
  // no-`new`-operator TypeError are the native constructor's; this shim reads `type`
  // only, and lets every other refusal come from the browser unchanged.

  const BLOB_SCHEME = /^blob:/i;

  /**
   * `createWorkerShim({realm, url, parse, isProxiable, moduleType, scriptType, bundleUrl})`
   *
   * - `realm`      — the realm from `realm.js`: relative worker URLs resolve against the
   *                  document, and `realm.physical` is the address a wrapped blob needs.
   * - `url`        — destination → proxy URL, given `{resourceType}`.
   * - `parse`      — proxy URL → `{destUrl}` for one of ours, else null.
   * - `isProxiable`— the not-a-request guard, the same function `dom-urls.js` exports.
   * - `moduleType` — the type string for a module worker (the codec's `sm`), and
   * - `scriptType` — for an `importScripts` dependency (the codec's `s`). A classic
   *                  worker's own URL carries **no** type: the door's `requestedKind`
   *                  says a classic worker is the one kind the URL does not mark, and
   *                  reads it from the browser's `Sec-Fetch-Dest` instead.
   * - `bundleUrl`  — absolute URL of the client bundle, for the blob banner. Without it
   *                  (a bare VM, a worker without `document.currentScript`) a blob worker
   *                  is constructed exactly as an unpatched page would: no runtime.
   * - `config`     — this document's `__vtClientConfig`. A blob worker cannot ask the door for one
   *                  (its address is a blob), and without it every other site is addressed at this
   *                  document's realm and refused.
   * - `code`       — `js-helpers.js`'s, for a blob *module*, whose specifiers nobody else sees.
   */
  function createWorkerShim({realm, url, parse, isProxiable, moduleType = 'sm', scriptType = 's', bundleUrl = null,
    config = null, code = text => text} = {}) {
    if (!realm || typeof realm.resolve !== 'function') throw new Error('the worker shim needs a realm');
    if (typeof url !== 'function') throw new Error('the worker shim needs a proxy-URL builder');
    if (typeof isProxiable !== 'function') throw new Error('the worker shim needs the not-a-request guard from dom-urls.js');

    const read = typeof parse === 'function' ? parse : () => null;

    // The banner a blob worker runs before its own code: where its realm is (its own
    // `location` is the blob URL, which the codec cannot read back), and the runtime it
    // needs. Absolute URLs here, not the door's relative ones — a relative reference
    // against a `blob:` base resolves into the blob scheme, not onto the realm host.
    function state() {
      return 'self.__vtWorker=' + JSON.stringify({physical: realm.physical || null, bundle: bundleUrl})
        + ';' + (config ? 'self.__vtClientConfig=' + JSON.stringify(config) + ';' : '');
    }
    function banner() { return state() + 'importScripts(' + JSON.stringify(bundleUrl) + ');'; }

    // Read a blob's source the way `client-bridge.js` does: synchronously, because the
    // page may revoke the URL the moment `new Worker` returns, and the blob is local
    // memory so no request thread is held. The read goes through the seam's
    // `nativeMethods` when they are there, because this bundle's own fetch shim patches
    // `XMLHttpRequest.prototype.open` and that translation would wrap the blob URL in a
    // proxy URL the door cannot serve — the same reason the bridge calls
    // `native.xhrOpen` for its own upload. Anything the read refuses (a revoked URL, a
    // cross-origin blob) is passed through un-wrapped: a worker without the runtime is
    // the unpatched behaviour, not a new failure.
    function wrapBlob(globals, raw, module) {
      try {
        const native = (globals.__vtEngine && globals.__vtEngine.nativeMethods) || {};
        const read0 = new (native.XMLHttpRequest || globals.XMLHttpRequest)();
        (native.xhrOpen || read0.open).call(read0, 'GET', raw, false);
        const mimeType = native.xhrOverrideMimeType || read0.overrideMimeType;
        if (mimeType) mimeType.call(read0, 'text/javascript; charset=utf-8');
        (native.xhrSend || read0.send).call(read0, null);
        if (read0.status !== 200) return raw;
        const type = read0.getResponseHeader('content-type') || 'text/javascript';
        const blob = (...parts) => globals.URL.createObjectURL(new globals.Blob(parts, {type}));
        // Imports run in order and before the module's own first line: the state, then the runtime.
        if (module) return blob('import ' + JSON.stringify(blob(state())) + ';import ' + JSON.stringify(bundleUrl) + ';',
          code(read0.responseText, {module: true}));
        return blob(banner(), read0.responseText);
      } catch { return raw; }
    }

    /**
     * The address to hand the native `Worker`: one of ours untouched, a blob wrapped
     * behind the banner, anything the guard refuses untouched, and everything else a
     * proxy URL — module workers marked `sm`, classic ones left unmarked for
     * `Sec-Fetch-Dest` to name.
     */
    function workerScriptURL(value, options, globals) {
      if (typeof value === 'symbol')
        throw new TypeError("Failed to construct 'Worker': The provided value cannot be converted to a string.");
      if (value === undefined) return value;          // the native constructor's missing-argument TypeError
      const raw = String(value);
      const ours = read(raw);
      if (ours && ours.destUrl) return raw;           // never wrap a realm inside a realm
      const module = !!(options && options.type === 'module');
      if (BLOB_SCHEME.test(raw))
        return bundleUrl && globals && globals.XMLHttpRequest && globals.Blob && globals.URL
          ? wrapBlob(globals, raw, module) : raw;
      if (!isProxiable(raw)) return raw;              // data:, javascript:, `#frag`, ''
      return url(realm.resolve(raw), module ? {resourceType: moduleType} : undefined);
    }

    /** One `importScripts` argument: ours and the guard's stay, the rest become proxy URLs. */
    function importURL(value) {
      if (typeof value !== 'string') return value;    // Symbols and friends: the native call refuses them
      const ours = read(value);
      if (ours && ours.destUrl) return value;
      if (!isProxiable(value)) return value;          // a data: dependency stays data:
      return url(realm.resolve(value), {resourceType: scriptType});
    }

    /**
     * Install over a `globals`-like object, reporting by name like every other shim.
     * The replacement keeps the native prototype (`instanceof Worker` and the chain are
     * the browser's) and constructs through `Reflect.construct` so a subclass of
     * `Worker` still gets its own prototype, and calling it without `new` still throws
     * the constructor's TypeError rather than silently building nothing.
     */
    function patch(target) {
      const globals = target || {};
      const patched = [], skipped = [];
      const NativeWorker = globals.Worker;
      if (typeof NativeWorker === 'function') {
        function ProxiedWorker(scriptURL, options) {
          if (new.target === undefined)
            throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
          return Reflect.construct(NativeWorker, [workerScriptURL(scriptURL, options, globals), options], new.target);
        }
        ProxiedWorker.prototype = NativeWorker.prototype;
        Object.defineProperty(globals, 'Worker', {
          configurable: true, writable: true, enumerable: globals.propertyIsEnumerable('Worker'),
          value: ProxiedWorker,
        });
        patched.push('Worker');
      } else skipped.push('Worker');
      if (typeof globals.importScripts === 'function') {
        const nativeImportScripts = globals.importScripts;
        Object.defineProperty(globals, 'importScripts', {
          configurable: true, writable: true, enumerable: globals.propertyIsEnumerable('importScripts'),
          value: function (...urls) { return nativeImportScripts.apply(this, urls.map(importURL)); },
        });
        patched.push('importScripts');
      } else skipped.push('importScripts');
      return {patched, skipped};
    }

    return {banner, workerScriptURL, importURL, patch};
  }

  return {createWorkerShim};
});
