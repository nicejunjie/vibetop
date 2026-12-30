'use strict';
// JavaScript rewriting for the native engine: span edits over a parsed script,
// for a deliberately short named list. Everything that is not on the list
// travels exactly as the author wrote it and is answered at runtime instead —
// by the realm shim, or by the browser itself. Half a JavaScript rewrite is
// worse than none, so the list is a list and not a vibe.
//
// `rewriteJs(source, {sourceType, baseUrl, resolve})` returns the script with
// its edits applied, or the script unchanged:
//
//   sourceType — 'script' (default) or 'module'; a source that will not parse
//                as the one asked for is retried as the other before it is
//                given up on.
//   baseUrl    — the script's own destination URL as the site wrote it. It is
//                what `import.meta.url` becomes and what a dynamic specifier
//                is resolved against; without it those two are left alone.
//   resolve    — takes a dynamic-import specifier as written and returns the
//                URL to write, resolving it against the script's own URL: the
//                exact contract `rewrite-css.cjs` gives, carried by the same
//                kind of bound function. It must answer its own output
//                unchanged — a proxy URL is already an address the browser can
//                request — which is what makes a rewritten literal survive a
//                second pass. Without it even a literal specifier goes
//                through the helper.
//
// Every rewrite is a byte-range replacement — the AST is consulted for where a
// construct starts and what it is, never reprinted — so comments, strings,
// formatting and everything not on the list survive byte for byte, and
// rewriting an already-rewritten script returns the same bytes (the guards are
// in `decide`, and `rewrite-js.test.js` runs the whole corpus twice).
//
// THE NAMED LIST, AND WHAT EACH SITE BECOMES
//
//   location       → __vt$loc(location)     assignment: __vt$loc(location).href = …
//   v.location     → __vt$loc(v.location)   any receiver for a read; the `.href` form for a write
//                                            on `window`/`self`/`globalThis`/`document` only
//   top / parent   → __vt$top(top) / __vt$parent(parent)
//   import(expr)   → import("<resolved>") for a literal specifier, else
//                    import(__vt$moduleUrl(expr, "<baseUrl>"))
//   import "…"     → import "<resolved>"   (and `export … from "…"`, `export * from "…"`)
//   import.meta.url → "<baseUrl>"           (a literal, not a helper call)
//   eval(code)     → eval(__vt$code(code)), and likewise the last argument of
//                    new Function(…) — the body is the only URL-bearing part.
//
// `location` is on the list because the native accessor leaks the realm host:
// a SPA router that reads `bl-u1000-…` out of `location.hostname` writes it
// into links and next-turn URLs, and the site then redirects to an address
// that does not exist. It is on the list in *both* forms — the bare name and a `.location` read —
// because only the first is a runtime question: the property and its attributes are unforgeable,
// so the read itself has to be edited, under whatever name the page's window happens to have
// (the member case below carries the measurement that made it worth a rule).
// `top` and `parent` are here because a bare read of
// them reaches past the realm into Lite's own UI frame — the LiveIntent loop
// `for (o = window; o !== top; o = o.parent)` compared a native `top` with an
// instrumented `parent`, never matched, and grew an array until the tab ran
// out of memory (weather.com; `top-level-patch.cjs` has the full story).
// Dynamic `import(expr)` and `import.meta.url` are the Vite/webpack chunk
// loaders and the WASM worker bootstrap; `eval`/`new Function` are the sinks
// where a string built from a realm URL can still be rewritten.
//
// A rewritten read takes its own value as an argument on purpose, because
// that is how a shadowed binding survives without scope analysis: inside
// `function f(location) { … }` the argument still evaluates to the parameter,
// and `__vt$loc` swaps the realm's location in only when the value it is
// handed *is* the native one. `top-level-patch.cjs` set this pattern for
// `top`; the helpers are the ones that know what a realm value looks like.
//
// THE HELPER VOCABULARY
//
// The replacement text names five globals, exported as `JS_HELPERS`, that the
// client bundle must define before a rewritten script runs — the same
// dependency the old engine's `__get$Loc`/`__vt$top` helpers had on
// hammerhead.js. Defining them in `engine/client/` is the wiring step this
// module deliberately does not make.
//
// WHY A VENDORED PARSER AND NOT A SCANNER
//
// Every trap on this file's own test list — `/=location/` is a regex, `a /
// location / 2` is division, `"location"` is a string, `{location: 1}` is a
// key, `import.meta.url` inside a template is text — is a *lexer* fact, and a
// scanner has to re-derive each one and still cannot separate `}`-then-`/`
// after a block from `}`-then-`/` after an object literal on minified code.
// The plan's external review rejected a parser-free pass for exactly this;
// acorn settles all of it once. It is *vendored* rather than required from
// `node_modules` because `independence.test.js` forbids the engine any bare
// require, and a native-only host may not have the old engine's dependency
// tree installed at all: the parser has to be a file in the release. And it is
// *current* rather than frozen because the frozen acorn 8.7.0 copy is a known
// correctness tax (pdf.js's `v`-flag regex worker was a 500); this parser
// cannot repeat that, because a source it cannot parse is returned untouched
// — new syntax is a missed rewrite here, never a broken page. Upgrading is
// replacing `vendor/acorn.js` and bumping the version pinned in the test.
//
// WHAT IS DELIBERATELY NOT HERE
//
// Member access, except a `.location`, `.top` or `.parent` read: `a.href`, `a.action` — the realm shim
// answers those properties at runtime. The three that are not answered that way are own accessors on a
// window, and for `location` and `top` that is the end of it: they are non-configurable, so a rewrite is
// the only surface there is (`parent` is own but configurable, and stays with the family it rewrites).
// Each is wrapped whatever its receiver is, and the helper hands back anything that is not this window's
// own, which is cheaper than proving which names are the window. **Bare**
// module specifiers (`import {x} from 'chalk'`) —
// an import map is the browser's to apply, and rewriting the name would take that
// decision away; `module-specifier.cjs`, which the old engine's module patches run,
// is what says keep bare names bare. (Absolute and relative specifiers *are* on the
// list now: the browser fetches them itself, and an absolute one is fetched exactly
// as written.) `import.meta` besides `.url`. Destructuring targets (`{location} = o`)
// and every other binding position. `typeof`/`delete` of a name — `typeof top` in
// a dedicated worker must stay `typeof` to be safe at all. And a parse failure
// of any kind, which is the whole script unchanged.

