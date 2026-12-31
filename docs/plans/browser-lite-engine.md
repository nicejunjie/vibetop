# Browser Lite: a self-developed rewrite engine

Status, 2026-12-31: **the native engine is usable end to end; hammerhead is still the default.**
`check-gateway.py`, `check-popups.py`, `check-history.py` and `check-ui.py` pass on native in WebKit
and Chromium — cookie isolation, CORS, cross-site messages, workers, uploads, downloads, 307 chains
and popup sign-in — and hammerhead passes the first two on the same tree. Twenty real sites load in
both browsers with no request going past the door. Against a plain browser on 112 small probes
native differs in 19-22 places and hammerhead in 25-26. A person chooses with the `engine` key in the
profile's `prefs.json`, a host with `VT_BROWSER_ENGINE`.

What native still does not do, on purpose or not yet:

- **A `sandbox` frame without `allow-same-origin` does not run in Chromium** (codemirror.net/try). Its
  origin is opaque, so the browser leaves Lite's cookie off and the door answers 401; WebKit sends it.
  Hammerhead makes these work by adding `allow-same-origin`, which takes the site's own isolation
  away, so it was not copied. The clean answer is to serve such a frame on a realm of its own.
- **`Function.prototype.toString`** shows Lite's functions, and `document.cookie`-style getters likewise:
  native does not disguise itself.
- **`SharedWorker`** is refused at the gate, as on hammerhead.
- `check-workers.py` is about hammerhead's worker upload protocol and does not apply. `check-handoff.py`,
  `check-history-retry.py` (WebKit) and `check-history-boundaries.py` fail on *both* engines.

Everything below is the log of how it got here; where it disagrees with this list, this list is right.

Started 2026-12-29. Milestone 0 has landed
and shipped; five engine modules are in — `url-codec.cjs`, pinned to the old
engine's wire format, plus `rewrite-css.cjs`, `rewrite-html.cjs` and
`request-path.cjs`, each pinned to the old engine's *answers* by a differential
test, and `adapter.cjs` holding them behind the four-part interface — Lite's own
routes are answered at the gateway's door, the adapter's third job has a real `fetch`
through the guarded egress (`proxy/native-upstream.cjs`), and the fourth has its first
two pieces: `engine/client/realm.js` (the virtual `location`) and `engine/inject.cjs`
(where a bundle is put into a document, measured off the old engine rather than
invented). The three are composed by `proxy/native-serve.cjs`, the native request
pipeline: headers first, then the bytes, rewritten and re-encoded as UTF-8. Of the four
jobs, only the client bundle still throws by name — as a whole; it is no longer empty.
`proxy/engine-choice.cjs` is the switch the plan asked for, read once at the door.
Nothing user-visible changes until the native engine can serve a page, so
`VERSION`/`sw.js` stay untouched until then.

## Why

Both jobs of Browser Lite — rewriting a resource on the way in, and virtualising
the origin inside the page — belong to a third-party engine: testcafe-hammerhead
(built for the TestCafe *test runner*) behind binary-person's Rammerhead fork,
pinned to one commit and carried by 29 anchored build-time patches
(`proxy/*-patch.cjs`, `proxy/build-engine.cjs`). That costs three ways:

