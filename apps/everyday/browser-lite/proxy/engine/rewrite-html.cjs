(function(root,factory){
  if(typeof module==='object' && module.exports)
    module.exports=factory(require('./rewrite-css.cjs').rewriteCss,require('./rewrite-js.cjs').rewriteJs,
      require('./srcset.cjs').splitCandidates,require('./srcset.cjs').handleRefresh);
  else root.vibetopRewriteHtml=factory((root.vibetopRewriteCss||{}).rewriteCss,(root.vibetopRewriteJs||{}).rewriteJs,
      (root.vibetopSrcset||{}).splitCandidates,(root.vibetopSrcset||{}).handleRefresh);
})(typeof window==='object'?window:globalThis,function(rewriteCss,rewriteJs,splitCandidates,handleRefresh){
  'use strict';
  // HTML rewriting for the native engine: the URL-bearing attributes of a document,
  // the URLs inside `style` attributes and `<style>` bodies, and nothing else.
  //
  // `rewriteHtml(html, {url, style, script, baseUrl})`
  //   url(value, where)   — returns the value to write. `where` is
  //                         {tag, attribute} for an attribute, plus `candidate: true`
  //                         for one entry of a srcset list, or `{css: true}` for a
  //                         URL found inside CSS. Returning the value unchanged
  //                         leaves the document alone there.
  //   style(css, where)   — optional; defaults to this directory's CSS pass with the
  //                         same `url`. A caller with a different stylesheet story
  //                         (an inline `<style>` is a stylesheet of its own) passes one.
  //   script(js, where)   — optional; defaults to this directory's JS pass with the same
  //                         `url` and `baseUrl`. `where` carries `sourceType` ('module'
  //                         for `type="module"`, else 'script'). A caller whose resolver
  //                         declines its own output — a proxy URL is already requestable —
  //                         passes one, which is what `adapter.cjs` does for both an
  //                         external and an inline body so the two cannot disagree.
  //   baseUrl             — the document's own destination: what an inline script's
  //                         `import.meta.url` becomes and what its specifiers resolve
  //                         against. An *external* script resolves against itself, and its
  //                         own pass has that; here it is the document.
  //
  // WHAT THIS IS NOT
  //
  // It is a scanner over the author's bytes, not a parser: it does not re-serialise,
  // so a page keeps its unquoted attributes, its omitted quotes, its case and its
  // whitespace, and the diff between fetched and served HTML stays small enough to
  // read. It adds nothing to the document — no second attribute per URL, no injected
  // bootstrap nodes — because those are the old engine's way of remembering what the
  // author wrote, and a proxy whose URLs carry their own destination can decode it
  // in the client instead. That is the payload this engine exists to remove; the
  // trade it makes is `getAttribute('href')`: the client's attribute shim answers the
  // destination — the site address — rather than the author's relative spelling. That is
  // settled now, not pending: `engine/client/dom-urls.js` virtualises the pair, and its
  // not-a-request guard is why a `javascript:` href stays as written.
  //
  // A `<script>` **body** is this pass's, and hands it to `rewrite-js` rather than reading it as
  // markup: a document's inline module is not a request the door could rewrite on its own way out,
  // and an inline `import "…"` is fetched by the browser exactly as written (which is how a fixture
  // module came to ask an HTTPS realm for a bare `http://…` URL and be refused it as mixed content).
  // Only two shapes are skipped, both by what the author wrote rather than by what this pass
  // would like: a script with a `src` (the browser ignores its body), and a script whose `type` is
  // not JavaScript — a `application/json` or `importmap` block is data the page reads back as text,
  // and rewriting it would parse JSON as JavaScript and edit a string the page compares against.
  //
  // `srcdoc` is a nested document, handed whole to the caller's `srcdoc` (unescaped, and escaped again
  // on the way back). An importmap's values are URLs the browser
  // fetches, so they now have a pass of their own (`rewriteImportMap`) rather than a gap.
  // `<template>` is *not* on that list,
  // which is the one place this design beats the one it replaces: parse5 keeps a template's
  // children in `content` rather than `childNodes`, so the old engine had to be patched to walk
  // them at all (`template-patch.cjs`, whose reason for existing was ad markup cloned in with
  // native DOM methods), while a scanner reads them as the markup they are in the bytes.
  // `rewrite-html.test.js` pins both halves of that sentence.
  //
  // THE ATTRIBUTE TABLE
  //
  // Is the set the deployed engine rewrites, including what Browser Lite patched on
  // top of it: `poster` (a video's poster is a URL the engine did not know),
  // `imagesrcset` on `<link rel=preload>` (responsive preloads), `src` on `<track>`
  // (captions), and `href` on the SVG elements that use it as a resource reference.
  // `ping` is deliberately absent: it is a beacon, and the deployed engine drops it.
  //
  // WHAT THE AUTHOR WROTE
  //
  // `<a href="/next">` is served with a proxy address in it, and the browser has to have that one:
  // it is what a click follows. But `getAttribute('href')`, `a[href^="/"]`, `outerHTML` and a
  // stylesheet's external-link icon all ask what was *written*, and the address cannot answer —
  // `/next` and `https://site.example/next` are the same address. So a changed value keeps its
  // original beside it (`vt-href="/next"`), and the page's reads and selectors go there
  // (`dom-urls.js`, `rewriteSelector` in `rewrite-css.cjs`, and `restore` here for markup read back).
  // The engine being replaced keeps `href-hammerhead-stored-value` for the same reason.
  //
  // WHY IT IS A UMD FACTORY, AND WHY ITS THREE HELPERS ARRIVE AS ARGUMENTS
  //
  // The door requires this file; a page needs the same scanner, because a document's HTML
  // is not the only markup a browser is handed — `el.innerHTML = markdownToHtml(text)` runs
  // the parser at runtime, and a URL the door never saw is fetched before any script can
  // notice (`engine/client/html-sink.js`). With no build step, one file for both runtimes
  // means this shape, and it means the helpers cannot `require` themselves in: the page has
  // no module system, so the concatenation order hands them over as arguments instead.
  //
  // `rewriteJs` is the one the page build does not ship: the JS pass carries a parser, and the
  // payload this engine exists to remove is exactly that kind of bundle. The page's sink hands in
  // `js-helpers.js`'s `code` instead, which fetches the pass the first time a string needs it.



  // Tag -> the attributes whose value is a URL. Case-insensitive, as HTML is.
  const URL_ATTRIBUTES = {
    a: ['href'],
    area: ['href'],
    base: ['href'],
    link: ['href', 'imagesrcset'],
    image: ['href', 'src', 'xlink:href'],
    img: ['src', 'srcset', 'imagesrcset'],
    source: ['src', 'srcset'],
    track: ['src'],
    script: ['src'],
    frame: ['src'],
    iframe: ['src'],
    embed: ['src'],
    video: ['src', 'poster'],
    audio: ['src'],
    // `formaction` on a submit button *or* an image input — the old engine treats both
    // as URLs, and `dom-attribute-parity.test.cjs` is what caught the second one here.
    input: ['src', 'formaction'],
    object: ['data'],
    form: ['action'],
    button: ['formaction'],
    html: ['manifest'],
    // SVG resource references: `<use href="/icons.svg#x">` is how React and ChatGPT
    // render icons, and leaving it as the site path asked the realm itself.
    use: ['href', 'xlink:href'],
    svg: ['href', 'xlink:href'],
  };

  // An attribute whose value is a comma-separated list of candidates, each of which
  // is a URL followed by descriptors (`1x`, `640w`) — so the list needs splitting
  // the way a browser splits it, which is not on every comma.
  const CANDIDATE_LIST_ATTRIBUTES = new Set(['srcset', 'imagesrcset']);

  // Attributes that must not survive the rewrite *under their own name*. Subresource
  // Integrity is a hash of the bytes the browser receives, and this pass changes them
  // (the JS pass wraps `location` reads, the CSS pass lengthens every `url()`), so a
  // served `<script integrity="sha384-…">` is refused by the browser's own SRI check —
  // measured 2026-12-30 on cloudflare.com, epicgames.com and centinel-analytica.com,
  // whose page errors read `Cannot load script due to integrity mismatch` and whose
  // pages never title themselves. The value is kept under a name the browser does not
  // enforce so the page can still read it back; the engine being replaced makes the
  // same move (`_processIntegrityAttr` removes `integrity` and stores it as
  // `data-hammerhead-integrity`, for these same two tags).
  const RENAME_ATTRIBUTES = {
    script: {integrity: 'data-vt-integrity'},
    link: {integrity: 'data-vt-integrity'},
  };

  // Elements whose content is not markup. `script`/`style` are raw text (no entities,
  // no tags); `textarea`/`title` are escapable raw text (entities, still no tags).
  // Either way the scanner must not read a `<` inside them as a tag.
  const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

  /** The name an attribute's written value is kept under. */
  const WRITTEN = 'vt-';
  // On a frame whose `srcdoc` is Lite's: the page behind its `blob:` address.
  const BLOB_FRAME = WRITTEN + 'blob';
  const writtenName = name => WRITTEN + name.replace(':', '-');

  const NAMED_ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};

  // parse5 decodes every named entity HTML has; this decodes the ones that appear in
  // URLs, plus numeric ones. A URL using `&Tab;` or `&excl;` is rarer than the
  // scanner being small, and arrives as text rather than breaking the page.
  function decodeEntities(value) {
    if (!value.includes('&')) return value;
    return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#[xX][0-9a-fA-F]+);/g, (match, name) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      return NAMED_ENTITIES[name] ?? match;
    });
  }

  /**
   * `encodeAttributeValue(value)` — the way back, for a value being written *into* markup.
   *
   * `decodeEntities` runs on the way in, so a value handed to the scanner is decoded text and
   * a value spliced back out has to be re-encoded or the markup means something else than it
   * did: a destination's `&` serialises as `&amp;` (which is what the browser's own
   * serialisation writes, and what the engine being replaced answers — measured on GitHub,
   * whose badge URL carries one). Four characters, because those are the four that can end an
   * attribute value or open a tag; everything else a URL can hold is inert here.
   */
  function encodeAttributeValue(value) {
    const text = String(value);
    return text.includes('&') || text.includes('<') || text.includes('>') || text.includes('"')
      ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      : text;
  }

  function isSpace(character) {
    return character === ' ' || character === '\t' || character === '\n' || character === '\f' || character === '\r';
  }

  // One attribute, starting at the first character of its name. Returns the value,
  // where it sits, and where the attribute ends — spans of the *value text*, so the
  // caller's prefix and suffix re-emit the quoting the author used.
  function readAttribute(html, i) {
    const nameStart = i;
    while (i < html.length && !/[\s/>=]/.test(html[i])) i++;
    const nameEnd = i;
    if (nameEnd === nameStart) return {name: null, end: i + 1};   // a stray character (a `/`, a quote)
    while (i < html.length && isSpace(html[i])) i++;
    if (html[i] !== '=') return {name: html.slice(nameStart, nameEnd), value: null, end: nameEnd};
    i++;                                                          // the '='
    while (i < html.length && isSpace(html[i])) i++;
    const quote = html[i];
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, i + 1);
      const stop = close < 0 ? html.length : close;
      return {name: html.slice(nameStart, nameEnd), value: html.slice(i + 1, stop),
        valueStart: i + 1, valueEnd: stop, end: close < 0 ? html.length : close + 1};
    }
    let stop = i;
    while (stop < html.length && !isSpace(html[stop]) && html[stop] !== '>') stop++;
    return {name: html.slice(nameStart, nameEnd), value: html.slice(i, stop), valueStart: i, valueEnd: stop, end: stop};
  }

  // A srcset candidate list is split by `engine/srcset.cjs`, the same parser the old engine is
  // patched with (see `srcset-patch.cjs`): one browser rule, one implementation, so the two
  // engines cannot disagree about which commas are inside a URL.


  function rewriteAttributeValue(value, where, url) {
    if (CANDIDATE_LIST_ATTRIBUTES.has(where.attribute)) {
      // Rejoined the way the deployed engine rejoins it — `url descriptors, url2` —
      // because a page that asks for a candidate list gets one back.
      return splitCandidates(decodeEntities(value))
        .map(([candidate, descriptors]) => url(candidate, {...where, candidate: true}) + (descriptors ? ` ${descriptors}` : ''))
        .join(', ');
    }
    return url(decodeEntities(value), where);
  }

  // A document's own address, so it asks the door for what an `<a href>` asks for. Written without
  // quotes the value would end at its first space.
  // The style sheet reads what the entities stand for: React writes `url(&#x27;/a.jpg&#x27;)`, and
  // quotes that were no quotes became part of the address.
  function styleValue(value, quote, style) {
    const css = decodeEntities(value), running = style(css);
    if (running === css) return value;
    if (css === value) return running;
    const encoded = encodeAttributeValue(running).replace(/'/g, '&#39;');
    return quote === '"' || quote === "'" ? encoded : encoded.replace(/[\s>]/g, at => '&#' + at.charCodeAt(0) + ';');
  }
  function refreshValue(value, quote, url) {
    const text = decodeEntities(value), held = handleRefresh(address => url(address, {tag: 'a', attribute: 'href'}), text);
    if (held === text) return value;
    const encoded = encodeAttributeValue(held).replace(/'/g, '&#39;');
    return quote === '"' || quote === "'" ? encoded : encoded.replace(/\s+/g, '');
  }

  // An import map is data the browser reads, but the data is addresses. Its keys are what
  // an `import` asks for, and every import in a served module asks by proxy address — so a key that
  // is an address gets that spelling (x.com maps last week's file names to this week's, and with
  // the keys left alone the browser asked for last week's: 404, blank page). A bare name stays a
  // name. Its values are URLs the browser then asks for, and left as the
  // site wrote them they walk straight past the door — measured as GitHub's seven React chunks
  // fetched from `githubassets.com` by a page whose every other request came through. A value
  // that is itself a bare specifier is a remapping rather than an address
  // (`{"react": "preact/compat"}`) and stays, and a body that is not valid JSON is handed back
  // untouched: the browser gets to fail on its own import map, the rewriting pass does not add a
  // second failure of its own.
  const isAddress = value => /^[a-z][a-z\d+\-.]*:/i.test(value) || value.startsWith('/') || value.startsWith('.');

  function rewriteImportMap(text, url, where) {
    let map;
    try { map = JSON.parse(text); } catch { return text; }
    if (!map || typeof map !== 'object') return text;
    const isTable = value => value && typeof value === 'object' && !Array.isArray(value);
    const address = value => isAddress(value) ? url(value, where) : value;
    const each = (table, change) => Object.fromEntries(Object.entries(table).map(([key, value]) => [address(key), change(value)]));
    const table = values => each(values, target => typeof target === 'string' ? address(target) : target);
    if (isTable(map.imports)) map.imports = table(map.imports);
    if (isTable(map.scopes)) map.scopes = each(map.scopes, values => isTable(values) ? table(values) : values);
    // The hashes are of the site's bytes, and a served module is not those bytes any more.
    delete map.integrity;
    const written = JSON.stringify(map);
    return written === JSON.stringify(JSON.parse(text)) ? text : written;
  }

  // A `<script>` body is JavaScript only when the author says so, and the two ways of saying it are// a `type` and the absence of one. Everything else is a **data** block the page reads with
  // `JSON.parse` or `textContent`: rewriting it would parse JSON as JavaScript — `{"imports": …}`
  // *does* parse, as a block with a labeled statement, which is how a silent wrong answer gets in —
  // and would edit strings the page later compares against. `importmap` is deliberately absent —
  // its values are URLs, but JSON ones, and they are rewritten by `rewriteImportMap`, which knows
  // a specifier from an address and leaves the keys alone. Unknown types are data, because the
  // browser that runs the page agrees.
  const JAVASCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript',
    'application/x-javascript', 'text/ecmascript', 'application/ecmascript', 'text/jscript', 'text/livescript']);

  // An attribute value, in the form a comparison wants: HTML is case-insensitive and an author may
  // write `TYPE="MODULE"`, and a value that is absent compares as the empty string (which is how a
  // `<script>` with no `type` at all lands in `JAVASCRIPT_TYPES`).
  const lower = value => String(value === undefined || value === null ? '' : value).toLowerCase();

  // `Object.hasOwn`, spelled for the browser this runs in as well as the door: the method is
  // Safari 16, and the client bundle's floor is a good deal lower (optional chaining). Raising
  // it by a whole major version to save a call would be a strange thing to discover on an
  // iPhone that loaded Lite fine yesterday.
  const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  // The attributes a rewrite has to know but that may sit *after* the one being rewritten:
  // `<link href="/a" rel="import">` names an import whichever order the author wrote the two in,
  // and `<script type="module">import …</script>` says whether its body is a module whichever
  // order the two sit in. Only these tags need them today, so only they pay for walking twice.
  const CONTEXT_ATTRIBUTES = {link: new Set(['rel', 'as']), script: new Set(['src', 'type']), meta: new Set(['http-equiv'])};

  // Both tables here are keyed by a name the *page* chose, so both are asked with an own-property
  // question — `CONTEXT_ATTRIBUTES.constructor` is `Object.prototype.constructor`, which is truthy and
  // has no `.has`, so a document containing a `<constructor>` element used to fail here with a
  // TypeError rather than with a rewritten page. `NAMES` in `rewrite-js.cjs` is the same trap and
  // carries the longer note; the lowercase spelling matters, since a scanner lowercases tag names
  // before looking them up, and `constructor` is the one prototype name that survives that.
  function contextAttributes(html, from, tag) {
    const wanted = hasOwn(CONTEXT_ATTRIBUTES, tag) ? CONTEXT_ATTRIBUTES[tag] : null;
    if (!wanted) return {};
    const found = {};
    let scan = from;
    while (scan < html.length) {
      let k = scan;
      while (k < html.length && isSpace(html[k])) k++;
      if (k >= html.length || html[k] === '>' || (html[k] === '/' && html[k + 1] === '>')) break;
      if (html[k] === '/') { scan = k + 1; continue; }                     // a stray slash
      const attribute = readAttribute(html, k);
      const name = attribute.name && attribute.name.toLowerCase();
      if (name && wanted.has(name) && attribute.value !== null) found[name] = attribute.value;
      scan = Math.max(attribute.end, k + 1);
    }
    return found;
  }

  // The first `<base href>` in a document, as written, or null. A browser resolves every
  // relative reference in a page against the document's base URL, and the base is set by the
  // first base element in tree order — so a pass that rewrites a page's URLs has to know the
  // base *before* it rewrites, which is what this pre-scan is for. It walks the same scanner
  // `rewriteHtml` walks (a comment is text, a doctype ends at `>`, a raw-text element runs to
  // its close tag) because a `<base>` inside a comment, or inside a `<textarea>`, is not a
  // base. The engine being replaced pre-scans the parsed tree for the same fact
  // (`PageProcessor` takes the first base element's href as the page's baseUrl).
  function firstBaseHref(html) {
    if (!html || typeof html !== 'string') return null;
    let i = 0;
    while (i < html.length) {
      const character = html[i];
      if (character !== '<') { i++; continue; }
      if (html.startsWith('<!--', i)) {
        const stop = html.indexOf('-->', i + 4);
        i = stop < 0 ? html.length : stop + 3; continue;
      }
      if (html[i + 1] === '!' || html[i + 1] === '?') {
        i = html.indexOf('>', i) + 1 || html.length; continue;
      }
      const closing = html[i + 1] === '/';
      const nameStart = closing ? i + 2 : i + 1;
      const nameMatch = /^[a-z][\w:-]*/i.exec(html.slice(nameStart, nameStart + 100));
      if (!nameMatch) { i++; continue; }
      const tag = nameMatch[0].toLowerCase();
      const j = nameStart + nameMatch[0].length;
      if (closing) { i = html.indexOf('>', j) + 1 || html.length; continue; }
      // The tag's own end has to be found by walking its attributes, because a `>` inside a
      // quoted value does not end a tag — the same walk `rewriteHtml` does, for one name.
      let href = null, scan = j, end = html.length;
      while (scan < html.length) {
        let k = scan;
        while (k < html.length && isSpace(html[k])) k++;
        if (k >= html.length) { scan = end = k; break; }
        if (html[k] === '>') { end = k + 1; break; }
        if (html[k] === '/' && html[k + 1] === '>') { end = k + 2; break; }
        if (html[k] === '/') { scan = k + 1; continue; }
        const attribute = readAttribute(html, k);
        if (href === null && attribute.name && attribute.name.toLowerCase() === 'href' && attribute.value !== null)
          href = attribute.value;
        scan = Math.max(attribute.end, k + 1);
      }
      i = end;
      if (tag === 'base') return href === null ? null : decodeEntities(href);
      if (RAW_TEXT_ELEMENTS.has(tag) || tag === 'noscript') {
        const close = new RegExp(`</${tag}\\s*>`, 'i');
        const rest = html.slice(i);
        const found = close.exec(rest);
        i = i + (found ? found.index : rest.length);
      }
    }
    return null;
  }

  const DATA_SCRIPT = /^\s*data:(?:text|application)\/(?:x-)?(?:java|ecma)script(?:;(?!base64)[^;,]*)*(;base64)?,/i;
  /** The text of a `data:` body, or null when it is not text anybody can read. */
  function dataText(body, base64) {
    try {
      const text = decodeURIComponent(body);
      return base64 ? new TextDecoder().decode(Uint8Array.from(atob(text), c => c.charCodeAt(0))) : text;
    } catch { return null; }
  }

  /** Every attribute of the tag at `from`, as written; the first of two wins, as in a parser. */
  function tagAttributes(html, from) {
    const found = {};
    for (let scan = from; scan < html.length;) {
      let k = scan;
      while (k < html.length && (isSpace(html[k]) || html[k] === '/')) k++;
      if (k >= html.length || html[k] === '>') break;
      const attribute = readAttribute(html, k);
      const name = attribute.name && attribute.name.toLowerCase();
      if (name && !hasOwn(found, name)) found[name] = attribute.value;
      scan = Math.max(attribute.end, k + 1);
    }
    return found;
  }
  /** The kept values in the tag whose attributes start at `from`: `{'vt-href': '/next'}`, as spelled. */
  function keptValues(html, from) {
    const kept = {};
    let scan = from;
    while (scan < html.length) {
      let k = scan;
      while (k < html.length && isSpace(html[k])) k++;
      if (k >= html.length || html[k] === '>') break;
      const attribute = readAttribute(html, k);
      if (attribute.name && attribute.name.startsWith(WRITTEN) && attribute.value !== null)
        kept[attribute.name] = attribute.value;
      scan = Math.max(attribute.end, k + 1);
    }
    return kept;
  }

  /**
   * `keep` leaves what the author wrote beside every value this pass changes; `restore` is the
   * way back, for markup the page reads out of its own document.
   */
  function rewriteHtml(html, {url, baseUrl = null, keep = false, restore = false,
    style = (css, where) => rewriteCss(css, value => url(value, {...where, css: true})),
    // The page build has no JS pass (see the header), so the default leaves a script body as
    // written there rather than throwing — and a caller that means to rewrite one says so,
    // which is what `html-sink.js` does. The door always gets `rewriteJs`, because the
    // factory is handed it by `require`.
    script = rewriteJs ? (js, where) => rewriteJs(js, {
      baseUrl, sourceType: where.sourceType, resolve: value => url(value, where),
    }) : (js => js),
    // An `onclick="location.href='/next'"` is script too, and a `javascript:` address is the other
    // place markup keeps some. Neither is a module and neither has a specifier to resolve.
    handler = (js, where) => script(js, {...where, sourceType: 'script'}),
    // An import map's values are module addresses, so they are typed as one: the door has to
    // serve what the map names as the module the browser is about to `import`.
    importMap = (text, where) => rewriteImportMap(text, value => url(value, where)), srcdoc = null,
    // The page behind a frame's `blob:` address, or null: the browser takes one from memory.
    framePage = null} = {}) {
    if (!html || typeof html !== 'string') return html;
    let out = '';
    let i = 0;
    // The end of the `<noscript>` this is in. Nothing inside runs past it: an `<iframe …/>` of Google
    // Tag Manager's, which has no end tag, made text of the whole page behind it (warnerbros.com).
    let fence = 0;
    while (i < html.length) {
      const character = html[i];
      if (character !== '<') { out += character; i++; continue; }

      if (html.startsWith('<!--', i)) {                            // a comment is text, tags and URLs inside it
        const stop = html.indexOf('-->', i + 4);
        const end = stop < 0 ? html.length : stop + 3;
        out += html.slice(i, end); i = end; continue;
      }
      if (html[i + 1] === '!' || html[i + 1] === '?') {
        // A doctype or a processing instruction: up to the next `>`.
        const end = html.indexOf('>', i) + 1 || html.length;
        out += html.slice(i, end); i = end; continue;
      }

      const closing = html[i + 1] === '/';
      const nameStart = closing ? i + 2 : i + 1;
      const nameMatch = /^[a-z][\w:-]*/i.exec(html.slice(nameStart, nameStart + 100));
      if (!nameMatch) { out += character; i++; continue; }         // a stray `<` in text
      const tag = nameMatch[0].toLowerCase();
      let j = nameStart + nameMatch[0].length;

      if (closing) {                                               // `</tag>` — nothing to rewrite
        const end = html.indexOf('>', j) + 1 || html.length;
        out += html.slice(i, end); i = end; continue;
      }

      // Walk the attributes, splicing any rewritten value in where it sat. `cursor`
      // is "copied into body up to here", so the whitespace and quotes between and
      // around attributes reach the output as written and only a value ever changes.
      let body = html.slice(i, j), cursor = j, scan = j, end = html.length;
      const context = contextAttributes(html, j, tag);
      // `<meta http-equiv="refresh" content="0; url=/next">` navigates the page like a link.
      const refreshes = tag === 'meta' && lower(context['http-equiv']).trim() === 'refresh';
      const urlAttributes = refreshes ? ['content'] : hasOwn(URL_ATTRIBUTES, tag) ? URL_ATTRIBUTES[tag] : [];
      const kept = restore ? keptValues(html, j) : null;
      if (framePage && tag === 'iframe') {
        const given = tagAttributes(html, j);
        const page = hasOwn(given, 'srcdoc') || !/^\s*blob:/i.test(given.src || '') ? null : framePage(decodeEntities(given.src));
        if (page !== null) body += ' ' + BLOB_FRAME + '="" srcdoc="' + encodeAttributeValue(srcdoc ? srcdoc(page) : page) + '"';
      }
      const original = (from, attribute) => keep ? WRITTEN
        + html.slice(from, attribute.end).replace(attribute.name, attribute.name.replace(':', '-')) + ' ' : '';
      while (scan < html.length) {
        let k = scan;
        while (k < html.length && isSpace(html[k])) k++;
        if (k >= html.length) { scan = end = k; break; }
        if (html[k] === '>') { end = k + 1; break; }
        if (html[k] === '/' && html[k + 1] === '>') { end = k + 2; break; }   // <img …/>
        if (html[k] === '/') { scan = k + 1; continue; }                      // a stray slash
        const attribute = readAttribute(html, k);
        const after = Math.max(attribute.end, k + 1);
        const name = attribute.name && attribute.name.toLowerCase();
        if (kept && name) {
          if (hasOwn(kept, name) || (name === 'srcdoc' && hasOwn(kept, BLOB_FRAME))) {                                  // the copy itself, with the space before it
            body += html.slice(cursor, scan);
            cursor = scan = after; continue;
          }
          const value = hasOwn(kept, writtenName(name)) ? kept[writtenName(name)] : null;
          if (value !== null && attribute.value !== null) {
            body += html.slice(cursor, attribute.valueStart) + value + html.slice(attribute.valueEnd, after);
            cursor = scan = after; continue;
          }
        }
        const isStyle = name === 'style';
        // A script that is its own address: `<script src="data:text/javascript,import(…)">`.
        const inData = tag === 'script' && name === 'src' && attribute.value !== null && DATA_SCRIPT.exec(attribute.value);
        if (inData) {
          const written = dataText(decodeEntities(attribute.value.slice(inData[0].length)), !!inData[1]);
          const running = written === null ? written : script(written,
            {tag, attribute: null, sourceType: lower(context.type) === 'module' ? 'module' : 'script'});
          if (running !== written) {
            const quote = html[attribute.valueStart - 1] === "'" ? "'" : '"';
            body += html.slice(cursor, k) + original(k, attribute) + attribute.name + '=' + quote
              + inData[0].replace(/;base64/i, '') + encodeURIComponent(running).replace(/'/g, '%27') + quote;
            cursor = after;
          }
          scan = after; continue;
        }
        const codeIn = attribute.value === null ? '' : srcdoc && tag === 'iframe' && name === 'srcdoc' ? 'document' : /^on[a-z]/.test(name || '') ? 'handler'
          : urlAttributes.includes(name) && /^\s*javascript:/i.test(attribute.value) ? 'address' : '';
        if (codeIn) {
          const text = decodeEntities(attribute.value);
          const [scheme, js] = codeIn !== 'address' ? ['', text] : [/^\s*javascript:/i.exec(text)[0], text.replace(/^\s*javascript:/i, '')];
          // The browser percent-decodes a `javascript:` body before running it, so an encoded one
          // is not the program it looks like here.
          const running = codeIn === 'document' ? srcdoc(js) : codeIn === 'address' && js.includes('%') ? js : handler(js, {tag, attribute: name});
          if (running !== js) {
            const quote = html[attribute.valueStart - 1];
            const bare = quote !== '"' && quote !== "'";
            const encoded = encodeAttributeValue(scheme + running).replace(/'/g, '&#39;');
            body += html.slice(cursor, k) + original(k, attribute) + html.slice(k, attribute.valueStart) + (bare ? '"' + encoded + '"' : encoded)
              + html.slice(attribute.valueEnd, after);
            cursor = after;
          }
          scan = after; continue;
        }
        // A renamed attribute keeps the author's value and quoting and replaces only the
        // name's bytes — and the inner lookup is an own-property question, because
        // `RENAME_ATTRIBUTES.script.constructor` is `Object.prototype.constructor` and a
        // `<script constructor="x">` is markup, not a hash to enforce.
        const renamed = attribute.value !== null && hasOwn(RENAME_ATTRIBUTES, tag)
          && hasOwn(RENAME_ATTRIBUTES[tag], name) ? RENAME_ATTRIBUTES[tag][name] : null;
        if (renamed) {
          body += html.slice(cursor, k) + renamed + html.slice(k + attribute.name.length, after);
          cursor = scan = after; continue;
        }
        // A policy the page writes into itself, as in `dom-urls.js`.
        if (keep && tag === 'meta' && name === 'http-equiv' && attribute.value !== null && /^\s*content-security-policy\s*$/i.test(attribute.value)) {
          body += html.slice(cursor, k) + original(k, attribute) + 'http-equiv="x-policy"';
          cursor = scan = after; continue;
        }
        // An attribute this pass has no business changing leaves `cursor` where it
        // is, so the bytes around the next rewrite carry it out verbatim.
        if (attribute.value === null || (!isStyle && !urlAttributes.includes(name))) {
          scan = after; continue;
        }
        const where = {tag, attribute: name, ...context};
        const rewritten = isStyle ? styleValue(attribute.value, html[attribute.valueStart - 1], css => style(css, where))
          : refreshes ? refreshValue(attribute.value, html[attribute.valueStart - 1], url) : rewriteAttributeValue(attribute.value, where, url);
        body += html.slice(cursor, k) + (isStyle || rewritten === attribute.value ? '' : original(k, attribute))
          + html.slice(k, attribute.valueStart) + rewritten + html.slice(attribute.valueEnd, after);
        cursor = scan = after;
      }
      out += body + html.slice(cursor, end);
      i = end;
      if (tag === 'noscript') {
        const found = /<\/noscript\s*>/i.exec(html.slice(i));
        fence = found ? i + found.index : 0;
      }

      if (RAW_TEXT_ELEMENTS.has(tag)) {
        // The content runs to the matching close tag, and two kinds of content are read as
        // something: a stylesheet for its URLs, a script body for its constructs.
        // `textarea`/`title` are text, whatever a `<script>` inside a `<title>` looks like.
        const close = new RegExp(`</${tag}\\s*>`, 'i');
        const rest = html.slice(i, i <= fence ? fence : undefined);
        const found = close.exec(rest);
        const end = i + (found ? found.index : rest.length);
        const content = html.slice(i, end);
        if (tag === 'style') out += style(content, {tag, attribute: null});
        else if (tag === 'script' && !('src' in context) && JAVASCRIPT_TYPES.has(lower(context.type)))
          // `where` says what the body *is*, because the pass it is handed to cannot read the tag:
          // `type="module"` is the only way to know `import` is grammar here rather than a syntax
          // error, and the same `tag` is what makes a URL it writes carry the script's own type.
          out += script(content, {tag, attribute: null, sourceType: lower(context.type) === 'module' ? 'module' : 'script'});
        else if (tag === 'script' && !('src' in context) && lower(context.type) === 'importmap')
          // Typed as a module script rather than passed through as text: the map's values are the
          // addresses of modules the browser will `import`, and the door must serve them as such.
          out += importMap(content, {tag: 'script', attribute: 'src', sourceType: 'module'});
        else out += content;
        i = end;
      }
    }
    return out;
  }

  return {rewriteHtml, DATA_SCRIPT, dataText, rewriteImportMap, firstBaseHref, splitCandidates, decodeEntities, encodeAttributeValue, writtenName, URL_ATTRIBUTES};
});