const acorn = require('./vendor/acorn.js');
// Lite's own rule for what a module specifier even is, shared with the old engine's module patches
// (`modern-script-patch.cjs`, `worker-origin-patch.cjs`, `worker-module-runtime.cjs`) so that one
// question — is `chalk` a URL? — has one answer in this product. The engine's independence rule is
// about the engine it replaces, not about Lite's own modules, and this is the same kind of sharing
// that put `realm-host.js` in the client bundle.
const {normalizeModuleSpecifier} = require('../module-specifier.cjs');

// The globals the rewritten text names; the client bundle owes all five.
const JS_HELPERS = ['__vt$loc', '__vt$top', '__vt$parent', '__vt$moduleUrl', '__vt$code'];

// Bare reads of these become calls of their helper, with the value passed
// through so a shadowed binding survives (see the header).
//
// A page's identifier is looked up in this table, and a page's identifiers are whatever the page's
// author wrote — so the lookup has to answer "is this name in the table?" rather than "does the
// table chain to something for it?". `NAMES.toString` is `Object.prototype.toString`, which is
// truthy, which made every script that read a bare `toString` or `hasOwnProperty` — the unbound
// `hasOwnProperty.call(obj, prop)` of a polyfill, `toString.call(e)` of a type check — come out as
// `function hasOwnProperty() { [native code] }(hasOwnProperty)`: the *stringified function* pasted
// where a helper name belonged, and `[native code]` is not an array. One bad span costs the whole
// file, so w3schools' `main.v1.0.24.js` and sparteo's `crossfire.js` both died on it. The engine
// this replaces asks the same question the same way (`top-level-patch.cjs` guards with
// `Object.prototype.hasOwnProperty.call(NAMES, …)`); `constructor` and `__proto__` are the next
// names in line for the same accident.
const NAMES = {location: '__vt$loc', top: '__vt$top', parent: '__vt$parent'};

