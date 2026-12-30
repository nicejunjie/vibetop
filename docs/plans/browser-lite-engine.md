# Browser Lite: a self-developed rewrite engine

Status: **approved and started** (2026-12-29). The seam is being built; the first
module (`proxy/engine/url-codec.cjs`) is in and pinned to the old engine's wire
format by a differential test. Nothing user-visible changes until the native
engine can serve a page, so `VERSION`/`sw.js` stay untouched until then.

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

Move HTTP/WS server creation, `/__vt/*` routing, response-header transforms,
tunnel pooling, response coalescing and zstd decoding out of the hammerhead hooks
into `gateway.cjs`, and select the engine **before** requiring it. The hammerhead
path must stay behaviourally identical (the `proxy/*.test.cjs` suite plus the
e2e fixture prove that). After this step the gateway no longer needs the engine
to serve a request — which is what lets a second engine exist at all.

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
- `rewrite-html.cjs`, `rewrite-css.cjs` — escape-aware scanners with the traps
  pinned by tests (raw-text elements, comments, unquoted attributes, `srcset`,
  `srcdoc`).
- `rewrite-js.cjs` — a maintained, upgradable parser (`acorn` current, vendored
  here) with span edits only, for a deliberately short named list: `location`
  virtualisation (a non-configurable native accessor; a leaked `bl-*` host breaks
  SPA routers and auth checks), bare `top`/`parent` reads (these caused an
  infinite-loop OOM on weather.com), cross-realm `postMessage`/`WindowProxy` call
  sites, dynamic `import(expr)` and `import.meta.url` (Vite and webpack chunk
  loaders, WASM workers), and `eval`/`Function` sinks. Everything else is left as
  written and handled at runtime.
- `request-path.cjs` — upstream fetch, kind/charset decision, header rewrite,
  redirect replay.
- `client/` — the realm shim replacing `hammerhead.js` + `rammerhead.js`: DOM URL
  properties, `location`, `fetch`/`XMLHttpRequest`, `history`/`pushState`,
  `document.cookie` (the jar is server-side; keep synchronous `document.cookie`
  semantics), worker construction against the existing `/__vt/worker` upload
  contract, `postMessage` origin rewriting. Native storage stays — no storage
  sandbox to write.
- `adapter.cjs` — the four-part interface.

Tests are `engine/*.test.js`, which — because the engine has no dependency on
`node_modules` — lets them join the hermetic `./run-tests.sh` JS tier that globs
`*.test.js` (and so misses every proxy `.test.cjs`). `build-release.py` stages the
directory and runs them again inside the bundle.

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

## First milestone (deliberately tiny)

Prove the seam before writing much code: one fixture page opened through the real
toolbar entry flow, loading one rewritten asset, clicking a button that computes
a cross-origin `fetch` URL, and asserting the response reaches the DOM through
the guarded egress — with **rammerhead and testcafe-hammerhead absent** from the
process, and a denied resource producing **zero upstream requests**. If that
needs the old engine, the seam is in the wrong place and we learn it for free.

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
- Real sites: three named-interaction smoke tests (one content site, one heavy
  SPA, one worker/WASM app) through `public-harness.cjs`, booted once per engine,
  printing a two-column verdict table; extend `check-public.py`, which already
  carries a per-site verdict list.
- A checked-in **known-gaps list** for the native engine — explicit, not silently
  failing — and deleting hammerhead requires every isolation assertion to pass on
  the native engine first.
- Cheap counters rather than a measurement project: in-page bundle bytes and
  per-script rewrite time, reported through the existing
  `VT_BROWSER_DIAGNOSTICS=1` stage timing.

## Out of scope for this step

Per-realm canary routing, service workers, deleting the 29 patches and the
vendored engine, and any perf project beyond the two counters above.
