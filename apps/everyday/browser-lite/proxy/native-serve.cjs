'use strict';
// The native engine's request pipeline: fetch a destination, find out what came back,
// read it in the encoding it claims, rewrite its URLs, and hand the gateway something
// it can answer with.
//
// WHAT THIS IS NOT
//
// Not the door. Admission, realm mapping, the `/__vt/*` routes and the response-header
// policy stayed at the gateway in Milestone 0 precisely so that an engine swap could not
// change what a tab sees (`server-headers.cjs` is applied there, to both engines), and
// the cookie jar is the gateway's too. This is the part between the door and the wire:
// three of the engine's four jobs, in the order they have to happen.
//
// THE ORDER, AND WHY
//
//   fetch → kind → charset → decode → rewrite → re-encode as UTF-8
//
// `kind` before `charset`, because what the body *is* decides whether its encoding
// matters at all (bytes have none); `charset` before `decode`, because decoding is the
// one step that cannot be undone; `decode` before `rewrite`, because a URL in a body
// read as the wrong encoding is not a URL. The last step is a decision rather than a
// consequence: everything the native engine rewrites leaves as UTF-8, with the header
// saying so, so a tab never depends on a `<meta>` surviving a rewrite it did not write.
//
// THE ONE TWO-PASS STEP
//
// A `<meta charset>` can outrank nothing having said anything, but it can only be read
// after decoding — which is why the old engine restarts its page pass when it finds one
// (`RESTART_PROCESSING`). This does the cheaper version of the same trick: decode with
// what the header and the bytes said, look at the head of *that*, and re-decode only if
// a meta outbids it. A page whose declared encoding is wrong is rare; a page that
// declares its encoding only in a meta is not.

const {isUtf8} = require('node:buffer');
const {charsetFromMeta, PRIORITY} = require('./engine/request-path.cjs');
const {injectScripts, dropMetaPolicy, stopChallenge} = require('./engine/inject.cjs');
const {decodeBody, DECODERS} = require('./native-upstream.cjs');
const {WORKLET_PRELUDE} = require('./engine/rewrite-js.cjs');
const {viewerKind, textPage, mediaPage} = require('./viewer.cjs');
const {rewritePlaylist} = require('./hls-patch.cjs');
const {handleRefresh} = require('./engine/srcset.cjs');

// One turn of the event loop, as a promise.
//
// A ChatGPT-class page asks for thirty script bundles at once, and this door is one process:
// their responses arrive in one poll phase, their `collect`s resolve in one microtask chain,
// and each rewrite is a synchronous parse of a megabyte-class file (~240 ms for ChatGPT's
// startup bundle measured 2026-12-30) — so the whole storm runs back to back with nothing
// else touching the loop until it ends. What that cost on prod: the app's own
// `conversation/init` POST — 400 ms of real work — sat behind the chain for 4.7 s, its
// replacement was aborted at the app's 5 s timeout, and the composer mounted, took the typed
// message, and never started the send. The fix is a seam, not a scheduler: one `setImmediate`
// ahead of each rewrite gives every waiting request a poll phase between two bundles, so the
// worst a small answer can wait is one rewrite instead of the whole storm. The storm still
// costs its total CPU — that is the site's own weight — but it can no longer hold the door's
// other traffic behind it.
function turn() { return new Promise(resolve => setImmediate(resolve)); }

function collect(response) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    response.on('data', chunk => chunks.push(chunk));
    response.once('error', reject);
    response.once('aborted', () => reject(new Error('The site closed the connection mid-body')));
    response.once('end', () => resolve(Buffer.concat(chunks)));
  });
}

const REDIRECT = /^3(0[12378])$/;

// The runtime line a classic worker runs before its own code: one `importScripts` per
// bundle source, spelled as a relative URL on purpose — the worker's base URL is its
// proxy URL, so a relative reference resolves onto the realm host and reaches the
// door's static bundle route, whatever host and port that realm happens to be on.
function workerBanner(bundle) {
  return bundle.map(source => 'importScripts(' + JSON.stringify(source) + ');').join('');
}

// What a *module* worker is given as its own script: three imports — the runtime, then the site's
// module. Imports are evaluated in order, so the helpers `engine/rewrite-js.cjs` named exist before
// any body in the site's graph reads one; a statement spliced into that module would run after them.
//
// The site's module is an import and not this body because a module is its address. Bundlers put code
// that chunks share into the entry, and a chunk imports it back by the address every import is given;
// served here under the worker's own address, the entry was a second module, run twice, answering
// every message twice. A worker that sends no credentials imports the runtime without them too, so
// its address shows `capability`, as a sandboxed frame's does.
function moduleWorkerEntry(bundle, entry, capability = '') {
  const own = source => capability ? source + (source.includes('?') ? '&' : '?') + 'cap=' + encodeURIComponent(capability) : source;
  return [...bundle.map(own), entry].map(source => 'import ' + JSON.stringify(source) + ';').join('');
}