// The receivers a `location` *write* is a navigation on: the three spellings of the global object,
// and `document`, whose `location` is defined to be the same object. Reads do not need this list —
// the helper decides those by identity, which is what lets an aliased window be rewritten at all
// (see the member rule) — but a write does, because the `.href` form is a claim about meaning:
// `window.location = '/x'` navigates, while `state.location = next` replaces a property, and
// rewriting the second into `__vt$loc(state.location).href = next` would quietly mean something
// else. `top.location = url` is deliberately not here: another frame's location belongs to that
// frame's realm, which this page's realm cannot answer.
const LOCATION_WRITE_RECEIVERS = new Set(['window', 'self', 'globalThis', 'document']);

const FUNCTION_TYPES = /^(?:Function|Class)(?:Declaration|Expression)$/;

// The three declarations whose `source` is a module the browser will fetch: `import x from "…"`,
// `import "…"`, `export * from "…"`, `export {a} from "…"`. Same three the old engine's
// `static-import` transformer matches, which is the parity statement.
const STATIC_SPECIFIER = /^(?:Import|Export(?:All|Named))Declaration$/;

function isNode(value) {
  return value !== null && typeof value === 'object' && typeof value.type === 'string';
}

function parseScript(source, sourceType) {
  // The flags are the ones the deployed engine runs with (`allowAwaitOutsideFunction`
  // is a Browser Lite patch of its own), plus the classic-script tolerations that
  // cost nothing when deciding spans: this pass never rejects a page for grammar a
  // browser accepted.
  try {
    return acorn.parse(source, {
      ecmaVersion: 'latest', sourceType,
      allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
      allowImportExportEverywhere: true, allowHashbang: true,
    });
  } catch { return null; }
}

// True when `node` is the sole argument of one of our own helper calls — the
// guard that makes `__vt$top(top)` survive a second pass instead of becoming
// `__vt$top(__vt$top(top))`. `top-level-patch.cjs` needed the same guard.
function isHelperArgument(node, parent) {
  return parent && parent.type === 'CallExpression' && parent.arguments.length === 1
    && parent.arguments[0] === node && parent.callee && parent.callee.type === 'Identifier'
    && JS_HELPERS.includes(parent.callee.name);
}

// True when `node` is the member being *called* — `stack.parent()`, `$('a').parent`. A wrapped callee
// loses its receiver: `__vt$parent(o.parent)()` calls the function with `this` unset, which is a worse
// failure than the read it was protecting (MediaWiki's bundle threw `undefined is not an object
// (evaluating 'this.length')` for exactly this, 2026-12-30, where the engine being replaced passed).
function isCallee(node, parent, grand) {
  if (!parent) return false;
  if ((parent.type === 'CallExpression' || parent.type === 'NewExpression') && parent.callee === node) return true;
  if (parent.type === 'TaggedTemplateExpression' && parent.tag === node) return true;
  // `o.parent?.()` parses as a ChainExpression around the call, so the call is the grandparent.
  return parent.type === 'ChainExpression' && !!grand
    && (grand.type === 'CallExpression' || grand.type === 'NewExpression'
        || grand.type === 'TaggedTemplateExpression')
    && (grand.callee === parent || grand.tag === parent);
}

function isCodeCall(node) {
  return node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier'
    && node.callee.name === '__vt$code';
}

// The receivers a browser document always defines. What stands before `?.` cannot be nullish
// when it is one of these names, so the chain cannot short-circuit and wrapping it is just a
// read — `window?.location.hash` stays virtualised like every other `window.location` read.
// (An undeclared name in a worker throws its ReferenceError from the same spot either way:
// `?.` never rescues an unbound binding, wrapped or not.)
const NEVER_NULLISH_RECEIVERS = new Set(['window', 'self', 'globalThis', 'document']);

