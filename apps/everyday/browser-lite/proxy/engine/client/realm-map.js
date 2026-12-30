(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopRealmMap=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // Which realm host a destination's bytes live on, answered inside the page.
  //
  // WHY THIS EXISTS AT ALL
  //
  // A realm host is not a location, it is a claim: `bl-u1000-<32hex>` is
  // `hex(HMAC(contextKey, origin))[0:32]`, so the host says *whose* bytes a request
  // wants. A page that builds every proxy URL on its own host is therefore asking for
  // `http://cdn.example/app.js` as if it were a `shop.example` resource, and the door
  // refuses it before dialling — `registry.recover()` throws `Wrong realm host`, which
  // arrives at the tab as a `403 Browser request unavailable` (measured 2026-12-30 as
  // the native column's CORS blocker, and again as its cross-origin `importScripts`).
  // `gateway-native.test.cjs` pins the door's side: the destination's realm is served,
  // the page's own realm is refused without a dial. This is the page's side.
  //
  // WHY THE ANSWER IS COMPUTED RATHER THAN ASKED FOR
  //
  // URL rewriting is synchronous — an attribute setter cannot await a round trip — and
  // a synchronous `XMLHttpRequest` per new origin blocked weather.com for ~14 s, which
  // is why the old bridge names third-party hosts locally too. The digest needs only
  // the context key, which the door hands a document realm once (`config.resourceKey`),
  // and `realm-host.js`, which is the same HMAC the registry runs (`realm-host.test.cjs`
  // pins the two against each other, and against the door's own config output).
  //
  // WHAT STILL COSTS A ROUND TRIP
  //
  // A *child frame's* context is a different key, and a key the page does not have; the
  // door's `/__vt/map` answers those, so `lookup` is a seam the installer supplies and
  // this module only calls when it cannot answer itself. A page with no context key at
  // all (a resource-only realm, or a door that did not inject the config) falls back the
  // same way, and if there is no `lookup` either the answer is the document's own realm —
  // which is what a page does today, so the failure is the known 403 rather than a new one.

  /**
   * `createRealmMap({realmHost, key, affixes, documentOrigin, self, lookup})`
   *
   * - `realmHost`      — `realm-host.js`'s default export: `(key, origin, affixes) => host`.
   * - `key`            — the context key, base64url, as `config.resourceKey`.
   * - `affixes`        — `{prefix, suffix}` as `config.realmHost`.
   * - `documentOrigin` — the origin of this document, which is served by `self`.
   * - `self`           — the document's own mapping, `{physical, windowId}`, as `config.self`.
   * - `lookup`         — `(origin) => {physical, windowId} | null`, the door's `/__vt/map`.
   *
   * Answers are cached per origin: a page asks for the same CDN thousands of times, and
   * a realm for an origin never changes inside one context.
   */
  function createRealmMap({realmHost, key = null, affixes = null, documentOrigin = null, self = null, lookup = null} = {}) {
    if (typeof realmHost !== 'function') throw new Error('the realm map needs the realm-host digest');
    const origins = new Map();
    // Named locally as soon as the key is there: without it the digest would be a guess,
    // and a guessed realm host is a 403 rather than an obvious bug.
    const local = () => !!(key && affixes && affixes.prefix);

    function remember(origin, mapped) {
      if (mapped) origins.set(origin, mapped);
      return mapped || null;
    }

    /** The realm `origin`'s bytes are served from, in this document's context. */
    function forOrigin(origin) {
      const known = origins.get(origin);
      if (known) return known;
      if (self && origin === documentOrigin) return remember(origin, self);
      if (local()) return remember(origin, {physical: realmHost(key, origin, affixes), windowId: self ? self.windowId : null});
      if (typeof lookup === 'function') return remember(origin, lookup(origin));
      return remember(origin, self);
    }

    return {forOrigin, local, remember, size: () => origins.size};
  }

  return {createRealmMap};
});
