'use strict';
// Deciding what an upstream response *is*, before anything reads it.
//
// Two questions, both answered from the response's own words rather than from the
// request that asked for it, because a site's `Content-Type` is frequently wrong
// and its absence more frequent still:
//
//   resourceKind(...)  — is this a document, a stylesheet, a script, a playlist,
//                        text, or bytes to pass through?
//   charsetOf(...)     — which encoding do the bytes claim, and by whose authority?
//
// The answers are the old engine's, reproduced deliberately (see the parity test):
// a page that one engine decodes as UTF-8 and the other as ISO-8859-1 is a page
// with mojibake on one realm, and a response one engine treats as a document and
// the other as bytes is a page that never renders.
//
// WHAT IS DELIBERATELY DIFFERENT
//
// `resourceKind` returns one answer. The old engine keeps a bag of independent
// booleans (`isCSS`, `isScript`, `isManifest`, `isHls`, `isPage`), which is fine for
// a pipeline that asks each processor separately, and awkward for everything else:
// a `text/css` body that was requested by a `<script>` tag satisfies two of them.
// The precedence below is stated once, in order, so the answer is a fact rather
// than a question of which processor asks first.
//
// The MIME lists are the old engine's, including the parts of it that are
// surprising: `text/xml` and `application/xml` count as *pages* (so an XML feed is
// parsed and rewritten rather than shown as text), `text/javascript1.4` counts as a
// script, and a response with no `Content-Type` at all counts as text.
//
// `charsetOf` keeps the old engine's priority ladder — a BOM beats the header, the header beats a
// `<meta>` — but not its decoder: Node's `TextDecoder` speaks the WHATWG label table, so
// `normalizeLabel`/`decoderFor` accept what a site writes (`UTF-8`, `utf8`, `x-sjis`) and fall back
// to UTF-8 on a label no browser knows either. The old engine shipped a label table and a
// conversion library for the same reason. Where *nothing* speaks, the ladder ends in two answers
// rather than one, because a script and a document have different defaults (`DEFAULT_CHARSET`
// below says why).

const PAGE_MIMES = ['text/html', 'text/xml', 'application/xhtml+xml', 'application/xml', 'application/x-ms-application'];
const SCRIPT_MIMES = ['application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
  'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript',
  'text/x-ecmascript', 'text/x-javascript'];
