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
// The two Fetch-metadata rules the engine being replaced also calls (`gateway.cjs`'s
// `forcedRequestTransforms['sec-fetch-site']` and `requestTransforms['sec-fetch-dest']`). One
// rule per question, read by whichever engine a host runs on.
const {navigationFetchSite, mainFrameFetchDest} = require('./redirect-policy.cjs');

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
//   content-security-policy-report-only — the site's *reporting* policy, which blocks nothing
//     and asks to be told about violations of a policy the door has just replaced. Under Lite
//     the violations it would report are Lite's (a realm host, a rewritten URL), and the report
//     is a POST to the site's own analytics endpoint, written as a site URL — so it leaves the
//     door. Measured on YouTube: three `csp.withgoogle.com` POSTs per load where the engine
//     being replaced sends none. Dropping it is the same decision the line below makes for
//     enforcement, one header later: the realm's policy is the door's to decide.
const DROPPED = new Set(['x-frame-options', 'set-cookie', 'content-security-policy-report-only']);

// What a Chrome document request offers to decode, in Chrome's order. Read at the rule that
// writes it, which explains why only a document is asked in these terms.
const DOCUMENT_ENCODINGS = 'gzip, deflate, br, zstd';

// The sandbox the embed policy is enforced with, even when a site finds a URL the
// rewrite did not reach (gateway.cjs's forced `content-security-policy`).
const embeddable = headers => !headers['x-frame-options'] && !/frame-ancestors/i.test(String(headers['content-security-policy'] || ''));
const SANDBOX = 'sandbox allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-pointer-lock';

