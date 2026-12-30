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
  // which the plan names as part of the surface; the bridge keeps reading the globals
  // until it is injected on the native path, and that conversion is that task's to make.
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
  // WHAT IS DELIBERATELY NOT HERE
  //
  // The old engine's helper globals (`__get$`, `__call$`, …): the native rewrite has its
  // own five (`__vt$…`, `js-helpers.js`) and the bridge hooks the names it finds. And no
  // cookie sandbox and no `cookieStore`: the bridge sets those on the window directly,
  // and an engine that does not sandbox `localStorage` has nothing to answer.

  // The reads `proxy/client-bridge.js` makes, sorted, as three lists because the bridge
  // reaches them through three names (`engine`, `native`, `url`).
  const ENGINE_READS=['nativeMethods','processors','utils','vtChildFrame'];
  const NATIVE_METHOD_READS=['Blob','URL','Worker','XMLHttpRequest','addEventListener','anchorHrefGetter',
    'areaHrefGetter','messageEventOriginGetter','postMessage','setAttribute','setTimeout',
    'xhrOpen','xhrOverrideMimeType','xhrSend','xhrSetRequestHeader'];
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
    const api={
      nativeMethods:nativeMethods||captureNativeMethods(globals),
      utils:{url},
      processors:{},
      vtChildFrame:null,
      startListeners:[],
      start(listener){api.startListeners.push(listener);},
      overrideGetProxyUrl(wrap){getProxyUrlOverrides.push(wrap);},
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
    return api;
  }

  // On a page, the seam exists the moment this file has run. In Node (the `module`
  // branch above) and in a bare VM there is no `window`, and nothing is defined.
  if(typeof window==='object')createEngineApi({globals:window});

  return {createEngineApi,captureNativeMethods,ENGINE_READS,NATIVE_METHOD_READS,URL_READS};
});