- **Correctness tax.** The vendored parser is frozen at acorn 8.7.0, so new
  syntax is a potential 500 (pdf.js's ES2024 `v`-flag worker did exactly that).
  In-page heuristics encode TestCafe assumptions that are wrong for browsing: an
  untyped `Blob` was stored as a script, which corrupted downloads and broke
  p5.js (`docs/design-decisions.md`).
- **Payload tax.** The in-page bundle is ~590 KB / 44k lines, most of it a
  global-variable sandbox whose core job — many sites under one origin — the
  per-origin **realm** architecture already made unnecessary. Our own page code
  is ~1220 lines by comparison.
- **Coupling tax.** The engine also owns the gateway's HTTP/WS server and request
  pipeline (`RammerheadProxy`, `Session`, `Context`), which `gateway.cjs`
  monkeypatches in several places, and `client-bridge.js` reaches into
  `window['%hammerhead%']`.

Decisions taken with the user: self-developed end to end (no external engine
dependency); a **global, test-only** switch is enough (no per-realm canary yet);
no separate perf-measurement phase — get it running, judge by feel, keep two
cheap counters.

## Design

### Milestone 0 — invert server ownership (no behaviour change)

**Landed** (2026-12-29, `6e14a06` + `5075156`): the gateway creates the HTTP/WS
server (same 80 KiB header limit hammerhead built its own with), runs the
admission gate at its own door rather than inside the engine's request pipeline,
and decides response headers there — `proxy/server-headers.cjs`, with the
engine's map emptied so the decision lives in exactly one place. An upgrade no
longer needs the WeakSet that stopped it being gated twice, because the gate is
no longer in the path an approved upgrade re-enters.

**Moved to the adapter step** rather than done here, because each wants the
consumer that will settle its shape: `/__vt/*` is still *declared* in
`gateway.cjs` but *dispatched* by the engine's router, and the engine is still
`require`d at module scope (`engine.cjs`, and the class imports at the top of
`gateway.cjs`) so nothing can run with rammerhead absent yet. Both belong with
`hammerhead-adapter.cjs` / `engine/adapter.cjs`, where a second engine forces
the question. Tunnel pooling, response coalescing and zstd decoding stay
engine-side on purpose: upstream I/O is the engine's third responsibility, not
the door's.

The hammerhead path stayed behaviourally identical — 395 proxy tests, the realm
fixture on WebKit and Chromium, and both UI lanes — and deployed to prod with
the public-site acceptance pass green (wikipedia, github, codemirror on WebKit;
`check-public.py chromium` cannot start on this host, because this Chromium
build sits in a home directory and so lacks AppArmor permission for its
sandbox).

Two things this step cost that are worth not re-learning:

- **Staging had no directories.** `install-proxy.py` copied `proxy/` with
  `iterdir()` + `is_file()`, so the new `proxy/engine/` directory never reached
  the release build and the first deploy failed and rolled back. Nothing but a
  real deploy runs that staging, so the guard is now a test that derives its
  requirements from `build-release.py`'s own refusal messages.
- **The WebKit realm lane was already red on `main`.** An uncaught
  `Blocked a frame with origin …` thrown inside hammerhead's own message
  listener (`getTopSameDomainWindow` walks `window.parent` unguarded) failed 7 of
  9 clean runs *before* this change. It is documented in `docs/design-decisions.md`
  and tolerated in the fixture only while every JavaScript frame is inside
  `hammerhead.js`.

The goal, stated once: the gateway must not need the engine in order to accept a
connection, decide admission and shape the response headers — that is what lets
a second engine exist at all.

**Landed since (`proxy/gateway-routes.cjs`).** Lite's own `/__vt/*` routes are now
registered on a table the gateway answers from, on the other side of the gate and
before an engine is asked (a WebSocket upgrade is a website's, so it never enters
that table). The static-response semantics are hammerhead's, reproduced on purpose
— `<METHOD> <pathname>` with the query stripped, an md5 ETag, a bare `304` on
`If-None-Match`, `max-age=31536000` — because the shared bridge is 40 KB and cached
for a year behind its own `?v=<etag>`; a changed header here is a page refetching
that on every navigation, which is why the tests pin the values and not merely the
status. What still needs the engine is the *require* of it: eight engine modules
are loaded in `gateway.cjs` at module scope — before any request exists, so a
native-only host cannot start without the old engine installed — with five more
loaded lazily inside methods.

**Landed since (`proxy/native-upstream.cjs`).** Part 3's `fetch`, which is what
`engine/adapter.cjs` had been throwing by name for. It sits in `proxy/` rather than
`engine/` on purpose: dialling the guarded egress means Lite's own tunnel pool —
Chrome's ClientHello, at most 8 keep-alive tunnels per host, the named errors for a
refused `CONNECT` — and `engine/independence.test.js` is what stops the engine reaching
`node_modules` for it. So the gateway builds the way out and hands it in, and the
native engine keeps the deciding half of part 3 that is already in
`engine/request-path.cjs`. Three things it settles, each pinned by
`proxy/native-upstream.test.cjs` against a real `EgressProxy` and a real TLS origin:

- **One name for both voices of a refusal.** The egress fails an HTTPS `CONNECT` and
  answers a plain-HTTP request itself, both with `X-VT-Blocked`/`X-VT-Failed`; here
  they arrive as the same error, whose wording is a contract because
  `page-error.cjs` classifies from the message text.
- **Redirects are answered, not followed** — the old engine rewrites `Location` and
  lets the browser navigate, so following them in the engine would answer `history`
  with a destination the proxy URL never mentioned.
- **A denied resource costs the site nothing**: the egress refuses before dialling,
  which is the milestone's zero-upstream-requests assertion, tested rather than hoped.

`stream()` exists for a body the proxy must not read (a video's `206` and
`Content-Range` intact, still `Content-Encoding` as the site sent it); buffering and
decoding gzip/deflate/br/zstd is `fetch()`'s — and `fetch({stream: true})` is what
`proxy/native-serve.cjs` uses, because a pipeline that buffers before it classifies has
already promised to hold every video it proxies.

**Landed since (`proxy/native-serve.cjs`).** The three jobs in the order they have to
happen — fetch, classify, choose the charset, decode, rewrite, re-encode as UTF-8 — with
the response-header policy left at the door where Milestone 0 put it, so a tab cannot
tell which engine served it. Three things it settles, each pinned by
`proxy/native-serve.test.cjs` against a real origin and a real `EgressProxy`: a `raw`
body is never buffered (`res` stays live for the gateway to pipe); a `<meta charset>`
that outbids the header gets one re-decode, the cheap equivalent of the old engine's
`RESTART_PROCESSING`; and a redirect's `Location` becomes a proxy URL resolved against
the destination that produced it, with the 3xx's own entity handed back rather than
dropped.

Two external reviews (`agy`, `codex`) rejected the first draft's two
load-bearing ideas, and both corrections are adopted:

1. **The seam goes below the authorization layer**, not under `gateway.cjs`: an
   adapter beneath the gateway would force the new engine to emulate
   `Proxy`/`Session`/`Context`. The gateway owns admission, realm mapping,
   navigation transactions, `/__vt/*` routes and header transforms; the engine
   receives *already authorized* requests.
2. **No parser-free JavaScript rewriting.** A literal scanner on minified code
   cannot separate regex from division, rewrites display strings and JSON, and
   misses `"//" + host`. Use runtime sinks plus a maintained parser used
   selectively, with surgical span edits — no AST reprint, no global sandbox.

### The engine interface

Four responsibilities, one adapter module per engine:

1. **URL codec** — build/parse proxy URLs carrying session, windowId
   (`context~tab~relay`), resource type and charset. **Today's wire format is
   kept**, so the harness, probes, cached URLs and the bridge work unchanged
   across both engines.
2. **Resource rewriting** — HTML (attribute table, inline `style`,
   `<script>`/`<style>` bodies, `<base>`, `srcdoc`), CSS (`url()`, `@import`),
   classic and module JS, worker sources (classic + module, blob + data).
3. **Upstream I/O** — fetch through the existing egress, decide kind from content
   type and context, choose charset, stream untouched media with correct
   `206`/`Content-Range`.
4. **Client bootstrap** — the bundle(s) prepended to every document, the worker
   engine, and the helper globals the page code expects.

`proxy/hammerhead-adapter.cjs` will wrap the current path behind the interface
unchanged; `proxy/engine/adapter.cjs` implements it natively.

### `proxy/engine/`

Inside `proxy/` rather than beside it, because a release bundle is a flat copy of
`proxy/` and the runtime resolves the engine as `./engine` — the release keeps
the checkout's layout. Standalone: no `require` of
`rammerhead`/`testcafe-hammerhead` anywhere inside, and no bare require that
resolves through `node_modules` (`engine/independence.test.js` enforces both).
No build step.

- `url-codec.cjs` — proxy URL build/parse. **In.**
- `rewrite-css.cjs` — the URLs in `url()` and `@import`, as a scanner. **In.**
  `proxy/rewrite-css-parity.test.cjs` compares it against the old engine's
  stylesheet pass over a corpus of the CSS that matters, and records every
  difference as data rather than as a comment: the old one cannot see a quoted URL
  containing a space (`[^\s]*?`), so `url("My Font.woff2")` shipped untouched,
  and it does rewrite URLs inside a comment or a `content:` string, which are text.
  Three things the old pass does besides proxying a URL are deliberately **not**
  reproduced — `:hover` → `[data-hammerhead-hovered]`, attribute selectors → their
  stored-attribute name, and dropping `sourceMappingURL` comments — because the
  first two only make sense in an engine that rewrites DOM *attributes* to proxy
  URLs and keeps the author's value elsewhere. That is a decision for
  `rewrite-html.cjs`, so it is decided there and not here.
  **Open, and it should be measured before that decision:** whether a `<link>`
  stylesheet in Lite today applies `:hover` at all. The server-side pass rewrites
  the pseudo-class into that attribute selector, and nothing in
  `hammerhead.js` appears to set the attribute (it is defined in the attribute
  dictionary and otherwise only mentioned in two comments), so a rewritten rule may
  simply never match.
- `rewrite-html.cjs` — the URL attributes of a document, the CSS inside `style`
  attributes and `<style>` bodies, and the JavaScript inside a `<script>` body
  (handed to `rewrite-js` through the same injected-callback seam, so the document's
  own inline module gets the same resolver an external script body gets). **In.**
  A scanner over the author's bytes rather
  than a parser: it does not re-serialise, so a page keeps its unquoted attributes,
  its case and its whitespace. Three decisions it settles, each pinned by
  `proxy/rewrite-html-parity.test.cjs`:
  - **Nothing is added.** The old engine gives every proxied attribute a second
    `*-hammerhead-stored-value` twin and injects its bootstrap nodes into the
    document; this pass changes values and nothing else. The stored twin exists to
    remember the author's value once the attribute holds a proxy URL — and a proxy
    URL carries its own destination, so the client can decode it instead. What that
    costs is `getAttribute('href')`, which will read back the destination rather
    than the author's relative spelling until the client virtualises it.
  - **`<img src>` goes on the wire.** The old engine proxies an image's `src` only
    when the session has request-event listeners (TestCafe's mocking API; a browser
    never uses it), so a served page keeps `src="p.png"` and the client rewrites it
    after load. That works because a proxy URL is path-prefixed with its
    destination's *directory*, so a relative URL resolves to a valid proxy URL on
    its own — but an absolute-path `/x.png` does not, so the native engine will not
    rely on it.
  - **`srcset` is proxied candidate by candidate**, split the way a browser splits
    it (a URL runs to whitespace; only a trailing comma or the comma after its
    descriptors ends a candidate) — the rule Browser Lite's own `srcset-patch.cjs`
    exists to impose, because a CDN URL with commas in its query is one image and
    splitting on commas turns it into three broken ones.
  - **The type segment says what the construct is** (`resource-type.cjs`, pinned by
    `proxy/resource-type-parity.test.cjs`): `iframe`/`frame` → `i`, `form`/`input`/`button`
    → `f`, `script` → `s`, `link[rel=import]` → `h`, `link[rel=modulepreload]` and
    `link[rel=preload][as=script]` → `s`, `object` → `o`, everything else nothing. That is
    the *measured* rule, obtained by running the old engine's server pass and recording the
    second argument its `urlReplacer` was called with — its source suggests a longer rule,
    because `getElementResourceType` asks the browser whether a named `target` exists and
    whether this document is itself framed, and the server-side parse5 adapter answers both
    with constants. So no construct ever asks for two flags, and a `target` term would be
    vocabulary the server cannot evaluate. A URL inside a style, an HLS entry or a
    `Location` keeps the document's own type (measured too: the old engine's style pass
    calls the replacer with no type at all). One divergence is recorded rather than matched:
    the old engine skips `<a target="_parent">` on the server, because it cannot know
    whether the parent is a frame, so the tab is left a site-relative URL to resolve inside
    the realm.
  Deferred, and named in the module: `<script>` bodies (rewrite-js), `srcdoc` (a
  nested document needs a nested pass) and `<template>` contents (a scanner cannot
  tell them from text without tracking insertion modes).
