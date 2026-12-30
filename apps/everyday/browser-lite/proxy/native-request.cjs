'use strict';
// The door's half of a native request: what goes upstream, what the tab is given back, and
// what a URL this path writes has to say about itself.
//
// WHY THIS IS A MODULE AND NOT A FEW LINES IN THE GATEWAY
//
// The old engine applies these decisions inside its request pipeline, as a table of
// transforms (`hammerhead('request-pipeline/header-transforms')`) that Lite patches and
// extends in `installCors()`. Serving a request natively means that pipeline is not
// running, so the decisions have to live somewhere — and a tab must not behave
// differently depending on which engine served it, so this module makes *the same*
// decisions, with the same inputs, and quotes where each one comes from. It is a copy of
// a policy rather than a copy of a mechanism, which is the point: when the old engine
// goes, the mechanism goes with it and the policy stays.
//
// WHAT IS DELIBERATELY NOT HERE
//
// `server-headers.cjs` (referrer-policy, permissions-policy, the reporting headers) is
// applied by the gateway to every answer it gives, engine included, so it is not repeated
// here. And the cookie *jar* is not here either: the door hands `upstreamHeaders` the header
// the jar produced for the site's address (after folding the tab's page-set mirror copies in,
// `native-cookie.cjs`), hands `responseHeaders` the filtered mirror to send in place of the
// site's raw `Set-Cookie` lines, and puts those lines back into that jar itself — a jar is
// state, and this module is a policy: it decides what a request and a response look like and
// holds nothing between the two.
//
// ONE DECISION THAT IS NOT ABOUT HEADERS
//
// `redirectContext` is here because it is the same kind of thing: a rule the old engine
// applies inside its pipeline, on the response side, to a *URL* rather than a header. It is
// also the one place where "what type does a rewritten URL carry" has two answers — see the
// comment on it, and `docs/design-decisions.md` for how both were measured.

const {HOP_BY_HOP, header} = require('./native-upstream.cjs');
const {framePolicies} = require('./frame-policy.cjs');
const {realmCacheControl} = require('./cache-policy.cjs');
const {playlistRange} = require('./hls-patch.cjs');
const {parseResourceType} = require('./engine/url-codec.cjs');

// A response header the door decides for itself, whatever the site sent.
//   x-frame-options — a realm tab is framed by Lite, not by the site, and the old
//     engine drops it for the same reason (gateway.cjs's `installCors`).
//   set-cookie — the realm's cookie space is not the site's, and a `Domain=.example.com`
//     line would be refused against a `bl-…` realm host anyway. Dropping the site's raw
//     lines is honest because the value is kept (the jar is fed from this path) and is said
//     again in a form the realm can carry: `gateway.serveNative` hands `responseHeaders` the
//     *mirror* — the `__Host-s|…` copies `native-cookie.cjs` formats from what the jar stored
//     and `sync-cookie-policy.cjs` filters — and it travels as `set-cookie` in its place.
//     This module formats no copy itself; it stays a policy handed values, with no jar in
//     sight. On the old engine the same job is hammerhead's cookie sandbox reading the
//     `__Host-s|…` copies its pipeline generates, and `engine/client/cookie.js` is the
//     native page's reader of them.
const DROPPED = new Set(['x-frame-options', 'set-cookie']);

// The sandbox the embed policy is enforced with, even when a site finds a URL the
// rewrite did not reach (gateway.cjs's forced `content-security-policy`).
const SANDBOX = 'sandbox allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-pointer-lock';

/**
 * The headers to send upstream: the browser's own, minus the hop-by-hop ones, plus what
 * the door decides.
 *
 * `Origin` and `Referer` travel **as written**. That is the decision worth stating: a
 * realm host is not a disguise to be undone before the site sees it, it is the origin the
 * site should see for this tab — one site, one realm — so rewriting them to the
 * destination's origin would make every same-site request look cross-site.
 *
 * `cookie` is the header the door's jar produced for the destination's address, and a tab's own
 * `Cookie` is deliberately never forwarded as written. The browser's cookie for a realm is not
 * the site's: raw `Set-Cookie` lines never reach the tab, which instead holds the *sync* cookies
 * (`__Host-s|<session>|<name>|<site>|…`, `sync-cookie-policy.cjs`) that let a first-party page
 * read `document.cookie` synchronously. Forwarding the tab's header as-is would therefore
 * introduce the site to a list of names Lite invented and hide the cookies it actually set — so
 * the page-set copies are folded into the jar first (`native-cookie.cjs`'s `clientSyncCopies`,
 * applied by `gateway.serveNative`), and the jar's answer, in the site's own names, is what
 * travels. Passing that answer in as an argument, rather than reading a jar here, is what keeps
 * this module a policy that holds no state between requests.
 */
function upstreamHeaders({headers = {}, cookie = null, destination = ''} = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const lower = name.toLowerCase();
    // `range` is left out of the copy rather than overwritten by it: the rule below can
    // decide the site should get *no* range, and a copy that had already written one would
    // answer by adding a header instead of removing it.
    if (HOP_BY_HOP.has(lower) || lower === 'cookie' || lower === 'host' || lower === 'range') continue;
    out[lower] = value;
  }
  if (cookie) out.cookie = cookie;
  // A playlist asked for with a byte range is a playlist read as text, and Lite already
  // owns the rule for what the site should be sent (hls-patch.cjs, and the old engine's
  // `requestTransforms.range`).
  const range = playlistRange(header(headers, 'range'), {dest: {url: destination}});
  if (range !== undefined && range !== null) out.range = range;
  return out;
}

