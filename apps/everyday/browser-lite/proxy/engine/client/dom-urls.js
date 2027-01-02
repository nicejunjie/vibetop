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
  // A WRITTEN URL ALSO HAS TO SAY WHAT KIND OF THING IT IS
  //
  // `frame.src = 'sandbox.html'` is not only a location: it is a *frame*, and the door
  // reads that off the URL before it has fetched anything — it is what makes the
  // document that arrives believe it is nested (`nested=1` in its client config, which
  // decides whether it speaks to the app or stays silent), what binds a cross-origin
  // frame to its own realm, and what a redirect out of it inherits. The server's HTML
  // pass says so (`engine/resource-type.cjs`: an `iframe`/`frame` tag asks for
  // `isIframe`), so a `<iframe src>` in served markup already carries the token — but
  // markup the page writes at run time reaches the door through *this* file, and here
  // the same construct asked for nothing. Measured on codemirror.net/try/ 2026-12-30:
  // the try page builds its sandbox with `document.createElement('iframe')` and
  // `frame.src = 'sandbox.html'`, so its document was served with `nested=0`, believed
  // it owned the tab, and answered for itself to Lite instead of to the page that
  // created it. The engine being replaced has the token on its client-side `src` setter,
  // which is why the same page works there.
  //
  // The rule therefore lives in `table`, next to the interface it belongs to, as
  // `{iframe: true}` — a fact about the construct, in the same words
  // `resource-type.cjs` uses. The *alphabet* is injected (`iframeType`, the codec's
  // string for that flag) because a client file cannot require the codec it is bundled
  // with, and because `worker-shim.js` already takes its type strings the same way. A
  // shim built without it writes no token, which is what every URL this file wrote
  // before this paragraph existed.
  //
  // A CANDIDATE LIST IS NOT A URL EITHER
  //
  // `srcset` and `imagesrcset` are in `table` too, but their value is a candidate list, so
  // translating one means splitting it the way the server's rewriter does — which is why
  // they come in through the injected `srcset` scanner (`engine/srcset.cjs`, the door's
  // own) rather than the plain URL path, and are marked `{srcset: true}` so both doors
  // know to split. The server rewrites them in served markup; a page that renders in
  // JavaScript assigns `img.srcset` at runtime, and a list left untranslated leaves every
  // candidate a raw site URL the door never admitted (measured 2026-12-30: Figma's
  // Community thumbnails, 403 by the dozen).
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // SVG's `href` (`<use href="/icons.svg#x">`): the attribute is rewritten, but the
  // IDL property is an `SVGAnimatedString`, not a string, so patching it is a
  // different shape and is not this module's. Pages read `getAttribute` there — and
  // `patchAttributes` translates that read, so it answers the site's address.
  //
  // `target`, `rel`, `ping` and every other attribute that is not a URL: untouched,
  // by name rather than by accident — `table` lists what is.
  //
  // Typing the *other* constructs the server types — `script.src` as a script,
  // `form.action` and `input.formaction` as a form, `object.data` as an object. Each is
  // the same one-line entry once it is measured, and each changes what the door believes
  // a request is, so none is added on the strength of the iframe measurement. The
  // mechanism is here for them: `where` reaches `attributeFor` from all three write
  // paths, and `dom-attribute-parity.test.cjs` is where a table that has drifted from
  // the server's rule starts failing.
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
  // An entry's optional third element is what a construct's URL has to *say* — see the
  // header: `{iframe: true}` for a frame, `{srcset: true}` for a candidate list — and
  // `dom-attribute-parity.test.cjs` pins that a tag the server types is a tag this table
  // types too. The marker covers a whole entry, which is why `HTMLImageElement` and friends
  // appear twice: their `src` is one URL and their `srcset` is a list of them.
  const PROTOTYPE_URL_PROPERTIES = [
    ['HTMLAnchorElement', ['href']],
    ['HTMLAreaElement', ['href']],
    ['HTMLBaseElement', ['href']],
    ['HTMLLinkElement', ['href'], {tag: 'link'}],
    ['HTMLImageElement', ['src']],
    ['HTMLScriptElement', ['src'], {tag: 'script'}],
    ['HTMLStyleElement', ['href']],
    ['HTMLIFrameElement', ['src'], {iframe: true}],
    ['HTMLFrameElement', ['src'], {iframe: true}],
    ['HTMLEmbedElement', ['src'], {iframe: true}],
    ['HTMLSourceElement', ['src']],
    ['HTMLTrackElement', ['src']],
    // `src` is the media interface's, not `HTMLVideoElement`'s, and a property is spelled the way
    // the browser spells it (`formAction`): an entry that names something no prototype has patches
    // nothing. Amazon's video tiles went straight to `m.media-amazon.com` that way (2026-12-31).
    ['HTMLMediaElement', ['src']],
    ['HTMLVideoElement', ['poster']],
    ['HTMLInputElement', ['src','formAction']],
    ['HTMLButtonElement', ['formAction']],
    ['HTMLFormElement', ['action']],
    ['HTMLObjectElement', ['data'], {iframe: true}],
    // Candidate lists, not URLs: patched only when the shim was built with the door's
    // `srcset` scanner to split them with, and marked so both the property path and the
    // attribute pair run the list through it instead of wrapping the whole value as one URL.
    ['HTMLImageElement', ['srcset'], {srcset: true}],
    ['HTMLSourceElement', ['srcset'], {srcset: true}],
    ['HTMLLinkElement', ['imageSrcset'], {srcset: true}],
  ];

  // The attribute names the table reflects: every property name in it, lower-cased, because `setAttribute`/`getAttribute` speak attribute names
  // and HTML spells those case-insensitively. `dom-urls.test.js` pins the case. The
  // candidate-list names are kept in their own set — the generic path would wrap a whole
  // list as one URL.
  const URL_LIST_ATTRIBUTE_NAMES = new Set(PROTOTYPE_URL_PROPERTIES
    .flatMap(([, names, where]) => (where && where.srcset ? names.map(name => name.toLowerCase()) : [])));
  const URL_ATTRIBUTE_NAMES = new Set(PROTOTYPE_URL_PROPERTIES
    .flatMap(([, names, where]) => (where && where.srcset ? [] : names.map(name => name.toLowerCase()))));
  // Attribute → the property an element that reflects it has: `formaction` is `formAction`.
  const PROPERTY = new Map(PROTOTYPE_URL_PROPERTIES.flatMap(([, names]) => names.map(name => [name.toLowerCase(), name])));

  const HANDLER_NAME = /^on[a-z]/;
  const XLINK = 'http://www.w3.org/1999/xlink';
  // `rewrite-html.cjs`'s `writtenName`, copied because the scanner loads after this file.
  const writtenName = name => 'vt-' + name.toLowerCase().replace(':', '-');

  // The tags whose URL is a *frame*, in the server's own vocabulary
  // (`engine/resource-type.cjs`'s `resourceFlags`). Three paths write an attribute — the
  // property table (which knows an interface), `setAttribute` (which knows an element's
  // `tagName`) and the HTML sink's scanner (which knows a tag) — and one rule has to answer
  // all three, because a frame is a frame whoever wrote its `src`.
  const IFRAME_TAGS = new Set(['iframe', 'frame', 'object', 'embed']);
  const frameConstruct = where => !!(where
    && (where.iframe === true || IFRAME_TAGS.has(String(where.tag || '').toLowerCase())));

  // The same not-a-request policy `engine/adapter.cjs` decides for the server pass —
  // copied rather than required, because a client file cannot `require` and the two
  // tables drifting is how a page ends up with a link the server left alone and the
  // client wrapped anyway; `dom-urls.test.js` pins the copies against each other over
  // a corpus. An empty value, a bare `#fragment` and any scheme that is not http(s) is
  // not something the door can serve, and wrapping one is worse than leaving it: the
  // codec builds a realm URL whose destination it cannot read back. `about:` is the
  // case that was wrapped until it was measured — the door refuses the request, and the
  // frame the page made for itself lands on a realm host of its own instead of staying
  // same-origin with the document that made it (`engine/adapter.cjs`'s `PROXIED_SCHEME`
  // carries the numbers).
  const ABSOLUTE_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
  const PROXIED_SCHEME = /^https?:/i;
  function isProxiable(value) {
    if (!value || value[0] === '#') return false;
    return !ABSOLUTE_SCHEME.test(value) || PROXIED_SCHEME.test(value);
  }

  /**
   * `createDomUrls({realm, url, parse, iframeType})`
   *
   * - `realm`   — the realm from `realm.js`; `resolve` and `location` are used.
   * - `url`     — `(destination, options)` → the proxy URL a browser should request.
   *               Options are what carries a construct's type, so a builder that drops
   *               them writes every URL as the document's own kind.
   * - `parse`   — proxy URL → `{destUrl}` for one of ours, `null` for anything else.
   *               Optional: without it a value is only ever resolved, never read
   *               back, which is enough for a page that only writes URLs.
   * - `iframeType` — the codec's type string for a frame (`'i'`). Optional: without it
   *               nothing is typed, which is the old behaviour rather than a wrong one.
   * - `eventsourceType` — the codec's type string for a stream (`'e'`), used only by the
   *               `EventSource` constructor in `patchConstructors`. Optional, same shape.
   * - `scriptType` — the codec's type string for a script (`'s'`). A browser knows a module by its
   *               address, so an address written here has to be the one the door writes for the
   *               same module in an `import`, or the module runs twice.
   * - `code`    — script text → the same text with its window reads rewritten, for a handler
   *               written as an attribute (`setAttribute('onclick', …)`).
   * - `selector` — the door's `rewriteSelector`, so `a[href^="/"]` asks the written value.
   * - `srcset`  — the door's candidate-list scanner (`engine/srcset.cjs`'s namespace).
   *               Optional: without it the `srcset`/`imagesrcset` entries skip, because
   *               wrapping a whole list as one URL would be worse than wrapping nothing.
   */
  function createDomUrls({realm, url, parse, iframeType, eventsourceType, scriptType, srcset, code = text => text,
    selector = text => text, frameDocument = null, withoutStarter = text => text, frameAttribute = () => {}} = {}) {
    if (!realm || typeof realm.resolve !== 'function') throw new Error('the DOM URL shim needs a realm');
    if (typeof url !== 'function') throw new Error('the DOM URL shim needs a proxy-URL builder');
    const read = typeof parse === 'function' ? parse : () => null;
    // What a construct's URL says about itself, in the codec's alphabet. Null for a shim
    // that was built without a codec to ask, and for every construct but a frame — which
    // the codec serialises as no type segment at all, the document's own kind.
    const frameType = iframeType || null;
    const streamType = eventsourceType || null;
    // The door's own rule (`engine/resource-type.cjs`): a script, and a link that preloads one.
    const scriptConstruct = (where, element) => {
      const tag = String(where && where.tag || '').toLowerCase();
      if (tag !== 'link') return tag === 'script';
      const says = name => String(natives && element && natives.get.call(element, name) || '').toLowerCase();
      const rel = says('rel').split(/\s+/);
      return rel.includes('modulepreload') || (rel.includes('preload') && says('as') === 'script');
    };
    const typeOptions = (where, element) => {
      if (scriptType && scriptConstruct(where, element)) return {resourceType: scriptType};
      if (where && where.eventsource && streamType) return {resourceType: streamType};
      return frameType && frameConstruct(where) ? {resourceType: frameType} : undefined;
    };
    // The list splitter, when the shim was given one: `handleUrlsSet(handler, value)` maps
    // every candidate's URL and rejoins the list with its descriptors intact — the door's
    // own reading of the same attribute value.
    const splitLists = srcset && typeof srcset.handleUrlsSet === 'function' ? srcset.handleUrlsSet : null;
    const refresh = srcset && typeof srcset.handleRefresh === 'function' ? srcset.handleRefresh : null;

    // What the page should see. Three shapes arrive: one of ours (the server wrote
    // it), a destination the page wrote itself, and a relative reference — which is
    // the dangerous one, because the browser would resolve it against the realm.
    function destinationOf(raw) {
      if (raw === null || raw === undefined) return '';
      const value = String(raw);
      if (value === '') return realm.site || realm.location.href;
      const ours = read(value);
      if (ours && ours.destUrl) return ours.destUrl;
      if (realm.placeable && !realm.placeable(value)) return value;
      // Markup nobody rewrote (an XML document, a frame the page wrote into) resolves against
      // this realm's host, which stands for the site's.
      const resolved = realm.resolve(value);
      return typeof realm.siteAddress === 'function' ? realm.siteAddress(resolved) : resolved;
    }

    // WHAT THE PAGE WROTE
    //
    // A value that became a proxy address keeps its original beside it, under the name the door
    // uses for the ones it rewrote (`rewrite-html.cjs`, WHAT THE AUTHOR WROTE). The natives are
    // taken once, before `patchAttributes` puts its own methods in their place.
    let natives = null;
    function takeNatives(globals) {
      const proto = globals && globals.Element && globals.Element.prototype;
      if (!natives && proto && typeof proto.setAttribute === 'function' && typeof proto.getAttribute === 'function'
        && typeof proto.removeAttribute === 'function')
        natives = {get: proto.getAttribute, set: proto.setAttribute, remove: proto.removeAttribute};
    }
    function keepWritten(element, attribute, value, held) {
      if (!natives) return;
      const name = writtenName(attribute);
      if (held !== value) natives.set.call(element, name, value);
      else if (natives.get.call(element, name) !== null) natives.remove.call(element, name);
    }

    // What the attribute should hold. Already-proxied stays as it is, so that a page
    // copying an attribute across elements cannot wrap a proxy URL in a proxy URL,
    // and a value that is not a request (a `#fragment`, a `javascript:` href, a
    // `mailto:`) stays as written — the door cannot serve it, and the codec cannot
    // even read a wrapped one back.
    //
    // `where` is the construct the value is being written for (`{iframe: true}` from the
    // property table, `{tag}` from `setAttribute` or from the HTML scanner) and decides
    // only the URL's *type segment*, never its address: a frame's `src` has to say that a
    // frame is coming. Read-back is unaffected either way — `read()` strips the segment, so
    // `getAttribute('src')` and `frame.src` both answer the site address the page wrote.
    function attributeFor(raw, where, element) {
      if (raw === null || raw === undefined) return '';
      const value = String(raw);
      if (value === '') return value;
      const ours = read(value);
      if (ours && ours.destUrl) return value;
      if (!isProxiable(value)) return value;
      // `https://` and the like are for the browser to refuse. Resolved, it was this page's own address.
      if (realm.placeable && !realm.placeable(value)) return value;
      return url(realm.resolve(value), typeOptions(where, element));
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
     *
     * `where` is the construct this property *is* (the property table's third element),
     * and reaches only the setter: the getter reads a destination out of whatever is
     * there, and a destination has no kind.
     */
    function descriptorFor(target, name, where) {
      const native = nativeAccessor(target, name);
      if (!native) return null;
      // A candidate list: every URL in it goes through the same pair the single-URL
      // properties use, split and rejoined by the door's own scanner. Without the scanner
      // the entry skips — `patch` reports it — rather than wrapping `a.png 1x, b.png 2x`
      // as one enormous destination.
      if (where && where.srcset) {
        if (!splitLists) return null;
        return {
          configurable: native.configurable !== false,
          enumerable: native.enumerable !== false,
          get() {
            // An unset list is the empty string, which is what a browser answers; handing it
            // to the scanner would resolve `''` against the document and call that a URL.
            const raw = native.get.call(this);
            return raw ? splitLists(value => destinationOf(value), raw) : raw;
          },
          set(value) {
            const text = value == null ? '' : String(value), held = splitLists(v => attributeFor(v, where), text);
            keepWritten(this, name, text, held);
            native.set.call(this, held);
          },
        };
      }
      return {
        // The native descriptor's own flags, so patching a prototype does not change
        // what `Object.keys` or a `for...in` over an element says.
        configurable: native.configurable !== false,
        enumerable: native.enumerable !== false,
        get() {
          // Already resolved by the browser, so an empty answer is its own: `new Image().src`.
          const raw = native.get.call(this);
          return raw === '' ? raw : destinationOf(raw);
        },
        set(value) {
          if (where && frameConstruct(where)) frameAttribute(this, name, value);
          const held = attributeFor(value, where, this);
          if (typeof value !== 'object') keepWritten(this, name, String(value), held);
          else if (value !== null) keepWritten(this, name, held === '' ? held : String(value), held);
          native.set.call(this, held);
        },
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
          const raw = native.get.call(this);
          const parsed = raw === '' ? null : urlOf(raw);
          return parsed ? parsed[part] : part === 'protocol' ? ':' : '';
        },
      };
      // A part written onto an element with no attribute yet starts from the document,
      // because that is what a browser parses it against — dropping the write would
      // leave `a.pathname = '/y'` doing nothing on a link the page has not filled in.
      if (!readOnly) descriptor.set = function (value) {
        const parsed = urlOf(native.get.call(this)) || urlOf('');
        if (!parsed) return;
        parsed[part] = value;
        const held = attributeFor(parsed.href);
        keepWritten(this, name, parsed.href, held);
        native.set.call(this, held);
      };
      return descriptor;
    }

    /** Patch one property in place; true when the target had it. */
    function patch(target, name, where) {
      const descriptor = descriptorFor(target, name, where);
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
      takeNatives(globals);
      for (const [interfaceName, names, where] of table) {
        const target = globals[interfaceName] && globals[interfaceName].prototype;
        for (const name of names) {
          if (target && patch(target, name, where)) patched.push(interfaceName + '.' + name);
          else skipped.push(interfaceName + '.' + name);
        }
      }
      if (table !== PROTOTYPE_URL_PROPERTIES) return {patched, skipped};
      // A link is also its own URL object: a router reads `a.pathname`, and `'' + a` is its `href`.
      for (const interfaceName of ['HTMLAnchorElement', 'HTMLAreaElement']) {
        const target = globals[interfaceName] && globals[interfaceName].prototype;
        for (const part of [...URL_PARTS, ...READ_ONLY_URL_PARTS]) {
          const label = interfaceName + '.' + part;
          const descriptor = target && Object.getOwnPropertyDescriptor(target, part)
            && partDescriptorFor(target, 'href', part, {readOnly: READ_ONLY_URL_PARTS.includes(part)});
          if (!descriptor) { skipped.push(label); continue; }
          Object.defineProperty(target, part, descriptor);
          patched.push(label);
        }
        if (target && Object.getOwnPropertyDescriptor(target, 'toString'))
          Object.defineProperty(target, 'toString', {configurable: true, enumerable: true, writable: true,
            value: function toString() { return this.href; }});
      }
      // Addresses the browser reports and nobody sets.
      for (const [interfaceName, name] of [['HTMLImageElement', 'currentSrc'], ['HTMLMediaElement', 'currentSrc'], ['StyleSheet', 'href']]) {
        const target = globals[interfaceName] && globals[interfaceName].prototype;
        const found = target && Object.getOwnPropertyDescriptor(target, name);
        if (!found || typeof found.get !== 'function') { skipped.push(interfaceName + '.' + name); continue; }
        Object.defineProperty(target, name, {configurable: true, enumerable: found.enumerable,
          get() { const raw = found.get.call(this); return raw ? destinationOf(raw) : raw; }});
        patched.push(interfaceName + '.' + name);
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
      takeNatives(globals);
      const nativeSet = proto.setAttribute, nativeGet = proto.getAttribute;
      // What the attribute will hold for a value the page wrote, or the value itself.
      const isFrameDocument = (element, attr) => attr === 'srcdoc' && !!frameDocument && /^iframe$/i.test(element.tagName);
      // A component's own `src` property is not the browser's: nothing loads it, and the component
      // reads the value back and builds on it (reddit.com's comment sorting).
      const owns = (element, attr) => PROPERTY.get(attr) in element && !String(element.tagName).includes('-');
      const heldFor = (element, attr, value) => {
        if (attr === 'srcdoc') return isFrameDocument(element, attr) ? frameDocument(value) : value;
        if (HANDLER_NAME.test(attr)) return code(String(value));
        // A policy names the site's hosts, and here everything comes from Lite's: Transcend's consent script puts
        // one in itself, and Costco lost its pictures. The door drops those the site serves (`dropMetaPolicy`).
        if (attr === 'http-equiv') return isMeta(element) && /^\s*content-security-policy\s*$/i.test(value) ? 'x-policy' : value;
        if (attr === 'content') return refresh && isMeta(element) && /^\s*refresh\s*$/i.test(nativeGet.call(element, 'http-equiv') || '')
          ? refresh(address => attributeFor(address, {tag: 'a'}), value) : value;
        if (attr === 'xlink:href') return attributeFor(value, {tag: element.tagName});
        if (URL_LIST_ATTRIBUTE_NAMES.has(attr) && owns(element, attr))
          return splitLists ? splitLists(attributeFor, value == null ? '' : String(value)) : value;
        return reflects(element, attr) ? attributeFor(value, {tag: element.tagName}, element) : value;
      };
      // `content` is an address in one element only, and only once it says `http-equiv=refresh`.
      const isMeta = element => String(element.tagName).toLowerCase() === 'meta';
      const tracked = attr => attr === 'content' || attr === 'http-equiv' || URL_ATTRIBUTE_NAMES.has(attr) || URL_LIST_ATTRIBUTE_NAMES.has(attr)
        || attr === 'xlink:href' || attr === 'srcdoc' || HANDLER_NAME.test(attr);
      // What the page wrote for `attr`, given what the attribute holds.
      const writtenFor = (element, attr, raw) => {
        const kept = nativeGet.call(element, writtenName(attr));
        if (kept !== null) return kept;
        if (attr === 'srcdoc') return withoutStarter(raw);
        if (URL_LIST_ATTRIBUTE_NAMES.has(attr) && owns(element, attr))
          return splitLists ? splitLists(attributeDestination, raw) : raw;
        return attr === 'xlink:href' || reflects(element, attr) ? attributeDestination(raw) : raw;
      };
      const reflects = (element, name) => {
        const attr = String(name).toLowerCase();
        return URL_ATTRIBUTE_NAMES.has(attr) && owns(element, attr);
      };
      Object.defineProperty(proto, 'setAttribute', {
        configurable: true, writable: true, enumerable: proto.propertyIsEnumerable('setAttribute'),
        value: function (name, value) {
          // The element's own tag is what says whether this URL is a frame's — the same
          // word the server's pass reads, so `iframe.setAttribute('src', x)` and a
          // `<iframe src=x>` in served markup reach the door saying the same thing.
          const attr = String(name).toLowerCase();
          // Before the browser learns it is a refresh: it reads the address at that moment.
          if (arguments.length > 1 && attr === 'http-equiv' && /^\s*refresh\s*$/i.test(value) && isMeta(this)) becomeRefresh(this);
          if (arguments.length < 2 || !tracked(attr)) {
            const set = nativeSet.apply(this, arguments);
            if (attr === 'rel' || attr === 'as') retypeLink(this);
            return set;
          }
          frameAttribute(this, attr, value);
          const held = heldFor(this, attr, value);
          keepWritten(this, attr, String(value), held === value ? String(value) : held);
          return nativeSet.call(this, name, held);
        },
      });
      Object.defineProperty(proto, 'getAttribute', {
        configurable: true, writable: true, enumerable: proto.propertyIsEnumerable('getAttribute'),
        value: function (name) {
          const raw = nativeGet.call(this, name);
          if (raw === null) return raw;
          const attr = String(name).toLowerCase();
          return tracked(attr) ? writtenFor(this, attr, raw) : raw;
        },
      });
      const patched = ['Element.setAttribute', 'Element.getAttribute'], skipped = [];
      function becomeRefresh(element) {
        const raw = nativeGet.call(element, 'content');
        const held = raw === null || !refresh ? raw : refresh(address => attributeFor(address, {tag: 'a'}), raw);
        if (held === raw) return;
        keepWritten(element, 'content', raw, held);
        nativeSet.call(element, 'content', held);
      }
      const meta = globals.HTMLMetaElement && globals.HTMLMetaElement.prototype;
      for (const [name, attr] of [['content', 'content'], ['httpEquiv', 'http-equiv']]) {
        const native = meta && nativeAccessor(meta, name);
        if (native) Object.defineProperty(meta, name, {configurable: true, enumerable: native.enumerable,
          get() { return this.getAttribute(attr) || ''; }, set(value) { this.setAttribute(attr, value); }});
      }
      // `link.href = x; link.rel = 'modulepreload'`: what the address is for is known last.
      const frame = globals.HTMLIFrameElement && globals.HTMLIFrameElement.prototype;
      const srcdoc = frameDocument && frame && nativeAccessor(frame, 'srcdoc');
      if (srcdoc) {
        Object.defineProperty(frame, 'srcdoc', {configurable: true, enumerable: srcdoc.enumerable,
          get() { const raw = nativeGet.call(this, 'srcdoc'); return raw === null ? '' : writtenFor(this, 'srcdoc', raw); },
          set(value) { this.setAttribute('srcdoc', value); }});
        patched.push('HTMLIFrameElement.srcdoc');
      }
      function retypeLink(element) {
        if (String(element.tagName).toLowerCase() !== 'link') return;
        const raw = nativeGet.call(element, 'href'), ours = raw && read(raw);
        if (!ours || !ours.destUrl) return;
        const held = url(ours.destUrl, typeOptions({tag: 'link'}, element));
        if (held !== raw) nativeSet.call(element, 'href', held);
      }
      const link = globals.HTMLLinkElement && globals.HTMLLinkElement.prototype;
      for (const name of ['rel', 'as']) {
        const native = link && nativeAccessor(link, name);
        if (native) Object.defineProperty(link, name, Object.assign({}, native, {
          set(value) { native.set.call(this, value); retypeLink(this); }}));
      }
      const replace = (owner, label, name, build) => {
        const found = owner && Object.getOwnPropertyDescriptor(owner, name);
        const native = found && (typeof found.value === 'function' ? found.value : found.get);
        if (typeof native !== 'function') return skipped.push(label + '.' + name);
        const made = build(native, found);
        Object.defineProperty(owner, name, Object.assign({configurable: true, enumerable: found.enumerable},
          typeof found.value === 'function' ? {writable: true, value: made} : made));
        patched.push(label + '.' + name);
      };
      const dropKept = (element, attr) => {
        if (natives && tracked(attr) && nativeGet.call(element, writtenName(attr)) !== null)
          natives.remove.call(element, writtenName(attr));
      };
      replace(proto, 'Element', 'removeAttribute', native => function removeAttribute(name) {
        dropKept(this, String(name).toLowerCase());
        return native.apply(this, arguments);
      });
      // The namespaced calls, for the two spellings an SVG icon has: `href`, and React's `xlink:href`.
      const spelled = (namespace, name) => {
        const attr = String(name).toLowerCase();
        return namespace === XLINK && /^(?:xlink:)?href$/.test(attr) ? 'xlink:href' : namespace ? null : attr;
      };
      replace(proto, 'Element', 'setAttributeNS', native => function setAttributeNS(namespace, name, value) {
        const attr = spelled(namespace, name);
        if (arguments.length < 3 || attr === null || !tracked(attr)) return native.apply(this, arguments);
        const held = heldFor(this, attr, value);
        keepWritten(this, attr, String(value), held === value ? String(value) : held);
        return native.call(this, namespace, name, held);
      });
      replace(proto, 'Element', 'getAttributeNS', native => function getAttributeNS(namespace, name) {
        const raw = native.apply(this, arguments), attr = raw === null ? null : spelled(namespace, name);
        return attr !== null && tracked(attr) ? writtenFor(this, attr, raw) : raw;
      });
      replace(proto, 'Element', 'removeAttributeNS', native => function removeAttributeNS(namespace, name) {
        const attr = spelled(namespace, name);
        if (attr !== null) dropKept(this, attr);
        return native.apply(this, arguments);
      });

      // The lists. The kept values are Lite's, and a page that copies or strips every attribute
      // it finds (a hydrating framework, a sanitiser) has no business with them.
      const isKept = name => name.startsWith('vt-');
      replace(proto, 'Element', 'getAttributeNames', native => function getAttributeNames() {
        return native.call(this).filter(name => !isKept(name));
      });
      replace(proto, 'Element', 'attributes', native => ({get() {
        const list = native.call(this);
        if (list && !mapOwner.has(list)) mapOwner.set(list, this);
        for (let i = 0; list && i < list.length; i++) if (isKept(list[i].name)) return visible(list);
        return list;
      }}));
      const views = new WeakMap();
      function visible(list) {
        let view = views.get(list);
        if (view) return view;
        const shown = () => Array.prototype.filter.call(list, attribute => !isKept(attribute.name));
        const own = {item: index => shown()[index >>> 0] || null, [Symbol.iterator]: () => shown()[Symbol.iterator]()};
        view = new Proxy(list, {
          get(target, name) {
            if (name === 'length') return shown().length;
            if (typeof name === 'string' && /^\d+$/.test(name)) return shown()[name];
            if (Object.prototype.hasOwnProperty.call(own, name)) return own[name];
            const value = Reflect.get(target, name, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
          has: (target, name) => typeof name === 'string' && /^\d+$/.test(name) ? +name < shown().length : Reflect.has(target, name),
        });
        views.set(list, view);
        return view;
      }
      const attr = globals.Attr && globals.Attr.prototype;
      // An attribute made on its own (`createAttribute`) learns its element when it is attached, and a
      // picture is fetched at that moment: what it holds is settled just before.
      const rawValue = attr && nativeAccessor(attr, 'value');
      const mapOwner = new WeakMap();   // `attributes` -> its element, which the list does not tell
      const settle = (element, node) => {
        if (!element || !rawValue || !node || node.nodeType !== 2 || node.ownerElement) return;
        const name = spelled(node.namespaceURI, node.name);
        if (name === null || !tracked(name)) return;
        const value = rawValue.get.call(node), held = heldFor(element, name, value);
        keepWritten(element, name, value, held === value ? value : held);
        if (held !== value) rawValue.set.call(node, held);
      };
      for (const name of ['setAttributeNode', 'setAttributeNodeNS'])
        replace(proto, 'Element', name, native => ({[name](node) { settle(this, node); return native.apply(this, arguments); }})[name]);
      const map = globals.NamedNodeMap && globals.NamedNodeMap.prototype;
      for (const name of ['setNamedItem', 'setNamedItemNS'])
        replace(map, 'NamedNodeMap', name, native => ({[name](node) { settle(mapOwner.get(this), node); return native.apply(this, arguments); }})[name]);

      // Documents the browser parsed for the page beside this one. A page moves their nodes over
      // (deviantart.com's descriptions, cleaned as XHTML), and by then nobody asks what is in them.
      const claimed = new WeakSet();
      const claim = root => {
        if (!root || claimed.has(root) || typeof root.querySelectorAll !== 'function') return root;
        claimed.add(root);
        for (const element of root.querySelectorAll('*')) {
          if (!/^http:\/\/www\.w3\.org\/(?:1999\/xhtml|2000\/svg)$/.test(element.namespaceURI)) continue;
          for (const name of proto.getAttributeNames ? element.getAttributeNames() : [])
            if (tracked(name.toLowerCase())) element.setAttribute(name, nativeGet.call(element, name));
          if (element.content && element.content.nodeType === 11) claim(element.content);
        }
        return root;
      };
      replace(globals.DOMParser && globals.DOMParser.prototype, 'DOMParser', 'parseFromString', native => function parseFromString(text, type) {
        const made = native.apply(this, arguments);
        return /^text\/html$/i.test(String(type)) ? made : claim(made);   // `html-sink.js` has done that text
      });
      replace(globals.Document, 'Document', 'parseHTMLUnsafe', native => function parseHTMLUnsafe() { return claim(native.apply(this, arguments)); });
      for (const name of ['response', 'responseXML'])
        replace(globals.XMLHttpRequest && globals.XMLHttpRequest.prototype, 'XMLHttpRequest', name, (native, found) => ({
          get() { const made = native.call(this); return made && made.nodeType === 9 ? claim(made) : made; }, set: found.set}));
      replace(attr, 'Attr', 'value', (native, found) => ({
        get() {
          const raw = native.call(this), element = this.ownerElement, name = String(this.name).toLowerCase();
          return element && tracked(name) ? writtenFor(element, name, raw) : raw;
        },
        set(value) {
          const element = this.ownerElement;
          if (element && tracked(String(this.name).toLowerCase())) element.setAttribute(this.name, value);
          else found.set.call(this, value);
        },
      }));

      for (const [label, names] of [['Element', ['querySelector', 'querySelectorAll', 'matches', 'closest', 'webkitMatchesSelector']],
        ['Document', ['querySelector', 'querySelectorAll']], ['DocumentFragment', ['querySelector', 'querySelectorAll']]])
        for (const name of names)
          replace(globals[label] && globals[label].prototype, label, name, native => ({[name](...args) {
            if (typeof args[0] === 'string') args[0] = selector(args[0]);
            return native.apply(this, args);
          }})[name]);
      return {patched, skipped};
    }

    /**
     * Install the URL-taking constructors over a `globals`-like object.
     *
     * A constructor reads its argument itself: the browser resolves it against the realm's
     * own address and asks the network before any patched setter runs, so the property table
     * and the attribute pair never see these values. Two exist on a realm page —
     * `new EventSource(url)` (LaunchDarkly's stream, measured escaping to
     * `clientstream.launchdarkly.com` and answered 403 by the site's own wall on 2026-12-30,
     * where the engine being replaced carries the request through the door: it overrides the
     * same constructor and types the URL `e`) and `new Audio(src)`. Media asks for no type
     * segment, which is what the server's pass gives an `<audio src>` (`resource-type.cjs`:
     * media requests nothing), and EventSource asks for the codec's `e`.
     *
     * `Audio` and `HTMLAudioElement` are the same function in a browser, so the wrapper is
     * installed under both names and that identity survives.
     */
    function patchConstructors(globals) {
      const patched = [], skipped = [];
      const rewrap = (Native, label, build) => {
        if (typeof Native !== 'function') { skipped.push(label); return null; }
        function VtConstructor(...args) {
          if (args.length && args[0] !== null && args[0] !== undefined) args[0] = build(args[0]);
          const instance = new Native(...args);
          // The page's `new` asked for the wrapper's (or a subclass's) prototype; the native
          // constructor made the object, so give it that prototype before handing it back —
          // `instanceof EventSource` has to keep answering true, and `EventSource.prototype`
          // below is the native one, so nothing else about the instance changes.
          Object.setPrototypeOf(instance, (new.target && new.target.prototype) || Native.prototype);
          return instance;
        }
        VtConstructor.prototype = Native.prototype;
        Object.setPrototypeOf(VtConstructor, Native);   // statics — `EventSource.CONNECTING` — ride the chain
        return VtConstructor;
      };

      const events = rewrap(globals.EventSource, 'EventSource', address => attributeFor(address, {eventsource: true}));
      if (events) {
        globals.EventSource = events;
        patched.push('EventSource');
        // The spec's `url` is the resolved address; the browser resolved ours, so the read
        // comes back translated — the page gets the address it named, as `response.url` does.
        const found = Object.getOwnPropertyDescriptor(globals.EventSource.prototype, 'url');
        if (found && typeof found.get === 'function') {
          Object.defineProperty(globals.EventSource.prototype, 'url', {
            configurable: true, enumerable: found.enumerable,
            get: function () { const raw = found.get.call(this); return attributeDestination(raw); },
          });
          patched.push('EventSource.url');
        }
      }

      const audio = rewrap(globals.Audio, 'Audio', src => attributeFor(src));
      if (audio) {
        globals.Audio = audio;
        if (globals.HTMLAudioElement) globals.HTMLAudioElement = audio;
        patched.push('Audio');
      }

      return {patched, skipped};
    }

    return {destinationOf, attributeFor, attributeDestination, urlOf, descriptorFor, partDescriptorFor,
            patch, patchAll, patchAttributes, patchConstructors, isProxiable, frameConstruct,
            URL_PARTS, READ_ONLY_URL_PARTS, URL_ATTRIBUTE_NAMES, URL_LIST_ATTRIBUTE_NAMES, table: PROTOTYPE_URL_PROPERTIES};
  }

  return {createDomUrls, PROTOTYPE_URL_PROPERTIES, URL_ATTRIBUTE_NAMES, URL_LIST_ATTRIBUTE_NAMES, URL_PARTS, READ_ONLY_URL_PARTS,
          IFRAME_TAGS, isProxiable};
});