- `request-path.cjs` — what a response *is*: `resourceKind` (page / css / script /
  hls / manifest / text / raw) and `charsetOf` (BOM > `Content-Type` > the
  destination's `?charset=` > `<meta>` > HTTP's ISO-8859-1). **In** for the
  classification half. Two things it does differently, both pinned in
  `proxy/request-path-parity.test.cjs`: it answers **once** (the old engine keeps
  independent booleans, so a `text/css` body requested by a `<script>` tag is two
  truths and the answer depends on which processor asks first), and it uses
  **`TextDecoder` as its label table** instead of shipping one — which normalises
  `utf8`/`UTF-8` to `utf-8` and `gb2312` to `gbk` exactly as a browser does, honours a
  quoted `charset="UTF-8"` the old engine's table rejects, and refuses to let a label
  nobody can decode hijack the ladder. That engine's greedy `(.+)(?:;|$)` also
  swallows a following parameter, so `charset=UTF-8; foo=bar` decodes as ISO-8859-1
  there and as UTF-8 here.
- `rewrite-js.cjs` — a maintained, upgradable parser (`acorn` current, vendored
  here) with span edits only, for a deliberately short named list: `location`
  virtualisation (a non-configurable native accessor; a leaked `bl-*` host breaks
  SPA routers and auth checks), bare `top`/`parent` reads (these caused an
  infinite-loop OOM on weather.com), cross-realm `postMessage`/`WindowProxy` call
  sites, dynamic `import(expr)` and `import.meta.url` (Vite and webpack chunk
  loaders, WASM workers), and `eval`/`Function` sinks. Everything else is left as
  written and handled at runtime.
- `native-upstream.cjs` (in `proxy/`, not here) — the fetch half of part 3: the
  absolute-URI request or the CONNECT tunnel, and the body undecoded or undone.
  Header rewrite and the response's own policy stay at the gateway's door
  (`server-headers.cjs`, Milestone 0); redirect *replay* is not needed at all, because
  a redirect is answered rather than followed.