// True when wrapping this optional member would break the short circuit the page wrote.
// `a?.location.b` evaluates to `undefined` when `a` is nullish — the whole chain is skipped.
// Wrapping it makes the next link read the *call's* result: `__vt$loc(undefined)` hands back
// `undefined` and `.b` throws where the page wrote none. That is not hypothetical: ChatGPT's
// geolocation module reads `x()?.location.locationAccuracy`, `x()` is nullish on every page
// without the `oai-ll` cookie, and the wrapped read was a TypeError that unmounted the React
// root — the composer never mounted (2026-12-30, from the bytes the door served for
// ChatGPT's own bundle against the same file fetched direct). So an
// optional link that can short-circuit and whose next link is not optional is left as written;
// the leak that reopens (a window reached through `?.`) is rarer than the crash it prevents,
// and is the behavior from before the member rule existed. `a?.location?.b` stays wrapped: the
// `?.b` travels in the source text after the wrap, so the wrapped value is only ever read
// optionally, and the helper passes nullish through unchanged.
function wrapBreaksShortCircuit(node, parent) {
  if (!parent || !node.optional) return false;
  if (node.object.type === 'Identifier' && NEVER_NULLISH_RECEIVERS.has(node.object.name)) return false;
  // Only a member link can be reached here: a call with this member as its callee is
  // already answered by `isCallee`, before this guard runs.
  return parent.type === 'MemberExpression' && parent.object === node && !parent.optional;
}

// The body of a `Function(...)` sink: wrap the last argument, which is the
// only part that can carry a URL. Zero arguments, or a spread tail, or a body
// already wrapped — no edit.
function functionSink(node) {
  if (node.arguments.length === 0) return null;
  const last = node.arguments[node.arguments.length - 1];
  if (last.type === 'SpreadElement' || isCodeCall(last)) return null;
  return {start: last.start, end: last.end, prefix: '__vt$code(', suffix: ')'};
}