// A body's shebang, if it has one: legal at byte zero of a script, and nothing may be spliced in
// front of it. JavaScript ends the line on two separators a `[^\r\n]` class does not see.
const SHEBANG = /^#![^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029]|$)/;

// `content-type` after a rewrite: the body is UTF-8 now, whatever it was, and saying so
// is what lets a tab ignore whatever the document's own `<meta>` survived.
function asUtf8(contentType) {
  const value = String(contentType || '').trim();
  if (!value) return 'text/plain; charset=utf-8';
  const base = value.split(';')[0].trim();
  return base + '; charset=utf-8';
}

/**
 * `createNativeServe({engine, inject})` — one pipeline for one gateway.
 *
 * `serve({url, method, headers, ajax, requested, redirectContext})` resolves to
 * `{statusCode, headers, body, res, kind, destination, charset, rewritten}`. For a body
 * worth reading, `body` is a Buffer and `res` is the drained response; for
 * `kind === 'raw'` the response is still live on `res` and `body` is null, which is how a
 * video reaches the tab without ever being held here. `headers` are the upstream's with
 * the three this pipeline owns corrected: `content-type` (when the body was re-encoded),
 * `content-length` (whenever the bytes changed) and `location` (a redirect has to be a
 * proxy URL for the browser to follow it through us).
 *
 * `redirectContext` is what this request's own descriptor says a redirect should carry
 * (its type, and for an ajax request its credential mode) — the pipeline cannot derive it,
 * because a body's URLs are typed by their construct and not by the request, while a
 * `Location` is the request again. `native-request.cjs`'s `redirectContext()` builds it.
 *
 * `inject` replaces the spliced script list **for this response's document** (a `kind === 'page'`
 * body). It exists because the door knows something the pipeline cannot: whether the bytes it is
 * about to hand over are a document that has Lite's own page code to run, or a script that has
 * none. The worker banner is always the pipeline's own list.
 *
 * `cache` is `rewrite-cache.cjs`'s: scripts and stylesheets rewritten once and kept, off this thread.
 */
