(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopEngineApi=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // `window.__vtEngine`: what Lite's own page code (`client-bridge.js` and the files beside it) asks of
  // the engine. `engine-seam.test.cjs` pins the lists below to what those files read.
  //
  // `nativeMethods` are the originals, taken when this script loads: the only moment before the
  // bundle's own shims patch `fetch`, `XMLHttpRequest` and the URL properties. `utils.url` answers with
  // a named error until the installer binds the codec (`bindUrl`): a silent `undefined` would look
  // like a working page that rewrites nothing. `vtChildFrame` is written by the bridge and called by
  // the installer for a frame without an address. `overrideGetProxyUrl` and `vibetopStartListeners`
  // are also on the window, where the bridge reads them.

  // The reads Lite's page code makes, sorted: three lists because it reaches them through three names
  // (`engine`, `native`, `url`).
  const ENGINE_READS=['nativeMethods','utils','vtChildFrame'];
  const NATIVE_METHOD_READS=['XMLHttpRequest','addEventListener','anchorHrefGetter','areaHrefGetter',
    'dispatchEvent','historyPushState','historyReplaceState','messageEventOriginGetter','postMessage',
    'setAttribute','setTimeout','xhrOpen','xhrSend'];
  const URL_READS=['getProxyUrl','parseProxyUrl','parseResourceType','resolveUrlAsDest'];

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
    put('xhrOverrideMimeType',proto('XMLHttpRequest','overrideMimeType'));   // read by `worker-shim.js`
    put('addEventListener',proto('EventTarget','addEventListener'));
    put('dispatchEvent',proto('EventTarget','dispatchEvent'));
    // Not read by Lite itself: `tests/e2e/browser-proxy/check-gateway.py` looks under the shims with
    // these.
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
    // Read by `worker-shim.js`.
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
    // registered before the installer runs.
    const getProxyUrlOverrides=[];
    const url={
      getProxyUrl(...args){let fn=urlImpls.getProxyUrl;for(const wrap of getProxyUrlOverrides)fn=wrap(fn);return fn(...args);},
      parseProxyUrl(...args){return urlImpls.parseProxyUrl(...args);},
      resolveUrlAsDest(...args){return urlImpls.resolveUrlAsDest(...args);},
      parseResourceType(...args){return urlImpls.parseResourceType(...args);},
    };
    // The page-start registry, in two roles. Before the engine has started it is a queue;
    // after, a `push` runs the listener there and then, because the bridge is
    // spliced *after* the bundle and so registers after the install. It stays an `Array` (with `push` as an own property) so that
    // the `for…of` over the global still works for anything that reads it as one.
    const startListeners=[];
    let started=false;
    // One listener throwing must not cost the page the others, and it is logged: a bridge whose journal failed to install is a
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
      vtChildFrame:null,
      startListeners,
      start(listener){startListeners.push(listener);},
      overrideGetProxyUrl(wrap){getProxyUrlOverrides.push(wrap);},
      /**
       * The engine is up: run everything registered before it was, and run latecomers as
       * they arrive. The installer calls this when its own shims are in place.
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
        return api;
      },
    };
    globals.__vtEngine=api;
    // The two window globals, published beside their twins on the seam. Not deleted after
    // the bridge has used them: leaving the
    // registrar in place is what makes a late registration still run, and a page that
    // happens to read either name is reading Lite, exactly as it would on that engine.
    globals.overrideGetProxyUrl=api.overrideGetProxyUrl;
    globals.vibetopStartListeners=startListeners;
    return api;
  }

  // On a page, the seam exists the moment this file has run. In Node (the `module`
  // branch above) and in a bare VM there is no `window`, and nothing is defined.
  if(typeof window==='object')createEngineApi({globals:window});

  return {createEngineApi,captureNativeMethods,ENGINE_READS,NATIVE_METHOD_READS,URL_READS};
});
