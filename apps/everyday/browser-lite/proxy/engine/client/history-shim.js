(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopHistory=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // `history.pushState` and `history.replaceState`, seen from inside a realm page.
  //
  // WHAT THIS IS FOR
  //
  // An SPA router calls `history.pushState(state, '', '/next')` meaning *the site's*
  // `/next`. Unpatched, the browser resolves that against the realm, so the address
  // the tab shows and the URL a reload would fetch become the realm's own `/next` —
  // a bare path with no session, no window and no destination in it, which the door
  // cannot route at all. The shim turns one call into the two things it has to be:
  // the browser is handed a proxy URL of the resolved destination (so the address is
  // reloadable and shareable), and the realm *records* the destination (so
  // `location.href` reads back the site's address afterwards, which is what the
  // router compares against on its next route). The state itself rides to the native
  // call untouched, so `history.state` reads it back with no map of ours — the same
  // reason hammerhead hands its native method the state with the proxied URL.
  //
  // THE OTHER HALF IS THE BRIDGE'S, DELIBERATELY
  //
  // `document-history.js` — the per-tab journal Lite runs on the old path — does
  // three things this shim does not: it keeps its own entry list (so `history.length`,
  // back/forward and scroll restoration describe *the tab*, not the host page's joint
  // session history), it replays entries on traverse with the exact stored physical
  // URL, and it reports snapshots to the UI so the address bar and the back button
  // belong to Lite. None of that is a page-visible URL translation; all of it needs
  // Lite's UI, so it belongs to the bridge, which is not injected on the native path
  // yet. What this shim does take from the journal are its two conservative rules:
  // a history that is not this window's own is passed through untouched (another
  // frame's history is that frame's realm's business — the shape
  // `frame-history-guard.test.cjs` pins for the old engine), and the realm re-reads
  // its address on `popstate`, so a browser-side traverse at least leaves the page
  // reading the address the browser moved to instead of the one it left behind.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // No journal, no `back`/`forward`/`go` override, no scroll restoration, no
  // `history.length` claim: the browser's joint history answers those until the
  // bridge arrives. A URL the shim cannot place (a base so broken that `URL` refuses
  // it) is treated as "no URL change" rather than a thrown `SyntaxError` — the
  // conservative rule the other shims follow: the router keeps its state and its new
  // entry, and nothing was rewritten that could not be read back. A cross-origin
  // address is the one thing that does throw, a `SecurityError` like a browser's,
  // because `realm.record` names that as the caller's job to raise and because a
  // router that expects a throw and gets a silent move would re-push the same route
  // forever. An address that is already one of our proxy URLs is the exception, and not a
  // new permission: it is the page's own site in the encoding the door gave it, and `plan`
  // decodes it before it compares origins — `window.location` is unforgeable, so a page can
  // read that address without ever asking us, and GitHub's load-time normalisation does. And
  // `hashchange` is not re-fired here: a realm page's hash writes go through the realm's
  // `location`, which keeps them same-document on its own.

  const HISTORY_METHODS = ['pushState', 'replaceState'];

  /**
   * `createHistoryShim({realm, url, parse, globals})`
   *
   * - `realm`   — the realm from `realm.js`; `record` is the half its header names.
   * - `url`     — destination → the proxy URL to hand the native call; the bundle's
   *               one builder, so a pushed address reloads through the same door as
   *               a clicked link.
   * - `parse`   — proxy URL → `{destUrl}` for one of ours; the popstate re-sync reads
   *               the browser's address back through it. Optional: without it the
   *               shim still pushes and records, it just cannot re-read a traverse.
   * - `globals` — the window: whose `history` the patched methods answer for, whose
   *               `addEventListener` takes the popstate listener, whose `location`
   *               the re-sync reads.
   */
  function createHistoryShim({realm, url, parse, globals} = {}) {
    if (!realm || typeof realm.record !== 'function') throw new Error('the history shim needs a realm');
    if (typeof url !== 'function') throw new Error('the history shim needs a proxy-URL builder');
    const read = typeof parse === 'function' ? parse : () => null;
    const nativeLocation = globals && globals.location;

    function securityError(kind, value) {
      const message = 'history.' + kind + ' refused ' + value +
        ' — a realm page may only push an address of its own site';
      const DOMException = globals && globals.DOMException;
      try { return new DOMException(message, 'SecurityError'); }
      catch { const error = new Error(message); error.name = 'SecurityError'; return error; }
    }

    /**
     * Where one call wants to be, in the site's terms: the resolved destination, or
     * null meaning "leave the browser's address exactly as it is" — no URL argument,
     * or a history that is not this window's own. Throws only the SecurityError a
     * browser throws, and throws it before anything moved.
     */
    function plan(self, kind, address) {
      const own = globals && globals.history;
      if (!own || self !== own) return null;   // another frame's history: its realm answers
      if (address === null || address === undefined || address === '') return null;
      let next;
      try { next = new URL(realm.resolve(address)); }
      catch { return null; }                   // unplaceable: keep the address, take the state
      if (next.origin !== realm.location.origin) {
        // Our own currency. `window.location` is unforgeable, so the server's span edits
        // virtualise a bare `location` and cannot reach `window.location.href` — which means a
        // page may read a proxy URL and hand it straight back, exactly as GitHub does when it
        // normalises its address on load. Unreadable, or one of ours for a *different* site, is
        // still the SecurityError: a router must not be able to move the realm to another origin
        // by naming it in our encoding, where it would be refused for naming it plainly.
        const ours = read(next.href);
        if (!ours || !ours.destUrl || new URL(ours.destUrl).origin !== realm.location.origin) {
          throw securityError(kind, String(address));
        }
        return ours.destUrl;
      }
      return next.href;
    }

    function method(kind, nativeMethod) {
      return function patched(state, title, address) {
        // YouTube takes these from a blank frame, for untouched ones, and calls them on its own
        // history: that history's window knows its addresses, and this one's does not.
        const theirs = globals && this && this !== globals.history && this[kind];
        if (typeof theirs === 'function' && theirs !== patched) return theirs.apply(this, arguments);
        const destination = plan(this, kind, address);
        if (destination === null) return nativeMethod.apply(this, arguments);
        // The native call first: if it refuses the state (a DataCloneError), the
        // realm must not have moved. Recording after it keeps the two always agreed.
        const result = nativeMethod.call(this, state, title, url(destination));
        realm.record(destination);
        return result;
      };
    }

    /** Re-read the realm after the browser moved on its own (back, forward, go). */
    function onPopState() {
      try {
        const ours = nativeLocation && read(String(nativeLocation.href));
        if (ours && ours.destUrl) realm.record(ours.destUrl);
      } catch { /* not one of ours, or unreadable: the realm stays where the page left it */ }
    }

    /**
     * Install over a `globals`-like object, and report — the rule every shim follows:
     * a window without `History` gets the skip by name, not an exception, because the
     * bundle runs in worker-ish contexts too.
     */
    function patch(target = globals) {
      const patched = [], skipped = [];
      const proto = target && target.History && target.History.prototype;
      for (const kind of HISTORY_METHODS) {
        const nativeMethod = proto && typeof proto[kind] === 'function' ? proto[kind] : null;
        if (!nativeMethod) { skipped.push('History.' + kind); continue; }
        Object.defineProperty(proto, kind, {
          configurable: true, writable: true,
          enumerable: proto.propertyIsEnumerable(kind),
          value: method(kind, nativeMethod),
        });
        patched.push('History.' + kind);
      }
      if (target && typeof target.addEventListener === 'function') {
        target.addEventListener('popstate', onPopState);
        patched.push('popstate');
      } else skipped.push('popstate');
      return {patched, skipped};
    }

    return {plan, method, onPopState, patch};
  }

  return {createHistoryShim, HISTORY_METHODS};
});
