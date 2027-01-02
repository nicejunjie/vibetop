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
  // **The runtime in a `data:` worker that asks for nothing.** One that does (an import, a
  // `fetch`) gets its source in a wrapped blob like a blob worker; the rest run as written,
  // which also keeps them the opaque origin a `data:` worker is.
  //
  // **The refusals.** The options are read here once, in the order the browser converts them,
  // because reading `type` first and letting the browser read it again is visible to a page
  // with getters. What they may hold is still the native constructor's to say, except that a
  // bad `credentials` must stop the conversion before `name` is read.

  const BLOB_SCHEME = /^\s*blob:/i;
  const DATA_SCRIPT = /^\s*data:([^,]*?)(;\s*base64)?\s*,([^]*)$/i;
  // What the runtime can do something for in a worker whose bytes came from nowhere.
  const ASKS = /\b(?:import|importScripts|fetch|XMLHttpRequest|WebSocket|EventSource|Worker)\b/;

  /** The text of a `data:` address without its fragment, or null. */
  function dataText(address) {
    const found = DATA_SCRIPT.exec(String(address).replace(/#[^]*$/, ''));
    if (!found) return null;
    try {
      const bytes = found[3].replace(/%([0-9a-f]{2})/gi, (all, hex) => String.fromCharCode(parseInt(hex, 16)));
      if (/[^\x00-\xff]/.test(bytes)) return decodeURIComponent(found[3]);
      const binary = found[2] ? atob(bytes) : bytes;
      return new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
    } catch { return null; }
  }

  // A blob's text, read synchronously because the page may revoke its address the moment it has used
  // it; the blob is local memory, so no request waits. Through the browser's own XHR: this bundle's
  // would turn the address into one for the door. Null for what cannot be read.
  function blobText(globals, address) {
    const native = (globals.__vtEngine && globals.__vtEngine.nativeMethods) || {};
    const request = new (native.XMLHttpRequest || globals.XMLHttpRequest)();
    (native.xhrOpen || request.open).call(request, 'GET', address, false);
    const mimeType = native.xhrOverrideMimeType || request.overrideMimeType;
    if (mimeType) mimeType.call(request, 'text/javascript; charset=utf-8');
    (native.xhrSend || request.send).call(request, null);
    return request.status === 200 ? {text: request.responseText, type: request.getResponseHeader('content-type') || 'text/javascript'} : null;
  }

  const CHOICES = {credentials: ['omit', 'same-origin', 'include'], type: ['classic', 'module']};
  /** The page's options as the browser would convert them: each read once, in its order. */
  function convertOptions(given) {
    if (given === null || (typeof given !== 'object' && typeof given !== 'function')) return given;
    const options = {};
    for (const key of ['credentials', 'name', 'type']) {
      const value = given[key];
      if (value === undefined) continue;
      if (typeof value === 'symbol') throw new TypeError("Failed to construct 'Worker': Cannot convert a Symbol value to a string");
      options[key] = String(value);
      if (CHOICES[key] && !CHOICES[key].includes(options[key]))
        throw new TypeError("Failed to construct 'Worker': Failed to read the '" + key + "' property from 'WorkerOptions': The provided value '"
          + options[key] + "' is not a valid enum value.");
    }
    return options;
  }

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
    config = null, code = text => text, capability = ''} = {}) {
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

    // A module worker that sends no credentials imports the runtime without them too, so its address
    // shows the tab's capability, as a sandboxed frame's does.
    const runtimeFor = options => capability && options && options.credentials === 'omit'
      ? bundleUrl + (bundleUrl.includes('?') ? '&' : '?') + 'cap=' + encodeURIComponent(capability) : bundleUrl;

    // Read a blob's source the way `client-bridge.js` does: synchronously, because the
    // page may revoke the URL the moment `new Worker` returns, and the blob is local
    // memory so no request thread is held. The read goes through the seam's
    // `nativeMethods` when they are there, because this bundle's own fetch shim patches
    // `XMLHttpRequest.prototype.open` and that translation would wrap the blob URL in a
    // proxy URL the door cannot serve — the same reason the bridge calls
    // `native.xhrOpen` for its own upload. Anything the read refuses (a revoked URL, a
    // cross-origin blob) is passed through un-wrapped: a worker without the runtime is
    // the unpatched behaviour, not a new failure.
    function wrapSource(globals, raw, options) {
      try {
        const module = !!options && options.type === 'module';
        let held;
        if (BLOB_SCHEME.test(raw)) held = blobText(globals, raw.trim());
        else {
          const text = dataText(raw);
          held = text !== null && ASKS.test(text) ? {text, type: 'text/javascript'} : null;
        }
        if (!held) return raw;
        const {text, type} = held;
        const blob = (...parts) => globals.URL.createObjectURL(new globals.Blob(parts, {type}));
        // Imports run in order and before the module's own first line: the state, then the runtime.
        if (module) return blob('import ' + JSON.stringify(blob(state())) + ';import ' + JSON.stringify(runtimeFor(options)) + ';',
          code(text, {module: true}));
        // What no runtime can answer for in a classic script: an `import()`, and where the worker is.
        // Only these, because parsing a large worker holds the page up.
        return blob(banner(), /\bimport\s*\(|\blocation\s*\.\s*(?:origin|host)/.test(text) ? code(text) : text);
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
      if (BLOB_SCHEME.test(raw) || DATA_SCRIPT.test(raw))
        return bundleUrl && globals && globals.XMLHttpRequest && globals.Blob && globals.URL
          ? wrapSource(globals, raw, options) : raw;
      if (!isProxiable(raw)) return raw;              // javascript:, `#frag`, ''
      if (realm.placeable && !realm.placeable(raw)) return raw;   // the native SyntaxError
      return url(realm.resolve(raw), module ? {resourceType: moduleType} : undefined);
    }

    /** One `importScripts` argument: ours and the guard's stay, the rest become proxy URLs. */
    function importURL(value) {
      // Monaco (VS Code's editor) names its language workers with a TrustedScriptURL, an object.
      if (value !== null && typeof value === 'object') value = String(value);
      if (typeof value !== 'string') return value;    // Symbols and friends: the native call refuses them
      const ours = read(value);
      if (ours && ours.destUrl) return value;
      if (!isProxiable(value) || realm.placeable && !realm.placeable(value)) return value;   // a data: dependency stays data:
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
          if (!arguments.length) return Reflect.construct(NativeWorker, [], new.target);
          if (typeof scriptURL === 'symbol') workerScriptURL(scriptURL);
          const address = scriptURL === undefined ? 'undefined' : String(scriptURL), given = convertOptions(options);
          return Reflect.construct(NativeWorker, [workerScriptURL(address, given, globals), given], new.target);
        }
        ProxiedWorker.prototype = NativeWorker.prototype;
        Object.defineProperty(NativeWorker.prototype, 'constructor', {configurable: true, writable: true, enumerable: false, value: ProxiedWorker});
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

  /**
   * Keep Lite's own names out of a worker's lists of its globals. A worker that runs strangers' code
   * deletes every global it does not know and gives up on one that stays, and the code it then runs is
   * rewritten and calls the helpers: they can neither go nor be seen to stay.
   */
  function hideNames(globals) {
    const shown = name => typeof name !== 'string' || !/^(?:__vt|vibetop)/.test(name);
    const isGlobal = object => {
      for (let at = globals; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) if (at === object) return true;
      return false;
    };
    const replace = (owner, name, answer) => {
      const native = owner[name];
      Object.defineProperty(owner, name, {configurable: true, writable: true, enumerable: false,
        value: {[name](object) { const found = native.apply(this, arguments); return isGlobal(object) ? answer(found) : found; }}[name]});
    };
    for (const [owner, name] of [[Reflect, 'ownKeys'], [Object, 'getOwnPropertyNames'], [Object, 'keys']]) replace(owner, name, found => found.filter(shown));
    replace(Object, 'getOwnPropertyDescriptors', found => { for (const name of Object.keys(found)) if (!shown(name)) delete found[name]; return found; });
  }

  return {createWorkerShim, blobText, dataText, hideNames};
});