// One node, one answer: null (leave it), a replacement (`text`), or a wrap
// (`prefix`/`suffix` around the same span, so edits nested inside survive).
function decide(node, parent, grand, {baseUrl, resolve}) {
  if (node.type === 'Identifier') {
    const helper = Object.hasOwn(NAMES, node.name) ? NAMES[node.name] : null;
    if (!helper || !parent) return null;
    // `a.location` / `a?.location`: a property name is not a read of the name.
    if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return null;
    // `{location: 1}`, `location() {}`, `class { location = 1 }`: keys, ditto.
    if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition')
      && parent.key === node && !parent.computed) return null;
    // `{location}` in a literal is a read wearing a key; in a pattern it binds.
    // A pattern binds on its value side whatever the shape — `{location}` and
    // `{from: location}` are both targets — and CodeMirror's minified
    // `({index, _parent: parent} = this._tree)` is the renamed one: wrapping it made
    // the whole file fail to parse (`Assigning to rvalue`), which cost the editor.
    if (parent.type === 'Property' && parent.value === node && grand && grand.type === 'ObjectPattern') return null;
    if (parent.type === 'Property' && parent.shorthand && parent.value === node) {
      return {start: node.start, end: node.end, text: node.name + ': ' + helper + '(' + node.name + ')'};
    }
    // Binding positions: the name is being introduced, not read.
    if (parent.type === 'VariableDeclarator' && parent.id === node) return null;
    if (parent.type === 'CatchClause' && parent.param === node) return null;
    if (parent.type === 'RestElement' || parent.type === 'ArrayPattern' || parent.type === 'ObjectPattern') return null;
    if (parent.type === 'AssignmentPattern' && parent.left === node) return null;
    // Arrow parameters are the one function shape the `FUNCTION_TYPES` spelling misses — and
    // wrapping one is not a wrong value but a parse error the whole script pays for, measured
    // 2026-12-30 on adobe.com: `(location) =>` came out of the door as `(__vt$loc(location)) =>`
    // and the page died with "Unexpected token '('. Expected a parameter pattern or a ')' in
    // parameter list". The `params` guard is the same accident one step away in the other
    // direction: a class's superclass *is* a read, and `ClassDeclaration` has no `params` to ask
    // (`class X extends location {}` used to throw out of `decide` itself).
    if ((FUNCTION_TYPES.test(parent.type) || parent.type === 'ArrowFunctionExpression')
      && (parent.id === node || (parent.params || []).includes(node))) return null;
    if ((parent.type === 'ForInStatement' || parent.type === 'ForOfStatement') && parent.left === node) return null;
    if (/^Import.*Specifier$/.test(parent.type) || parent.type === 'ExportSpecifier') return null;
    if (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') return null;
    // `typeof top` must stay safe where `top` does not exist (a worker);
    // `delete location` is a property question, not a read.
    if (parent.type === 'UnaryExpression' && (parent.operator === 'typeof' || parent.operator === 'delete')) return null;
    if (parent.type === 'UpdateExpression') return null;   // `top++` is nobody's location write
    if (isHelperArgument(node, parent)) return null;
    // An assignment target: `location = v` means `location.href = v`, and the
    // `.href` form carries compound and logical assignment with it
    // (`location += '/x'`). `top = x` is not this pass's to interpret.
    if ((parent.type === 'AssignmentExpression' || parent.type === 'LogicalExpression') && parent.left === node) {
      if (node.name !== 'location') return null;
      return {start: node.start, end: node.end, text: helper + '(' + node.name + ').href'};
    }
    return {start: node.start, end: node.end, text: helper + '(' + node.name + ')'};
  }

  // `window.location`, which is the same leak through a door the runtime cannot lock. A bare
  // `location` is a *binding*, so an edit can wrap the name and the helper sees whatever the name
  // holds; `location` on the window is a property the browser refuses to make anything else. Not
  // just the property — its *attributes* too: they are own, non-configurable accessors on the
  // `Location` instance, and `Location.prototype` has nothing on it (measured in WebKit:
  // `Object.defineProperty(window.location,'pathname',…)` throws "Attempting to change the getter
  // of an unconfigurable property", and defining `pathname` on the prototype changes nothing). So
  // there is no accessor to patch and no shim can intercept the read: the read itself has to be
  // edited. `__vt$loc(window.location).pathname`, and `.href = …` when the member is the target,
  // which is what keeps the result a valid left-hand side (`window.location = '…'` navigates).
  //
  // The read rule takes **any** receiver, and that is the whole point of it. A page reaches its
  // own window through whatever name minification left it with, and a textual engine cannot know
  // that `v` is the window — but it does not have to: the helper answers by identity, so
  // `__vt$loc(v.location)` returns the realm's location when `v` is a window of any name and hands
  // back the value untouched when it is not (`state.location`, a stored `URL`, an iframe's own
  // location, all pass straight through). Guessing the receiver would have needed scope analysis;
  // testing the value needed the helper we already had.
  //
  // This is the gap that cost GitHub its page. Its router is TanStack's, and TanStack builds the
  // initial location from `${v.location.pathname}${v.location.search}${v.location.hash}` — an
  // aliased window, so `window.location` alone would not have caught it: the router matched 1 route
  // where plain WebKit matches 4 and hydrated nothing (557 keyed elements against 2337, frozen over
  // 80 s, no error anywhere; measured 2026-12-30). The engine this replaces does not have the
  // problem, for the reason its page is a Proxy: `location` on a sandbox window is an ordinary
  // property there, and any name for the window is the same sandbox.
  if (node.type === 'MemberExpression' && !node.computed && node.property
    && node.property.name === 'location' && node.object) {
    // `typeof`/`delete` ask about the property rather than read the address — `delete
    // window.location` is a page testing whether the location can go away, and wrapping it would
    // answer "yes" on a browser that says no — and `window.location++` is nobody's navigation.
    if (parent && ((parent.type === 'UnaryExpression' && /^(?:typeof|delete)$/.test(parent.operator))
      || parent.type === 'UpdateExpression')) return null;
    if (isHelperArgument(node, parent)) return null;   // `__vt$loc(window.location)`, one pass ago
    if (isCallee(node, parent, grand)) return null;    // `history.location()` is somebody's own method
    if (wrapBreaksShortCircuit(node, parent)) return null;   // `a?.location.b` short-circuits; a call result cannot
    if (parent && (parent.type === 'AssignmentExpression' || parent.type === 'LogicalExpression')
      && parent.left === node) {
      if (!(node.object.type === 'Identifier' && LOCATION_WRITE_RECEIVERS.has(node.object.name))) return null;
      return {start: node.start, end: node.end, prefix: '__vt$loc(', suffix: ').href'};
    }
    return {start: node.start, end: node.end, prefix: '__vt$loc(', suffix: ')'};
  }

  // A `.top` or `.parent` read belongs with `.location` rather than with `href`, for a reason only
  // visible from the browser: on a realm window `top` is an own, **non-configurable** accessor —
  // `Object.defineProperty(window,'top',{get…})` throws "Attempting to change configurable attribute of
  // unconfigurable property" (measured in WebKit) — so there is no accessor for the realm shim to install
  // and the read itself has to be edited, exactly as with the `location` above it. `parent` is own but
  // configurable, so a shim *could* get in front of it; none does, and the rewrite is where this family
  // already lives. The measured cost of leaving the member spelling out is pdf.js: `isViewerEmbedded:
  // window.parent !== window` is how the viewer decides whether it may rename the document, so a PDF kept
  // the viewer's own title here where the engine being replaced and a plain browser both show the file's
  // name (measured 2026-12-30, on the same page). The bare rule already answered that correctly
  // (`__vt$parent(window.parent) === window` measures true on a realm page); the member spelling simply
  // never reached it. And the wrap stays as honest as the bare one, because the helper decides by
  // identity: a document below the tab root has a `parent` that is not the root's, and is handed back.
  if (node.type === 'MemberExpression' && !node.computed && node.property
    && (node.property.name === 'top' || node.property.name === 'parent') && node.object) {
    // Asking about the property rather than reading the frame (`typeof window.parent`, and a page
    // *storing* a window into `node.parent = w`) is not a read of where this document sits.
    if (parent && ((parent.type === 'UnaryExpression' && /^(?:typeof|delete)$/.test(parent.operator))
      || parent.type === 'UpdateExpression')) return null;
    if (isHelperArgument(node, parent)) return null;   // `__vt$parent(window.parent)`, one pass ago
    if (isCallee(node, parent, grand)) return null;    // `stack.parent()` is a method, and a wrapped callee has no `this`
    if (wrapBreaksShortCircuit(node, parent)) return null;   // `a?.parent.frames` short-circuits; a call result cannot
    if (parent && (parent.type === 'AssignmentExpression' || parent.type === 'LogicalExpression')
      && parent.left === node) return null;
    return {start: node.start, end: node.end,
      prefix: node.property.name === 'top' ? '__vt$top(' : '__vt$parent(', suffix: ')'};
  }

  // `import.meta.url` is the module's own address, and the page must read the
  // site's address; the server knows it, so this one edit needs no helper.
  // `import.meta` alone, or `import.meta["url"]`, are runtime questions.
  if (node.type === 'MetaProperty' && baseUrl && node.meta && node.meta.name === 'import'
    && parent && parent.type === 'MemberExpression' && !parent.computed && parent.object === node
    && parent.property && parent.property.name === 'url')
    return {start: parent.start, end: parent.end, text: JSON.stringify(baseUrl)};

  // A static `import … from "…"`, `export … from "…"` or side-effect `import "…"` names a module
  // the browser fetches **itself**, before one line of the page's code runs — so this one is not a
  // runtime question a shim can answer, and the specifier has to leave this pass as an address the
  // browser can request. The relative case is the quiet one that makes it worth doing: a module's
  // own address is a proxy URL with the site's URL at the end of its path, so `./other.js` happens
  // to resolve to the right destination by accident — while an absolute specifier is fetched
  // exactly as written, which is how the fixture's `#module` came to ask an HTTPS realm for
  // `http://c.source-three.test/module.js` and be refused it as mixed content (measured 2026-12-30).
  // A *bare* specifier stays bare: applying an import map is the browser's job, and
  // `module-specifier.cjs` — the rule three of the old engine's module patches already run — says
  // keep bare names bare.
  if (STATIC_SPECIFIER.test(node.type) && node.source && node.source.type === 'Literal'
    && typeof node.source.value === 'string' && typeof resolve === 'function') {
    const specifier = normalizeModuleSpecifier(node.source.value);
    if (!specifier) return null;
    const resolved = resolve(specifier);
    if (!resolved || resolved === node.source.value) return null;
    return {start: node.source.start, end: node.source.end, text: JSON.stringify(resolved)};
  }

  if (node.type === 'ImportExpression' && node.source) {
    const arg = node.source;
    if (arg.type === 'CallExpression' && arg.callee && arg.callee.type === 'Identifier'
      && arg.callee.name === '__vt$moduleUrl') return null;   // already wrapped
    if (arg.type === 'Literal' && typeof arg.value === 'string' && typeof resolve === 'function') {
      const resolved = resolve(arg.value);
      // Declined, or already an answer this builder gave: leave the literal be.
      if (!resolved || resolved === arg.value) return null;
      return {start: arg.start, end: arg.end, text: JSON.stringify(resolved)};
    }
    // Not a literal the server could resolve: the helper resolves it at run
    // time, against the same base — embedded, because a chunk loader inside a
    // worker has no document to fall back to.
    return {start: arg.start, end: arg.end, prefix: '__vt$moduleUrl(', suffix: ', ' + JSON.stringify(baseUrl || '') + ')'};
  }

  // The sinks. `eval(x)` keeps its callee, so it stays a *direct* eval —
  // only the string is handed to the helper, which rewrites realm URLs inside
  // it or returns it as written. `window.eval(x)` is a member call and stays.
  if (node.type === 'CallExpression' || node.type === 'NewExpression') {
    const callee = node.callee;
    if (!callee || callee.type !== 'Identifier') return null;
    if (callee.name === 'Function') return functionSink(node);
    if (node.type === 'CallExpression' && callee.name === 'eval') {
      if (node.arguments.length !== 1) return null;
      const arg = node.arguments[0];
      if (arg.type === 'SpreadElement' || isCodeCall(arg)) return null;
      return {start: arg.start, end: arg.end, prefix: '__vt$code(', suffix: ')'};
    }
  }
  return null;
}