- `client/` — the realm shim replacing `hammerhead.js` + `rammerhead.js`: DOM URL
  properties, `location`, `fetch`/`XMLHttpRequest`, `history`/`pushState`,
  `document.cookie` (the jar is server-side; keep synchronous `document.cookie`
  semantics), worker construction against the existing `/__vt/worker` upload
  contract, `postMessage` origin rewriting. Native storage stays — no storage
  sandbox to write. **Started**: `client/realm.js` is the virtual `location` — every
  address a page reads is the site's and never the realm's, a write is resolved
  against the *document* and handed to the bridge as a proxy URL, and a hash change is
  not a navigation (a proxy that re-fetched there reloads a hash-routing SPA on every
  link click). It keeps two same-document rules apart on purpose: a navigation stays
  in the document only if the document is the same, while a `pushState`-style `record`
  always does, and only another origin refuses it. Like `extra-url-attrs.js` it is a
  factory that also exports itself to `module.exports`, because there is no build step
  and the bundle is these files concatenated. **`engine/inject.cjs`** is where that
  bundle enters a document: before the first `<script>` in `<head>` (end of head if it
  has none), which is the rule the old engine's `insertBeforeFirstScript` implements and
  which matters because a page script early in head would otherwise reach `location`
  before the realm shim has replaced it. `proxy/inject-parity.test.cjs` asserts that rule
  against the old engine over eleven documents — the rule, not the bytes, since parse5
  re-serialises and this does not. **`engine/client/dom-urls.js`** is the page-visible half
  of the URL story: the server leaves a *proxy* URL in the attribute (that is what makes the
  browser fetch it through us) and a page must read the *destination*, so the attribute and
  the property are two different things and this module is the translation — which also
  catches a relative write, because `'next.html'` written by a page resolves against the
  realm host unless something resolves it against the document first. Its table is pinned
  against the old engine's, not against our own server table:
  `proxy/dom-attribute-parity.test.cjs` reads hammerhead's `URL_ATTR_TAGS` at run time and
  caught a missing `input[formaction]` in the server's table on its first run.
  **`engine/client/fetch-shim.js`** is the same translation for `fetch` and `XMLHttpRequest`:
  a page's `fetch('/api/x')` otherwise arrives at the gateway as a bare path on the realm,
  with no session and no resource type — and the resource type is not decoration, it is how
  the server knows a `text/html` answer is data rather than a document to rewrite. It also
  carries the credential mode (the codec's own enum) in the descriptor, which upstream CORS
  reads and nothing can recover afterwards; because `withCredentials` is set *after* `open`,
  an XHR's address is corrected at `send` and re-opened only when that changed it
  (`docs/design-decisions.md`). **`engine/client/bootstrap.js`** is the installer that ties
  them together and the answer to job 4: it reads the document's destination, session and
  window out of its own `location.href` (the wire format makes a proxied page's address a
  proxy URL, so nothing has to be fetched to learn where the page is), builds the three
  shims on one proxy-URL builder, patches them onto the window, and reports what it
  installed and what it skipped. Each file publishes a namespace global
  (`root.vibetopRealm = {createRealm, …}`) and the order in `adapter.cjs`'s `CLIENT_BUNDLE`
  is a contract — the installer looks for the namespaces before it, so a wrong order is a
  page that throws on load. `engine/client-bundle.test.js` runs the files in a `vm` context
  the way a page does, which is the only test that can see the page's view of them.
- `adapter.cjs` — the four-part interface.

Tests are `engine/**/*.test.js`, which — because the engine has no dependency on
`node_modules` — lets them join the hermetic `./run-tests.sh` JS tier that globs
`*.test.js` (and so misses every proxy `.test.cjs`). `build-release.py` stages the
directory and runs them again inside the bundle — **recursively**, which it was not at
first: its discovery was one level deep, so a unit in `engine/client/` ran on every
host and in no release (`docs/design-decisions.md`).

- `adapter.cjs` — the four jobs behind one object, so the gateway can hold either
  engine without knowing which: `codec`/`url` (part 1), `rewrite` (part 2, dispatching
  on the kind `request-path.cjs` decided), `kind`/`charsetOf`/`decode` (part 3's
  classification, plus a `fetch` the gateway supplies from
  `proxy/native-upstream.cjs`), and `injectables` (part 4, the one job still throwing
  until `engine/client/` exists). **In** as a shape, and three of its four jobs as
  behaviour.
  It also owns the one policy every pass would otherwise decide for itself: what is
  not a request. An empty value, a bare `#fragment` and any scheme that is not
  http(s) or `about:` stay as written — which is where the native engine differs from
  the old one in CSS (`url(data:…)` stops being a request, and `url(#blur)` stops
  becoming a cross-document URL that silently stops applying its filter) and matches
  it in HTML, `about:blank` proxied included, because that corner of Lite has already
  had the care spent on it (`srcdoc-patch.cjs`).

### Decoupling the page code

Introduce `window.__vtEngine` — the small surface `client-bridge.js` and the page
shims actually use (`getProxyUrl`, helper globals, the startup callback) — and
have each engine provide it. That removes the `window['%hammerhead%']`
dependency and is what makes one set of page code work on both engines.

### Two things that must not be forgotten

- **Transform caches become engine-, revision- and realm-aware**, or a cached
  body from one engine serves the other.
- **Security invariants outrank features**: CSP and sandbox enforcement,
  credentialed CORS, cookie semantics (`Set-Cookie` → SameSite → partitioning →
  sync `document.cookie`), gated WebSocket upgrades with upstream `Origin`, and
  the existing escaped-request assertion.

### The switch

`VT_BROWSER_ENGINE=hammerhead|native`, default `hammerhead`, read where the proxy
config is read and threaded into the gateway constructor — the same shape as
`VT_LITE_NO_CHROMETLS=1`, which exists precisely to A/B against the same site.
One global value; both paths coexist and nothing is deleted in this step.

Landed: the value is read in `proxy/engine-choice.cjs`, which answers the door's codec
names and its cookie library from either engine, **and `gateway.cjs` now forks on it**:
`receive()` sends an admitted GET/HEAD to `serveNative()` — the native pipeline, with the
old engine's header decisions made in `proxy/native-request.cjs` — instead of
`proxy._onRequest`. A request can therefore be served by either engine in one process, and
`gateway-native.test.cjs` proves it against a real egress and a real site — with the door's
proxy URLs themselves built and parsed by `engine/url-codec.cjs`, because `gateway.cjs` takes
its URL vocabulary from the seam (`const urls = codec()`) and refuses a gateway whose engine
differs from the process's. The door's
proxy-URL policy then left the monkeypatch it had lived in since the beginning and became
`proxy/realm-url.cjs`, which is handed its codec from the seam — the precondition for the
door's own URL vocabulary to come from the choice rather than from the engine being replaced
(the bullet below, and the design-decisions entry). What is *not*
landed is the point of the switch: `gateway.cjs` still requires the old engine at module
scope, so a native-only host cannot start yet (the remaining gaps below).

**The switch is now a user's, not only a developer's.** A chip in the tab strip (next to
`+`, so it is reachable with a page open — the welcome screen is not) names the engine the
door is *running* and switches it on tap: save the `engine` preference, `POST
/api/restart`, reload the tabs. `runtime.cjs` decides the engine in `chooseEngine()` at
module scope — before `gateway.cjs` is required, because that module reads the choice at
require time — with the unit's environment outranking the saved preference, and builds the
hammerhead script-worker pool only for the engine that calls it, so a native door starts on
a host with no old engine installed. `control('prefs')` answers with the running `engine`
beside the saved `prefs`, which is how the chip can say *pending* instead of lying.
`Runtime.restart()` restarts the rewrite unit only; the egress guard keeps its pooled
tunnels. Why the restart is a manager action and why a save now merges, see
`docs/design-decisions.md`.

## First milestone (deliberately tiny)

Prove the seam before writing much code: one fixture page opened through the real
toolbar entry flow, loading one rewritten asset, clicking a button that computes
a cross-origin `fetch` URL, and asserting the response reaches the DOM through
the guarded egress — with **rammerhead and testcafe-hammerhead absent** from the
process, and a denied resource producing **zero upstream requests**. If that
needs the old engine, the seam is in the wrong place and we learn it for free.

**Measured, 2026-12-30, and the seam held.** The door half passes: a gateway built with
`engine:'native'` in a process where rammerhead cannot be resolved boots, serves the entry
redirect and a rewritten page, loads the client bundle, and gets the site's own cookie back on
the next request (`gateway-native.test.cjs`, which runs the hammerhead control in the same
guarded process and must fail on the guard). The page half stops one step later than the
milestone assumed, and for a reason worth having written down: the fixture's `fetch('/api')`
arrives at the door as a bare path and is refused, because in a real browser
`window.fetch` is still `[native code]` — the client bundle is fetched and its namespaces are
defined, but nothing in the page ever *called* the installer (`bootstrap.js` only exported
`createClientBundle`, and the page had no codec to hand it). So the seam is not in the wrong
place; the missing piece is that the client has never run end to end in a page, which no unit
test could see because every client test calls the installer itself. `check-gateway.py` now
prints which engine produced a verdict and dumps the page errors when a run fails, which is
what turned "the `#data` element never filled in" into that sentence in one run.

**Closed the same day, and the column moved one step.** The codec is now a UMD factory that leads
`CLIENT_BUNDLE` (one wire format, two runtimes — `docs/design-decisions.md`), and
`bootstrap.js` installs itself, publishing `window.__vtClient` as `{installed, skipped}` or
`{error}`. Both cookie assertions (`private_a=secret_a`, `visible_a=value_a`) now pass natively:
`fetch('/api')` leaves the page as a proxy URL. The column stopped at the fixture's
`new WebSocket('ws://a.source-one.test/socket')`, which reaches the native constructor as a bare
`ws://` and is refused by the browser as insecure-from-HTTPS — the same gap family as workers, and
one the door could not fix from the server side while it answered an upgrade with a named 501: the
refusal happens in the page, before a byte is sent.

**The door's half of that landed the next day.** `serveNativeUpgrade()` dials an admitted upgrade
through the guarded egress and then gets out of the way: `native-upstream.cjs`'s `upgrade()`
(absolute-form `ws://` for a plain site, CONNECT-and-talk for a secure one, on a socket pool of its
own so a long-lived socket cannot eat one of a page's eight request slots), and
`native-websocket.cjs` for everything the pipe does not decide — the site's own `Host` and `Origin`,
its jar's `Cookie`, no `Referer`, the `101` and the site's `Sec-WebSocket-*` answers written back by
hand, the handshake's `Set-Cookie` into the jar and back to the tab as mirror copies, and either end
hanging up ending the other. `websocket-native.test.cjs` is the native twin of
`websocket-gateway.test.cjs`, asserting the same facts at the site — the socket's own `host`/`origin`
and no `referer`, a real key verified in the browser, a cookie set by a handshake then sent by the
next socket, three refusals that cost the site nothing, and `revoke-lease` closing a live socket.
What the column still stops at is the *page's* half: a **`WebSocket` construction shim** turning
`new WebSocket('ws://site/socket')` into a proxy URL whose destination slot says `http://…`, because
the wire format has no slot for a socket scheme (`docs/design-decisions.md`).

**Asked last, the socket stopped hiding the rest.** That step used to sit before the images, CORS,
modules and workers, so the one thing a native page cannot construct was the only thing the column
ever reached. Run with it last, the column's next blocker was **CORS**: a page on `a.source-one.test`
fetching `http://c.source-three.test/cors-allow` received `403 Browser request unavailable`, and the
page then failed to parse that sentence as JSON. The cause was measured rather than guessed — the
door's own diagnostic names the throw as `recover()`'s `Wrong realm host`. The native client built
every proxy URL on the *page's* realm host (`bootstrap.js` passed `proxyHostname: proxy.hostname`,
the host it read out of `location.href`), while a realm host is a claim about *whose* bytes are
wanted. The old engine answers that in the page — `client-bridge.js`'s `mapOrigin` computes
`realm-host.js`'s HMAC over the destination's origin from `config.resourceKey`, falling back to a
synchronous `/__vt/map` — and the native page had neither that map nor the config to build it from,
because `nativeInject` carried the bundle and not `/__vt/client.js`. `gateway-native.test.cjs` pins
the door's side of it: the destination's realm answers a cross-origin ask and the page's own realm is
refused *before the dial*, so the fix was known to belong to the client and could not be bought by
loosening `recover()`.

**The page can name a stranger now; the site's answer is still in the wrong currency.** With the
map wired (`/__vt/engine/config.js` injected before the bundle, `engine/client/realm-map.js`
digesting from it), the fixture's CORS fetch was re-measured and the refusal is gone: the request
goes to `bl-u1000-d2ba55cc…` — `c.source-three.test`'s realm, not the page's `bl-u1000-3a012abe…` —
and the door **dials** it. The browser then refuses the answer, because `native-request.cjs`'s
`access-control-allow-origin` rule keeps `*` or a value naming *the realm the request arrived on*,
while the fixture's site answers `http://a.source-one.test`: the site's name for the tab. The tab is
not on that address, so a value that is true in site currency is false in the browser's, and the
old engine's transform (`gateway.cjs`'s `installCors`) exists precisely to convert — compare against
the requester's *site* origin, answer with the proxy origin the tab is on. So the next unit is the
door's CORS translation, not the map: **`Access-Control-Allow-Origin` in the realm's currency**, then
**`postMessage` origins**, the **`WebSocket` construction shim** and the **module worker**, none of
them a regression. One gap did narrow with the map but did not close: a worker whose script is
*another* origin's is served on a resource-only realm, which gets no context key, and a blob worker's
banner carries the bundle and no config — so the fixture's cross-origin `importScripts` is still the
`Wrong realm host` 403, now from inside the worker rather than from the page.