function createNativeServe({engine, inject = [], fetch, cache = null} = {}) {
  if (!engine || typeof engine.rewrite !== 'function') throw new Error('the native pipeline needs an engine');
  const send = fetch ?? engine.fetch;
  if (typeof send !== 'function') throw new Error('the native pipeline needs a way out (proxy/native-upstream.cjs)');
  const bundle = inject.filter(Boolean);

  async function serve({url, view = false, method = 'GET', headers = {}, body = null, ajax = false, requested = null,
    redirectContext = null, inject = null, frameStarter = '', servedStarter = '', utf8 = false, capability = '', http1 = false} = {}) {
    const destination = typeof url === 'string' ? url : url.href;
    if (requested === 'worker-module') {
      const body = Buffer.from(moduleWorkerEntry(bundle, engine.moduleUrl(destination), capability), 'utf8');
      return {statusCode: 200, headers: {'content-type': 'text/javascript; charset=utf-8', 'content-length': String(body.length)},
        body, res: null, kind: 'script', destination, charset: 'utf-8', rewritten: true};
    }
    // Headers first, bytes second: the type is what decides whether reading the body is
    // worth doing, and a 40 MB video is not.
    const upstream = await send({url: destination, method, headers, body, stream: true, http1});
    const contentType = String(upstream.headers['content-type'] || '');
    const kind = engine.kind({contentType, accept: headers.accept || headers.Accept || '', requested, isAjax: ajax});
    const result = {
      statusCode: upstream.statusCode,
      headers: {...upstream.headers},
      body: null,
      res: upstream.res,
      kind,
      destination,
      charset: null,
      rewritten: false,
    };

    // A redirect is the browser's to follow, so the address it is handed has to be a proxy
    // URL — resolved against the destination that produced it, which is what a relative
    // `Location: /moved` means. It is settled here, before the type is acted on, because the
    // rewrite needs only the headers: an absolute `Location` left as the site wrote it sends
    // the browser to the origin on its own, past this door and with the tab's real address
    // visible to a host the page never named — and an image or a JSON body is exactly the
    // kind that is never read, which is where a rewrite tied to the body would miss it.
    const redirects = REDIRECT.test(String(upstream.statusCode)) && !!upstream.headers.location;
    if (redirects) {
      let target;
      try { target = new URL(upstream.headers.location, destination).href; } catch { target = null; }
      if (target) {
        result.headers.location = engine.url(target, {where: {redirect: true}, ...(redirectContext || {})});
        result.redirectTo = target;
      }
    }

    // `Refresh: 0; url=/next` is the same move, said in a header.
    if (upstream.headers.refresh) result.headers.refresh = handleRefresh(address => {
      try { return engine.url(new URL(address, destination).href); } catch { return address; }
    }, upstream.headers.refresh);

    // A tab on a file: a picture, a film, JSON, a text. The browser would show it, in a document of its
    // own in which nothing tells the toolbar that it has loaded. So the tab gets a page that shows it.
    const shown = view && !requested && kind !== 'page' && viewerKind(upstream.headers, upstream.statusCode);
    if (shown && (shown === 'text' || method === 'GET')) {
      let page;
      if (shown === 'text') {
        const coding = String(upstream.headers['content-encoding'] || '').toLowerCase().trim();
        const bytes = decodeBody(await collect(upstream.res), DECODERS[coding] ? coding : '');
        const declared = engine.charsetOf({contentType, url: destination, bytes, requested: null, kind: 'text'});
        page = textPage(engine.decode(bytes, declared.priority === PRIORITY.none && isUtf8(bytes) ? 'utf-8' : declared.charset), destination, contentType);
      } else { upstream.res.destroy(); page = mediaPage(shown, destination); }
      // The site's words about the bare file: its length, its name, a policy that would stop this page.
      for (const name of ['content-encoding', 'content-disposition', 'content-range', 'accept-ranges', 'etag', 'last-modified',
        'content-security-policy', 'content-security-policy-report-only']) delete result.headers[name];
      const html = injectScripts(engine.rewrite({kind: 'page', text: page, baseUrl: destination, frameStarter}), (inject || bundle).filter(Boolean), servedStarter);
      result.body = Buffer.from(html, 'utf8');
      Object.assign(result, {kind: 'page', rewritten: true, charset: 'utf-8'});
      Object.assign(result.headers, {'content-type': 'text/html; charset=utf-8', 'content-length': String(result.body.length)});
      return result;
    }

    // A body the pipeline does not read keeps everything it had — its bytes, its
    // `Content-Encoding`, its `Content-Range`, a video's `206` — and is never buffered:
    // `res` is still live, for the gateway to pipe and to destroy if the tab hangs up.
    if (kind === 'raw') return result;

    // Nor is there anything to read in an answer that has no body. A 304's headers *replace* those of
    // the copy the browser kept, and it seldom repeats the type: one made up here turned a good cached
    // script into one with no type, which Chromium refuses to run (IKEA, on its second page).
    if (method === 'HEAD' || [204, 205, 304].includes(upstream.statusCode)) {
      if (contentType && !redirects) result.headers['content-type'] = asUtf8(contentType);
      result.kind = 'raw';
      return result;
    }

    const transfer = String(upstream.headers['content-encoding'] || '').toLowerCase().split(/[,;]\s*/)[0];
    // A body this pipeline means to rewrite has to be undone first. An encoding it has a
    // decoder for but cannot undo is a failure — rewriting corrupt bytes as if they were
    // text would call the result a page. An encoding it has never *heard* of is something
    // else: `Content-Encoding: none` is a real server's spelling of "not encoded", a plain
    // browser ignores the word and reads the bytes, and the engine being replaced delivers
    // such a body today — refusing it here answered Desmos's telemetry beacon with a 500
    // (measured 2026-12-30) while the old column was silent. So an unknown token passes
    // through with its header and its bytes, and only a body that was actually undone loses
    // them.
    const undone = DECODERS[transfer] ? transfer : '';
    let bytes;
    try { bytes = decodeBody(await collect(upstream.res), undone); } catch (error) {
      // The body died part-way. Nothing has been told to the tab yet, so a read is worth one more
      // trip, over HTTP/1.1: a site whose HTTP/2 stream breaks once breaks again (measured on
      // minecraft.net, where every client's does). A write is not repeated: the site has had it.
      if (http1 || !['GET', 'HEAD'].includes(method)) throw error;
      return serve({url, method, headers, body, ajax, requested, redirectContext, inject, frameStarter, servedStarter, utf8, http1: true});
    }
    if (undone) { delete result.headers['content-encoding']; delete result.headers['content-length']; }
    result.bytes = bytes;

    const declared = engine.charsetOf({contentType: utf8 ? '' : contentType, url: destination, bytes, requested: utf8 ? 'worker-module' : requested, kind});
    // Data a page asks for under a script's type, and no script: Framer's sites keep theirs in binary files
    // called `application/javascript`, and count the bytes (mixpanel.com).
    if (ajax && kind !== 'page' && declared.priority < PRIORITY.contentType && (bytes.includes(0) || !isUtf8(bytes))) {
      return Object.assign(result, {body: bytes, headers: {...result.headers, 'content-length': String(bytes.length)}});
    }
    let text = engine.decode(bytes, declared.charset);
    result.charset = declared.charset;
    // A module is UTF-8 whatever its header says, and nothing in a request tells one from a script.
    if (requested === 'script' && declared.charset !== 'utf-8' && /^\s*(?:import\b[^(]|export\b)/m.test(text)) {
      text = engine.decode(bytes, 'utf-8');
      result.charset = 'utf-8';
    }

    // The meta pass, only where a meta can actually win. Which is only in a document: a script
    // body that contains the text `charset=gb2312` somewhere — in a string, in a comment — is not
    // declaring its own encoding, and re-decoding the whole file by what was read out of it would
    // be a second wrong guess on top of the first.
    if (kind === 'page' && declared.priority <= PRIORITY.meta) {
      const fromMeta = charsetFromMeta(text);
      if (fromMeta && fromMeta !== declared.charset) {
        text = engine.decode(bytes, fromMeta);
        result.charset = fromMeta;
      }
    }

    // The other meta the door has to settle before the browser parses anything: a policy the site wrote
    // about the origin it was authored for, on a document that now lives on a realm origin and carries
    // scripts the site never counted. `dropMetaPolicy` has the measured case; what it replaces is already
    // this door's decision for the header half of the same policy.
    if (kind === 'page') text = stopChallenge(dropMetaPolicy(text));

    if (redirects) {
      // The address became a proxy URL above, wherever the type led; what is left here is
      // the body. A 3xx may still carry the entity a browser shows when it ignores the
      // redirect, and the response has been read by now either way — so hand it back, not
      // nothing.
      result.body = Buffer.from(text, 'utf8');
      result.headers['content-length'] = String(result.body.length);
      return result;
    }

    // One turn of the event loop before a rewrite pass — see `turn()`.
    await turn();
    const rewritten = kind === 'hls'
      // A playlist is line-based, and Lite already owns that scanner.
      ? rewritePlaylist(text, value => engine.url(new URL(value, destination).href, {where: {kind: 'hls'}}))
      : await cache?.rewrite({kind, text, baseUrl: destination, url: engine.url}) ?? engine.rewrite({kind, text, baseUrl: destination, frameStarter});
    result.body = Buffer.from(rewritten, 'utf8');
    result.headers['content-type'] = asUtf8(contentType);
    result.headers['content-length'] = String(result.body.length);
    result.rewritten = rewritten !== text;
    // A document's scripts and a worker's banner start from the same list and may diverge: the
    // door hands a *document* more than the next when it has page code of its own to run
    // (`gateway.cjs`'s `nativeDocumentInject`), while a worker gets the runtime and nothing that
    // wants a `window`.
    const scripts = inject ? inject.filter(Boolean) : bundle;
    if (kind === 'page' && scripts.length) {
      result.body = Buffer.from(injectScripts(result.body.toString('utf8'), scripts, servedStarter), 'utf8');
      result.headers['content-length'] = String(result.body.length);
    } else if (requested === 'worker' && bundle.length) {
      // A classic worker gets the runtime the only way a script body can: a relative
      // `importScripts` of the bundle, which the worker resolves against its own proxy
      // URL and lands on the door's static bundle route. A blob worker never reaches this
      // pipeline at all (the browser reads the blob from the page's memory), so its banner
      // is the construction shim's job (`engine/client/worker-shim.js`).
      result.body = Buffer.from(workerBanner(bundle) + rewritten, 'utf8');
      result.headers['content-length'] = String(result.body.length);
    } else if (requested === 'worklet' && result.rewritten) {
      const shebang = (rewritten.match(SHEBANG) || [''])[0];
      result.body = Buffer.from(shebang + WORKLET_PRELUDE + rewritten.slice(shebang.length), 'utf8');
      result.headers['content-length'] = String(result.body.length);
    }
    return result;
  }

  return {serve, bundle};
}

module.exports = {createNativeServe, asUtf8, REDIRECT, workerBanner, moduleWorkerEntry, SHEBANG};
