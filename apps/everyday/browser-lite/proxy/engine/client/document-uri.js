(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopDocumentUri=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The addresses a page reads about itself — its document's, its window's origin, and the host it
  // believes it is on — answered in the page's currency.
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
  // `cookie.js`, `document.referrer` is `referrer-shim.js`, and `document.domain` is this module's too
  // (see the section below: it is the host the page believes it is on, which is the site's).
  //
  // `<base href>` itself, which is a DOM URL property and already virtualised by `dom-urls.js`. What
  // this module answers for the *computed* `baseURI` is the realm's `baseHref()` — the browser's own
  // base, translated — rather than the document address, because a page with `<base href="/">` at a
  // deep route composes its endpoints out of the base and not out of the route: measured on
  // angular.dev 2026-12-30, answering the document there handed the page `/guide/…` for every
  // relative it built, where the plain site and the engine being replaced both answer `/…`. With no
  // `<base>` the realm reports no base and `baseURI` follows `pushState` as `URL` and `documentURI` do.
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
  // WHY `document.domain` IS HERE, THOUGH IT IS NOT AN ADDRESS
  //
  // It is the host the page believes it is on, and a page *writes with it*. GitHub's cookie helper
  // (`core-*.js`, module 389901) takes the `Domain=` attribute of every cookie it sets from
  // `document.domain` — measured 2026-12-30 on `github.com/nodejs/node`: on the engine being replaced the
  // page writes `tz`, `cpu_bucket` and `preferred_color_mode` about 600 ms into the load and reads all
  // three back; on this engine it writes none of them and the realm's cookie string holds only the
  // server's `_octo`. The reason is arithmetic, not an exception: the read answered
  // `bl-u1000-….vt-proxy.example.com`, and `cookie.js` refuses a `Domain=` the site cannot claim, so the
  // whole write was discarded — three times, silently, on every GitHub page.
  //
  // The browser keeps this value on the *origin*, and the origin a realm document really has is the
  // realm's — which is why the read was once left alone here. But the page is not shown that origin
  // anywhere else (`Window.origin` two sections above is answered in site currency), so leaving this one
  // raw gave the page two hostnames for one site, and the cookie jar was where it cost.
  //
  // The write is answered here for the same reason. Measured on WebKit: the accessor is on
  // `Document.prototype`, configurable, and its setter checks a claimed domain against the host the
  // document is on, throwing `SecurityError: Attempted to use a non-registrable domain` for a stranger.
  // The host the document is *really* on is the realm's, so the browser's own rule refuses exactly the
  // value the page read a moment ago — and silently accepts a name the page was never told (`vt-proxy…`,
  // the proxy's own domain), which is the same wrong answer arrived at quietly. The check is therefore
  // made against the site's domain here, narrowed by whatever the page has already set so it still
  // cannot be widened back; the accepted value is remembered here, because the origin the browser would
  // have stored it on is not this document's; and a claim outside the site's family fails here with the
  // browser's own error rather than moving an origin the page cannot see.
  //
  // What the check cannot be without a public-suffix list in the page bundle is *registrable*. A suffix
  // claim has to contain a dot, which is what refuses `com` at `github.com` — the step a page walking
  // down to its eTLD+1 takes, and which a browser refuses — but a `co.uk`-shaped public suffix of a site
  // host is still accepted here where the browser would refuse it. Tightening that costs a PSL, not a
  // line, and the cost of the looseness is one cookie written about a wider domain than the site has.
  //
  // A document that is not this one but stands on this realm's host is answered here too: an
  // `about:blank` or `srcdoc` frame the page made inherits its creator's origin and
  // really is on the realm, so its raw `domain` is this realm's host and its honest reading is
  // this realm's site — one origin, one `domain`, as browsers have it, and the narrowed value a page
  // set in the parent reads back in the frame. A frame of *another* site lives on another realm host
  // (realms are per origin) and keeps the browser's answer until its own bundle runs.
  //
  // `location` itself, which is not this module's to answer: `window.location` is an unforgeable
  // property, so the only door onto it is the rewrite (`engine/rewrite-js.cjs` wraps the read in
  // `__vt$loc`), and a read that pass does not reach answers the realm host on *both* engines —
  // measured side by side, `location.origin` is `https://bl-u1000-…` on each.
  //
  // Workers: no `Document`, no `Node`, no `Window`, so all five reads are lines in the report rather
  // than throws.

  // Each read answers from one of two places, and the pair says which: `ours` is whether the value
  // belongs to the realm this bundle stands for, and `value` is the answer when it does.
  const READS = [['Document', 'URL', 'document'], ['Document', 'documentURI', 'document'],
    ['Node', 'baseURI', 'baseURI'], ['Window', 'origin', 'origin'], ['Document', 'domain', 'domain']];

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

    // The same question for `document.domain`, which one fact widens: a document is answered from this
    // realm when it *is* this realm's document, or when it is standing on this realm's host. The second
    // half is the frame the page made for itself — `about:blank`, `srcdoc` — which inherits its
    // creator's origin and answers the realm host because that is where it really
    // is. Answering it raw gave a page two hostnames inside one origin, one per frame.
    //
    // A frame of another site is not swept in by this: realms are per origin, so its browser answer is
    // *its own* realm host and the comparison fails.
    function sharesThisRealm(owner, raw) {
      if (isThisDocument(owner)) return true;
      const host = realmHost();
      return !!host && typeof raw === 'string' && raw.toLowerCase() === host;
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
      try { return new URL(realm.site || realm.destination).origin; } catch { return null; }
    }

    // The same address one property further down: the host, which is what `document.domain` answers a
    // page until the page narrows it to a suffix of itself — the setter below is what "a suffix" may be.
    function siteHost() {
      try { return new URL(realm.site || realm.destination).hostname.toLowerCase(); } catch { return null; }
    }

    // The host this realm's documents are *physically* on, which is what a browser answers for
    // `document.domain` on any document standing here — this one, and the same-origin frames the page
    // makes for itself. `null` when the realm was built without its physical address, which turns the
    // question back into "is this the document the bundle runs on".
    function realmHost() {
      if (!realm.physical) return null;
      try { return new URL(realm.physical).hostname.toLowerCase(); } catch { return null; }
    }

    // What the page last wrote to `document.domain`. The browser keeps this on the *origin*, and the
    // origin a realm document really has is the realm's, so it is kept here instead — and a new document
    // is a new shim, which is the only thing that clears it.
    let siteDomain = null;

    // WebKit's own words and its own error name, measured 2026-12-30 — a page that catches this reads
    // `e.name`, and both engines agree on that much of it.
    function nonRegistrable() {
      const message = 'Attempted to use a non-registrable domain.';
      const DOMException = globals && globals.DOMException;
      return typeof DOMException === 'function' ? new DOMException(message, 'SecurityError') : new Error(message);
    }

    /**
     * `document.domain`'s setter, in place of the native one this module replaced. The browser checks a
     * claimed domain against the host the document is really on, which is the realm's — so its rule
     * refuses the very value the page read a moment ago, and quietly accepts names the page was never
     * told. Checked against the site's domain instead, and a claim outside that family is refused here
     * with the browser's error: handing it to the native setter would move an origin the page cannot see
     * and then answer the old host on the read.
     */
    function siteDomainSetter() {
      return function (value) {
        // The browser checks the claim against the domain the document has *now*, so a page that has
        // narrowed it cannot widen it back; the same rule is kept here, one host earlier — the site's,
        // because the realm host the browser would check against is not a name the page was ever told.
        const current = siteDomain || siteHost(), claimed = String(value).trim().toLowerCase().replace(/^\.+/, '');
        // Nothing to check against (a realm address the URL parser would not take): the browser's own
        // rule is the only one there is.
        if (!current) return siteDomain = claimed || null;
        if (claimed && (claimed === current || (claimed.includes('.') && current.endsWith('.' + claimed)))) {
          siteDomain = claimed; return;
        }
        throw nonRegistrable();
      };
    }

    const ANSWERS = {
      document: {ours: isThisDocument, value: () => realm.destination},
      // The base, not the document: a page with `<base href="/">` composes out of the base.
      // `baseHref()` answers null when the document has no base, which is the signal to fall
      // back to the document address — the one that moves with `pushState`.
      baseURI: {ours: isThisDocument,
        value: () => (typeof realm.baseHref === 'function' && realm.baseHref()) || realm.destination},
      // A sandboxed document has an origin of its own, and says so.
      origin: {ours: (owner, raw) => raw !== 'null' && isThisWindow(owner), value: realmOrigin},
      // `ours` takes the browser's raw answer as well as the owner, because for a host the second half of
      // the question is "is this document standing on this realm" — which a same-origin frame is.
      domain: {ours: sharesThisRealm, value: () => siteDomain || siteHost(), setWith: siteDomainSetter},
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
        // A read this module answers in the site's currency needs this module's rule for its *write*
        // too, because the browser's rule is about the host the document is really on. Every other read
        // keeps the browser's setter — including a foreign document's, which has its own answer.
        //
        // The write asks the same question the getter does, and asks it of the browser's raw value for
        // the same reason: whether a document shares this realm's origin can only be read off where the
        // document is really on. A raw read that throws is a document this page cannot read at all, which
        // falls through to the browser's setter — whose own cross-origin error is the right one.
        const setter = answer.setWith
          ? function (value) {
            let raw = null;
            try { raw = found.get.call(this); } catch { raw = null; }
            if (answer.ours(this, raw)) return answer.setWith().call(this, value);
            if (found.set) found.set.call(this, value);
          }
          : found.set;
        try {
          Object.defineProperty(holder, name, {
            configurable: found.configurable !== false, enumerable: found.enumerable !== false,
            get() {
              const raw = found.get.call(this);
              // `null` is the answer that cannot be given (a realm address the URL parser will not
              // take), and the browser's own reading is better than nothing. `raw` travels to `ours`
              // because one of the answers is about where the document is standing, not which one it is.
              const ours = answer.ours(this, raw) ? answer.value() : null;
              return ours === null || ours === undefined ? toSiteAddress(raw) : ours;
            },
            // `undefined` when the browser has none, which keeps an assignment failing exactly as it
            // did before this getter was stood in front of it.
            set: setter,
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
