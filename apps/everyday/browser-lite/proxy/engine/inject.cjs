'use strict';
// Putting the client bundle into a document, without parsing the document.
//
// The rewrite pass (`rewrite-html.cjs`) changes URL values and adds nothing, on the
// grounds that a proxy URL carries its own destination so there is no author's value
// to keep alongside it. The bundle is the exception, and the plan says so: part 4 is
// "the bundle(s) prepended to every document". This is that splice.
//
// WHERE, AND WHY THERE
//
// Measured off the engine being replaced rather than invented: its `_addPageResources`
// calls `insertBeforeFirstScript(node, head)` for every injectable script, which is
// "before the first `<script>` in `<head>`, or at the end of `<head>` if it has none".
// That position is the whole point — the realm shim has to run before any page script,
// and a page script in `<head>` would otherwise beat it to `location`. So this file
// implements the same rule over the author's bytes, and `inject-parity.test.cjs`
// asserts the rule matches, not the bytes: the old engine re-serialises the document
// through parse5 (which rewrites `<!doctype html>` and wraps a bare `<div>` in
// `<html><head><body>`) and this one does not, on purpose.
//
// WHAT IS NOT HERE
//
// A `charset` attribute on the injected `<script>`, which the old engine adds: it
// declares the encoding of a *fetched* script, and Lite's own responses say UTF-8 in
// the header. And no re-serialisation, so a document keeps its unquoted attributes,
// its case and its whitespace — the same reason `rewrite-html.cjs` is a scanner.

// Elements whose text is not markup: a `<style>` naming a `"<script"` selector is not
// a script, and stopping there would push the bundle below a page script.
// `noscript` is raw text in a browser with scripting on — which is the only kind of
// browser Lite serves — so a `<script>` inside it is not the first script either.
const {spliceFirst} = require('./client/frame-runtime.js');

const RAW_TEXT = new Set(['style', 'title', 'textarea', 'xmp', 'noembed', 'noframes', 'script', 'noscript']);
const TAG = /<([a-zA-Z][a-zA-Z0-9:-]*)/y;

// The end of an opening tag, honouring quotes: `<img alt=">">` does not end at the
// first `>`. Returns the index just past `>`, or -1 for a malformed tag.
function endOfTag(html, start) {
  let quote = null;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '>') return i + 1;
  }
  return -1;
}

// Walk the children of one element, stopping at its closing tag. Yields the index of
// every tag that starts a new element, and skips the content of raw-text elements.
function* childTags(html, from, to) {
  let i = from;
  while (i < to) {
    const lt = html.indexOf('<', i);
    if (lt < 0 || lt >= to) return;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? to : end + 3;   // a commented-out script is not a script
      continue;
    }
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt + 2);
      i = end < 0 ? to : end + 1;
      continue;
    }
    TAG.lastIndex = lt;
    const found = TAG.exec(html);
    if (!found) { i = lt + 1; continue; }
    const name = found[1].toLowerCase();
    const after = endOfTag(html, lt);
    if (after < 0) { yield { name, start: lt, end: -1 }; return; }   // a tag that never closes
    yield { name, start: lt, end: after };
    i = after;
    if (RAW_TEXT.has(name)) {
      const close = html.toLowerCase().indexOf('</' + name, i);
      i = close < 0 || close >= to ? to : close;
    }
  }
}

/**
 * `injectScripts(html, urls)` — the urls, in order, as `<script src>` tags at the
 * position the old engine uses. An empty list returns the document untouched, because
 * a document with no bundle to load should not even gain a newline.
 */
