(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopEngineApi=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // `window.__vtEngine` — the small surface Lite's own page code asks of the engine, so
  // one set of page code (`proxy/client-bridge.js` and the shims beside it) works on
  // either engine: docs/plans/browser-lite-engine.md, "Decoupling the page code".
  //
  // WHAT THE SURFACE IS, AND WHERE IT CAME FROM
  //
  // Not invented: it is what the bridge reads today through the old engine's namespace,
  // read off its source and pinned against the lists below by `proxy/engine-seam.test.cjs`.
  // `nativeMethods` — the un-patched originals the bridge calls so its own work is never
  // rewritten; `utils.url` — the five URL reads (`handleUrlsSet` optional, the bridge
  // feature-detects it and splits srcsets itself without one); `processors` — the bridge
  // guards on `processors.domProcessor` and skips the runtime DOM pass where an engine
  // has none; `vtChildFrame` — the seam the bridge writes and the blank-frame patch
  // reads. `start` and `overrideGetProxyUrl` ride along as the engine-neutral twins of
  // the window globals of those jobs (`rammerheadStartListeners`, `overrideGetProxyUrl`),
  // which the plan names as part of the surface. Both of those globals are published below
  // as well as answered on the seam, so the bridge needs no per-engine branch to reach
  // either — see the next section for why the globals and not only the seam.
  //
  // WHY IT SELF-INSTALLS
  //
  // The bundle is concatenated and spliced before the page's first script, so "the
  // native engine provides `__vtEngine`" means "it is on the window when this script has
  // run" — before anything else on the page can ask. The URL reads answer with a named
  // error until the installer binds the codec (`bindUrl` below): a silent `undefined`
  // would look like a working page that rewrites nothing. `nativeMethods` are captured
  // at load, which is the only moment before this bundle's own shims patch `fetch`,
  // `XMLHttpRequest` and the URL properties — the same originals the old engine hands
  // the bridge, taken from the window rather than from a vendored sandbox.
  //
  // WHY TWO NAMES ALSO GO ON THE WINDOW, NOT JUST ON THE SEAM
  //
  // `overrideGetProxyUrl` and `rammerheadStartListeners` are window globals on the engine
  // being replaced: the first is assigned to the window by that engine's client rather than
  // exported on its namespace object, and the second is an array its client drains (and
  // deletes) once the page has started. The bridge reads both off the window today, so a
  // native page that published only the seam would throw on the first and silently never run
  // the second — which measured as a page that worked and told nobody: no journal, no
  // `{action:'ready'}`, and a toolbar address that stayed behind on a `pushState`. Published
  // here rather than renamed in the bridge, so one bridge file runs on either engine.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // The old engine's helper globals (`__get$`, `__call$`, …): the native rewrite has its
  // own five (`__vt$…`, `js-helpers.js`) and the bridge hooks the names it finds. And no
  // cookie sandbox and no `cookieStore`: the bridge sets those on the window directly,
  // and an engine that does not sandbox `localStorage` has nothing to answer.

  // The reads Lite's page code makes, sorted, as three lists because it reaches them
  // through three names (`engine`, `native`, `url`). Not `client-bridge.js` alone: the
  // bundle it is concatenated with reads originals too — the history journal needs the
  // un-patched `pushState`/`replaceState` (to replay a stored physical URL behind the
  // engine's own shim) and `dispatchEvent` (to hand the page its `popstate`) — and a seam
  // proved against the bridge only answers 14 of the 17, which measures as a Back button
  // that throws inside the journal and reports `failed`. `proxy/engine-seam.test.cjs`
  // therefore scans every file the door concatenates into `/__vt/bridge.js`.
  const ENGINE_READS=['nativeMethods','processors','utils','vtChildFrame'];
  const NATIVE_METHOD_READS=['Blob','URL','Worker','XMLHttpRequest','addEventListener','anchorHrefGetter',
    'areaHrefGetter','dispatchEvent','historyPushState','historyReplaceState','messageEventOriginGetter',
    'postMessage','setAttribute','setTimeout','xhrOpen','xhrOverrideMimeType','xhrSend','xhrSetRequestHeader'];
  const URL_READS=['getProxyUrl','handleUrlsSet','parseProxyUrl','parseResourceType','resolveUrlAsDest'];

  /** The originals, as far as this window has them — a bare VM gets an empty map. */
  function captureNativeMethods(globals) {
    const m={};
    const put=(name,value)=>{if(value)m[name]=value;};
    const proto=(ctor,name)=>{const p=globals[ctor]&&globals[ctor].prototype;return p&&p[name];};
    const getter=(ctor,name)=>{const p=globals[ctor]&&globals[ctor].prototype;
      const d=p&&Object.getOwnPropertyDescriptor(p,name);return d&&d.get;};
    put('XMLHttpRequest',globals.XMLHttpRequest);
    put('xhrOpen',proto('XMLHttpRequest','open'));
    put('xhrSend',proto('XMLHttpRequest','send'));
    put('xhrSetRequestHeader',proto('XMLHttpRequest','setRequestHeader'));
    put('xhrOverrideMimeType',proto('XMLHttpRequest','overrideMimeType'));
    put('addEventListener',proto('EventTarget','addEventListener'));
    put('dispatchEvent',proto('EventTarget','dispatchEvent'));
    // Not read by Lite itself: `tests/e2e/browser-proxy/check-gateway.py` looks under the shims with
    // these on either engine.
    put('removeEventListener',proto('EventTarget','removeEventListener'));
    put('messageEventDataGetter',getter('MessageEvent','data'));
    put('getAttribute',proto('Element','getAttribute'));
    put('appendChild',proto('Node','appendChild'));
    // Taken here, at load, because this bundle's own installer patches both of them
    // (`history-shim.js`) and the journal later patches them again: the journal replays a
    // stored physical URL through the raw pair, which is the one call that must not be
    // re-proxied on the way in.
    put('historyPushState',proto('History','pushState'));
    put('historyReplaceState',proto('History','replaceState'));
    put('postMessage',(globals.Window&&globals.Window.prototype.postMessage)||globals.postMessage);
    put('setTimeout',globals.setTimeout);
    put('URL',globals.URL);
    put('Blob',globals.Blob);
    put('Worker',globals.Worker);
    put('messageEventOriginGetter',getter('MessageEvent','origin'));
    put('anchorHrefGetter',getter('HTMLAnchorElement','href'));
    put('areaHrefGetter',getter('HTMLAreaElement','href'));
    put('setAttribute',proto('Element','setAttribute'));
    return m;
  }

  function notBound(name) {
    return function() {
      throw new Error('__vtEngine: '+name+' is not bound yet — the native installer binds the URL codec');
    };
  }

  /**
   * `createEngineApi({globals, nativeMethods})` — build the seam and put it on the window.
   *
   * - `globals`       — the window; `globals.__vtEngine` is assigned.
   * - `nativeMethods` — optional override of the capture, for a test or a context whose
   *                     originals were taken before this file could run.
   */
  function createEngineApi({globals,nativeMethods}={}) {
    if(!globals)throw new Error('the engine seam needs a window');
    const urlImpls={
      getProxyUrl:notBound('getProxyUrl'),
      parseProxyUrl:notBound('parseProxyUrl'),
      resolveUrlAsDest:notBound('resolveUrlAsDest'),
      parseResourceType:notBound('parseResourceType'),
    };
    // Wrappers wait here until the codec exists, so the bridge's override survives being
    // registered before the installer runs — the order the old engine's global cannot
    // serve, because its original only exists once the engine does.
    const getProxyUrlOverrides=[];
    const url={
      getProxyUrl(...args){let fn=urlImpls.getProxyUrl;for(const wrap of getProxyUrlOverrides)fn=wrap(fn);return fn(...args);},
      parseProxyUrl(...args){return urlImpls.parseProxyUrl(...args);},
      resolveUrlAsDest(...args){return urlImpls.resolveUrlAsDest(...args);},
      parseResourceType(...args){return urlImpls.parseResourceType(...args);},
    };
    // The page-start registry, in two roles. Before the engine has started it is a queue;
    // after, a `push` runs the listener there and then, because on this path the bridge is
    // spliced *after* the bundle and so registers after the install — the order the old
    // engine's client could serve only because it drains the array between the two, and
    // drains it exactly once. It stays an `Array` (with `push` as an own property) so that
    // the `for…of` over the global still works for anything that reads it as one.
    const startListeners=[];
    let started=false;
    // One listener throwing must not cost the page the others, which is what the old
    // engine's client does and why it logs: a bridge whose journal failed to install is a
    // page that works and tells nobody, and silence is how that went unnoticed.
    function runStartListener(listener) {
      try { listener(); }
      catch (error) { if (globals.console) globals.console.error(error); }
    }
    startListeners.push=function (listener) {
      if (started) runStartListener(listener);
      else Array.prototype.push.call(startListeners, listener);
      return startListeners.length;
    };
    const api={
      nativeMethods:nativeMethods||captureNativeMethods(globals),
      utils:{url},
      processors:{},
      vtChildFrame:null,
      startListeners,
      start(listener){startListeners.push(listener);},
      overrideGetProxyUrl(wrap){getProxyUrlOverrides.push(wrap);},
      /**
       * The engine is up: run everything registered before it was, and run latecomers as
       * they arrive. The installer calls this when its own shims are in place — the moment
       * the old engine's `task.js` finishing is on the path it replaces.
       */
      started() {
        if (started) return api;
        started = true;
        for (const listener of startListeners.splice(0, startListeners.length)) runStartListener(listener);
        return api;
      },
      /** Hand the seam the bundle's URL vocabulary; each name given replaces its answer. */
      bindUrl(impls={}) {
        for(const name of ['getProxyUrl','parseProxyUrl','resolveUrlAsDest','parseResourceType'])
          if(impls[name])urlImpls[name]=impls[name];
        // Optional by contract: the bridge feature-detects `handleUrlsSet` and falls back
        // to its own srcset splitting, so it appears only when an engine can answer it.
        if(impls.handleUrlsSet)url.handleUrlsSet=(...args)=>impls.handleUrlsSet(...args);
        return api;
      },
    };
    globals.__vtEngine=api;
    // The two window globals, published beside their twins on the seam. Not deleted after
    // the bridge has used them, as the old engine's client deletes its own: leaving the
    // registrar in place is what makes a late registration still run, and a page that
    // happens to read either name is reading Lite, exactly as it would on that engine.
    globals.overrideGetProxyUrl=api.overrideGetProxyUrl;
    globals.rammerheadStartListeners=startListeners;
    return api;
  }

  // On a page, the seam exists the moment this file has run. In Node (the `module`
  // branch above) and in a bare VM there is no `window`, and nothing is defined.
  if(typeof window==='object')createEngineApi({globals:window});

  return {createEngineApi,captureNativeMethods,ENGINE_READS,NATIVE_METHOD_READS,URL_READS};
});