**The answer changed currency, and the column moved to the modules.** `native-request.cjs` now sends
the requester's **site** origin upstream — the same reader the old engine's `dest.reqOrigin` uses —
and converts the *answer* back: an `Access-Control-Allow-Origin` naming the requester's site origin
is rewritten to the realm origin the tab wrote. Re-measured: `#cors` reads `c` and `#blocked` reads
`blocked`, so the CORS pair passes. The column's next blocker is `#module`, and the log says why in
Chromium's own words — `Mixed Content: … requested an insecure script
'http://c.source-three.test/module.js'` — a bare site URL where a proxy URL belonged: the fixture's
inline `<script type="module">` has a **static import specifier**, and static `import`/`export`
specifiers are on the list `rewrite-js.cjs` names but does not reach. What is left between this
column and a page running unaided is therefore **static module specifiers**, **`postMessage`
origins** and the **`WebSocket` construction shim**, plus the worker gap above (a resource-only realm
gets no context key, and a blob worker's banner no config) — none of them a regression, and none of
them needing the two decisions this section just changed.

**A module's specifiers, and the body that had nowhere to be rewritten.** That last blocker was two
gaps wearing one error message, and fixing only the first proved it. `rewrite-js.cjs` now resolves
the `source` of `import … from "…"`, `import "…"` and `export … from "…"` — the three declarations
the old engine's `static-import` transformer matches, which is the parity statement — because the
browser fetches those modules **itself**, before a line of the importer runs, so unlike a dynamic
`import(expr)` there is no call site a shim can wrap. A *bare* specifier stays bare
(`module-specifier.cjs`, the rule three of the old engine's patches already run, is the one answer to
"is `chalk` a URL?"). Served bytes proved that half worked — a module's two URL specifiers came back
as proxy URLs on **two different realm hosts**, one per origin, `chalk` untouched, each site URL
mentioned once and neither specifier dialled — and the column did not move. The reason was the second
gap, in the document pass: `rewrite-html.cjs` handed `<style>` bodies to the CSS pass and passed
`<script>` bodies straight through, so the fixture's *inline* module never reached the JS pass at all
and Chromium still asked for the bare `http://` URL. It now hands a script body to `rewrite-js`
through the same injected-callback seam as `style`, skipping a script with a `src` (the browser
ignores its body) and one whose `type` is not JavaScript (an `application/json` or `importmap` block
is data, and `{"imports": …}` parses as JavaScript *silently* — a wrong answer there is an edited
string, not a thrown error), with `type="module"` deciding the grammar and the document's own
destination deciding `baseUrl`. Measured in the browser, both halves together: the column reads
`module loaded` and `one,two` and moves on to `#message`, the `postMessage` step, which is where it
now stops — so what is left before a page runs unaided is **`postMessage` origins** and the
**`WebSocket` construction shim**, plus the worker gap above. The hammerhead column is unchanged
(PASS) and the inline body costs it nothing: these are engine files, and the old path never loads
them.

## What the native engine cannot do yet (the known-gaps list)

Explicit, so that a failure is a gap and not a surprise. Each is pinned by a test that
says which it is.

