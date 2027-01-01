'use strict';
// What a rewritten URL *is*, as the wire says it.
//
// WHY A CONSTRUCT HAS TO SAY
//
// A proxy URL carries the type of the thing it points at (`…/sess!s/https://site/app.js`),
// and the door reads that back before it has fetched anything: it is how an iframe's
// `src` gets a child frame bound to it, how a form's `action` gets a navigation
// transaction, and how a worker module is refused when it arrives wearing the wrong
// type. So a rewrite that typed every URL as the document it was found in would not be
// merely untidy — `<iframe src>` would stop being a frame, which is one of the few
// things Lite is built around.
//
// WHY THIS IS MEASURED AND NOT READ
//
// The old engine's rule is written for a DOM node and depends on what the *browser*
// knows — whether a named `target` exists, whether this document is itself in a frame.
// The server-side pass has a parse5 adapter whose answers to those are constant, so the
// rule the server actually applies is much shorter than the rule in the source. Reading
// the source would have produced the long one; `proxy/resource-type-parity.test.cjs`
// runs the old engine's server pass over each construct and records what it asked for,
// which is the thing the native engine has to agree with.
//
// WHAT IS NOT HERE
//
// The document's own type, and the type of a request a page makes at runtime. Both come
// from elsewhere: the first is in the URL the browser already has, the second belongs to
// `fetch`/`XMLHttpRequest` (see `client/fetch-shim.js`). A construct not listed below
// asks for nothing, which the codec serialises as no type segment at all — the document's
// own — and that is the measured answer for anchors, stylesheets, images, media, `embed`,
// `area` and `base` alike.

const {resourceTypeString} = require('./url-codec.cjs');

// The two `link` rels the old engine types as scripts, measured: `rel=modulepreload` and
// `rel=preload` carrying `as=script`. A `rel=preload as=image` is a document's image and
// asks for nothing, so the check is on `as`, not on the presence of `preload`.
const SCRIPT_PRELOAD_REL = 'modulepreload';
const SCRIPT_PRELOAD_AS = 'script';
const HTML_IMPORT_REL = 'import';

const attribute = value => String(value === undefined || value === null ? '' : value).toLowerCase();

/**
 * The flags a construct asks for, in the old engine's vocabulary.
 *
 * `where` is what a rewriting pass knows about the place a URL was found:
 * `{tag, attribute}` for an HTML attribute, plus `rel`/`as`/`target` where the caller
 * has them, and `{css: true}` for a URL inside a style.
 */
function resourceFlags(where = {}) {
  const tag = attribute(where.tag);
  const rel = attribute(where.rel);
  const as = attribute(where.as);
  // Mutually exclusive by tag, which is what the measurement showed: no construct asked
  // for two flags, because the combination the source contemplates (a named `target` on
  // an iframe-flagged tag) needs a browser's answer about whether that target exists.
  // An `<object>` or `<embed>` that shows a page is a frame like any other, with a realm of its own.
  if (['iframe', 'frame', 'object', 'embed'].includes(tag)) return {isIframe: true};
  if (tag === 'form' || tag === 'input' || tag === 'button') return {isForm: true};
  if (tag === 'script') return {isScript: true};
  if (tag === 'link' && rel === HTML_IMPORT_REL) return {isHtmlImport: true};
  if (tag === 'link' && (rel === SCRIPT_PRELOAD_REL || (rel === 'preload' && as === SCRIPT_PRELOAD_AS)))
    return {isScript: true};
  return {};
}

/**
 * The type segment for a construct: `'s'`, `'i'`, `'f'`, `'h'`, `'o'` — or `null`, which
 * the codec writes as no segment at all, meaning the document's own type.
 */
function resourceTypeFor(where = {}) {
  return resourceTypeString(resourceFlags(where));
}

module.exports = {resourceFlags, resourceTypeFor, SCRIPT_PRELOAD_REL, SCRIPT_PRELOAD_AS, HTML_IMPORT_REL};
