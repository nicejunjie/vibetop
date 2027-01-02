(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopCssSink=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The CSS a page hands the browser *after* the door has served the stylesheets.
  //
  // WHAT THIS IS FOR
  //
  // `engine/rewrite-css.cjs` runs over the `.css` bodies the door fetches; `dom-urls.js`
  // virtualises the URL an element is assigned one at a time. Neither of them sees a CSS
  // *string* the page builds later and gives straight to the CSS engine, and a page does that in
  // ways it cannot avoid: `new FontFace(name, src)`; `insertRule` / `replace` /
  // `replaceSync` on a constructed stylesheet; `el.style.background = 'url(/x.png)'` (and the
  // same through `setProperty` or `cssText`); `el.setAttribute('style', …)`; and a `<style>`
  // element filled before it is inserted — with `textContent`, with `innerHTML`, or by appending
  // a text node, which is the spelling that has no property to hook (the bottom of `patch`). (One
  // of those is a property the browser may not have as a property at all, which is what
  // `namedOnto` below is for.)
  //
  // Two failures, not one. An absolute site URL in such a string is fetched *directly* — out
  // of the door, so on a real host it leaves for the open internet and on the test proxy it
  // 403s. Measured on Excalidraw: 230 `new FontFace` calls, every one naming a font on its own
  // CDN, none of them reaching the door, while the engine being replaced answered zero escapes
  // on the same page because its style processor runs over that same string before the
  // constructor sees it.
  //
  // A *relative* one is worse, because it is fetched from the wrong address rather than the
  // right one uncalled-for: the browser resolves it against the document's URL, which is the
  // realm's proxy address, so `/x.png` becomes `https://bl-u1000-….vt-proxy…/x.png` — a path
  // with no session in it, which is not a proxy URL at all.
  //
  // So the string is rewritten here with the door's own CSS pass over the same builder a
  // rewritten `<img src>` uses. One rule, one implementation, two moments: served bytes at the
  // door, runtime CSS here.
  //
  // WHY THE READS ARE TRANSLATED TOO
  //
  // A write that rewrites leaves the attribute — here the CSSOM — holding a realm URL, so the
  // read of it has to answer the site's address or the page meets Lite's host in its own
  // values: `el.style.background = el.style.background` would store a proxy URL inside a proxy
  // URL were the write not idempotent, and a page that compares a computed `background-image`
  // against the URL it wrote compares it against a host it has never heard of. So the getter
  // side restores, exactly as `html-sink.js` does for `innerHTML`, with the same limit: an
  // author's *relative* spelling cannot be recovered, because the door wrote an absolute proxy
  // URL and only the destination survives reading it back.
  //
  // WHY THE SCAN IS GUARDED
  //
  // `getPropertyValue` answers every style read a page makes, animation loops included, and
  // almost none of them mention a URL. A proxy URL always carries a scheme and a CSS URL
  // always arrives through `url()` or `@import`, so two substring tests decide whether the
  // scanner has anything to find. The guard is what keeps a per-read translation off the hot
  // path rather than on it.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // `FontFace` has no getter — the source goes in and never comes back out — so its rewrite is
  // one-way and nothing is restored.
  //
  // `CSSRule.cssText` (`sheet.cssRules[0].cssText`) reads a rule the browser has already
  // parsed, and its URL is inside a string the CSSOM owns; the engine being replaced leaves it
  // alone too. A rule's own `style` is a `CSSStyleDeclaration`, so the properties on it are
  // translated, which is where a page actually reads a URL from.
  //
  // `innerText` on a `<style>` (the older, layout-forcing spelling of `textContent`, which a
  // stylesheet never needs) and `document.fonts.add`/`load`, which take a `FontFace` or a font
  // shorthand and no URL.
  //
  // `replaceChild` on a `<style>`: a page that changes a stylesheet's text replaces the element far
  // more often than it replaces its text node, and the two doors above cover the text either way —
  // adding this one is a third call on `appendChild`'s hot path for a shape nobody was measured
  // using.
  //
  // And a `<link rel=stylesheet>` the page creates: its `href` is a DOM URL property, which is
  // `dom-urls.js`'s, and the sheet it loads is served bytes.

  const URL_PROPS = ['background', 'backgroundImage', 'borderImage', 'borderImageSource', 'listStyle',
    'listStyleImage', 'cursor', 'mask', 'maskImage', 'webkitMask', 'webkitMaskImage',
    // The capitalised pair exists in the same prototypes as the lower-case one (a WebKit/Blink
    // legacy alias), and a page that writes it writes it in minified code today.
    'WebkitMask', 'WebkitMaskImage'];

  // The same properties in the spelling `setProperty` and `getPropertyValue` take. Spelled out rather
  // derived from the camel-case name, because the vendor prefixes do not convert by rule: `WebkitMaskImage`
  // is `-webkit-mask-image`, and so — in some engines — is the lower-case `webkitMaskImage`.
  const NAMED_URL_PROPERTIES = {
    background: 'background', backgroundImage: 'background-image',
    borderImage: 'border-image', borderImageSource: 'border-image-source',
    listStyle: 'list-style', listStyleImage: 'list-style-image',
    cursor: 'cursor', mask: 'mask', maskImage: 'mask-image',
    webkitMask: '-webkit-mask', webkitMaskImage: '-webkit-mask-image',
    WebkitMask: '-webkit-mask', WebkitMaskImage: '-webkit-mask-image',
  };

  /**
   * `createCssSink({globals, rewriteCss, url, parse})`
   *
   * - `globals`     — the window: where `FontFace` and the prototypes `patch` installs over
   *                   are read from. Read rather than assumed, because this runs in whatever
   *                   browser the tab is, and a prototype without the property (a worker, a
   *                   browser that moved it) is a line in the report rather than a throw.
   * - `rewriteCss`  — the door's CSS pass (`engine/rewrite-css.cjs`), shipped in the client
   *                   bundle so that one scanner reads a served sheet and a runtime string.
   * - `url`         — a value the author wrote → what the CSSOM should hold. Pass
   *                   `dom-urls.js`'s attribute builder: it resolves a relative reference
   *                   against the document, leaves a not-a-request alone (`#blur`, `data:`),
   *                   and leaves a value that is already ours alone.
   * - `parse`       — proxy URL → `{destUrl}` for one of ours, so the reads can answer the
   *                   site's address. Optional: without it the reads say what the CSSOM holds.
   */
  function createCssSink({globals, rewriteCss, url, parse} = {}) {
    if (typeof rewriteCss !== 'function') throw new Error('the CSS sink needs the door\'s CSS pass');
    if (typeof url !== 'function') throw new Error('the CSS sink needs the URL builder');
    const read = typeof parse === 'function' ? parse : () => null;

    // `url (x)` with a space is legal CSS and the scanner reads it, so the guard allows one;
    // `@import` is guarded on the at-keyword alone because it can be followed by a quoted
    // string, a `layer()` clause, or a `url()`.
    const WORTH_SCANNING = /(?:url\s*\(|@import|\[\s*(?:href|src|srcset|action|formaction|poster)\s*[~|^$*]?=|:where\(\[vt-)/i;
    function worthScanning(text) {
      return typeof text === 'string' && text.length > 0 && WORTH_SCANNING.test(text);
    }

    function rewrite(css) {
      if (!worthScanning(css)) return css;
      return rewriteCss(css, value => url(value, {css: true}));
    }

    function toSiteAddress(value) {
      const ours = read(value);
      return ours && ours.destUrl ? ours.destUrl : value;
    }

    function restore(css) {
      // A proxy URL always carries a scheme, so a value without one cannot contain a URL of
      // ours — which is the whole of the guard that keeps this off the `getComputedStyle` path.
      if (typeof css !== 'string' || css.indexOf('://') < 0) return css;
      return rewriteCss(css, toSiteAddress, {restore: true});
    }

    /**
     * Install over a `globals`-like object. Each surface is reported by name, patched or
     * skipped, because a context without `CSSStyleSheet` (a worker, a bare VM) is a reason not
     * to wrap something, and the report is where that reason is written down rather than
     * inferred from a page that rewrites nothing.
     */
    function patch(target = globals) {
      const patched = [], skipped = [];
      const win = target || {};

      // A method whose CSS travels in one argument: `insertRule(rule, index)`,
      // `replaceSync(text)`, `setProperty(name, value)`. Which argument, and what to hand back,
      // is the caller's — the job here is to keep the native function's `this` and its return.
      const method = (proto, name, label, rewriteArgument) => {
        const found = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!found || typeof found.value !== 'function') return skipped.push(label);
        const native = found.value;
        try {
          Object.defineProperty(proto, name, {
            configurable: true, enumerable: found.enumerable, writable: found.writable,
            value: function (...args) { return native.apply(this, rewriteArgument(args)); },
          });
          patched.push(label);
        } catch { skipped.push(label); }
      };

      // A pair that stores a URL and answers one: the setter takes what the page wrote, the
      // getter gives back what the page meant. A property with only one half (an exotic
      // prototype with a setter and no getter) is skipped rather than finished: half a
      // translation is how a read-modify-write loses a URL.
      const pair = (proto, name, label) => {
        const found = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!found || typeof found.get !== 'function' || typeof found.set !== 'function')
          return skipped.push(label);
        try {
          Object.defineProperty(proto, name, {
            configurable: true, enumerable: found.enumerable,
            get: function () { return restore(found.get.call(this)); },
            set: function (css) { found.set.call(this, rewrite(css)); },
          });
          patched.push(label);
        } catch { skipped.push(label); }
      };

      // The named URL properties, for the engine that keeps none of them as a descriptor.
      //
      // Measured on WebKit (2026-12-30): `style.backgroundImage` reads and writes, yet the name is on
      // neither `CSSStyleDeclaration.prototype` nor the declaration itself — the object resolves it
      // *dynamically*, and that resolution outranks the prototype (`[LegacyOverrideBuiltIns]`), so an
      // accessor defined on the prototype is installed, never called, and the page's write reaches the
      // browser with the site's own URL in it. Measured consequence: YouTube sets the player's thumbnail
      // background that way, the browser dialled `i.ytimg.com` itself, and the door — which has no session
      // to find in a request for a foreign host — answered 403. An **own** accessor on the declaration
      // does win (measured), so that is where they go.
      //
      // The `style` getter is the only place a declaration can be met before the page writes to it, and it
      // answers the same object every time (measured), so the accessors are installed once per object and
      // the identity a page may already be holding is untouched.
      //
      // Each accessor delegates to the two methods patched above: a named write gets the rewrite
      // `setProperty` gives and a named read the restore `getPropertyValue` gives. One rule, either
      // spelling — and both spellings get one, because `style['background-image'] = …` is the same dynamic
      // name with the dashes left in.
      const declarations = new WeakSet();
      const namedOnto = (win, names) => {
        if (!names.length) return;
        const pairs = [];
        const installed = new Set();
        for (const name of names) {
          const dashed = NAMED_URL_PROPERTIES[name];
          if (!dashed) continue;
          for (const jsName of dashed === name ? [name] : [name, dashed]) {
            if (installed.has(jsName)) continue;
            installed.add(jsName);
            pairs.push([jsName, dashed]);
          }
        }
        const on = (proto, label) => {
          const found = proto && Object.getOwnPropertyDescriptor(proto, 'style');
          if (!found || typeof found.get !== 'function') return skipped.push(label);
          const native = found.get;
          try {
            Object.defineProperty(proto, 'style', {
              configurable: true, enumerable: found.enumerable, set: found.set,
              get() {
                const declaration = native.call(this);
                if (!declaration || declarations.has(declaration)) return declaration;
                for (const [jsName, dashed] of pairs) {
                  try {
                    Object.defineProperty(declaration, jsName, {
                      configurable: true, enumerable: false,
                      get() { return this.getPropertyValue(dashed); },
                      // An empty write removes the property in the browser, and `setProperty('')` is how
                      // the CSSOM says to remove it — so the delegation needs no special case.
                      set(value) { this.setProperty(dashed, value === undefined ? '' : String(value)); },
                    });
                  } catch { /* a declaration that will not take it keeps the browser's own behaviour */ }
                }
                declarations.add(declaration);
                return declaration;
              },
            });
            patched.push(label);
          } catch { skipped.push(label); }
        };
        on(win.HTMLElement && win.HTMLElement.prototype, 'HTMLElement.style (named URL properties)');
        on(win.SVGElement && win.SVGElement.prototype, 'SVGElement.style (named URL properties)');
      };

      // `new FontFace(family, source, descriptors)` — where `source` is a CSS `src` value *or*
      // the bytes of the font, and a byte array is the reason the argument is tested rather
      // than scanned. A constructor that returns an object answers `new` with that object, so
      // the page gets a real `FontFace` (which is what `document.fonts.add` insists on) and
      // `Shim.prototype = FontFace.prototype` keeps `instanceof` answering what it did before.
      const Face = win.FontFace;
      if (typeof Face === 'function' && Face.prototype) {
        try {
          const Shim = function (family, source, descriptors) {
            return new Face(family, typeof source === 'string' ? rewrite(source) : source, descriptors);
          };
          Shim.prototype = Face.prototype;
          Object.defineProperty(win, 'FontFace', {configurable: true, writable: true, value: Shim});
          patched.push('FontFace');
        } catch { skipped.push('FontFace'); }
      } else skipped.push('FontFace');

      const sheet = win.CSSStyleSheet && win.CSSStyleSheet.prototype;
      method(sheet, 'insertRule', 'CSSStyleSheet.insertRule', args => [rewrite(args[0]), args[1]]);
      // The constructed-stylesheet pair: `replace` returns the native promise and `replaceSync`
      // the native undefined, and both take the whole sheet as one string. `replace` with no
      // argument is a TypeError the page should get from the native method, so the argument is
      // rewritten only when there is one.
      method(sheet, 'replace', 'CSSStyleSheet.replace',
        args => args.length ? [rewrite(args[0])] : args);
      method(sheet, 'replaceSync', 'CSSStyleSheet.replaceSync',
        args => args.length ? [rewrite(args[0])] : args);

      // A method that *answers* a value instead of being handed one — the read half of
      // `setProperty`, and the one every `getComputedStyle` read goes through.
      const reader = (proto, name, label) => {
        const found = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!found || typeof found.value !== 'function') return skipped.push(label);
        const native = found.value;
        try {
          Object.defineProperty(proto, name, {
            configurable: true, enumerable: found.enumerable, writable: found.writable,
            value: function (...args) { return restore(native.apply(this, args)); },
          });
          patched.push(label);
        } catch { skipped.push(label); }
      };

      const style = win.CSSStyleDeclaration && win.CSSStyleDeclaration.prototype;
      pair(style, 'cssText', 'CSSStyleDeclaration.cssText');
      reader(style, 'getPropertyValue', 'CSSStyleDeclaration.getPropertyValue');
      method(style, 'setProperty', 'CSSStyleDeclaration.setProperty',
        args => [args[0], rewrite(args[1]), args[2]]);
      // Where the engine keeps a named property as a pair, patch it where it lives; where it does not,
      // the same property is installed per declaration object — see `namedOnto`.
      const named = [];
      for (const name of URL_PROPS) {
        const found = style && Object.getOwnPropertyDescriptor(style, name);
        if (found && typeof found.get === 'function' && typeof found.set === 'function')
          pair(style, name, 'CSSStyleDeclaration.' + name);
        else named.push(name);
      }
      namedOnto(win, named);

      // The `style` *attribute*, for the page that builds its DOM without a parser. A relative
      // `url()` in it is resolved against the document whichever way it arrives, so the
      // attribute needs the pass as well as the property does — and `dom-urls.js`, which already
      // wraps `setAttribute` for the URL-reflecting attributes, leaves `style` alone because it
      // is not one. These wrappers sit on top of that patch (the bundle installs dom-urls
      // first), touch no other attribute name, and hand the value on, so the two can never wrap
      // the same URL twice.
      //
      // A value that is not a string is left as it came: a page enforcing Trusted Types hands a
      // wrapper, and unwrapping one is its own policy's job.
      const element = win.Element && win.Element.prototype;
      const attribute = (name, label, nameAt, valueAt) => {
        const found = element && Object.getOwnPropertyDescriptor(element, name);
        if (!found || typeof found.value !== 'function') return skipped.push(label);
        const native = found.value;
        try {
          Object.defineProperty(element, name, {
            configurable: true, enumerable: found.enumerable, writable: found.writable,
            value: function (...args) {
              if (String(args[nameAt] || '').toLowerCase() === 'style') args[valueAt] = rewrite(args[valueAt]);
              return native.apply(this, args);
            },
          });
          patched.push(label);
        } catch { skipped.push(label); }
      };
      attribute('setAttribute', 'Element.setAttribute(style)', 0, 1);
      attribute('setAttributeNS', 'Element.setAttributeNS(style)', 1, 2);

      // Reading it back answers the site's address, so that
      // `el.setAttribute('style', el.getAttribute('style') + ';color:red')` neither shows the
      // page Lite's host in its own markup nor stores a proxy URL inside a proxy URL. Only the
      // `style` attribute is translated: every other one is `dom-urls.js`'s to answer, and
      // rewriting everything `getAttribute` returns would answer a page's own `data-*` value in
      // a currency it never wrote it in.
      const readAttribute = element && Object.getOwnPropertyDescriptor(element, 'getAttribute');
      if (readAttribute && typeof readAttribute.value === 'function') {
        const native = readAttribute.value;
        try {
          Object.defineProperty(element, 'getAttribute', {
            configurable: true, enumerable: readAttribute.enumerable, writable: readAttribute.writable,
            value: function (name) {
              const value = native.apply(this, arguments);
              return String(name || '').toLowerCase() === 'style' ? restore(value) : value;
            },
          });
          patched.push('Element.getAttribute(style)');
        } catch { skipped.push('Element.getAttribute(style)'); }
      } else skipped.push('Element.getAttribute(style)');

      // A `<style>` the page fills itself. `textContent` lives on `Node.prototype`, so the patch
      // is on the hot path of every text update in the page and the work is a `tagName` test
      // that only a stylesheet answers to. `innerHTML` on the same element is the HTML sink's.
      const text = (win.Node && win.Node.prototype) || (win.Element && win.Element.prototype);
      const textContent = text && Object.getOwnPropertyDescriptor(text, 'textContent');
      if (textContent && typeof textContent.get === 'function' && typeof textContent.set === 'function') {
        try {
          Object.defineProperty(text, 'textContent', {
            configurable: true, enumerable: textContent.enumerable,
            get: function () { return textContent.get.call(this); },
            set: function (value) {
              // `this` can be a document or a fragment, which have no `tagName`; a `<style>`
              // written in markup is lowercase and one built by `createElement` is upper.
              const tag = this && this.tagName;
              textContent.set.call(this, tag && String(tag).toUpperCase() === 'STYLE' ? rewrite(value) : value);
            },
          });
          patched.push('Node.textContent');
        } catch { skipped.push('Node.textContent'); }
      } else skipped.push('Node.textContent');

      // The same element filled one API call differently: a **text node appended to it**, which is
      // how MathJax hands the browser the `@font-face` rules it built as a string
      // (`style.appendChild(document.createTextNode(css))`) and which touches none of the doors
      // above. Measured on math.stackexchange 2026-12-30: eight `woff`/`otf` requests left for the
      // CDN with the realm host for their `Referer` and came back `403`, the formulas rendering in a
      // fallback font, while the engine being replaced asks for them through the door — its style
      // processor runs over a `<style>` when the element is inserted, whatever put the text inside.
      //
      // The guard is the shape of the one above and cheaper: `nodeType === 3` on the incoming child
      // and a `tagName` test on the parent, both of which fail for the ordinary DOM build. A text
      // node is rewritten *in place*, so the node the page holds is the node that gets inserted and
      // no identity is swapped under it; and a `<style>` arriving in a document needs nothing here,
      // because its text reached it through one of the doors above.
      const styleText = (parent, child) => parent && child && child.nodeType === 3
        && String(parent.tagName || '').toUpperCase() === 'STYLE' && (child.data = rewrite(child.data));
      const childInto = (owner, name, label) => {
        const found = owner && Object.getOwnPropertyDescriptor(owner, name);
        if (!found || typeof found.value !== 'function') return skipped.push(label);
        const native = found.value;
        try {
          Object.defineProperty(owner, name, {
            configurable: true, enumerable: found.enumerable, writable: found.writable,
            // Fixed arity on purpose: this is `appendChild`, the hottest call in a page that builds
            // its DOM, and a rest argument would allocate an array on every one of them.
            value: function (child, reference) {
              styleText(this, child);
              return native.call(this, child, reference);
            },
          });
          patched.push(label);
        } catch { skipped.push(label); }
      };
      childInto(text, 'appendChild', 'Node.appendChild(<style> text)');
      childInto(text, 'insertBefore', 'Node.insertBefore(<style> text)');

      // The methods below take strings, which the browser turns into text nodes itself. They belong to
      // `Element`: `ParentNode` is a mixin and no browser has it as an interface, so the hooks that
      // were asked for there never existed in a page.
      const isStyle = node => !!node && String(node.tagName || '').toUpperCase() === 'STYLE';
      const strings = (owner, name, label, inStyle) => {
        const found = owner && Object.getOwnPropertyDescriptor(owner, name);
        if (!found || typeof found.value !== 'function') return skipped.push(label);
        const native = found.value;
        try {
          Object.defineProperty(owner, name, {
            configurable: true, enumerable: found.enumerable, writable: found.writable,
            value: function (...args) {
              if (inStyle(this)) for (let i = 0; i < args.length; i++) {
                if (typeof args[i] === 'string') args[i] = rewrite(args[i]);
                else if (args[i] && args[i].nodeType === 3) args[i].data = rewrite(args[i].data);
              }
              return native.apply(this, args);
            },
          });
          patched.push(label);
        } catch { skipped.push(label); }
      };
      for (const name of ['append', 'prepend', 'replaceChildren', 'insertAdjacentText'])
        strings(element, name, 'Element.' + name + '(<style> text)', isStyle);

      // And the text node already in the sheet, given new text.
      const characters = win.CharacterData && win.CharacterData.prototype;
      const inSheet = node => isStyle(node && node.parentNode);
      for (const name of ['appendData', 'insertData', 'replaceData'])
        strings(characters, name, 'CharacterData.' + name + '(<style> text)', inSheet);
      const setter = (owner, name, label, inStyle) => {
        const found = owner && Object.getOwnPropertyDescriptor(owner, name);
        if (!found || typeof found.get !== 'function' || typeof found.set !== 'function') return skipped.push(label);
        try {
          Object.defineProperty(owner, name, {
            configurable: true, enumerable: found.enumerable, get: found.get,
            set: function (value) { found.set.call(this, inStyle(this) ? rewrite(value) : value); },
          });
          patched.push(label);
        } catch { skipped.push(label); }
      };
      setter(characters, 'data', 'CharacterData.data(<style> text)', inSheet);
      setter(win.Node && win.Node.prototype, 'nodeValue', 'Node.nodeValue(<style> text)', inSheet);
      setter(win.HTMLElement && win.HTMLElement.prototype, 'innerText', 'HTMLElement.innerText(<style>)', isStyle);

      return {patched, skipped};
    }

    return {rewrite, restore, toSiteAddress, patch, URL_PROPS};
  }

  return {createCssSink, URL_PROPS, NAMED_URL_PROPERTIES};
});