/**
 * The headers to send upstream: the browser's own, minus the hop-by-hop ones, plus what
 * the door decides.
 *
 * `Origin` and `Referer` travel in the **site's** currency, not the tab's.
 *
 * `Referer` is the one header a site reads as *which page asked*, and the tab's answer is a Lite
 * realm address — a `bl-…` host with the real page tucked into the path. Hot-link rules
 * (`nginx`'s `valid_referers`) and CSRF-style checks match referers against their own domain by
 * **host**, so a realm referer is not a page of theirs at all: measured on codemirror.net
 * 2026-12-30, `/try/mods/` answers **403** to a realm referer and 200 with no referer. So the
 * door converts it (`origin-policy.cjs`'s `refererSite`) the way the browser's own
 * `strict-origin-when-cross-origin` policy would, in site addresses: the page address for a
 * same-site request, the page's site origin across sites, and no header at all when the referrer
 * is not one of Lite's (the toolbar, a stranger) — there is no page to name. `referer` is passed
 * in rather than computed here because the door also needs the *unconverted* referer for
 * admission, and because a policy module that reads no request object stays testable as a
 * function of its arguments.
 *
 * `Origin` is different: a site reads it as "who is asking", and answers in the origins it
 * wrote itself. The door already sends the site's own `Host`, so a header naming a `bl-…`
 * realm host reads as a cross-site request from an origin that site has never heard of: a
 * CSRF-style `Origin`-vs-`Host` comparison fails, and a CORS allow-list — written in real
 * origins, not in Lite's host names — answers nothing at all. So the requester's **site**
 * origin goes out, named by the door (`origin-policy.cjs`'s `requestOrigin`, the same reader
 * the old engine's `dest.reqOrigin` uses), and the answer is converted back on the way past
 * — see `responseHeaders`. That is what the engine being replaced does
 * (`gateway.cjs`'s `installCors`: `forcedRequestTransforms.origin = ctx.dest.reqOrigin`,
 * `'null'` for a tainted navigation), and the fixture asserts it at the site: a form submit
 * arrives with `Origin: http://b.source-two.test`, not with a realm host.
 *
 * `iframe` is the door's answer to "is this request a frame inside the page, or the page itself"
 * — and it comes from the request URL's own type token (`requestDescriptor`), never from
 * `Sec-Fetch-Dest`, because that header says `iframe` for every document this door serves: Lite
 * runs the whole site inside a frame of its own page. The header is what the site is told; the
 * token is what decides it. Same reason `requestDescriptor` gives for ignoring the header.
 *
 * What is *not* rewritten is a request the tab gave no `Origin` for: an unpatched browser
 * sends none with a same-origin `GET`, and inventing one would tell the site about a
 * conversation the tab never had.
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
function upstreamHeaders({headers = {}, cookie = null, referer = null, destination = '', reqOrigin = null,
  navigation = null, method = 'GET', iframe = false, element = null} = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const lower = name.toLowerCase();
    // `range` is left out of the copy rather than overwritten by it: the rule below can
    // decide the site should get *no* range, and a copy that had already written one would
    // answer by adding a header instead of removing it. `origin` and `referer` are left out for
    // the same reason in reverse — the rules below always replace them when they apply, and a
    // copy that had written the realm's own address would leave the site answering a question
    // nobody asked (see `referer` above).
    if (HOP_BY_HOP.has(lower) || lower === 'cookie' || lower === 'host' || lower === 'range'
      || lower === 'origin' || lower === 'referer') continue;
    out[lower] = value;
  }
  // The referring page, in the site's currency, whenever the tab named one. `null` — the door
  // could not place the referer — travels as no header, which is what a page with
  // `Referrer-Policy: no-referrer` sends and the answer no hot-link rule misreads.
  if (referer) out.referer = referer;
  // The requester's own origin, in the site's currency, whenever the tab said one (or is a
  // navigation POST, which the old engine also gives an origin to). A tainted navigation —
  // one that crossed a site on the way here — is `null`, because the tab really has stopped
  // being that origin, and a site that checks would be right to refuse it.
  if (reqOrigin && (header(headers, 'origin') || (navigation && method === 'POST')))
    out.origin = navigation && navigation.originTaint && navigation.originTaint !== 'same-origin'
      ? 'null' : reqOrigin;
  // The requester's relationship to the destination, in the site's currency — the same rule
  // `origin` and `referer` follow one header further. The tab's `Sec-Fetch-Site` names the
  // *realm* it stands on, so every cross-realm call says `cross-site`: a claim that cannot
  // exist at a real address, because a page writing `Origin: https://www.google.com` never
  // fetches a google.com API as a cross-site request. Google's `clients6.google.com/$rpc`
  // endpoints read exactly that pair as a CSRF probe and answer the impossible one with no
  // CORS grant at all, so the tab sees a refused fetch and the launcher's widgets retry
  // forever (measured on the deployed door, 2026-12-30). The engine being replaced never
  // tripped the check: its tabs were same-origin with the proxy, and it forwarded the
  // `same-origin` the tab wrote. The value a real browser at the requester's origin would
  // write is computable from the two addresses the door already holds, so the door writes it.
  // A navigation the door recorded as sourceless (a typed address, a bookmark) has no page to
  // be related to, which is exactly what `none` means. And a top-level navigation the door holds
  // no requester for *at all* — no recorded source, no referer to place — is the same event seen
  // from the other side, and gets the same answer. What Lite sent in that case was the tab's own
  // `same-site`, because the realm host the tab stands on shares a site with Lite's page: a
  // relation to a domain the destination has never heard of, which is the shape of embedded
  // content. Measured against a header echo the same day: `same-site` through the door where the
  // same browser, going direct, sends nothing at all.
  if (out['sec-fetch-site']) {
    if (navigation && navigation.sourceOrigin === null) {
      out['sec-fetch-site'] = 'none';
      // Back and Reload repeat the first visit's answer.
      if (navigation.revisit && referer) try { out['sec-fetch-site'] = navigationFetchSite(null, new URL(referer).origin, new URL(destination).origin); } catch {}
    }
    else if (reqOrigin && reqOrigin !== 'null') {
      try {
        out['sec-fetch-site'] = navigationFetchSite(navigation, reqOrigin, new URL(destination).origin);
      } catch {}
    }
    else if (!iframe && header(headers, 'sec-fetch-mode') === 'navigate') out['sec-fetch-site'] = 'none';
  }
  // `Sec-Fetch-Dest` is the other half of the same lie, and the gate reads it too — so the value
  // the TAB wrote stays on the tab's side of the door and only the SITE's copy is translated. A
  // top-level page is a `document` to the site even though Lite renders it in a frame of its
  // own; a frame the page embedded keeps `iframe`, decided by the URL's own type token (see
  // `iframe` above) — the same read the door uses to decide what page code to serve. Left alone,
  // every Lite navigation arrives as embedded content: the header echo above answered
  // `sec-fetch-dest: iframe` where the browser, direct, says `document`. The gate admitted this
  // request before either rule ran, so translating what it forwarded cannot loosen the admission
  // it was judged on.
  if (out['sec-fetch-dest']) {
    out['sec-fetch-dest'] = element || mainFrameFetchDest(out['sec-fetch-dest'], header(headers, 'sec-fetch-mode'), iframe);
  }
  // What the site is offered to encode the page with. Chrome's document request offers
  // `gzip, deflate, br, zstd`, and Lite's tab cannot say that to its own door: the tab reaches
  // Lite through Cloudflare's edge, and the edge replaces `Accept-Encoding` with the list *it*
  // sends to origins — `gzip, br` with Brotli on — before the request ever arrives here. Measured
  // against a header echo 2026-12-30: the same browser, direct, offers all four; through Lite the
  // site is offered `gzip, br`. So every Lite page asks a site in an encoding list no browser
  // uses, on a connection whose every other field says Chrome.
  //
  // Only a document navigation is widened, because the door has to be able to undo whatever the
  // site answers with: a document is always decoded and rewritten here, while a body streamed
  // through untouched (a video, a range read of a file) would otherwise reach its own tab in an
  // encoding that tab never offered. The test is the browser's own shape — a navigation whose
  // `Accept` names html — rather than a guess from the URL, and what is left outside it is what
  // Chrome itself would send for those requests: the tab's list. `native-upstream.cjs`'s
  // `acceptEncoding` still trims zstd on the way out on a Node that cannot undo it, so widening
  // the offer can never ask a site for bytes this process cannot read.
  if (!iframe && header(headers, 'sec-fetch-mode') === 'navigate'
    && /text\/html/i.test(String(header(headers, 'accept') || ''))) {
    // Safari offers no zstd; a Safari that does is refused as an impostor (linktr.ee: 403).
    const safari = /AppleWebKit/.test(out['user-agent'] || '') && !/Chrom(e|ium)\//.test(out['user-agent']);
    out['accept-encoding'] = safari ? DOCUMENT_ENCODINGS.replace(', zstd', '') : DOCUMENT_ENCODINGS;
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
//
// A module worker's *imports* say `Sec-Fetch-Dest: worker` as well, and one handed the classic
// banner dies on `importScripts`. The mode tells them apart: a worker's own script is a
// same-origin fetch, a module import is a CORS one.
function requestedKind(type = '', {dest = '', mode = ''} = {}) {
  const flags = String(type || '');
  if (/worklet$/.test(dest)) return 'worklet';   // no window and no bundle, whatever the URL says
  if (flags.includes('m')) return 'worker-module';   // checked first: a module worker's URL says `sm`
  if (flags.includes('s')) return 'script';
  if (dest !== 'worker') return null;
  return mode === 'cors' ? 'script' : 'worker';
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
function requestDescriptor(parsed = {}, {dest = '', mode = ''} = {}) {
  const type = parsed.resourceType || '';
  const kind = parseResourceType(type);
  return {
    type,
    requested: requestedKind(type, {dest, mode}),
    // A worker's script and everything it imports statically is UTF-8, whatever the site says.
    utf8: dest === 'worker',
    ajax: !!kind.isAjax,
    // The URL's own word, and nothing else — including nothing from `Sec-Fetch-Dest`. That
    // header says `iframe` for **every** document this door serves, because Lite runs the whole
    // site inside its own iframe, so a tab's own page would arrive marked as nested and stop
    // talking to the app (`gateway.cjs`'s `nativeDocumentInject`, where nesting is decided).
    // Who writes the word: the server's HTML pass for a tag in served markup
    // (`engine/resource-type.cjs`), and `engine/client/dom-urls.js` for one a script writes —
    // without the second, a same-origin frame the page created itself is indistinguishable
    // from the tab at this door, and lands believing it owns the tab.
    iframe: !!kind.isIframe,
    eventSource: !!kind.isEventSource,
    redirectContext: redirectContext(parsed),
  };
}

/**
 * The headers to write to the tab, from what the site sent.
 *
 * `reqOrigin` is the requester's **site** origin — the name `upstreamHeaders` put in the
 * `Origin` the site was given — and `reqRealmOrigin` the **realm** origin the tab actually
 * wrote. Both are needed on the way back, because a permission is written in one and checked
 * in the other; see the `access-control-allow-origin` rule below.
 *
 * `syncCookies` is the filtered mirror (`__Host-s|…` copies, `native-cookie.cjs`'s
 * `serverSyncCookies` through `realmSyncCookies`) the tab gets *instead of* the site's raw
 * `Set-Cookie` lines: an array, and an empty one says the header does not travel at all —
 * "nothing to send" must never fall back to the site's own lines, which the realm's document
 * could neither read nor delete.
 */
