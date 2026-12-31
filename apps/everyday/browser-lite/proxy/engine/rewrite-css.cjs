(function(root,factory){
  if(typeof module==='object' && module.exports)
    module.exports=factory();
  else root.vibetopRewriteCss=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // CSS rewriting for the native engine: the URLs in `url()` and `@import`.
  //
  // `resolve(url, kind)` returns the URL as it should be written out — the caller
  // resolves it against the stylesheet's own URL and decides what is not a
  // resource at all (returning `url` unchanged leaves the token alone). This
  // module is a scanner, not a resolver: it knows where the URLs are, and nothing
  // about proxies.
  //
  // WHY A SCANNER AND NOT THE REGEX
  //
  // The engine being replaced matches
  //
  //   /(url\s*\(\s*(['"]?))([^\s]*?)(\2\s*\))|(@import\s+(['"]))([^\s]*?)(\6)/g
  //
  // and `[^\s]*?` is the whole story: a URL containing a space is not rewritten,
  // quoted or not — `url("My Font.woff2")` ships untouched, where the browser
  // resolves it against the proxy URL of the stylesheet and asks the gateway for a
  // path that is not a proxy URL. A scanner also reads CSS as CSS: a `url(` inside
  // a comment or inside a `content:` string is text, and `@import"x.css"` with no
  // space is still an import.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // The old engine's stylesheet pass also rewrites `:hover` into
  // `[data-hammerhead-hovered]` and attribute selectors like `a[href=` into their
  // stored-attribute name. Both exist because that engine rewrites *attributes* to
  // proxy URLs and keeps the author's value in `hammerhead|stored-data-*`; neither
  // is a proxy concern, and what the native engine must do instead is decided by
  // its HTML rewriter (an attribute-selector rewrite is only correct if the DOM
  // attribute it points at is also rewritten). So this module does URLs, and
  // rewrite-css-parity.test.cjs names the two divergences rather than hiding them.

  const NAME_CHARS = /[A-Za-z0-9_$%-]/;      // a preceding one makes `my-url(` a name, not the function
  const URL_FUNCTION = /^url(?![A-Za-z0-9_$%-])/i;   // …and a following one, `urlset(`

  function isSpace(character) {
    return character !== undefined && /\s/.test(character);
  }

  function skipSpace(css, i) {
    while (isSpace(css[i])) i++;
    return i;
  }

  // A quoted string opened at `start`. Returns [text, indexAfterClosingQuote], or
  // [null, start] when it is not one (CSS ends a string at a newline).
  function readQuoted(css, start) {
    const quote = css[start];
    for (let i = start + 1; i < css.length; i++) {
      if (css[i] === '\\') { i++; continue; }
      if (css[i] === quote) return [css.slice(start + 1, i), i + 1];
      if (css[i] === '\n') break;
    }
    return [null, start];
  }

  // `url( … )` starting at the `u`. Returns the URL text and the span it sits in
  // (tokenStart/tokenEnd, quotes excluded) plus the end of the whole function, so
  // the caller can splice a replacement in without re-deriving the quoting; null
  // when this is not the function or not a URL (`url`, `url()`, a missing `)`).
  function readUrlFunction(css, i) {
    let j = skipSpace(css, i + 3);
    if (css[j] !== '(') return null;
    j = skipSpace(css, j + 1);
    const quoted = css[j] === '"' || css[j] === "'";
    let url, tokenStart, tokenEnd, afterToken;
    if (quoted) {
      const [text, pastQuote] = readQuoted(css, j);
      if (text === null) return null;
      url = text;
      // The span is the text *between* the quotes: the caller's prefix carries the
      // opening quote and its suffix the closing one, so the sheet keeps its quoting.
      tokenStart = j + 1;
      tokenEnd = pastQuote - 1;
      afterToken = pastQuote;
    } else {
      let k = j;
      while (k < css.length && css[k] !== ')' && !isSpace(css[k])) k += css[k] === '\\' ? 2 : 1;
      url = css.slice(j, k);
      tokenStart = j;
      tokenEnd = afterToken = k;
    }
    if (url === '') return null;                       // `url()` names nothing; leave it as written
    const close = skipSpace(css, afterToken);
    if (css[close] !== ')') return null;               // malformed: not something to rewrite
    return {url, tokenStart, tokenEnd, end: close + 1};
  }

  // A selector that asks what a URL attribute says asks what the author wrote, and the attribute
  // holds a proxy address: `a[href^="http"]` — the external-link icon — would match every link on
  // the page, and `link[href="/app.css"]` none. The written value sits beside it
  // (`rewrite-html.cjs`, WHAT THE AUTHOR WROTE), or nowhere when the value was never changed.
  // `:where` adds no specificity, so the rule weighs what it did.
  const URL_SELECTOR = /\[\s*(href|srcset|src|action|formaction|poster)\s*([~|^$*]?=)\s*("[^"\n]*"|'[^'\n]*'|[^\s\]"'=]+)(\s+[is])?\s*\]/iy;
  const KEPT_SELECTOR = /\[(\w+)\]:where\(\[vt-\1([^\]"']*(?:"[^"]*"|'[^']*')?[^\]"']*)\],\[\1\2\]:not\(\[vt-\1\]\)\)/iy;

  /** The selector at `i`, in either direction: `[text to write, end]`, or null when there is none. */
  function selectorAt(css, i, restore) {
    KEPT_SELECTOR.lastIndex = i;
    const kept = KEPT_SELECTOR.exec(css);
    if (kept) return [restore ? '[' + kept[1] + kept[2] + ']' : kept[0], i + kept[0].length];
    if (restore) return null;
    URL_SELECTOR.lastIndex = i;
    const found = URL_SELECTOR.exec(css);
    if (!found) return null;
    const name = found[1], test = found[2] + found[3] + (found[4] ? ' ' + found[4].trim() : '');
    return ['[' + name + ']:where([vt-' + name + test + '],[' + name + test + ']:not([vt-' + name + ']))', i + found[0].length];
  }

  /** The same for a selector on its own, which is what `querySelector` is handed. */
  function rewriteSelector(selector) {
    if (typeof selector !== 'string' || !/\[[^\]]*=/.test(selector)) return selector;
    let out = '';
    for (let i = 0; i < selector.length;) {
      if (selector[i] === '\\') { out += selector.slice(i, i + 2); i += 2; continue; }
      const quoted = selector[i] === '"' || selector[i] === "'" ? readQuoted(selector, i) : null;
      const found = selector[i] === '[' ? selectorAt(selector, i, false) : null;
      const end = found ? found[1] : quoted && quoted[0] !== null ? quoted[1] : i + 1;
      out += found ? found[0] : selector.slice(i, end);
      i = end;
    }
    return out;
  }

  function rewriteCss(css, resolve, {restore = false} = {}) {
    if (!css || typeof css !== 'string') return css;
    let out = '';
    let i = 0;
    while (i < css.length) {
      const character = css[i];

      // An escaped character is part of a name: Tailwind's `.\[url\(\'x\'\)\]` opens no string.
      if (character === '\\') { out += css.slice(i, i + 2); i += 2; continue; }

      if (character === '/' && css[i + 1] === '*') {   // a comment is text, URLs and all
        const stop = css.indexOf('*/', i + 2);
        const end = stop < 0 ? css.length : stop + 2;
        out += css.slice(i, end); i = end; continue;
      }

      if (character === '"' || character === "'") {    // a value string: font names, content
        const [text, end] = readQuoted(css, i);
        if (text === null) { out += character; i++; continue; }
        out += css.slice(i, end); i = end; continue;
      }

      if (character === '[') {
        const found = selectorAt(css, i, restore);
        if (found) { out += found[0]; i = found[1]; continue; }
      }

      const isImport = character === '@' && /^@import$/i.test(css.slice(i, i + 7))
        && !NAME_CHARS.test(css[i + 7] || '');
      const isUrl = !isImport && (character === 'u' || character === 'U')
        && URL_FUNCTION.test(css.slice(i, i + 4)) && !NAME_CHARS.test(css[i - 1] || '');

      if (isImport) {
        const after = skipSpace(css, i + 7);
        if (URL_FUNCTION.test(css.slice(after, after + 4))) {   // @import url( … )
          const span = readUrlFunction(css, after);
          if (span) {
            out += css.slice(i, span.tokenStart) + resolve(span.url, 'import') + css.slice(span.tokenEnd, span.end);
            i = span.end; continue;
          }
        }
        if (css[after] === '"' || css[after] === "'") {     // @import "other.css"
          const [url, end] = readQuoted(css, after);
          if (url !== null && url !== '') {
            out += css.slice(i, after) + css[after] + resolve(url, 'import') + css[after];
            i = end; continue;
          }
        }
        out += css.slice(i, after); i = after; continue;    // @import layer(x) url(…) — the url comes later
      }

      if (isUrl) {
        const span = readUrlFunction(css, i);
        if (span) {
          out += css.slice(i, span.tokenStart) + resolve(span.url, 'url') + css.slice(span.tokenEnd, span.end);
          i = span.end; continue;
        }
      }

      out += character; i++;
    }
    return out;
  }

  return {rewriteCss, rewriteSelector};
});
