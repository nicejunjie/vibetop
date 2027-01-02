(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopHtmlSink=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The markup a page hands the parser *after* the door has served the document.
  //
  // WHAT THIS IS FOR
  //
  // The door rewrites the bytes it fetched, and `dom-urls.js` virtualises the URL
  // properties — together they cover every address that arrives in the document or is
  // assigned one at a time. They do not cover a **string of markup**, and a modern page runs
  // its parser on strings constantly: `el.innerHTML = renderMarkdown(text)` puts the parser
  // in charge of every URL inside it, and the parser fetches what it is given. Measured on
  // GitHub's repo root: a 24 KB `innerHTML` assignment whose images the parser then asked for
  // at `camo.githubusercontent.com` and `github.com` directly — four requests that walked past
  // the door, while the engine being replaced answered 0 on the same page because its DOM
  // processor runs on the string before the parser sees it.
  //
  // So the string is rewritten here, with the door's own pass (`engine/rewrite-html.cjs`,
  // shipped in the client bundle for exactly this) and the same builder a rewritten
  // `<img src>` uses. One rule, one implementation, two moments: served bytes at the door,
  // runtime markup here.
  //
  // WHY THE VALUE IS NOT ALWAYS A STRING
  //
  // The first version of this module tested `typeof html === 'string'` and still let GitHub's
  // README images escape. Measured in the page: every assignment the renderer made arrived as
  // `object/TrustedHTML` — a sanitiser had already handed the sink a Trusted Types value, which
  // the browser coerces and a `typeof` test reads as an object. So the sink reads the value as
  // text (which is what the parser is about to do), and gives the setter back what the page
  // gave it: the original when nothing changed, the site's own policy's wrapper when it did,
  // because a page that *enforces* Trusted Types throws at a plain string and Lite would be the
  // thing that broke it.
  //
  // WHY THE GETTER IS PATCHED TOO
  //
  // Serialisation is the same conversation going the other way. The attribute holds the
  // proxy URL the browser was told to request, so an unpatched getter would answer the page
  // with `bl-u1000-….vt-proxy…` where `getAttribute('src')` on the very same element answers
  // the site's address — and read-modify-write (`host.innerHTML = '<i>' + host.innerHTML +
  // '</i>'`) would then be storing realm hosts in whatever the page persists. The engine
  // being replaced answers the site's address here too (measured: its `innerHTML` shows
  // `https://github.com/…` for an image it proxied), so this is parity and consistency at
  // once. What it cannot restore is the author's *relative* spelling: `/x/y.png` came in, a
  // proxy URL went into the attribute, and the site's absolute address comes back — which is
  // what `getAttribute` already answers on this engine, so the two agree.
  //
  // WHY IT IS IDEMPOTENT RATHER THAN CAREFUL
  //
  // `url` is `dom-urls.js`'s attribute builder, which leaves a value that is already one of
  // ours alone. That is what makes the getter patch unnecessary for correctness and the pair
  // safe in a loop: a page that reads and re-assigns the same markup wraps nothing twice,
  // whether or not the getter translated it on the way out.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // A `<script>` **body** in a fragment stays as written: the parser marks it "already started",
  // so it never executes. `document.write` is the exception — those scripts run — and its strings
  // get the JavaScript pass (`code`), as an inline handler does wherever it is written.
  //
  // `srcdoc` is an attribute, so its accessors are `dom-urls.js`'s; what goes into one is a whole
  // document, and `frameDocument` here is what makes it.
  //
  // And nothing here rewrites a URL that a *property* assignment carries (`img.src = …`):
  // that is `dom-urls.js`, and the two must not both wrap the same value.

  /**
   * `createHtmlSink({globals, rewriteHtml, encodeAttributeValue, url, parse})`
   *
   * - `globals`     — the window: needed for `trustedTypes`, so a rewritten value can be handed
   *                   back in the shape the site's own policy accepts.
   * - `rewriteHtml` — the door's HTML pass (`engine/rewrite-html.cjs`), which the client
   *                   bundle ships so that one scanner reads a document and a fragment.
   * - `url`         — a value the author wrote → what the attribute should hold. Pass
   *                   `dom-urls.js`'s attribute builder: it resolves a relative reference
   *                   against the document, leaves a not-a-request alone, and leaves a
   *                   value that is already ours alone.
   * - `parse`       — proxy URL → `{destUrl}` for one of ours, so the getter can answer the
   *                   site's address. Optional: without it the getter says what the
   *                   attribute holds.
   * - `encodeAttributeValue` — the door's encoder (`rewrite-html.cjs`, the inverse of the
   *                   decoder the scanner runs on the way in), because a destination written
   *                   back into markup is markup again: a badge URL's `&` serialises as
   *                   `&amp;`, exactly as the browser's own serialisation and as the engine
   *                   being replaced answer it.
   */
  function createHtmlSink({globals, rewriteHtml, encodeAttributeValue, rewriteCss, url, parse, code = text => text,
    startFrame = html => html, framePage = null, firstBaseHref = () => null} = {}) {
    if (typeof rewriteHtml !== 'function') throw new Error('the HTML sink needs the door\'s HTML pass');
    if (typeof encodeAttributeValue !== 'function') throw new Error('the HTML sink needs the door\'s entity encoder');
    if (typeof url !== 'function') throw new Error('the HTML sink needs the attribute builder');
    const read = typeof parse === 'function' ? parse : () => null;
    const win = globals;   // the window this sink was built for — the one `patch` installs on

    // Plain text and a value with no tag in it cannot hold a URL attribute, and `innerHTML`
    // is read and written with text a lot more often than with markup.
    const worthScanning = text => text.length > 0 && text.indexOf('<') >= 0;

    // The JS pass is declined on both paths, so that the page (no parser) and a Node test
    // (which gets one from `require`) cannot disagree about what a fragment's script bodies
    // look like.
    const leaveScripts = text => text;

    /**
     * The markup as text, whatever the page handed over — which is not always a string.
     *
     * A `innerHTML` sink accepts a `TrustedHTML` (Trusted Types), and a page that sanitises
     * hands one over: measured on GitHub, every assignment the README renderer made arrived as
     * `object/TrustedHTML`, so a `typeof html === 'string'` test saw an object, scanned nothing,
     * and let four images walk out to the open internet. The browser coerces the value the same
     * way (`toString` is the serialised markup), so reading it as text is what the parser is
     * about to do anyway. A value that cannot be read is handed back untouched.
     */
    function textOf(value) {
      try { return String(value); } catch { return null; }
    }

    const trusted = win && win.trustedTypes;
    let ownPolicy = null;
    try { ownPolicy = trusted.createPolicy('vibetop-lite', {createHTML: text => text}); } catch { /* none here, or not allowed */ }

    /**
     * Hand the native setter something it accepts.
     *
     * Nothing changed → the page's own value, so a `TrustedHTML` carrying no URL is passed
     * through without being rebuilt. A string → the rewritten string. Anything else → wrap the
     * rewritten text in a policy of our own that changes nothing, because a site that *enforces*
     * Trusted Types throws a TypeError at a plain string. Not in the site's default policy, unless
     * it allows no other: deviantart.com's cleans the markup, reading it back through `innerHTML`
     * as the page would, and hands over the addresses this module had just replaced.
     */
    function forSetter(original, rewritten, text) {
      if (rewritten === text) return original;
      if (typeof original === 'string') return rewritten;
      const policy = ownPolicy || (trusted && trusted.defaultPolicy);
      if (policy && typeof policy.createHTML === 'function') {
        try { return policy.createHTML(rewritten); } catch { /* the site's own policy declined it */ }
      }
      return rewritten;
    }

    function rewrite(html, runsScripts = false) {
      const text = textOf(html);
      if (text === null || !worthScanning(text)) return html;
      return forSetter(html, rewriteHtml(text, {url, keep: true, script: runsScripts ? (js, where) => code(js, {module: where.sourceType === 'module'}) : leaveScripts, handler: js => code(js),
        srcdoc: frameDocument, framePage}), text);
    }

    /**
     * A frame's whole document (`srcdoc`): its scripts run, so they are rewritten, and it begins with
     * the script that gives the frame a runtime to run them in.
     */
    function frameDocument(value) {
      const text = textOf(value);
      if (text === null) return value;
      let base = null;
      try { base = new URL(firstBaseHref(text)); } catch { /* none, or one relative to this document's own */ }
      const at = (address, where) => {
        if (base && where.tag !== 'base' && !/^\s*(?:#|[a-z][a-z\d+.-]*:)/i.test(address))
          try { return url(new URL(address, base).href, where); } catch { /* as written */ }
        return url(address, where);
      };
      return forSetter(value, startFrame(rewriteHtml(text, {url: at, keep: true, srcdoc: frameDocument, framePage, handler: js => code(js),
        script: (js, where) => code(js, {module: where.sourceType === 'module'})})), text);
    }

    /**
     * Markup for inside `element`. Inside a `<style>` it is the sheet's text and nothing is parsed:
     * Next.js fills its `@font-face` rules this way, and grammarly.com's fonts went out unproxied.
     */
    const isStyle = element => !!element && String(element.tagName || '').toUpperCase() === 'STYLE';
    function rewriteInside(element, html) {
      if (!rewriteCss || !isStyle(element)) return rewrite(html);
      const text = textOf(html);
      return text === null ? html : forSetter(html, rewriteCss(text, value => url(value, {css: true})), text);
    }
    function restoreInside(element, html) {
      return !rewriteCss || !isStyle(element) ? restore(html)
        : rewriteCss(html, value => (read(value) || {}).destUrl || value, {restore: true});
    }

    function toSiteAddress(value) {
      const ours = read(value);
      return ours && ours.destUrl ? encodeAttributeValue(ours.destUrl) : value;
    }

    function restore(html) {
      const text = textOf(html);
      return text !== null && worthScanning(text)
        ? rewriteHtml(text, {url: toSiteAddress, script: leaveScripts, restore: true,
          style: (css, where) => rewriteCss ? rewriteCss(css, toSiteAddress, {restore: true}) : css}) : html;
    }

    /**
     * Install over a `globals`-like object. Each sink is reported by name, patched or
     * skipped, because a browser without `ShadowRoot` (or a bare VM) is a reason not to wrap
     * something and the report is where that reason is written down rather than inferred
     * from a page that rewrites nothing.
     */
    function patch(globals) {
      const patched = [], skipped = [];

      const pair = (proto, name, label, inside = false) => {
        const found = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!found || typeof found.get !== 'function' || typeof found.set !== 'function')
          return skipped.push(label);
        Object.defineProperty(proto, name, {
          configurable: true, enumerable: found.enumerable,
          get: function () { const html = found.get.call(this); return inside ? restoreInside(this, html) : restore(html); },
          set: function (html) { found.set.call(this, inside ? rewriteInside(this, html) : rewrite(html)); },
        });
        patched.push(label);
      };

      const method = (proto, name, label, rewriteArguments) => {
        const found = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!found || typeof found.value !== 'function') return skipped.push(label);
        const native = found.value;
        Object.defineProperty(proto, name, {
          configurable: true, enumerable: found.enumerable, writable: found.writable,
          value: function (...args) { return native.apply(this, rewriteArguments(args, this)); },
        });
        patched.push(label);
      };

      const element = globals.Element && globals.Element.prototype;
      pair(element, 'innerHTML', 'Element.innerHTML', true);
      pair(element, 'outerHTML', 'Element.outerHTML');
      method(element, 'insertAdjacentHTML', 'Element.insertAdjacentHTML',
        (args, self) => [args[0], /^(?:afterbegin|beforeend)$/i.test(args[0]) ? rewriteInside(self, args[1]) : rewrite(args[1])]);
      // The modern spelling of the same job, where the browser has it: `setHTMLUnsafe` takes
      // a *string* the parser is about to run, so it needs the same treatment under a name a
      // page is starting to use.
      if (element && element.setHTMLUnsafe)
        method(element, 'setHTMLUnsafe', 'Element.setHTMLUnsafe', (args, self) => [rewriteInside(self, args[0]), ...args.slice(1)]);

      // Markup parsed on the side and moved into the page afterwards: Turbo swaps whole bodies
      // that way, and jQuery builds fragments. The nodes arrive already parsed, so this is the
      // last moment their addresses are text. The other types are data, read and not rendered.
      const parser = globals.DOMParser && globals.DOMParser.prototype;
      method(parser, 'parseFromString', 'DOMParser.parseFromString',
        args => /^text\/html$/i.test(String(args[1])) ? [rewrite(args[0]), args[1]] : args);
      method(globals.Range && globals.Range.prototype, 'createContextualFragment', 'Range.createContextualFragment',
        args => args.length ? [rewrite(args[0], true)] : args);
      const serializer = globals.XMLSerializer && globals.XMLSerializer.prototype;
      const serialize = serializer && Object.getOwnPropertyDescriptor(serializer, 'serializeToString');
      if (serialize && typeof serialize.value === 'function') {
        Object.defineProperty(serializer, 'serializeToString', Object.assign({}, serialize,
          {value: function () { return restore(serialize.value.apply(this, arguments)); }}));
        patched.push('XMLSerializer.serializeToString');
      } else skipped.push('XMLSerializer.serializeToString');

      const shadow = globals.ShadowRoot && globals.ShadowRoot.prototype;
      pair(shadow, 'innerHTML', 'ShadowRoot.innerHTML');

      // `document.write` takes any number of strings, and a page may call it that way;
      // `writeln` is the same with a newline appended, which changes nothing about a URL.
      const document_ = globals.Document && globals.Document.prototype;
      const written = args => args.map(value => rewrite(value, true));
      method(document_, 'write', 'Document.write', written);
      method(document_, 'writeln', 'Document.writeln', written);

      return {patched, skipped};
    }

    return {rewrite, frameDocument, restore, toSiteAddress, patch};
  }

  return {createHtmlSink};
});