- **`rewrite-js.cjs`, wired.** The rewriter is vendored acorn 8.19.2
  (`engine/vendor/acorn.js`, one file with its licence and provenance inside, because
  `independence.test.js` forbids a bare require and a native-only host may have no
  `node_modules` at all) and does **span edits only** — no AST reprint — for the named list,
  with reads taking their value as an argument (`__vt$top(top)`) so a shadowed binding survives
  without scope analysis, which is the pattern `top-level-patch.cjs` already set. A parse
  failure returns the script untouched rather than a 500: the frozen-parser tax this whole
  effort exists to pay becomes a missed rewrite. Both ends landed, in order:
  `engine/client/js-helpers.js` defines the five globals on the realm window and is in
  `CLIENT_BUNDLE`, so a page cannot be handed a rewritten script without them, and only then
  did `engine/adapter.cjs`'s `rewrite()` start answering kind `script` from the pass. A body
  naming none of the constructs is returned by a regex before any parse, so an unrelated script
  costs nothing. Static `import`/`export` specifiers have since joined the list — the browser
  fetches those modules itself, so there is no call site for a shim to wrap — with bare names left
  bare because an import map is the browser's to apply. What the pass does not reach is named in
  that file's own header: member access (`window.location`), bare specifiers, binding positions,
  `typeof`/`delete`, and `import.meta` besides `.url`.
  **And one claim the sweep tested from the other end** (2026-12-30): three sites threw
  `__vt$top is not a function` on the native engine exactly as on hammerhead, which looked
  like the claim above being false for a realm that runs a script before its bundle arrives.
  It was not — the realm had the helper, and the engine's *script header* was hiding it with
  a declaration of its own (see the design decision *"A declaration in the engine's script
  header is a declaration of the page's script"*). Worth keeping in the gap list anyway, for
  two reasons: the native path still runs scripts through the old engine's processor, so it
  inherited that bug rather than causing it, and it will inherit whatever the next one is —
  which is job 2, not a reason to trust the seam. And `rewrite-js.cjs` emits the same
  `__vt$top(top)` shape, so when the native path owns the whole script pass, the test that
  pins this (`top-level.test.cjs`: serve a script *through* the header, run the result) is
  the pattern to copy — the bug was invisible to every test that only looked at the body.
- **`engine/client/`** — the realm's `location`, the DOM URL properties, the
  `fetch`/`XMLHttpRequest` shim and `document.cookie` exist (all as shims to be installed,
  the first two with their tables pinned against the old engine's), and now so do the
  attribute pair and the router: `patchAttributes` virtualises `Element.prototype`
  `setAttribute`/`getAttribute` through the *same* closures as the property pair (gated on the
  element's own reflected property, so `<div data>` stays a string and `<object data>` is a
  URL, and names matched case-insensitively), with a not-a-request guard because the codec will
  build a proxy URL for `javascript:void(0)` and `parseProxyUrl` cannot read one back; and
  `history-shim.js` calls the native `pushState`/`replaceState` with the **proxy** URL of the
  destination, then records the realm, so the address bar reloads through the same door and
  `location.href` reads the site address afterwards. Worker construction has since landed
  (`worker-shim.js`): `new Worker(url)` leaves the page as a proxy URL (a module worker's
  says `sm`, a classic worker's says nothing — the door reads it from `Sec-Fetch-Dest`), a
  blob worker gets the bundle in front of its source by a banner naming the document (its
  own `location` is a blob URL the codec cannot read back), a classic worker gets the same
  banner from the door in front of the bytes it is served (`native-serve.cjs`), and
  `importScripts` inside a worker translates like `fetch`; the bundle self-installs in a
  worker too, since a dedicated worker has no `window` to gate on. `postMessage` origins have
  since landed (`message-shim.js`, with the target-origin read pinned by `message-target.js`),
  and so has constructing a `WebSocket` (`socket-shim.js` — web destination + `!w!` + realm
  scheme out, socket currency back on `url`/`origin`; what drove it was functional, not
  structural: ChatGPT's conduit socket died at the realm CSP and the app aborted its own SSE
  fallback, while the load-only sweep row for that site was a spotless PASS). Two `postMessage`
  gaps the first honestly-labelled native fixture column found have since closed too: the bridge
  reads the options shape's origin and ports out of the dictionary now (they were read from the
  legacy slots, so a transferred `MessageChannel` port arrived empty), and a blank frame the door
  never served gets the parent's message seams when the page first touches it (it stands in the
  parent's origin, and WebKit's per-window `postMessage` meant the parent's patch reached nobody
  else's window). And the JS rewrite stopped wrapping an optional-chain member whose chain
  continues: the wrapped `x()?.location.locationAccuracy` read the helper's `undefined` where
  ChatGPT had written a short circuit, and that one `TypeError` unmounted the composer on every
  page without the location cookie. And the door yields the event loop between rewrite passes
  (`native-serve.cjs`'s `turn()`): ChatGPT's thirty-bundle storm is a chain of synchronous CPU
  that starved the app's own `conversation/init` answer past its 5 s timeout — the composer
  mounted, took the message, and never sent — so now a small answer waits at most one bundle.
  The storm's other half was bytes, not CPU: the door answers a rewritten body plain, and
  ChatGPT's ~14 MB of decompressed bundles saturated the Cloudflare last mile even for a tab on
  the same host, queueing the 307-byte `init` 4.6 s behind them — so the door now gzips a
  rewritten body ≥1 KB back to a tab whose `Accept-Encoding` names gzip. Compression was not the
  whole story either: the door keeps one HTTP/2 session per host, so ~300 bundle GETs fill the
  server's stream slots and the `init` POST queues behind them on that one session (measured: 5.7 s
  behind 300 slow GETs, 0 ms after) — so a non-GET method now rides its own session (`lane` in
  `createHttp2Pool`), reads together and writes apart, the way a browser's separate connections do.
  A Google load on the same door then showed two walls a credentialed cross-realm POST has to
  clear, and the native door now clears both. The POST itself: a tab on a realm host writes
  `Sec-Fetch-Site: cross-site` for every cross-realm call, an impossible claim beside an `Origin`
  naming the destination's own site, so the door answers that header in the site's currency too —
  the same rule `Origin` and `Referer` already follow (`upstreamHeaders`). And the preflight in
  front of it: the Fetch spec sends it with the cookie jar closed, so it can never pass the
  ingress' cookie gate, and a 401 on it killed Google's `$rpc` POSTs before those POSTs were
  ever sent (the widgets' endless retries). The auth subrequest is the one place that can
  still recognise the shape (it carries no cookies to check), so the ingress routes it to the
  user's own door and the door answers it in place — an empty 204 granting what
  the tab asked about — while the real request still has to carry full identity and the site's
  own CORS answer (`gate()`, `ingress()` — `auth_request` takes no variables, so the shape
  travels to the auth subrequest as a forwarded header, both halves pinned).
  What remains open: the
  full rewrite cache the engine being replaced leans on, and the rewrite pool that would take
  the parse CPU off the door's loop entirely.
  **Mapping an origin to its realm now does**:
  `nativeInject` is `[config, bundle]` — `/__vt/engine/config.js` first, because the installer
  reads `window.__vtClientConfig` while it installs — and `engine/client/realm-map.js` names a
  stranger's host locally from the `resourceKey` and `realmHost` affixes that config carries, so a
  cross-origin `fetch` is addressed at the realm whose bytes it wants and the door dials it instead
  of refusing it (`engine/client-bundle.test.js` asserts a configured page's cross-origin `fetch`
  lands on the digest `realm-host.js` agrees with, and that an unconfigured page keeps its own
  host). Two worker cases are still refused rather than served, both for the same reason — no key
  in reach: a worker whose script is another origin's is served on a **resource-only** realm, which
  the config route gives no key to, and a **blob** worker's banner carries the bundle and no config.
  And the bundle now installs
  itself, which was the thing that made all of the above theoretical in a browser (see the
  milestone note above). `engine/client/cookie.js` is the cookie shim: a
  realm page's `document.cookie` is decoded out of the sync-cookie mirror rather than read
  off the browser's jar, and it keeps the page-visible jar **in memory** because the
  physical one truncates, evicts and refuses values — see
  `docs/design-decisions.md`. `engine/client/bootstrap.js` installs what does
  exist, and the gateway serves it — `proxy/native-client.cjs` concatenates `CLIENT_BUNDLE`
  at boot and registers it at `/__vt/engine/client.js`, one script with an etag, the way
  `/__vt/bridge.js` is served. A native page now asks for it: `serveNative()` passes
  `gateway.nativeInject` (the config path, then that path plus `?v=<etag>`, exactly as
  `resolveInjectableUrl` versions the bridge) and `native-serve.cjs` splices it into every document
  of kind `page` — `gateway-native.test.cjs` asserts both are there, in that order, once, and that
  `hammerhead.js` is not; the same list is what a classic worker is bannered with, which is why the
  config assigns to `self` and not to `window`. What
  is still missing is everything the *bridge* does today: Lite's own page shims
  (`client-bridge.js` and the eight beside it) are not injected on the native path, because
  they read `window['%hammerhead%']`, so a native page has its realm shim and nothing else.
- **A native page's cookies go both ways, and so does its form data.** Three pieces, all three
  landed. **(1) The jar is fed:** `gateway.serveNative()` asks it for the site's own address
  and sends that upstream, and puts the response's `Set-Cookie` into it instead of dropping it,
  while the tab still receives none (`gateway-native.test.cjs`: a `sid` comes back on a later
  same-origin request, a `Path=/private` cookie is not sent for `/app.js`, and the tab sees no
  `set-cookie`). A site that checks a cookie server-side therefore works. **(2) The page can
  read and write its own cookies:** `engine/client/cookie.js` shadows `document.cookie` with
  the mirror's decoding, and the bundle installs it (`engine/client-bundle.test.js` asserts a
  page sees `sid=abc123` and never a `__Host-…` name, and that a window with no `document`
  reports the skip rather than throwing). What the old engine used to provide here was its own
  cookie sandbox inside `hammerhead.js` — not `client-bridge.js`, which only layers the *async*
  `cookieStore` API over whatever the engine left in place. **(3) The mirror runs on this path
  now:** `proxy/native-cookie.cjs` turns the cookies `jar._set` just stored into `__Host-s|…`
  copies (HttpOnly excluded, ten minutes of transport, filtered by `sync-cookie-policy.cjs` so a
  resource-only realm gets none) and sends them as `set-cookie` in place of the site's raw lines,
  and reads the tab's `__Host-c|`/`__Host-cw|` copies back into the jar before the request, with
  the old engine's `_applyClientSyncCookie` refusals kept beside the jar call they guard (this
  session's copies only, Secure needs https, SameSite=None needs Secure, a tainted context sends
  only None). `gateway-native.test.cjs` proves both directions — a page-written `theme=dark`
  reaches the site under the site's own name, `a%3Bb%25c` arrives as `a;b%c`, a tombstone removes
  `sid` from the jar and the removal outlives the request that carried it — and
  `native-cookie.test.cjs` pins the format against the *shim* rather than against a description of
  it, including the door's key being equal to the shim's own `keyFor` output. What is left: a
  stale `cw` copy can outrank a server re-set until the page next touches `document.cookie` (the
  old engine deleted stale copies at response time, the shim dedupes at read time); and this path
  shares one jar across realms where the old engine used a per-context one, so tough-cookie's
  domain matching is the only fence. A WebSocket upgrade on this path is **not** the old
  engine's any more either: `gateway.serveNativeUpgrade()` answers it and `NativeProxy`'s
  `_onUpgradeRequest` throws by name instead of answering 501, so a native process neither rides
  hammerhead's websocket pipeline nor leaves the door's jar out of the handshake — `nativeCookie()`
  is shared with the page path precisely so a site cannot tell a socket's cookie from the same
  page's `fetch` cookie (a `wss:` destination counts as secure there, as it does inside the jar),
  and a handshake's `Set-Cookie` is fed to the jar and handed back as a mirror copy like any other
  response. That changes native-mode behaviour even on a host that *has* the old engine installed
  (a socket used to ride hammerhead's pipeline there) — native mode is a test-only switch today, so
  nothing live regressed.
- **A submit's body travels.** `serveNative` reads one for any method that is not `GET`/`HEAD` —
  the replayed copy when `gate()` already captured the navigation, the socket otherwise, bounded by
  the ledger's `maxBytesPerTab` and refused with the door's existing 400 rather than a 500 — and
  reads it *before* dialling, so a body the door will not carry never reaches the site half-done.
  The pipeline needed nothing for this (`native-serve.cjs` had a `body` argument and
  `native-upstream.cjs` wrote it from the first commit); what was missing was the door having the
  bytes. `gateway-native.test.cjs` proves a form POST arrives with its bytes and its announced
  type, that its **reply is rewritten** and not merely delivered, that an empty body travels as
  empty rather than absent, and that an over-budget one is refused with the site never asked.
- **The switch is read, and the gateway forks on it.** `proxy/engine-choice.cjs` is where
  `VT_BROWSER_ENGINE` is read (unset = `hammerhead`, an unknown value refused by name, and a
  gateway constructor that refuses one too), and it answers the door's codec names from
  either engine — so `origin-policy.cjs` and `realm-origins.cjs` already load in a process
  where testcafe-hammerhead cannot be resolved, and so does the whole native request path
  (`engine/url-codec.cjs`, `native-upstream.cjs`, `native-serve.cjs`, `native-request.cjs`,
  `realm-url.cjs`, `engine/adapter.cjs` — pinned by `engine-choice.test.cjs`). `gateway.cjs`
  itself still names the old engine at module scope, but naming it is not reaching for it: with
  the native engine chosen the door neither resolves it at boot nor on the request path, and what
  stood between a native-mode process and a native-only host was the constructor, not the require
  — see the bullet below on booting.
- **The door's URLs come from the seam; its nine built modules do not.** `gateway.cjs` used to
  call `hammerhead('utils/url')` seventeen times over five names (`parseProxyUrl` 8,
  `parseResourceType` 6, `getResourceTypeString` 3, `getProxyUrl` 2, `handleUrlsSet` 1), so even
  in native mode every proxy URL was written and read by the engine being replaced and
  `engine/url-codec.cjs` was load-bearing only in the client bundle and the parity tests. What
  made the swap safe, in order: the policy that lived inside the `getProxyUrl` patch became
  `proxy/realm-url.cjs`, which takes its codec as an argument and is proved to answer the same
  string from either codec (`realm-url.test.cjs`, eleven
  destinations). **(a) is done:** the last name the seam did not answer, `handleUrlsSet`, is
  Lite's own srcset parser (`engine/srcset.cjs`, which the engine's patch now inlines as
  *source text* rather than as a paraphrase), and `engine-choice.test.cjs` derives the list of
  names from `gateway.cjs` itself, so the seam cannot silently fall behind the door.
  **(b) is done too:** `gateway.cjs` takes its URL vocabulary from the seam
  (`const urls = codec()`), so a native-mode door writes and reads every proxy URL with
  `engine/url-codec.cjs` — proved by `gateway-native.test.cjs`, which now sets
  `VT_BROWSER_ENGINE` before requiring the door and asserts that `parseProxyUrl` is the codec's
  own function. That also settled a question the switch had left open: **the engine is a process
  choice**, and a gateway whose `engine` differs from its process's is refused by name rather
  than silently writing URLs with one codec and reading them with the other.
  **(c) is half done, and the half that is done is measured:** with the native engine chosen,
  every runtime module in the door — `gateway.cjs`, its entry point `runtime.cjs`, `viewer.cjs`,
  `cookie-store.cjs`, `worker-module-runtime.cjs`, `engine.cjs` — now *loads* in a process where
  rammerhead cannot be resolved at all (`engine-choice.test.cjs`, with a `hammerhead`-chosen
  control that must fail). `engine.cjs` resolving `rammerhead/package.json` at load was what
  coupled all 51 modules to it; the engine is resolved on first use now. **Booting is settled:**
  the native path never calls `oldEngine()` at all — `proxy/native-session.cjs` supplies the
  session's two readable facts (id, jar), a stand-in `this.proxy` answers the one upgrade, and
  the third coupling, which only a real boot found, is gone: `workerModule().runtimePath` is a
  hash of hammerhead's worker bundle and `gate()`'s static-admission list reads it, so *every*
  `/__vt/engine/client.js` fetch used to resolve the engine being replaced. **One per-request
  coupling remains** on a native-only host, lazy and named: a **module worker** (`!sm` URLs and
  `POST /__vt/worker`) still resolves the worker module, which is the plan's worker gap. A second
  one was found on the way and closed — a **partition jar**: `gateway.cjs`'s `jar(record)` asks
  `cookieStore.get('partition:'+topSite)` with no jar to adopt, and `CookieStore.get` fell back to
  `new (cookieJar())()`, hammerhead's class (`cookie-store.cjs:30`). The main jar never took that
  branch, because the gateway hands the store `this.session.cookies` as the jar to adopt — which
  is exactly why booting was green and the jar was not.
  **The fix, and how it is proved:** the door now tells the store its class (`gateway.cjs` passes `() => this.session.newJar()`, and leaves it unset
  for hammerhead, whose door builds what it always built), and the guarded child asserts
  `partition NativeCookieJar "probe=1"` — the assertion is in the child rather than in a unit test
  because in a unit test the engine is installed, so "nothing asked for it" cannot fail. Nothing
  in the fixture opens a partitioned context, so this was a branch no browser run would have found
  either (`docs/design-decisions.md`).
- **The jar is Lite's now; what the door still reaches for is a *fallback* jar.** The dependency
  question is closed: `tough-cookie` is declared in `proxy/package.json` (at the version
  the old engine already used, so the public-suffix list and the parser are the same
  bytes either way), `engine-choice.cjs` answers it per choice, and `cookie-policy.cjs`,
  `realm-policy.cjs` and `login-import.cjs` now load in a process where
  testcafe-hammerhead cannot be resolved. The door's jar stopped being hammerhead's class when
  `proxy/native-session.cjs` landed — it is Lite's own, on the same `tough-cookie`, whose
  serialisation is the format already on disk. What is left of this bullet is therefore narrower
  than its old title: `cookie-store.cjs` keeps hammerhead's `Cookies` behind a lazy
  `cookieJar()`, and that branch is taken only when `CookieStore.get` is handed no jar to adopt —
  today that is a partition jar, and a native door now supplies `jarFor` so the branch builds
  Lite's class instead (see the booting bullet). What remains of the coupling is therefore the
  *hammerhead* path's own, plus the module worker: a native door no longer resolves the old
  engine on any jar. `gateway.cjs`'s module-scope require and the choice-seam claims are pinned by
  `engine-choice.test.cjs`. `cookie-library.test.cjs` pins the hazard that made this worth
  a seam of its own: tough-cookie refuses a `Cookie` built by another copy of itself, so
  the two choices must keep resolving to one module object.
- **A dependency change is a deploy of its own.** `build-release.py` compares
  `package.json` and `pnpm-lock.yaml` byte-for-byte with the installed release when it is
  given `--reuse` (which is what every ordinary update gives it) and refuses with
  "Dependencies changed; explicitly build with --download". So the first Lite deploy of
  this revision has to be an `INSTALL_DEPS=1 PNPM_JS=…` install; the ones after it reuse
  the node_modules this one laid down — including a top-level `tough-cookie`, without
  which a native-mode process cannot start.
- **`viewer.cjs` and `worker-module-runtime.cjs`** still call the old engine's page and
  script processors by name, which is job 2 rather than the door's problem.
- **`srcdoc` and an importmap's values** are deferred in `rewrite-html.cjs` (a
  `<template>` is *not* — a scanner reads its children as the markup they are in the
  bytes, which is the one place this design beats the one it replaces; see its header),
  and a `<link>` stylesheet's `:hover` handling is still unmeasured.

