(function(root,factory){
  if(typeof module==='object' && module.exports)
    module.exports=factory();
  else root.vibetopSrcset=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // One parser for a srcset candidate list, owned by Lite.
  //
  // WHY THE RULE IS LITE'S AND NOT THE ENGINE'S
  //
  // The vendored engine splits a candidate list on *every* comma, which is wrong in the
  // common case: a CDN URL carries commas inside its own query
  // (`…?q=h_384,w_256,c_fill/f_webp 1x`), so one image became several broken URLs.
  // `srcset-patch.cjs` therefore replaced the engine's function with this parser — and
  // `engine/rewrite-html.cjs`, which has no engine to patch, restated the same rule. Two
  // copies of one browser rule is exactly how two engines start serving the same page
  // differently, so the rule lives here and both spellings read it: the rewriter calls
  // `splitCandidates`, the old engine gets `inlineSource()`, and `engine-choice.cjs` answers
  // the door's fifth codec name (`handleUrlsSet`) with this module's function, which is what
  // lets `gateway.cjs` take its whole URL vocabulary from the seam.
  //
  // THE RULE, AS BROWSERS SPECIFY IT
  //
  // A URL runs to whitespace. Only whitespace-then-comma, or the comma that follows a
  // candidate's descriptors, ends a candidate — so a URL that merely *contains* a comma is
  // one URL, and a URL that *ends* with one is a candidate with no descriptors. Descriptors
  // can hold parentheses, so the scan for the terminating comma tracks depth.

  /**
   * `splitCandidates(value)` → `[[url, descriptors], …]`, the browser's reading of a
   * `srcset`/`imagesrcset` attribute. Descriptors are normalised to single spaces so a
   * rewritten list can be re-parsed (the proxy's own URLs contain commas too).
   */
  function splitCandidates(value) {
    const candidates = [], space = /[\t\n\f\r ]/;
    let i = 0;
    while (i < value.length) {
      while (i < value.length && (space.test(value[i]) || value[i] === ',')) i++;
      if (i >= value.length) break;
      const start = i;
      while (i < value.length && !space.test(value[i])) i++;
      let url = value.slice(start, i), descriptors = '';
      if (/,$/.test(url)) url = url.replace(/,+$/, '');
      else {
        const from = i;
        let depth = 0;
        for (; i < value.length; i++) {
          const character = value[i];
          if (character === '(') depth++;
          else if (character === ')' && depth) depth--;
          else if (character === ',' && !depth) break;
        }
        descriptors = value.slice(from, i).trim().replace(/\s+/g, ' ');
        i++;
      }
      if (url) candidates.push([url, descriptors]);
    }
    return candidates;
  }

  // The name `inlineSource()` rewrites away. It exists so the function below is *the*
  // implementation for both the module and the copy inlined into the old engine's bundle,
  // rather than a paraphrase of it.
  const SPLIT = splitCandidates;

  /**
   * `handleUrlsSet(handler, value, …args)` → the rewritten list, joined with `, `.
   *
   * `handler` is whatever rewrites a single URL — the engine's replacer on the old path, which
   * passes its own trailing arguments (resource type, charset, cross-domain flag) through
   * untouched. The descriptors come back verbatim after each URL, which is what makes the
   * output re-parseable: a proxy URL has commas in it by the time it is written back.
   */
  function handleUrlsSet(handler, value) {
    var args = Array.prototype.slice.call(arguments, 2);
    return SPLIT(String(value)).map(function (entry) {
      return handler.apply(void 0, [entry[0]].concat(args)) + (entry[1] ? ' ' + entry[1] : '');
    }).join(', ');
  }

  /**
   * The source text to drop into the old engine in place of its own `handleUrlsSet`: self-con-
   * tained (no module scope), so it survives being pasted into a bundle, and stringified from
   * the functions above rather than retyped.
   */
  function inlineSource() {
    return handleUrlsSet.toString().replace(/\bSPLIT\b/g, '(' + splitCandidates.toString() + ')');
  }

  /**
   * `handleRefresh(handler, value)` — the other value with an address inside it: `3; url=/next`, in
   * `<meta http-equiv=refresh content>` and in a `Refresh` header. Read as the HTML standard does:
   * seconds, a separator, `url=` or not, quotes or not. A bare `3` reloads the page and stays.
   */
  function handleRefresh(handler, value) {
    const text = String(value);
    const found = /^(\s*(?:\d+(?:\.[\d.]*)?|\.[\d.]*)(?:\s*[;,]\s*|\s+)(?:url\s*=\s*)?)(["']?)([\s\S]*)$/i.exec(text);
    if (!found) return text;
    const quoted = found[2] && found[3].includes(found[2]) ? found[3].slice(0, found[3].indexOf(found[2])) : found[3];
    const address = quoted.trim(), target = address && handler(address);
    return !address || target === address ? text : found[1] + target;
  }

  return {splitCandidates, handleUrlsSet, handleRefresh, inlineSource};
});
