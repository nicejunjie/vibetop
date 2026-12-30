(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopDomUrls=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The URL properties of the elements that have them: `a.href`, `img.src`,
  // `form.action`, `video.poster` — the client half of the native engine's URL story.
  //
  // WHAT THIS IS FOR
  //
  // The server rewrite leaves a *proxy* URL in the attribute, because that is what
  // makes the browser fetch the asset through us. A page reading the same attribute
  // then reads the wrong address: `a.href` answers
  // `https://bl-u1000-3f.vt-proxy…:443/sess/https://site.example/next`, and a script
  // that compares it to `location.pathname`, or writes it into a link it builds
  // itself, has the realm host in its string. So the attribute and the property are
  // two different things and this module is the translation between them:
  //
  //   attribute (what the browser must request)  ←→  property (what the page may see)
  //
  // A page therefore never reads a realm host from a URL property, and never writes
  // one: `a.href = 'next.html'` is resolved against the *document* — which is the
  // other half of the leak, because unpatched, `'next.html'` resolves against
  // `bl-…:443` and the site's own relative link escapes to the proxy's root.
  //
  // WHY IT IS A FACTORY WITH INJECTED TRANSLATORS
  //
  // `engine/` may not require anything outside itself (`independence.test.js`), and
  // there is no build step: the bundle is these files concatenated. So the two
  // things this needs — destination → proxy URL, proxy URL → destination — arrive as
  // arguments, the same way `realm.js` receives its `proxy` builder and its
  // `navigator`. The bundle's job is to hand it the codec it already loaded.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // `srcset` and `imagesrcset`: their value is a candidate list, not a URL, and the
  // IDL property is a plain string, so translating it means splitting the list the
  // way the server's rewriter does. The server already rewrote them; the property is
  // left as the browser's own, and `patchAll` skips them by name.
  //
  // SVG's `href` (`<use href="/icons.svg#x">`): the attribute is rewritten, but the
  // IDL property is an `SVGAnimatedString`, not a string, so patching it is a
  // different shape and is not this module's. Pages read `getAttribute` there — and
  // `patchAttributes` translates that read, so it answers the site's address.
  //
  // `target`, `rel`, `ping` and every other attribute that is not a URL: untouched,
  // by name rather than by accident — `table` lists what is.
  //
  // The namespaced attribute calls (`setAttributeNS`, `getAttributeNS`): an SVG page
  // writing `xlink:href` writes a *name* this table does not carry, and legacy XLink
  // is not a reason to translate a name that is not a URL attribute here.
  //
  // THE ATTRIBUTE *METHODS* RIDE THE SAME TRANSLATION
  //
  // `patchAttributes` puts the translation on `Element.prototype.setAttribute`/
  // `getAttribute`, because `a.setAttribute('href','/next')` is what frameworks and
  // hand-written code actually do, and an attribute pair that disagreed with the
  // property pair is exactly the bug this module exists to kill. It patches the
  // prototype directly — the indirection the old path needs (`window.vibetopAttributeValue`
  // called from hammerhead's `setAttributeCore`, because that engine installs its own
  // `setAttribute` after the page code) is a hammerhead fact, not a native one: on
  // this path the bundle is the only thing that patches the window, and
  // `engine/inject.cjs` runs it before the page's first script, so the bundle owns
  // the pair outright. A value that is not
  // a request at all — empty, a bare `#fragment`, a `javascript:` or `data:` scheme —
  // stays exactly as written: the same not-a-request policy `engine/adapter.cjs`
  // decides for the server pass, deliberately copied rather than required (a client
  // file cannot `require`, and two tables that drift is how a page ends up with a
  // link the server left alone and the client wrapped anyway). A `javascript:` href
  // the door cannot serve is a link that stops being a script the moment something
  // proxies it, so the guard sits in `attributeFor` and the property pair honours it
  // too — agreement is the whole contract.

  // The parts a browser exposes alongside `href`, on the elements that have them.
  // `origin` is read-only in a browser and so is patched with a getter alone.
  const URL_PARTS = ['protocol','hostname','host','port','pathname','search','hash'];
  const READ_ONLY_URL_PARTS = ['origin'];

  // Interface → the URL properties it has. This is the *client's* table: what to
  // patch on a prototype, element class by element class. The server's table
  // (`engine/rewrite-html.cjs`, `URL_ATTRIBUTES`) is tag by tag and wider, because a
  // document can carry an attribute on a tag the browser will not give an interface
  // for. `proxy/dom-attribute-parity.test.cjs` pins that nothing the server rewrites
  // is missing from what the client translates — a drift between the two is a page
  // that reads back the address it was served.
  const PROTOTYPE_URL_PROPERTIES = [
    ['HTMLAnchorElement', ['href']],
    ['HTMLAreaElement', ['href']],
    ['HTMLBaseElement', ['href']],
    ['HTMLLinkElement', ['href']],
    ['HTMLImageElement', ['src']],
    ['HTMLScriptElement', ['src']],
    ['HTMLStyleElement', ['href']],
    ['HTMLIFrameElement', ['src']],
    ['HTMLFrameElement', ['src']],
    ['HTMLEmbedElement', ['src']],
    ['HTMLSourceElement', ['src']],
    ['HTMLTrackElement', ['src']],
    ['HTMLVideoElement', ['src','poster']],
    ['HTMLAudioElement', ['src']],
    ['HTMLInputElement', ['src','formaction']],
    ['HTMLButtonElement', ['formaction']],
    ['HTMLFormElement', ['action']],
    ['HTMLObjectElement', ['data']],
  ];

  // The attribute names the table reflects: every property name in it, which are all
  // already lower-case, because `setAttribute`/`getAttribute` speak attribute names
  // and HTML spells those case-insensitively. `dom-urls.test.js` pins the case.
  const URL_ATTRIBUTE_NAMES = new Set(PROTOTYPE_URL_PROPERTIES.flatMap(([, names]) => names));

  // The same not-a-request policy `engine/adapter.cjs` decides for the server pass —
  // copied rather than required, because a client file cannot `require` and the two
  // tables drifting is how a page ends up with a link the server left alone and the
  // client wrapped anyway; `dom-urls.test.js` pins the copies against each other over
  // a corpus. An empty value, a bare `#fragment` and any scheme that is not http(s)
  // or `about:` is not something the door can serve, and wrapping one is worse than
  // leaving it: the codec builds a realm URL whose destination it cannot read back.
  const ABSOLUTE_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
  const PROXIED_SCHEME = /^(https?:|about:)/i;
  function isProxiable(value) {
    if (!value || value[0] === '#') return false;
    return !ABSOLUTE_SCHEME.test(value) || PROXIED_SCHEME.test(value);
  }

  /**
   * `createDomUrls({realm, url, parse})`
   *
   * - `realm`   — the realm from `realm.js`; `resolve` and `location` are used.
   * - `url`     — destination → the proxy URL a browser should request.
   * - `parse`   — proxy URL → `{destUrl}` for one of ours, `null` for anything else.
   *               Optional: without it a value is only ever resolved, never read
   *               back, which is enough for a page that only writes URLs.
   */
  function createDomUrls({realm, url, parse} = {}) {
    if (!realm || typeof realm.resolve !== 'function') throw new Error('the DOM URL shim needs a realm');
    if (typeof url !== 'function') throw new Error('the DOM URL shim needs a proxy-URL builder');
    const read = typeof parse === 'function' ? parse : () => null;

    // What the page should see. Three shapes arrive: one of ours (the server wrote
    // it), a destination the page wrote itself, and a relative reference — which is
    // the dangerous one, because the browser would resolve it against the realm.
    function destinationOf(raw) {
      if (raw === null || raw === undefined) return '';
      const value = String(raw);
      if (value === '') return realm.location.href;
      const ours = read(value);
      if (ours && ours.destUrl) return ours.destUrl;
      return realm.resolve(value);
    }

    // What the attribute should hold. Already-proxied stays as it is, so that a page
    // copying an attribute across elements cannot wrap a proxy URL in a proxy URL,
    // and a value that is not a request (a `#fragment`, a `javascript:` href, a
    // `mailto:`) stays as written — the door cannot serve it, and the codec cannot
    // even read a wrapped one back.
    function attributeFor(raw) {
      if (raw === null || raw === undefined) return '';
      const value = String(raw);
      if (value === '') return value;
      const ours = read(value);
      if (ours && ours.destUrl) return value;
      if (!isProxiable(value)) return value;
      return url(realm.resolve(value));
    }

    // What `getAttribute` should answer. The property getter *resolves*, because a
    // browser's URL property is a resolved URL; an attribute is not, so this answers
    // one of ours with the site address it carries and everything else exactly as
    // written — which is the browser's own answer for a value nobody proxied, and the
    // honest answer for one this shim cannot place. Absent stays absent: a shim that
    // answered the document for a missing attribute would invent a URL the page never
    // wrote.
    function attributeDestination(raw) {
      if (raw === null || raw === undefined) return null;
      const value = String(raw);
      const ours = read(value);
      return ours && ours.destUrl ? ours.destUrl : value;
    }

    // The URL a part belongs to, or null when there is no attribute at all — which is
    // how a browser answers `a.pathname` on an anchor with no `href`: every part is
    // the empty string, not the document's. An attribute that is present but empty is
    // the other case: it resolves against the base, like any other relative reference.
    function urlOf(raw) {
      if (raw === null || raw === undefined) return null;
      try { return new URL(destinationOf(raw)); }
      catch { return null; }
    }

    // The native accessor pair an element prototype already carries. Read rather
    // than assumed: this runs in whatever browser the tab is, and a prototype without
    // the property (an old Safari with no HTMLBaseElement) must be skipped, not
    // patched over with an accessor that has nothing underneath it.
    //
    // Remembered per prototype, because a bundle patches `href` and then defines its
    // parts on the same object. Reading the descriptor again after that would hand the
    // part accessors *our* getter as the native one, so `a.pathname` would resolve an
    // already-resolved address — and an absent attribute would answer with the
    // document's parts instead of the empty strings a browser gives.
    const pristine = new WeakMap();
    function nativeAccessor(target, name) {
      const seen = pristine.get(target) || new Map();
      if (!seen.size) pristine.set(target, seen);
      if (seen.has(name)) return seen.get(name);
      const found = Object.getOwnPropertyDescriptor(target, name);
      if (!found || typeof found.get !== 'function' || typeof found.set !== 'function') return null;
      seen.set(name, found);
      return found;
    }

    /**
     * The descriptor for a whole-URL property (`href`, `src`, `action`, `poster`).
     * Returns null when `target` has no native accessor to stand on.
     */
    function descriptorFor(target, name) {
      const native = nativeAccessor(target, name);
      if (!native) return null;
      return {
        // The native descriptor's own flags, so patching a prototype does not change
        // what `Object.keys` or a `for...in` over an element says.
        configurable: native.configurable !== false,
        enumerable: native.enumerable !== false,
        get() { return destinationOf(native.get.call(this)); },
        set(value) { native.set.call(this, attributeFor(value)); },
      };
    }

    /**
     * The descriptor for one part (`a.pathname = '/y'`). The part is changed on the
     * destination and the whole thing is written back, which is what a browser does —
     * and the reason it has to be the *destination* that is recomposed: setting a
     * part on the proxy URL would move a piece of the descriptor.
     */
    function partDescriptorFor(target, name, part, {readOnly = false} = {}) {
      const native = nativeAccessor(target, name);
      if (!native) return null;
      const descriptor = {
        configurable: native.configurable !== false,
        enumerable: native.enumerable !== false,
        get() {
          const parsed = urlOf(native.get.call(this));
          return parsed ? parsed[part] : '';
        },
      };
      // A part written onto an element with no attribute yet starts from the document,
      // because that is what a browser parses it against — dropping the write would
      // leave `a.pathname = '/y'` doing nothing on a link the page has not filled in.
      if (!readOnly) descriptor.set = function (value) {
        const parsed = urlOf(native.get.call(this)) || urlOf('');
        if (!parsed) return;
        parsed[part] = value;
        native.set.call(this, attributeFor(parsed.href));
      };
      return descriptor;
    }

    /** Patch one property in place; true when the target had it. */
    function patch(target, name) {
      const descriptor = descriptorFor(target, name);
      if (!descriptor) return false;
      Object.defineProperty(target, name, descriptor);
      return true;
    }

    /**
     * Patch every property in `table` (default `PROTOTYPE_URL_PROPERTIES`) against a
     * `globals`-like object, and report what was patched and what was not — a bundle
     * that silently failed to patch `HTMLInputElement.prototype.src` would show it as
     * a site bug rather than as a missing interface.
     */
    function patchAll(globals, table = PROTOTYPE_URL_PROPERTIES) {
      const patched = [], skipped = [];
      for (const [interfaceName, names] of table) {
        const target = globals[interfaceName] && globals[interfaceName].prototype;
        for (const name of names) {
          if (target && patch(target, name)) patched.push(interfaceName + '.' + name);
          else skipped.push(interfaceName + '.' + name);
        }
      }
      return {patched, skipped};
    }

    /**
     * Install the attribute pair over a `globals`-like object: `Element.prototype`'s
     * `setAttribute`/`getAttribute` translated for the URL attributes, so the pair
     * agrees with the property pair — a page that writes `setAttribute('href',
     * '/next')` leaves the door a proxy URL to serve and reads the site address back
     * from the attribute and the property alike.
     *
     * The gate is the element's own chain: `href` is a URL attribute *on the elements
     * that reflect it*, and `'href' in element` is how the browser itself says so —
     * `<div data="x">` stays a string while `<object data>` becomes a request, and a
     * custom element that defines no `href` keeps its attribute as text. Names are
     * matched case-insensitively because HTML attributes are (`setAttribute('SRC')`
     * sets the one `src` the table knows — the lesson `srcset-patch.cjs` records the
     * old engine learning late); the name handed to the native call stays the page's.
     */
    function patchAttributes(globals) {
      const proto = globals && globals.Element && globals.Element.prototype;
      if (!proto || typeof proto.setAttribute !== 'function' || typeof proto.getAttribute !== 'function')
        return {patched: [], skipped: ['Element.setAttribute', 'Element.getAttribute']};
      const nativeSet = proto.setAttribute, nativeGet = proto.getAttribute;
      const reflects = (element, name) => {
        const attr = String(name).toLowerCase();
        return URL_ATTRIBUTE_NAMES.has(attr) && attr in element;
      };
      Object.defineProperty(proto, 'setAttribute', {
        configurable: true, writable: true, enumerable: proto.propertyIsEnumerable('setAttribute'),
        value: function (name, value) {
          return nativeSet.call(this, name, reflects(this, name) ? attributeFor(value) : value);
        },
      });
      Object.defineProperty(proto, 'getAttribute', {
        configurable: true, writable: true, enumerable: proto.propertyIsEnumerable('getAttribute'),
        value: function (name) {
          const raw = nativeGet.call(this, name);
          return raw === null || !reflects(this, name) ? raw : attributeDestination(raw);
        },
      });
      return {patched: ['Element.setAttribute', 'Element.getAttribute'], skipped: []};
    }

    return {destinationOf, attributeFor, attributeDestination, urlOf, descriptorFor, partDescriptorFor,
            patch, patchAll, patchAttributes, isProxiable,
            URL_PARTS, READ_ONLY_URL_PARTS, URL_ATTRIBUTE_NAMES, table: PROTOTYPE_URL_PROPERTIES};
  }

  return {createDomUrls, PROTOTYPE_URL_PROPERTIES, URL_ATTRIBUTE_NAMES, URL_PARTS, READ_ONLY_URL_PARTS, isProxiable};
});