// What the page asked for, in the words `engine/request-path.cjs` classifies with. The
// URL's type segment is the authority (it is what the page's own rewriting wrote); a
// classic worker is the one kind the URL does not mark, so the browser's own
// `Sec-Fetch-Dest` says it — which is how the door already spots a worker
// (gateway.cjs's `gate()` sets `vtWorkerCsp` from that header and nothing else).
function requestedKind(type = '', {dest = ''} = {}) {
  const flags = String(type || '');
  if (flags.includes('m')) return 'worker-module';   // checked first: a module worker's URL says `sm`
  if (flags.includes('s')) return 'script';
  return dest === 'worker' ? 'worker' : null;
}

/**
 * What a redirect inherits from the request that produced it.
 *
 * A URL inside a body carries only what its own construct said — `<script src>` is a
 * script, an `<img>` says nothing — because the old engine's replacer passes the
 * construct's flags and nothing else (`patchAsyncResourceProcessor.js`:
 * `ctx.toProxyUrl(resolvedUrl, isCrossDomain, resourceType, charsetStr)`). A `Location`
 * is different: it is the browser being told to ask again for the *same kind of thing*,
 * so the old engine rebuilds the request's own flags for it (`transforms.js`'s
 * `resolveAndGetProxyUrl`, whose type argument is `contentInfo.contentTypeUrlToken` —
 * `isIframe`/`isAjax`/`isForm`/`isScript`/`isWorkerModule` of the request). Dropping them
 * would land a redirect out of an iframe as a top-level document, in another context's
 * cookies, and would strip the credential mode off an ajax redirect the door still has to
 * honour.
 */
function redirectContext(parsed = {}) {
  const type = parsed.resourceType || '';
  const kind = parseResourceType(type);
  const out = {};
  if (type) out.resourceType = type;
  // The old engine's own line: `ctx.dest.isWorkerModule ? 'utf-8' : void 0` — a module
  // worker's source is UTF-8 whatever the site's header says.
  if (kind.isWorkerModule) out.charset = 'utf-8';
  if (kind.isAjax) {
    if (parsed.credentials !== undefined && parsed.credentials !== null) out.credentials = parsed.credentials;
    if (parsed.reqOrigin) out.reqOrigin = parsed.reqOrigin;
  }
  return out;
}

/**
 * Everything the pipeline is told about a request, read off the door's own parse of the
 * proxy URL. One call because these are one decision — what the door knows about what the
 * page asked for — and because a pipeline that was handed the type and derived
 * `ajax`/`iframe` from it somewhere else is two places that can disagree about one URL.
 */
function requestDescriptor(parsed = {}, {dest = ''} = {}) {
  const type = parsed.resourceType || '';
  const kind = parseResourceType(type);
  return {
    type,
    requested: requestedKind(type, {dest}),
    ajax: !!kind.isAjax,
    iframe: !!kind.isIframe,
    eventSource: !!kind.isEventSource,
    redirectContext: redirectContext(parsed),
  };
}

/**
 * The headers to write to the tab, from what the site sent.
 *
 * `realmOrigin` is the origin the site was told this tab has — the realm's own address,
 * which is what an `Access-Control-Allow-Origin` will name if the site is answering the
 * request we actually made.
 *
 * `syncCookies` is the filtered mirror (`__Host-s|…` copies, `native-cookie.cjs`'s
 * `serverSyncCookies` through `realmSyncCookies`) the tab gets *instead of* the site's raw
 * `Set-Cookie` lines: an array, and an empty one says the header does not travel at all —
 * "nothing to send" must never fall back to the site's own lines, which the realm's document
 * could neither read nor delete.
 */
function responseHeaders(result, {registry, parentOrigin, trustedAncestors = [], realmOrigin = null,
  role = 'auth', anonymous = false, document = false, workerCsp = null, syncCookies = null} = {}) {
  const out = {};
  for (const [name, value] of Object.entries(result.headers || {})) {
    const lower = String(name).toLowerCase();
    if (value === undefined || value === null) continue;
    if (HOP_BY_HOP.has(lower) || DROPPED.has(lower)) continue;
    out[lower] = value;
  }
  // The mirror stands in for the dropped `set-cookie` (`DROPPED` above). Nothing to mirror
  // means no header, never the site's raw lines.
  if (syncCookies && syncCookies.length) out['set-cookie'] = syncCookies;

  // gateway.cjs: `value === ctx.dest.reqOrigin ? ctx.getProxyOrigin() : undefined`. In
  // realm mode both sides of that are the realm's origin, so the rule reads: keep `*`,
  // keep a value that names this realm, drop anything else. Dropping is the safe
  // direction — the browser then refuses a fetch the other engine would have refused too.
  if ('access-control-allow-origin' in out) {
    const value = out['access-control-allow-origin'];
    const allowed = value === '*' || (realmOrigin !== null && value === realmOrigin);
    if (!allowed) delete out['access-control-allow-origin'];
  }

  // Forced: set whether or not the site sent one. The realm's policy is what keeps a
  // framed page from framing its own ancestors, and an unrewritten URL can still escape it.
  const policy = workerCsp || framePolicies(result.headers || {}, result.destination, registry, parentOrigin, trustedAncestors)
    .map(directive => directive + '; ' + SANDBOX).join(', ');
  if (policy) out['content-security-policy'] = policy; else delete out['content-security-policy'];

  out['cache-control'] = role === 'relay' || anonymous ? 'no-store'
    : !(registry && registry.isRealm) ? 'private, no-cache'
      : realmCacheControl(out['cache-control'], {document});

  return out;
}

module.exports = {upstreamHeaders, responseHeaders, requestedKind, redirectContext, requestDescriptor, DROPPED, SANDBOX};
