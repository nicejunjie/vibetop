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
  // WHAT IT DOES NOT DO
  //
  // It does not decide *when* to run. The `<script>` tags that `engine/inject.cjs`
  // splices before the page's own first script are what order this against the
  // document; by the time this runs, `window` is real and the page has read nothing
  // yet. It does not touch `history`, `document.cookie` or workers either — those are
  // the remaining pieces of job 4, and each will be installed here rather than
  // somewhere else, so that "what the bundle does" has one answer.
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
    const SHIMS = [['vibetopRealm', 'createRealm'], ['vibetopDomUrls', 'createDomUrls'], ['vibetopFetchShim', 'createFetchShim']];
    const missing = SHIMS.filter(([namespace, name]) => typeof (globals[namespace] || {})[name] !== 'function')
      .map(([namespace]) => namespace);
    if (missing.length) throw new Error('the client bundle needs its shims loaded first: ' + missing.join(', '));
    const createRealm = globals.vibetopRealm.createRealm;
    const createDomUrls = globals.vibetopDomUrls.createDomUrls;
    const createFetchShim = globals.vibetopFetchShim.createFetchShim;

    const physical = String(globals.location.href);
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

    const dom = domUrls.patchAll(globals);
    const net = fetchShim.patch(globals);

    return {
      realm, domUrls, fetchShim,
      destination: parsed.destUrl,
      session, window,
      installed: dom.patched.concat(net.patched),
      skipped: dom.skipped.concat(net.skipped),
    };
  }

  return {createClientBundle};
});