## Verification and parity

- `node --test proxy/engine/*.test.js` (new units, also in the hermetic tier).
- The proxy suite unchanged and green: `node --test *.test.cjs` in `proxy/` (run
  by `build-release.py`), plus `./run-tests.sh`.
- `proxy/url-codec-parity.test.cjs` is the pattern for every shared behaviour:
  drive both implementations with one corpus and require the same answer, so
  deleting the old engine cannot silently change the wire.
- Parity yardstick: extend the checked-in multi-origin gateway fixture
  (`tests/e2e/browser-proxy/gateway-fixture.cjs`) with the behavioural assertions
  both engines must share; run the two engines in **separate processes with fresh
  profiles** so nothing leaks between them.
  **Partly landed:** `check-gateway.py` now takes the engine from `VT_BROWSER_ENGINE`
  (its verdict prints `proxyEngine`), speaks the seam (`window.__vtEngine`) rather than the old
  engine's private name, admits the native bundle in the engine-script assertion beside
  `hammerhead.js`, launches the fixture in realm mode itself, and prints the collected page
  errors when a run fails — so `VT_BROWSER_ENGINE=native … check-gateway.py chromium` is a real
  second column rather than an intention, and since 2026-12-31 a passing one.
- Real sites: three named-interaction smoke tests (one content site, one heavy
  SPA, one worker/WASM app) through `public-harness.cjs`, booted once per engine,
  printing a two-column verdict table; extend `check-public.py`, which already
  carries a per-site verdict list.
  **Measured 2026-12-30**, one harness boot per engine, fresh profile each, WebKit
  (this host's Playwright Chromium cannot sandbox), no Google. Read this table knowing the
  harness of that day silently dropped `VT_BROWSER_ENGINE` for its first runs — the native
  column below was re-measured afterwards, the ones above it were not:

  | site (`check-public.py`) | hammerhead | native |
  |---|---|---|
  | wikipedia — search, article, portrait image | PASS | PASS |
  | github — hydrated button, blob navigation, Back | PASS | PASS |
  | codemirror — edit in the sandbox frame | FAIL | FAIL |

  **Both engines were re-measured on these three sites later the same day**, and two of these six
  cells no longer hold: hammerhead passes codemirror today (the paragraph below still describes why
  it used not to), and native does **not** pass github — the "PASS" there is the row that the
  harness's dropped `VT_BROWSER_ENGINE` had already flattered once. The re-measured table, with
  what changed, is the one after the sweep table below.

  The third column is the interesting one: the two engines fail with the *same* page
  errors, so this is not a native-engine gap. `https://codemirror.net/try/` keeps its
  editor in a `sandbox="allow-scripts"` iframe (an opaque origin, no `allow-same-origin`)
  that loads an **import map** and an inline module; through Lite a module in that frame
  throws `__vt$top is not a function` while the frame's own `window` has the helper
  defined, and the module the door serves for that URL carries no rewrite at all — two
  copies of `style-mod.js` with different contents, one executed where the helper is
  missing. Tracked as its own unit; it costs the same user on either engine.
  **Not from this week's engine work**, measured: the same check at `b9af9ba` (the commit
  whose text claims the pass was green) fails the same way, and the same site renders
  correctly in the same WebKit build with no proxy at all. So the pass was green *earlier*
  than the sentence said, and the bug is Lite's, of unknown vintage.
