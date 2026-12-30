(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopDocumentUri=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The addresses a page reads about itself — its document's, and its window's origin — answered in
  // the page's currency.
  //
  // WHAT THE BROWSER ANSWERS, MEASURED
  //
  // A realm document sits on a proxy URL, so the three reads a browser answers from the document —
  // `document.URL`, `document.documentURI` and `Node.baseURI` — answer the *proxy* URL: a `bl-…`
  // host, the session and the signed relay capability in the path, and the site address tucked into
  // it as a string. Measured on YouTube 2026-12-30: `document.baseURI` is
  // `https://bl-u1000-77a1….vt-proxy.example.com/<token>/https://www.youtube.com/watch?v=aqz-KE-bpKQ`
  // on the native engine where the engine being replaced answers
  // `https://www.youtube.com/watch?v=aqz-KE-bpKQ`.
  //
  // WHY THAT COSTS A REQUEST RATHER THAN JUST LOOKING WRONG
  //
  // Because these are the values a page composes *new* addresses out of. `new URL('/path',
  // document.baseURI)` takes the path as absolute and drops everything below the host — so on native
  // it answers `https://bl-u1000-…/youtubei/v1/att/log`, a realm address with **no session token in
  // it**, which is not a proxy URL at all and which the door refuses. Measured: YouTube's `att/log`
  // telemetry POST, once per load, answered 400 and the browser then reported it as a cross-origin
  // failure; the engine being replaced sends it to `https://www.youtube.com/youtubei/v1/att/log` and
  // hears nothing at all. The same shape breaks any page that builds an endpoint out of `baseURI`,
  // and a page that compares `new URL(x, document.URL).origin` against `location.origin` compares a
  // realm host against a site one and finds two sites where there is one.
  //
  // WHY THE ANSWER IS THE REALM'S CURRENT ADDRESS, NOT A TRANSLATION OF THE RAW ONE
  //
  // In a browser `document.URL` and `baseURI` follow `pushState` — they are the *document's* address,
  // and a pushed history entry is a new address for the same document. Measured on the engine being
  // replaced: after `history.pushState({}, '', '/pushed-page')`, both read
  // `https://news.ycombinator.com/pushed-page`. The raw browser value cannot give that, because the
  // browser's own document URL only moves on a navigation, so the answer for **this** document is
  // what the realm believes its address now is (`realm.destination`, which the history shim moves
  // with `pushState`), and the engine being replaced agrees to the character.
  //
  // A value that belongs to another document is a different matter: a frame's document, or a node
  // inside a frame the page made for itself, is not this realm's document and its raw answer is
  // translated instead — a proxy URL becomes the site it stands for, and anything else (an
  // `about:blank` frame's `about:blank`) is the browser's own answer, unchanged.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // Setters: all three are read-only accessors in the browser, and shadowing a getter while leaving
  // the missing setter alone keeps an assignment's failure exactly where it was.
  //
  // `document.documentURI` aside, the rest of `Document`'s addresses — `document.cookie` is
  // `cookie.js`, `document.referrer` is `referrer-shim.js`, and `document.domain` is a different
  // question (it is an origin Lite does not have).
  //
  // `<base href>` itself, which is a DOM URL property and already virtualised by `dom-urls.js`; what
  // this module answers is the *computed* `baseURI` that a `<base>` produces, which is the browser's
  // own resolution of a URL the door wrote.
  //
  // WHY THE WINDOW'S OWN `origin` IS HERE TOO
  //
  // `Window.prototype.origin` is a plain accessor, so unlike `location` it can be answered at runtime,
  // and the engine being replaced answers it: measured 2026-12-30 on YouTube, `window.origin` and
  // `self.origin` are `https://www.youtube.com` there and `https://bl-u1000-…` here — in an
  // un-rewritten read, which is the worst case and the one a page's library code lives in. It is the
  // same address with the path cut off, and it is what a page composes an endpoint out of when it does
  // not reach for `baseURI`: measured on the same load, YouTube's `att/log` telemetry POST went to
  // `https://bl-u1000-…/youtubei/v1/att/log` — a realm host as the origin of a first-party API call.
  //
  // A *foreign* window's `origin` is passed through unchanged, because a realm host is a digest of the
  // origin and the context and cannot be spelled back into an origin without the address book — and a
  // frame the door served runs this same sink for itself, so the foreign windows that have their own
  // answer are the ones that get it.
  //
  // `location` itself, which is not this module's to answer: `window.location` is an unforgeable
  // property, so the only door onto it is the rewrite (`engine/rewrite-js.cjs` wraps the read in
  // `__vt$loc`), and a read that pass does not reach answers the realm host on *both* engines —
  // measured side by side, `location.origin` is `https://bl-u1000-…` on each.
  //
  // Workers: no `Document`, no `Node`, no `Window`, so all four are lines in the report rather than
  // throws.

  // Each read answers from one of two places, and the pair says which: `ours` is whether the value
  // belongs to the realm this bundle stands for, and `value` is the answer when it does.
  const READS = [['Document', 'URL', 'document'], ['Document', 'documentURI', 'document'],
    ['Node', 'baseURI', 'document'], ['Window', 'origin', 'origin']];

  /**
   * `createDocumentUri({globals, realm, parse})`
   *
   * - `globals` — the window: where the prototypes `patch` installs over are read from.
   * - `realm`   — the realm from `realm.js`, whose `destination` is this document's address in site
   *               currency and moves with `pushState`. This is what makes the answer a live one
   *               rather than a translation of the address the document was loaded with.
   * - `parse`   — the codec's reader: proxy URL → `{destUrl}` for one of ours, `null` for anything
   *               else. Used for the documents that are not this one.
   */
  function createDocumentUri({globals, realm, parse} = {}) {
    if (!realm || !realm.destination) throw new Error('the document-uri sink needs the realm address');
    if (typeof parse !== 'function') throw new Error('the document-uri sink needs the codec reader');
    const document = globals && globals.document;

    function toSiteAddress(value) {
      let ours = null;
      // A reader that throws is a value that is not ours, which is the same answer as reading it as
      // one and finding no destination in it.
      try { ours = parse(String(value)); } catch { ours = null; }
      return ours && ours.destUrl ? ours.destUrl : value;
    }

    // Does this value belong to the document this realm stands for? A node answers through its
    // `ownerDocument`; the document itself has none, and a *frame's* document has neither, so it
    // falls to the translation above.
    function isThisDocument(owner) {
      if (!document) return false;
      return owner === document || !!(owner && owner.ownerDocument === document);
    }

    // The window the realm stands for: `origin` is read off `Window.prototype`, so `this` is whichever
    // window was asked, and a frame's window is a different document's answer.
    //
    // Identity is the question, and a Node context cannot answer it alone: a getter reached through a
    // vm global is called on the sandbox object while `window` inside that context is the context's
    // mirror of it, so `this === window` is false in the fixture and true in every browser. The second
    // clause is the same question through a relation the spec guarantees — a window owns exactly one
    // document, and `window.document` is it — which holds in a browser and survives the mirror.
    function isThisWindow(owner) {
      if (globals && owner === globals) return true;
      return !!(document && owner && owner.document === document);
    }

    // The realm's address with the path cut off. Read from the realm rather than translated from the
    // raw value, because a realm host is a digest of the origin and the context and cannot be spelled
    // back into an origin from the host alone.
    function realmOrigin() {
      try { return new URL(realm.destination).origin; } catch { return null; }
    }

    const ANSWERS = {
      document: {ours: isThisDocument, value: () => realm.destination},
      origin: {ours: isThisWindow, value: realmOrigin},
    };
    READS.forEach(([, , kind]) => {
      if (!ANSWERS[kind]) throw new Error('the document-uri sink has no answer for a ' + kind + ' read');
    });

    /**
     * Install over a `globals`-like object. Each read is reported by name, patched or skipped, for
     * the reason every other sink in this bundle gives: a context without `Document` (a worker) or a
     * browser that moved a property is a line in the report, not a page that reads a realm host.
     * "Moved" is a real possibility rather than a hypothesis — see `holder` below — which is why the
     * report is the thing to read when an address answers in the wrong currency.
     */
    function patch(target = globals) {
      const patched = [], skipped = [];
      const win = target || {};
      for (const [iface, name, kind] of READS) {
        const label = iface + '.' + name;
        const answer = ANSWERS[kind];
        const proto = win[iface] && win[iface].prototype;
        // Where the browser actually keeps the read. Usually the interface's prototype — but not
        // always, and the difference is an engine's, not the page's: `Window.origin` is on
        // `Window.prototype` in Chrome and an **own accessor on the window object** in WebKit
        // (measured 2026-12-30 in iPhone mode, where the sink reported the read patched-in-place and
        // the page went on answering the realm host, because an own property shadows a prototype one).
        // So: the prototype if it holds the read, the target itself otherwise.
        const holder = proto && typeof (Object.getOwnPropertyDescriptor(proto, name) || {}).get === 'function' ? proto : win;
        const found = holder && Object.getOwnPropertyDescriptor(holder, name);
        if (!found || typeof found.get !== 'function') { skipped.push(label); continue; }
        try {
          Object.defineProperty(holder, name, {
            configurable: found.configurable !== false, enumerable: found.enumerable !== false,
            get() {
              const raw = found.get.call(this);
              // `null` is the answer that cannot be given (a realm address the URL parser will not
              // take), and the browser's own reading is better than nothing.
              const ours = answer.ours(this) ? answer.value() : null;
              return ours === null || ours === undefined ? toSiteAddress(raw) : ours;
            },
            // `undefined` when the browser has none, which keeps an assignment failing exactly as it
            // did before this getter was stood in front of it.
            set: found.set,
          });
          patched.push(label);
        } catch { skipped.push(label); }
      }
      return {patched, skipped};
    }

    return {toSiteAddress, isThisDocument, patch};
  }

  return {createDocumentUri, READS};
});