function injectScripts(html, urls, after = '') {
  if (!Array.isArray(urls) || !urls.length) return html;
  const text = String(html === null || html === undefined ? '' : html);
  const tags = [];
  for (const tag of childTags(text, 0, text.length)) tags.push(tag);

  // Where the splice goes, in the order a browser's parser would have found things.
  let at = -1;
  const head = tags.find(tag => tag.name === 'head');
  if (head && head.end > 0) {
    const closeIndex = text.toLowerCase().indexOf('</head', head.end);
    const headEnd = closeIndex < 0 ? text.length : closeIndex;
    // Before the first page script inside head — the rule that makes the bundle run
    // first — and otherwise at the end of head.
    const first = [...childTags(text, head.end, headEnd)].find(tag => tag.name === 'script');
    at = first ? first.start : headEnd;
    // tumblr.com's blogs write their first scripts ahead of `<head>`, and those run first of all.
    const early = tags.find(tag => tag.name === 'script' && tag.start < head.start);
    if (early) at = early.start;
  } else {
    const html5 = tags.find(tag => tag.name === 'html');
    // A fragment gets it at the very front — of its content: a script before the doctype makes the
    // browser read the page in quirks mode, a different layout.
    at = html5 && html5.end > 0 ? html5.end : spliceFirst(text, '\0').indexOf('\0');
  }

  const injected = urls.map(url => '<script src="' + String(url).replace(/"/g, '&quot;') + '"></script>').join('') + after;
  return text.slice(0, at) + injected + text.slice(at);
}

// `http-equiv` is case-insensitive, its value may be unquoted, and spaces may sit around the `=`. The
// negative lookahead is what keeps a `Content-Security-Policy-Report-Only` meta, which blocks nothing.
const META_POLICY = /\bhttp-equiv\s*=\s*(?:"|')?\s*content-security-policy(?![\w-])/i;

/**
 * `dropMetaPolicy(html)` — every `<meta http-equiv="Content-Security-Policy">`, removed in place.
 *
 * A meta is a second policy on the same document, and it is the *site's*, written about the origin the
 * site was authored for. Under Lite neither half of that survives: the document lives on a realm origin,
 * and it carries scripts the site never counted — the runtime bundle, the door's per-document config,
 * the bridge. Cloudflare's managed challenge is the measured case (codepen.io, 2026-12-30): its meta
 * says `default-src 'none'; script-src 'nonce-…' 'unsafe-eval' https://challenges.cloudflare.com`, and
 * a nonce refuses every one of Lite's four injected `<script src>` tags — WebKit logged four `Refused to
 * load … does not appear in the script-src directive`, no Lite global installed at all, and the
 * challenge's own nonced script then threw `Can't find variable: __vt$loc`, the name the JS rewrite had
 * just put in its body. The page could not leave the challenge.
 *
 * The door already makes this decision for the header half of the same policy (`gateway.cjs`'s forced
 * `content-security-policy`, which replaces the site's with Lite's embed policy). A meta is the same
 * instrument on the same document, so it goes the same way; what Lite enforces is Lite's own policy, and
 * the sandbox that keeps a realm document off its parent does not come from the site's.
 */
function dropMetaPolicy(html) {
  const text = String(html === null || html === undefined ? '' : html);
  const spans = [];
  for (const tag of childTags(text, 0, text.length)) {
    if (tag.name !== 'meta' || tag.end < 0) continue;
    if (META_POLICY.test(text.slice(tag.start, tag.end))) spans.push([tag.start, tag.end]);
  }
  if (!spans.length) return text;
  let out = '', at = 0;
  for (const [start, end] of spans) { out += text.slice(at, start); at = end; }
  return out + text.slice(at);
}

/**
 * Alibaba Cloud's challenge page (xueqiu.com) loops for ever under Lite, and on an iPhone took all of Lite
 * with it. Its scripts, those after its marker, are not run; the bridge sees the marker and the toolbar
 * offers the full Browser. Nothing is solved. Of two `type`s on one tag the first counts.
 */
function stopChallenge(html) {
  const marker = /<meta\b[^>]*\bname\s*=\s*["']?aliyun_waf/i.exec(html);
  return !marker ? html : html.slice(0, marker.index)
    + html.slice(marker.index).replace(/<script\b/gi, '<script type="text/vt-blocked-challenge"');
}

module.exports = {stopChallenge, injectScripts, dropMetaPolicy, endOfTag, childTags};