function collect(ast, source, options) {
  const edits = [];
  (function visit(node, parent, grand) {
    const edit = decide(node, parent, grand, options);
    if (edit) edits.push(edit);
    for (const key of Object.keys(node)) {
      if (key === 'type') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) visit(item, node, parent);
      } else if (isNode(value)) visit(value, node, parent);
    }
  })(ast, null, null);
  return edits;
}

// Edits are disjoint or nested (a wrap around the argument it wraps), never
// partially overlapping, so a recursive render applies them outermost-first
// with the nested text spliced into the wrap.
function applyEdits(source, edits) {
  if (!edits.length) return source;
  // Outer before inner at equal starts; a wrap before a replacement that
  // shares its span (`import(import.meta.url)`), so the replacement lands
  // inside the wrap instead of swallowing it.
  edits.sort((a, b) => a.start - b.start || b.end - a.end
    || (a.text === undefined ? 0 : 1) - (b.text === undefined ? 0 : 1));
  return render(source, edits, 0, source.length);
}

function render(source, edits, lo, hi) {
  let out = '', pos = lo, i = 0;
  while (i < edits.length) {
    const edit = edits[i];
    let j = i + 1;
    while (j < edits.length && edits[j].start < edit.end) j++;
    out += source.slice(pos, edit.start);
    // A wrap must not glue onto the word before it: minified `return(0,r.H)().location`
    // starts its span at `(`, and inserting `__vt$loc(` there made the lexer read one
    // identifier `return__vt$loc` (live.com, 2026-12-30). A space between a keyword and
    // the expression that follows it is always free.
    if (edit.start > 0 && /[\w$]/.test(source[edit.start - 1])) out += ' ';
    out += edit.text !== undefined ? edit.text
      : edit.prefix + render(source, edits.slice(i + 1, j), edit.start, edit.end) + edit.suffix;
    pos = edit.end;
    i = j;
  }
  return out + source.slice(pos, hi);
}

function rewriteJs(source, {sourceType = 'script', baseUrl = null, resolve = null} = {}) {
  if (!source || typeof source !== 'string') return source;
  // A script that never mentions one of the named constructs needs no parse:
  // this test is cheap and the parse is not. `export` is on the list because a
  // barrel file — `export * from "./a.js"` — carries a specifier and none of the
  // other names.
  if (!/\b(?:location|top|parent|eval|Function|import|export)\b/.test(source)) return source;
  let ast = parseScript(source, sourceType);
  if (!ast && sourceType !== 'module') ast = parseScript(source, 'module');
  if (!ast) return source;   // grammar the vendored parser predates: untouched, not a 500
  return applyEdits(source, collect(ast, source, {baseUrl, resolve}));
}

module.exports = {rewriteJs, JS_HELPERS, LOCATION_WRITE_RECEIVERS};