- **The wider sweep the old engine got, now given to the new one** — nine sites chosen for
  what they exercise (a module worker that renders, a canvas app, a sandboxed editor, a WASM
  calculator, the two sites the operator actually uses) rather than for fame, by
  `tests/e2e/browser-proxy/probe-sites.py`, one harness boot per engine, fresh profile each,
  WebKit, no Google.

  **The first version of this bullet is retracted.** It reported the two columns
  byte-identical and read that as parity; in fact `systemd-run` had quietly dropped
  `VT_BROWSER_ENGINE` and the harness had booted **hammerhead twice** — which is also why
  nothing in it explained the operator's report that GitHub would not load and YouTube would
  not play on the native engine. See *"An A/B harness has to report the engine it ran, not the
  one it asked for"*; the harness now forwards the choice, refuses to run when the door
  disagrees, and prints the engine it is running.

  The two real columns, both engines, same host, same probe, after the two rewrite bugs were
  fixed (the script-header shadow, and the destructuring target — both in the decisions doc):

  | site (`probe-sites.py`) | hammerhead | native |
  |---|---|---|
  | hnews, python docs, geogebra, github | PASS | PASS |
  | w3s-tryit (srcdoc editor) | PASS, JSON parse error | PASS, different parse error |
  | codemirror (sandboxed module) | PASS | PASS |
  | Excalidraw (canvas SPA) | PASS | PASS, `Can't find variable: action` |
  | YouTube (watch page) | PASS, `play()` resolves, 2 workers | PASS, **`play()` never resolves** |
  | pdf.js viewer (module worker) | FAIL | FAIL, different error, 2 workers not 3 |

  The verdicts now agree 8 of 9, and the interesting content is in the disagreements, which
  the verdict column alone would have hidden: the native door lets **2-3 raw origin URLs
  escape** per site (GitHub's `githubassets.com` chunks, YouTube's `i.ytimg.com` thumbnail,
  Excalidraw's font CDN) where the old engine escapes none; its `video.play()` promise never
  settles, which is precisely the operator's "无法播放"; and it reaches pdf.js further — the
  file now parses and two workers start — but not as far as the old engine's three.

  Two standing cautions about this table. A **PASS here is weaker than a PASS in
  `check-public.py`**: the probe asks only that a selector exists in some frame, not that the
  site did the thing. And a selector can lie in the other direction too — this probe's GitHub
  row failed on both engines until it stopped asserting on an `href`, which Lite rewrites, and
  started asserting on text.

  **Re-measured the same day, after two more native-only bugs were fixed** — a rewrite table
  consulted through the prototype chain (so `hasOwnProperty.call(…)` was rewritten to the
  stringified native function, and the file stopped parsing), and the charset ladder defaulting a
  *script* to ISO-8859-1 (so a UTF-8 script came back double-encoded, and a non-ASCII identifier
  became `Invalid character '¬'`; GitHub's 467 KB chunk was dead). Both in the decisions doc.
  Same host, same probe, webkit, native column only where it changed:

  | site (`probe-sites.py`) | hammerhead | native, before | native, after |
  |---|---|---|---|
  | w3s-tryit (srcdoc editor) | PASS, 2 JSON parse errors | PASS, 2 parse errors (two scripts dead) | **PASS, 0 errors** |
  | github | PASS, 0 errors, 0 escaped | PASS, `Invalid character '¬'`, 0 escaped | PASS, 2 errors, 2 escaped |
  | hnews, python docs, geogebra, codemirror | PASS | PASS | PASS (geogebra: a `sworker.js` load failure) |
  | Excalidraw | PASS, 0 errors | PASS, `Can't find variable: action`, 2 escaped | unchanged |
  | pdf.js viewer | FAIL | FAIL | FAIL — `Can't find variable: __vt$parent`, 2 workers |

  Three things worth reading off that table. The GitHub row is the trap named in the decisions
  doc: fixing a script-loss bug **raised** its error count, because the script that now runs is
  the one that complains — those two errors are the next task, and hammerhead has none of them.
  Excalidraw's remaining error is not ours: a plain WebKit with the site in an iframe throws the
  identical `Can't find variable: action` (the site's own free identifier, reached because Lite
  puts the page in a frame), and hammerhead shows nothing there only because its sandbox reads an
  undeclared global as `undefined` — so on that row *we* are the faithful one. And w3s-tryit,
  which used to disagree by accident, now agrees by being better: 0 errors against the old
  engine's 2.
- **The named-interaction gate, re-measured a third time the same day**, after `window.location`
  was virtualised — GitHub's router reads the browser's address through an *aliased* window, and
  the page it produced was empty with no error anywhere. See *"A `Location` you cannot patch: the
  read is edited, under whatever name the window has"*. One harness boot per engine, fresh profile
  each, webkit, same host, no Google:

  | site (`check-public.py`) | hammerhead | native, before | native, after |
  |---|---|---|---|
  | wikipedia — search, article, portrait image | PASS | PASS | PASS (twice running) |
  | github — hydrated button, blob navigation, Back | PASS | FAIL — the button never hydrated | FAIL, **one stage later**: the root hydrates (2337 keyed elements, the same number plain WebKit and hammerhead report) and the click navigates, but `#address` still holds the previous URL |
  | codemirror — edit in the sandbox frame | PASS | FAIL | FAIL, unchanged |

  What that table is worth is the *middle* column moving, not the verdict changing: the github
  failure is now a different piece of code (the toolbar not following `pushState`) than the one it
  failed behind, which is only visible because the check goes on asking after the click. Two
  honest caveats. The wikipedia row is the first case in this plan where **the site decides whether
  the check runs** — a third run failed on two escaped requests, the Fundraising banner's
  `upload.wikimedia.org` image and its `beacon/impression`, and that banner is served on a sample,
  so a wikipedia PASS is a statement about the sample as much as about the engine. And codemirror
  is unchanged on native while hammerhead passes it, which makes the sandboxed-frame row a native
  gap now rather than the shared Lite bug the paragraph above describes.
- A checked-in **known-gaps list** for the native engine — explicit, not silently
  failing — and deleting hammerhead requires every isolation assertion to pass on
  the native engine first.
- Cheap counters rather than a measurement project: in-page bundle bytes and
  per-script rewrite time, reported through the existing
  `VT_BROWSER_DIAGNOSTICS=1` stage timing.
  **The bytes counter, measured 2026-12-30** (sum of the files as served, and gzip at level 9 —
  the honest comparison, since Lite serves its own scripts uncompressed and the engine's are
  minified by `build-engine.cjs`):

  | what a document loads | raw | gzip |
  |---|---|---|
  | `hammerhead.min.js` + `rammerhead.min.js`, today | 589.7 KB | 167.5 KB |
  | the same page's first worker (`worker-hammerhead.min.js`) | +66.0 KB | — |
  | Lite's whole native client bundle, **9 files, one request, unminified with comments** | 97.5 KB | 30.5 KB |

  Six times less to fetch and parse per document, before Lite's own page code is counted on
  either side — and the native figure still carries every comment in the file, so the number is
  a floor on the savings, not a claim about minification. The rewrite-time half of this bullet is
  still unmeasured.

## Out of scope for this step

Per-realm canary routing, service workers, deleting the 29 patches and the
vendored engine, and any perf project beyond the two counters above.