const HLS_MIME = /^\s*(application|audio)\/(vnd\.apple\.mpegurl|x-mpegurl|mpegurl)\s*(;|$)/i;
// The value is the parameter, so it ends at the next `;`. The engine being replaced
// matches `(.+)(?:;|$)`, which is greedy: `charset=UTF-8; foo=bar` answers
// `UTF-8; foo=bar` there, and this is one of the differences the parity test pins.
const CONTENT_TYPE_CHARSET = /(?:^|;)\s*charset=([^;]+)/i;
// Unquoted, the value ends at the tag's own `>` (docs.docker.com, as minifiers write it).
const META_CHARSET = /charset\s*=\s*['"]?\s*([^\s;"'>]*?)\s*(?:\/?>|[\s;"'])/i;
const BOMS = [['utf-8', [0xEF, 0xBB, 0xBF]], ['utf-16le', [0xFF, 0xFE]], ['utf-16be', [0xFE, 0xFF]]];

// HTTP/1.1 says ISO-8859-1 when nothing says otherwise. It is the wrong guess most
// of the time, which is why everything above it outranks it.
//
// And it is a *markup* rule, which is why the ladder ends in two answers rather than one. A
// script, a stylesheet or a playlist that declares nothing is read as UTF-8 by every current
// browser, because the language says so — and the cost of guessing ISO-8859-1 there is not a
// garbled comment: the pipeline decodes with the guessed label and re-encodes as UTF-8, so a
// UTF-8 file comes back double-encoded, and any non-ASCII byte outside a string becomes a
// different character. GitHub's `96683-*.js` is the measured case — a Mac keymap whose keys are
// bare non-ASCII identifiers, one of them the ligature `ﬂ` — where the double-encode wrote that
// identifier as `ï¬‚`, `¬` being no one's identifier character, and the browser answered
// `Invalid character '¬'`: a 467 KB chunk lost, on a page whose HTML and URLs were fine. The
// engine this replaces reads a script as UTF-8 (`ctx.payload.toString()`), so the guess is a
// divergence, not a parity.
const DEFAULT_CHARSET = 'iso-8859-1';
const UTF8_KINDS = new Set(['script', 'css', 'hls']);
const PRIORITY = {bom: 3, contentType: 2, url: 1, meta: 1, none: 0};

const includes = (header, mime) => header.toLowerCase().includes(mime);

// `requested` is what the page asked for, when the request itself knew: 'script'
// for `<script src>`, 'worker' for a worker, 'style' for a stylesheet. A request
// type outranks a wrong header, because a worker served as `application/octet-stream`
// is still a worker.
function resourceKind({contentType = '', accept = '', requested = null, isAjax = false} = {}) {
  const type = String(contentType);
  const wanted = String(accept);
  if (requested === 'script' || requested === 'worker' || requested === 'worker-module') return 'script';
  if (includes(type, 'text/css') || includes(wanted, 'text/css')) return 'css';
  if (SCRIPT_MIMES.some(mime => includes(type, mime)) || SCRIPT_MIMES.includes(wanted.trim().toLowerCase())) return 'script';
  if (!isAjax && HLS_MIME.test(type)) return 'hls';
  if (includes(type, 'text/cache-manifest')) return 'manifest';
  // A document is a document only when the browser is rendering one: an XHR that
  // happens to answer HTML is data, and re-parsing it would answer a different
  // question than the page asked.
  if (!isAjax && PAGE_MIMES.some(mime => includes(type, mime))) return 'page';
  // A navigation whose answer names no type is shown as text: the browser would sniff it, and markup
  // it found would run here without having been rewritten.
  if (!type && !isAjax && includes(wanted, 'text/html')) return 'text';
  // Everything else is the site's own bytes. `text/plain` too: nothing in it is rewritten, and it is
  // what a server says when it says nothing — X answers its sign-in form's binary data under it, and
  // decoding that to encode it again is what broke the form.
  return 'raw';
}

// True when the body is worth reading as text at all — the old engine's
// `requireProcessing` for the parts of it that classification decides.
function isTextual(kind) {
  return kind !== 'raw';
}

// A label is case-insensitive and has a canonical name, and the platform already
// keeps the table: `TextDecoder` rejects what a browser could not honour and names
// what it can (`utf8` and `UTF-8` are `utf-8`, `x-sjis` is `shift_jis`). The engine
// being replaced ships a label table of its own for the same job, and rejects a
// quoted value with it — `charset="UTF-8"` is no declaration there.
function normalizeLabel(label) {
  const value = String(label === null || label === undefined ? '' : label).trim().replace(/^"(.*)"$/,'$1').replace(/^'(.*)'$/,'$1').trim();
  if (!value) return null;
  try { return new TextDecoder(value).encoding; } catch { return null; }
}

function charsetFromContentType(contentType) {
  const found = CONTENT_TYPE_CHARSET.exec(String(contentType || ''));
  if (!found) return null;
  // A parameter that is there but empty (`charset= `), or named something no
  // decoder answers to, declares nothing — and must not hijack the ladder.
  return normalizeLabel(found[1]);
}

function charsetFromMeta(html) {
  // A `<meta>` label goes through the same table.: a `<meta charset>` further down is not a
  // declaration, it is a string in a page's own documentation. Both spellings count
  // — `<meta charset=x>` and the older `<meta http-equiv=Content-Type content=…>` —
  // and the first one that declares anything wins, as it does in a browser.
  const text = String(html || '');
  for (const tag of text.slice(0, 4096).matchAll(/<meta[^>]*>/gi)) {
    const label = metaLabel(tag[0]);
    if (label) return label;
  }
  // Past that a browser reads on to the end of the head, and some heads open with a long script
  // (v.qq.com declares at 4218). A script's own text is not markup.
  for (const [tag, , name] of text.matchAll(/<!--[^]*?(?:-->|$)|<(script|style|title|noscript)\b[^]*?(?:<\/\1\s*>|$)|<\/?([a-z][^\s>/]*)[^>]*>/gi)) {
    if (!name) continue;
    if (!/^(?:html|head|meta|link|base|script|style|title|noscript|object)$/i.test(name) || /^<\/head/i.test(tag)) break;
    const label = /^<meta$/i.test('<' + name) ? metaLabel(tag) : null;
    if (label) return label;
  }
  return null;
}

function metaLabel(tag) {
  const found = META_CHARSET.exec(tag);
  return found ? normalizeLabel(found[1]) : null;
}

function charsetFromBom(bytes) {
  for (const [charset, bom] of BOMS) {
    if (bom.every((byte, index) => bytes[index] === byte)) return charset;
  }
  return null;
}

// `{contentType, url, meta, bytes, requested, kind}` — the ladder, highest authority
// first. Returns `{charset, priority}` so a caller can tell "the site said" from
// "nothing said". `kind` (the answer of `resourceKind`) is used only at the last rung: a
// declared encoding is what the site asked for, and a browser honours it whatever the body is.
function charsetOf({contentType = '', url = '', meta = null, bytes = null, requested = null, kind = null} = {}) {
  if (requested === 'worker-module') return {charset: 'utf-8', priority: PRIORITY.bom};   // the spec says UTF-8
  if (bytes) {
    const bom = charsetFromBom(bytes);
    if (bom) return {charset: bom, priority: PRIORITY.bom};
  }
  const declared = charsetFromContentType(contentType);
  if (declared) return {charset: declared, priority: PRIORITY.contentType};
  // A `?charset=` on the destination URL is the old engine's escape hatch for a
  // site that lies about its encoding, and it outranks a `<meta>` for the same
  // reason the header does: it was written by whoever knows the truth.
  const fromUrl = normalizeLabel(url ? new URL(url, 'http://placeholder.test').searchParams.get('charset') : null);
  if (fromUrl) return {charset: fromUrl, priority: PRIORITY.url};
  const declaredMeta = normalizeLabel(meta);
  if (declaredMeta) return {charset: declaredMeta, priority: PRIORITY.meta};
  return {charset: UTF8_KINDS.has(kind) ? 'utf-8' : DEFAULT_CHARSET, priority: PRIORITY.none};
}

function decoderFor(charset) {
  // WHATWG labels are what sites actually write; anything Node cannot name is a
  // label no browser could honour either, and UTF-8 is the least wrong guess.
  try { return new TextDecoder(charset); } catch { return new TextDecoder('utf-8'); }
}

module.exports = {resourceKind, isTextual, charsetOf, charsetFromContentType, charsetFromMeta,
  charsetFromBom, normalizeLabel, decoderFor, DEFAULT_CHARSET, PRIORITY};
