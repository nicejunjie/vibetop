'use strict';
// HTML rewriting for the native engine: the URL-bearing attributes of a document,
// the URLs inside `style` attributes and `<style>` bodies, and nothing else.
//
// `rewriteHtml(html, {url, style})`
//   url(value, where)   — returns the value to write. `where` is
//                         {tag, attribute} for an attribute, plus `candidate: true`
//                         for one entry of a srcset list, or `{css: true}` for a
//                         URL found inside CSS. Returning the value unchanged
//                         leaves the document alone there.
//   style(css, where)   — optional; defaults to this directory's CSS pass with the
//                         same `url`. A caller with a different stylesheet story
//                         (an inline `<style>` is a stylesheet of its own) passes one.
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
// trade it makes is `getAttribute('href')`, which will read back the destination
// rather than the author's relative spelling until the client virtualises it.
//
// Deferred on purpose, and named so the next reader is not surprised: `<script>`
// bodies (rewrite-js), `srcdoc` (a nested document, so a nested pass), and
// `<template>` contents (a scanner cannot tell them from text without tracking
// insertion modes — the old engine's parser can, and its template-patch says the
// difference mattered).
//
// THE ATTRIBUTE TABLE
//
// Is the set the deployed engine rewrites, including what Browser Lite patched on
// top of it: `poster` (a video's poster is a URL the engine did not know),
// `imagesrcset` on `<link rel=preload>` (responsive preloads), `src` on `<track>`
// (captions), and `href` on the SVG elements that use it as a resource reference.
// `ping` is deliberately absent: it is a beacon, and the deployed engine drops it.

const {rewriteCss} = require('./rewrite-css.cjs');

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

// Elements whose content is not markup. `script`/`style` are raw text (no entities,
// no tags); `textarea`/`title` are escapable raw text (entities, still no tags).
// Either way the scanner must not read a `<` inside them as a tag.
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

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

// srcset candidates, by the browser's rule rather than by commas: a URL runs to
// whitespace, and only a trailing comma or the comma after its descriptors ends a
// candidate. A CDN URL with commas in its own query (`?q=h_384,w_256,c_fill`) is
// the case that makes splitting on commas wrong — it turns one image into several
// broken URLs.
function splitCandidates(value) {
  const candidates = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && (isSpace(value[i]) || value[i] === ',')) i++;
    if (i >= value.length) break;
    const start = i;
    while (i < value.length && !isSpace(value[i])) i++;
    let url = value.slice(start, i), descriptors = '';
    // A URL that *ends* in a comma is a candidate with no descriptors; one that
    // merely contains one is a URL with commas in its query, and must not be
    // treated as a list. (This is the distinction the deployed engine got wrong.)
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

// The attributes a rewrite has to know but that may sit *after* the one being rewritten:
// `<link href="/a" rel="import">` names an import whichever order the author wrote the two
// in. Only `link` needs them today, so only `link` pays for walking the tag twice.
function contextAttributes(html, from, tag) {
  if (tag !== 'link') return {};
  const found = {};
  let scan = from;
  while (scan < html.length) {
    let k = scan;
    while (k < html.length && isSpace(html[k])) k++;
    if (k >= html.length || html[k] === '>' || (html[k] === '/' && html[k + 1] === '>')) break;
    if (html[k] === '/') { scan = k + 1; continue; }                     // a stray slash
    const attribute = readAttribute(html, k);
    const name = attribute.name && attribute.name.toLowerCase();
    if ((name === 'rel' || name === 'as') && attribute.value !== null) found[name] = attribute.value;
    scan = Math.max(attribute.end, k + 1);
  }
  return found;
}

function rewriteHtml(html, {url, style = (css, where) => rewriteCss(css, value => url(value, {...where, css: true}))}) {
  if (!html || typeof html !== 'string') return html;
  let out = '';
  let i = 0;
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
      const isStyle = name === 'style';
      // An attribute this pass has no business changing leaves `cursor` where it
      // is, so the bytes around the next rewrite carry it out verbatim.
      if (attribute.value === null || (!isStyle && !(URL_ATTRIBUTES[tag] || []).includes(name))) {
        scan = after; continue;
      }
      const where = {tag, attribute: name, ...context};
      const rewritten = isStyle ? style(attribute.value, where) : rewriteAttributeValue(attribute.value, where, url);
      body += html.slice(cursor, attribute.valueStart) + rewritten + html.slice(attribute.valueEnd, after);
      cursor = scan = after;
    }
    out += body + html.slice(cursor, end);
    i = end;

    if (RAW_TEXT_ELEMENTS.has(tag)) {
      // The content runs to the matching close tag, and only a stylesheet is read
      // as anything. A `<script>` body is rewrite-js's; `textarea`/`title` are text.
      const close = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = html.slice(i);
      const found = close.exec(rest);
      const end = i + (found ? found.index : rest.length);
      const content = html.slice(i, end);
      out += tag === 'style' ? style(content, {tag, attribute: null}) : content;
      i = end;
    }
  }
  return out;
}

module.exports = {rewriteHtml, splitCandidates, decodeEntities, URL_ATTRIBUTES};
