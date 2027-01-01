(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopSocketShim=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The page's `WebSocket` constructor, pointed at the door.
  //
  // WHY THIS EXISTS AT ALL
  //
  // A realm page's CSP lets `wss:` only to Lite's own realm hosts (`wss://*.nicejunjie.com`),
  // because a socket is a request and a request that leaves through the wall instead of the
  // door is both a privacy hole and a dead request on the links Lite exists for. So a raw
  // `new WebSocket('wss://site/socket')` on a realm page does not escape — it dies at the
  // wall, silently to the page's `onerror`. That is not a hypothetical: on 2026-12-30 the
  // operator could not chat in ChatGPT on the native engine, and the log showed the door
  // *delivering* the conversation's `200 text/event-stream` while the page aborted its own
  // read four seconds later — with `wss://ws.chatgpt.com` refused by that CSP within the
  // second before it. The site's conduit is a socket; a browser without it has no chat.
  // The engine being replaced answers this by overriding the same constructor and typing the
  // URL `w`, and its sockets carry through.
  //
  // THE WIRE FORMAT (measured, not invented — see the design decision "a native WebSocket is
  // dialled from a URL whose destination says `http`")
  //
  // The codec has no slot for a socket scheme: `parseProxyUrl` reads a destination of
  // `https?|file` and answers null for anything else, and to the gate a null parse on an
  // upgrade is an unattributable request — refused. So a socket's proxy URL carries a **web**
  // destination (`wss:`→`https:`, `ws:`→`http:`) plus the codec's `w` type flag, and the
  // scheme is re-derived where it is acted on: the door's `upgrade()` maps `https:` to
  // CONNECT-then-talk and `http:` to an absolute-form `ws://` request line. `reqOrigin` rides
  // the descriptor's positional slot for a socket, as the old engine's own upgrade line shows
  // (`…!w!a.source-one.test/http://a.source-one.test/socket`); nothing on the native door
  // reads it today — the gate demands the browser's native `Origin` — but it is what the
  // format says a socket carries, and the parity tests read URLs, not intentions.
  //
  // WHY THE READS COME BACK AS SOCKETS
  //
  // The browser's `socket.url` is the address it connected to — one of ours, in realm
  // currency, whose destination slot says `https:`. The page wrote `wss:`. Every instance of
  // this prototype is a socket (a `WebSocket` cannot be constructed with a web scheme — the
  // browser throws first), so the getter maps the destination's web scheme back to the socket
  // scheme it stands for, always, and the page reads the address it named. `origin`, where
  // the browser has that read, gets the same answer.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // The constructor guard is `new.target`, not a copy of the browser's message: `WebSocket`
  // is `[NewObject]` — unlike `EventSource`, which `dom-urls.js` rewraps and which the spec
  // lets you call bare — so the wrapper must throw a TypeError before it converts anything,
  // or the page learns a call shape the real Web has never had. A value that is not a socket
  // (`data:`, a fragment, a malformed URL) is handed to the native constructor **unchanged**,
  // because the SyntaxError it throws is the answer the spec promises and this file has no
  // better one. Worker sockets ride along: the bundle self-installs in a dedicated worker and
  // a worker has a `WebSocket`.

  const SOCKET_SCHEME = /^wss?:$/i;

  // `webUrl`'s twin on this side of the seam (`realm-url.cjs`): the registry speaks http(s),
  // and the codec's destination slot must say so too, or the door cannot read the URL back.
  function webDestination(href) { return href.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'); }
  function asSocket(href) { return href.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:'); }

  /**
   * `createSocketShim({realm, url, parse, socketType, proxyProtocol})`
   *
   * - `realm`         — the realm from `realm.js`; `resolve` answers a relative socket against
   *                     the *document*, which is where a page meant it (`realm.resolve` also
   *                     reads back one of ours, so a copied address wraps once, not twice).
   * - `url`           — the bundle's proxy-URL builder; it picks the realm host, so a socket
   *                     to a stranger's origin is addressed at the stranger's realm and the
   *                     door dials it (the same rule a cross-origin `fetch` already follows).
   * - `parse`         — the codec's reader, to recognise one of ours on both sides.
   * - `socketType`    — `codec.resourceTypeString({isWebSocket: true})`, quoted not typed.
   * - `proxyProtocol` — `'wss:'` on an https realm, `'ws:'` otherwise: the realm's own scheme,
   *                     never the destination's — a secure page dialling a plain `ws://` site
   *                     still connects securely to the door, which dials the plain socket
   *                     downstream. Mixed content is the browser's rule; the door is https.
   */
  function createSocketShim({realm, url, parse, socketType, proxyProtocol = 'wss:', ownBase = true} = {}) {
    if (!realm || typeof realm.resolve !== 'function') throw new Error('the socket shim needs a realm');
    if (typeof url !== 'function') throw new Error('the socket shim needs a proxy-URL builder');
    const read = typeof parse === 'function' ? parse : () => null;

    // The address the browser should connect to, for the string the page handed the
    // constructor. Anything this file must not answer is returned as written, so the native
    // constructor is the one that throws the spec's error.
    function socketAddress(raw) {
      // The spec's ToString runs before anything else, and it throws on a Symbol — which
      // `String(sym)` deliberately does *not*, so the refusal has to be said here rather
      // than assumed from the conversion. A throwing `toString` propagates its own error,
      // natively named, before the native constructor is reached.
      if (typeof raw === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      const value = String(raw);
      const ours = read(value);
      // What no browser can place is the native constructor's to refuse — and so is a relative
      // address in a blob worker (`ownBase: false`), whose base is the `blob:` itself.
      if (!ours && (realm.placeable && !realm.placeable(value) || !ownBase && !/^\s*[a-z][a-z\d+.-]*:/i.test(value))) return value;
      const site = ours && ours.destUrl ? ours.destUrl : realm.resolve(value);
      let target = null;
      try { target = new URL(site); } catch { return value; }
      // The browser's own upgrade, run after resolution: `new WebSocket('/socket')` from a
      // secure page resolves to `https:` and the constructor *sets* it to `wss:` — that is
      // what makes a relative socket work, and what makes an `https:` destination a socket
      // request rather than a SyntaxError. Skipping this step would pass both to the native
      // constructor as web URLs, which it would then dial as sockets without the door.
      if (target.protocol === 'http:') target.protocol = 'ws:';
      else if (target.protocol === 'https:') target.protocol = 'wss:';
      if (!SOCKET_SCHEME.test(target.protocol) || target.hash) return value;
      return url(webDestination(target.href), {resourceType: socketType, proxyProtocol, reqOrigin: new URL(realm.site || realm.location.href).origin});
    }

    // What `socket.url` (and `socket.origin`) should answer for a connect address.
    function answerSocket(raw) {
      const ours = read(String(raw));
      if (!ours || !ours.destUrl) return raw;
      return asSocket(ours.destUrl);
    }

    function patch(globals) {
      const patched = [], skipped = [];
      const Native = globals.WebSocket;
      if (typeof Native !== 'function') { skipped.push('WebSocket'); return {patched, skipped}; }
      function VtSocket(...args) {
        if (!new.target) throw new TypeError('Failed to construct \'WebSocket\': Please use the \'new\' operator');
        if (args.length && args[0] !== null && args[0] !== undefined) args[0] = socketAddress(args[0]);
        const instance = new Native(...args);
        // The page's `new` asked for the wrapper's (or a subclass's) prototype; the native
        // constructor made the object — the same hand-back `dom-urls.js`'s wrapper does, so
        // `instanceof WebSocket`, the statics and the brand checks all stay the browser's.
        Object.setPrototypeOf(instance, new.target.prototype || Native.prototype);
        return instance;
      }
      VtSocket.prototype = Native.prototype;
      Object.defineProperty(Native.prototype, 'constructor', {configurable: true, writable: true, enumerable: false, value: VtSocket});
      Object.setPrototypeOf(VtSocket, Native);   // statics — `WebSocket.OPEN` — ride the chain
      globals.WebSocket = VtSocket;
      patched.push('WebSocket');

      const urlFound = Object.getOwnPropertyDescriptor(Native.prototype, 'url');
      if (urlFound && typeof urlFound.get === 'function') {
        Object.defineProperty(Native.prototype, 'url', {
          configurable: true, enumerable: urlFound.enumerable,
          get() { return answerSocket(urlFound.get.call(this)); },   // the brand check is the native getter's
        });
        patched.push('WebSocket.url');
      }
      // `origin` answers an *origin*, not a URL — so there is nothing in its raw answer to
      // read back (a bare `wss://bl-…` parses to no destination). The instance's connect
      // address is the thing that knows where it is standing, so this read goes through the
      // `url` read above and takes the origin of its answer; a socket whose address is not
      // one of ours keeps the browser's own answer unchanged.
      const originFound = Object.getOwnPropertyDescriptor(Native.prototype, 'origin');
      if (originFound && typeof originFound.get === 'function') {
        Object.defineProperty(Native.prototype, 'origin', {
          configurable: true, enumerable: originFound.enumerable,
          get: function () {
            const site = answerSocket(urlFound ? urlFound.get.call(this) : originFound.get.call(this));
            try { return new URL(site).origin; } catch { return originFound.get.call(this); }
          },
        });
        patched.push('WebSocket.origin');
      }
      return {patched, skipped};
    }

    return {patch, socketAddress, answerSocket};
  }

  return {createSocketShim};
});
