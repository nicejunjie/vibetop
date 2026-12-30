(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopSri=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // Subresource Integrity, answered so the door's rewriting can be invisible.
  //
  // WHY THIS EXISTS
  //
  // SRI is a hash of the bytes the browser receives, and the door has already rewritten
  // them — the JS pass wraps `location` reads, the CSS pass lengthens every `url()`. A
  // `<script integrity="sha384-…">` whose body the door edited therefore fails the
  // browser's own check, and WebKit refuses the script outright: measured 2026-12-30 on
  // cloudflare.com, epicgames.com and centinel-analytica.com, whose page errors read
  // `Cannot load script due to integrity mismatch` and whose pages never get titled.
  // The engine being replaced strips the attribute for exactly this reason
  // (`_processIntegrityAttr`: remove `integrity`, store its value as
  // `data-hammerhead-integrity`, on `<script>` and `<link>`); the door's HTML pass
  // renames served markup the same way (`data-vt-integrity`), and this shim is the
  // runtime half of that contract: a page that *sets* integrity after the door served
  // the document — `s.integrity = …`, `s.setAttribute('integrity', …)`, the shape a CDN
  // loader uses — is laying down a hash of bytes it never saw, and it has to land where
  // the door put the ones from the document, or the enforcement comes back.
  //
  // WHAT THE PAGE READS BACK
  //
  // The site's own value, under either door: `getAttribute('integrity')` and
  // `.integrity` answer the stored attribute when the real one is absent, so a page
  // that remembers its hashes still has them. `hasAttribute`/`removeAttribute` follow
  // the same redirect, so the attribute API tells one consistent story about one stored
  // attribute rather than two half-present ones.
  //
  // WHY ONLY SCRIPT AND LINK
  //
  // They are the two elements the browser enforces SRI for, and the two the door's
  // rewrite can change the bytes of (a script body, a stylesheet) — and the same pair
  // the engine being replaced limits itself to (`isTagWithIntegrityAttr`). On any other
  // element `integrity` is an ordinary attribute and travels untouched.

  const STORED = 'data-vt-integrity';
  const ENFORCING = new Set(['SCRIPT', 'LINK']);

  function createSriShim({globals} = {}) {
    if (!globals) throw new Error('the SRI shim needs a window');

    // The element this write is an SRI story about: `tagName` is an ordinary own-chain
    // read, and a page that shadowed it with something odd simply keeps the native
    // behaviour, which is the safe direction for enforcement.
    function enforces(el) {
      try { return ENFORCING.has(String(el && el.tagName).toUpperCase()); } catch { return false; }
    }

    function patch(globals) {
      const patched = [], skipped = [];
      const element = globals.Element && globals.Element.prototype;

      // The attribute API. The wrapper sits on top of `dom-urls.js`'s (bootstrap patches
      // this one after that one), and a redirected name is no longer `integrity`, so the
      // layer underneath passes it straight through — there is nothing to re-enter.
      // The labels name the redirect rather than the method, because `dom-urls.js` already
      // reports `Element.setAttribute` for its own wrapper on the same method — the report
      // says which rules a surface carries, and two rules deserve two lines.
      const method = name => {
        const found = element && Object.getOwnPropertyDescriptor(element, name);
        if (!found || typeof found.value !== 'function') return skipped.push('Element.' + name + ':integrity');
        const native = found.value;
        Object.defineProperty(element, name, {
          configurable: true, enumerable: found.enumerable, writable: found.writable,
          value: function (attributeName, ...rest) {
            if (typeof attributeName === 'string' && attributeName.toLowerCase() === 'integrity' && enforces(this))
              return native.call(this, STORED, ...rest);
            return native.call(this, attributeName, ...rest);
          },
        });
        patched.push('Element.' + name + ':integrity');
      };
      ['setAttribute', 'getAttribute', 'removeAttribute', 'hasAttribute'].forEach(method);

      // The property, on the two interfaces that have it. The setter deliberately does
      // not touch the real attribute: the point of the runtime write is that the browser
      // must not enforce a hash of rewritten bytes, and an attribute the browser can see
      // is an attribute the browser enforces.
      const property = (ctor, label) => {
        const proto = ctor && ctor.prototype;
        const found = proto && Object.getOwnPropertyDescriptor(proto, 'integrity');
        if (!found || typeof found.get !== 'function' || typeof found.set !== 'function')
          return skipped.push(label);
        Object.defineProperty(proto, 'integrity', {
          configurable: true, enumerable: found.enumerable,
          get: function () {
            const stored = this.getAttribute(STORED);
            return stored === null ? found.get.call(this) : stored;
          },
          set: function (value) { this.setAttribute(STORED, value); },
        });
        patched.push(label);
      };
      property(globals.HTMLScriptElement, 'HTMLScriptElement.integrity');
      property(globals.HTMLLinkElement, 'HTMLLinkElement.integrity');

      return {patched, skipped};
    }

    return {patch};
  }

  return {createSriShim};
});