function responseHeaders(result, {registry, parentOrigin, trustedAncestors = [], reqOrigin = null,
  reqRealmOrigin = null, role = 'auth', anonymous = false, sandboxed = false, document = false, workerCsp = null,
  syncCookies = null} = {}) {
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

  // The permission, converted into the currency the browser checks it in. The site was told
  // the requester's *site* origin, so a site that allows this tab answers with that name —
  // while the tab is standing on a *realm* origin, which is what its own CORS check compares
  // against. The old engine's transform is exactly this conversion
  // (`gateway.cjs`: `value === ctx.dest.reqOrigin ? ctx.getProxyOrigin() : undefined`, and in
  // realm mode `getProxyOrigin()` is the requester's realm physical), so the rule reads here:
  //
  //   * `*` stays — it means anybody, in either currency;
  //   * a value naming the requester's site origin becomes the realm origin the tab wrote,
  //     which is the whole point of the conversion (this is the fixture's `/cors-allow`, and
  //     every real site whose allow-list was written by hand);
  //   * a value that already names the tab's realm origin stays: a site that echoes what it
  //     was told, or one that has learned Lite's hosts, is right the first time;
  //   * anything else names somebody else and is dropped, which is the safe direction — the
  //     browser then refuses a fetch the other engine would have refused too.
  //
  // Where the tab wrote no `Origin` (a same-origin `GET` does not) there is nothing to convert
  // *to*, and the browser is not checking anyway, so the site's own answer is left as sent
  // rather than dropped: a page reading `response.headers` sees what the site said.
  if ('access-control-allow-origin' in out) {
    const value = out['access-control-allow-origin'];
    if (value === '*') { /* the tab is included, in either currency */ }
    else if (reqOrigin && value === reqOrigin) { if (reqRealmOrigin) out['access-control-allow-origin'] = reqRealmOrigin; }
    else if (!(reqRealmOrigin && value === reqRealmOrigin)) delete out['access-control-allow-origin'];
  }

  // Forced: set whether or not the site sent one. The realm's policy is what keeps a
  // framed page from framing its own ancestors, and an unrewritten URL can still escape it.
  // A page for a frame inside a sandboxed document (`realm-gate.cjs`) gets an origin of its own. Its
  // embedder has none a policy could name, so a site's rule about who may embed it is "nobody", as it
  // is in a browser, and no rule is none.
  const policy = sandboxed ? (embeddable(result.headers || {}) ? '' : "frame-ancestors 'none'; ") + SANDBOX.replace(' allow-same-origin', '')
    : workerCsp || framePolicies(result.headers || {}, result.destination, registry, parentOrigin, trustedAncestors)
    .map(directive => directive + '; ' + SANDBOX).join(', ');
  if (policy) out['content-security-policy'] = policy; else delete out['content-security-policy'];

  out['cache-control'] = role === 'relay' || anonymous ? 'no-store'
    : !(registry && registry.isRealm) ? 'private, no-cache'
      : realmCacheControl(out['cache-control'], {document});

  return out;
}

module.exports = {upstreamHeaders, responseHeaders, requestedKind, redirectContext, requestDescriptor, DROPPED, SANDBOX};
