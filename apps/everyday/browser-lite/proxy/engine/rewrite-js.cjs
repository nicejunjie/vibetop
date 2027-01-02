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
//   location       → __vt$loc(location)     assignment: __vt$ref(()=>location,$=>location=$).v = …
//   v.location     → __vt$loc(v.location)   any receiver; assignment: __vt$win(v).location = …
//   top / parent   → __vt$top(top) / __vt$parent(parent)
//   v[expr]        → __vt$get(v[expr])      when the key could spell one of the three names;
//                                            assignment through a computed key: __vt$win(v)[expr] = …
//   {location} = v → {location} = __vt$win(v)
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
// Member access other than the three names — `a.href`, `a.action` — which the realm shim answers
// at runtime. The three are own, non-configurable accessors on a window (`location` and `top`), so
// a rewrite is the only surface there is. Every rule is decided by *value*: the read is wrapped
// whatever its receiver is called, and the helper hands back anything that is not this window's own.
// That is what makes minified aliases, shadowed names and obfuscated keys one case instead of three.
//
// A write through a key that is a plain name into something that is not one (`m[i][j] = v`): half of
// every array loop. `a[k] = v` gets a test instead of a call (`guardReceiver`). Values captured *before* the rewrite reaches them
// (`Reflect.get(window, 'location')`, a property descriptor's getter) are also out of reach. **Bare**
// module specifiers (`import {x} from 'chalk'`) —
// an import map is the browser's to apply, and rewriting the name would take that
// decision away; `module-specifier.cjs`, which the old engine's module patches run,
// is what says keep bare names bare. (Absolute and relative specifiers *are* on the
// list now: the browser fetches them itself, and an absolute one is fetched exactly
// as written.) `import.meta` besides `.url`. Binding positions, which introduce a name
// rather than read one. `typeof`/`delete` of a name — `typeof top` in
// a dedicated worker must stay `typeof` to be safe at all. And a parse failure
// of any kind, which is the whole script unchanged.

const acorn = require('./vendor/acorn.js');
// Lite's own rule for what a module specifier even is, shared with the old engine's module patches
// (`modern-script-patch.cjs`, `worker-origin-patch.cjs`, `worker-module-runtime.cjs`) so that one
// question — is `chalk` a URL? — has one answer in this product. The engine's independence rule is
// about the engine it replaces, not about Lite's own modules, and this is the same kind of sharing
// that put `realm-host.js` in the client bundle.
const {normalizeModuleSpecifier} = require('../module-specifier.cjs');

// The globals the rewritten text names; the client bundle owes all of them.
const JS_HELPERS = ['__vt$loc', '__vt$top', '__vt$parent', '__vt$get', '__vt$win', '__vt$ref', '__vt$moduleUrl', '__vt$code', '__vt$to'];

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

// True when `node` is what one of our own helper calls was given first — the
// guard that makes `__vt$top(top)` survive a second pass instead of becoming
// `__vt$top(__vt$top(top))`. `top-level-patch.cjs` needed the same guard.
function isHelperArgument(node, parent, grand) {
  // `__vt$loc(a?.location)`: the optional chain puts a ChainExpression in between.
  if (parent && parent.type === 'ChainExpression') [node, parent] = [parent, grand];
  return !!parent && parent.type === 'CallExpression' && parent.arguments[0] === node && parent.callee && parent.callee.type === 'Identifier'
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

function isHelperCall(node, name) {
  return !!node && node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier'
    && node.callee.name === name;
}
// The same names with nothing behind them, for a scope that has no window and never gets the
// bundle: an audio or paint worklet runs served scripts, and a missing helper there is a
// ReferenceError on its first statement.
const WORKLET_PRELUDE = 'globalThis.__vt$loc||(globalThis.__vt$loc=globalThis.__vt$top=globalThis.__vt$parent='
  + 'globalThis.__vt$get=globalThis.__vt$win=globalThis.__vt$moduleUrl=globalThis.__vt$code=globalThis.__vt$to=v=>v,'
  + 'globalThis.__vt$ref=(g,s)=>({get v(){return g()},set v(x){s(x)}}));';

const isCodeCall = node => isHelperCall(node, '__vt$code');

// True when `node` stands where a value is *stored* rather than read, in any of the shapes the
// grammar has for that. A call cannot sit in one: wrapping `[a.parent, b] = pair` produced a file
// that does not parse, which costs the page the whole script and not one read.
//
// `LogicalExpression` is deliberately absent. `window.location || {}` is a read of the location —
// ESTree spells the assigning forms (`||=`) as an `AssignmentExpression` — and treating it as a
// write handed the page `location.href`, a string, whose `.pathname` is undefined.
function isStored(node, parent, grand) {
  if (!parent) return false;
  switch (parent.type) {
    case 'AssignmentExpression': case 'AssignmentPattern':
    case 'ForInStatement': case 'ForOfStatement': return parent.left === node;
    case 'ArrayPattern': case 'RestElement': return true;
    case 'Property': return parent.value === node && !!grand && grand.type === 'ObjectPattern';
    default: return false;
  }
}

// A question about the property itself, or a nonsense increment: neither reads the value. The
// operator can stand one link up, because `delete a?.b` puts a ChainExpression in between.
function isPropertyQuestion(parent, grand) {
  const outer = parent && parent.type === 'ChainExpression' ? grand : parent;
  return !!outer && (outer.type === 'UpdateExpression'
    || (outer.type === 'UnaryExpression' && (outer.operator === 'typeof' || outer.operator === 'delete')));
}

// The receivers a browser document always defines. What stands before `?.` cannot be nullish
// when it is one of these names, so that link never short-circuits.
const NEVER_NULLISH_RECEIVERS = new Set(['window', 'self', 'globalThis', 'document']);

// True when some `?.` at or below this link can end the chain early. A parenthesised chain is a
// ChainExpression node of its own, and what is outside the parentheses is not skipped with it.
function canShortCircuit(node) {
  for (let link = node; link; link = link.type === 'MemberExpression' ? link.object : link.callee) {
    if (link.type !== 'MemberExpression' && link.type !== 'CallExpression') return false;
    if (!link.optional) continue;
    const receiver = link.type === 'MemberExpression' ? link.object : null;
    if (!(receiver && receiver.type === 'Identifier' && NEVER_NULLISH_RECEIVERS.has(receiver.name))) return true;
  }
  return false;
}

// Wrap a member read in `helper(…)`, keeping the short circuit the page wrote.
//
// `a?.location.b` skips the whole chain when `a` is nullish. Wrapped, the next link reads the
// *call's* `undefined` and throws: ChatGPT's geolocation module reads
// `x()?.location.locationAccuracy` with `x()` nullish on every page without the `oai-ll` cookie, and
// that one TypeError unmounted its React root (2026-12-30). So the next link is made optional too —
// `__vt$loc(a?.location)?.b` — which answers `undefined` for exactly the chains the page would have
// skipped. The `?.` has to be written against the link that follows, so where a comment or a line
// break stands in between the read is left as written rather than guessed at.
function wrapRead(node, parent, helper, source) {
  let suffix = ')';
  if (parent && parent.type === 'MemberExpression' && parent.object === node && !parent.optional
    && canShortCircuit(node)) {
    if (source[node.end] === '.') suffix = ')?';
    else if (source[node.end] === '[') suffix = ')?.';
    else return null;
  }
  return {start: node.start, end: node.end, prefix: helper + '(', suffix};
}

// Hand an expression to a helper. The parentheses of `(a, b)` are not part of its node, so the call's
// own would turn it into two arguments and the helper would answer with the first: ChatGPT's composer
// read its state out of `{moderation: m} = (t = id, …, state)`, got the id, and crashed.
function wrapWhole(node, helper, suffix = ')') {
  const several = node.type === 'SequenceExpression';
  return {start: node.start, end: node.end, prefix: helper + (several ? '((' : '('), suffix: (several ? ')' : '') + suffix};
}

// Store *through* the object: `__vt$win(v).location = url`. The helper answers `v` itself for
// anything that is not this window or its document, so `state.location = next` still replaces a
// property on the page's own object, and an aliased window still navigates.
function wrapReceiver(object) {
  if (object.type === 'Super' || isHelperCall(object, '__vt$win')) return null;
  return wrapWhole(object, '__vt$win');
}

// `a[k] = v`, every array loop's own line, and how shopee.com's guard script says `window.location = url`
// (its interpreter keeps both in registers). Asking the key costs nothing in compiled code, where a call
// for each write would. Only for `a` and `a.b`, which can be written twice. A line that begins with `(`
// would go on from a line before it that has no semicolon; one that begins with `void` cannot.
function guardReceiver(node, source, lineStarts) {
  for (let from = node.object; from.type !== 'Identifier' && from.type !== 'ThisExpression'; from = from.object)
    if (from.type !== 'MemberExpression' || from.computed || from.optional || from.property.type !== 'Identifier'
      || Object.hasOwn(NAMES, from.property.name)) return null;
  const from = source.slice(node.object.start, node.object.end);
  if (/^(?:location|top|parent|arguments)\b/.test(from)) return null;
  return {start: node.object.start, end: node.object.end, text: (lineStarts.has(node.object.start) ? 'void 0,' : '')
    + '(' + node.property.name + '==="location"?__vt$win(' + from + '):' + from + ')'};
}

// `window[0]` and `frames.preview` are a child's window, reached without `contentWindow`. A frame the
// page made has the browser's own `fetch` in it until somebody hands it Lite's (BBC's ad script goes
// looking for exactly that, 2026-12-31), and `get` is where a value is recognised as a window.
function isFrameRead(node, kind) {
  const from = node.object;
  if (from.type === 'Identifier' ? from.name === 'frames' : from.type === 'MemberExpression' && !from.computed && from.property.name === 'frames')
    return kind !== 'length';
  return node.computed && kind === 'number' && from.type === 'Identifier' && /^(?:window|self|top|parent)$/.test(from.name);
}

// What a computed key can be told to be without running it. `'number'` is never one of the three
// names; `'unknown'` might be, and a string literal says so itself.
const ARITHMETIC = new Set(['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>']);
function keyKind(key, counters) {
  if (key.type === 'Literal') return typeof key.value === 'string' ? key.value : 'number';
  if (key.type === 'UpdateExpression') return 'number';
  if (key.type === 'UnaryExpression') return key.operator === 'typeof' ? 'unknown' : 'number';
  if (key.type === 'BinaryExpression') {
    if (ARITHMETIC.has(key.operator)) return 'number';
    // `i + 1`: whatever `i` is, no name on the list ends in a digit.
    if (key.operator === '+' && key.right.type === 'Literal' && typeof key.right.value === 'number') return 'number';
  }
  if (key.type === 'Identifier' && counters.has(key.name)) return 'number';
  return 'unknown';
}

// The names a loop counts with: `for (…; i < n; i++)`, `while (n--)`. A read indexed by one inside
// that loop is an array walk, and it is the one place where a call per read would be felt.
function loopCounters(node) {
  const names = [];
  (function find(part) {
    if (!isNode(part) || FUNCTION_TYPES.test(part.type) || part.type === 'ArrowFunctionExpression') return;
    if (part.type === 'UpdateExpression' && part.argument.type === 'Identifier') names.push(part.argument.name);
    for (const key of Object.keys(part)) {
      const value = part[key];
      if (Array.isArray(value)) value.forEach(find); else if (isNode(value)) find(value);
    }
  })({type: 'Loop', test: node.test, update: node.update});
  return names;
}

// True when a destructuring pattern takes one of the three names off its source. A rest element
// needs the source's own keys, which the stand-in does not list, so such a pattern is left alone.
function patternTakesName(pattern) {
  return pattern.type === 'ObjectPattern' && !pattern.properties.some(part => part.type === 'RestElement')
    && pattern.properties.some(part => !part.computed
      && Object.hasOwn(NAMES, part.key.type === 'Identifier' ? part.key.name : String(part.key.value)));
}

// The body of a `Function(...)` sink: wrap the last argument, which is the
// only part that can carry a URL. Zero arguments, or a spread tail, or a body
// already wrapped — no edit.
function functionSink(node) {
  if (node.arguments.length === 0) return null;
  const last = node.arguments[node.arguments.length - 1];
  if (last.type === 'SpreadElement' || isCodeCall(last)) return null;
  return wrapWhole(last, '__vt$code');
}

// One node, one answer: null (leave it), a replacement (`text`), or a wrap
// (`prefix`/`suffix` around the same span, so edits nested inside survive).
function decide(node, parent, grand, {baseUrl, resolve, source, counters, lineStarts, scopes}) {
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
    if (isHelperArgument(node, parent, grand)) return null;
    // `location = v` navigates only when the name still means the window's own location. A
    // page's `let location;` … `location = next` is an ordinary variable, and `__vt$loc(location).href = …`
    // threw on it before it held anything — so the target is a pair of closures over the *binding*,
    // and the helper asks which one it is when the store happens. Compound forms read and write
    // through the same pair. `top = x` is not this pass's to interpret.
    //
    // What a local one holds does not tell it from the window's: Fathom's counter has
    // `var a, location = window.location; …; location = a`, and by value that was a navigation, on
    // every page view (esri.com loaded itself without end). So this one question is asked of the scopes.
    if (parent.type === 'AssignmentExpression' && parent.left === node) {
      if (node.name !== 'location' || declaredWithin(node.name, scopes)) return null;
      return {start: node.start, end: node.end, text: '__vt$ref(()=>location,$=>location=$).v'};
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
  //
  // `top` and `parent` are the same family: `top` is non-configurable too, and pdf.js decides
  // whether it may rename the document with `window.parent !== window` (measured 2026-12-30).
  //
  // A **computed** key is the same read spelled at run time, and an obfuscator spells every one that
  // way: AWS WAF's challenge reads `window[_0x4aa7c0(0x1a3)][…]` to find the host it scopes its
  // token to, was told the realm host, and set a cookie for `.bl-u1000-….` that no site could
  // accept — amazon.com reloaded its challenge until it gave up, a blank page (2026-12-31).
  if (node.type === 'MemberExpression' && node.object) {
    const kind = node.computed ? keyKind(node.property, counters)
      : node.property.type === 'Identifier' ? node.property.name : 'number';
    const named = kind !== 'unknown' && Object.hasOwn(NAMES, kind);
    const framed = !named && isFrameRead(node, kind);
    if (!named && !framed && !(node.computed && kind === 'unknown')) return null;
    if (isPropertyQuestion(parent, grand)) return null;
    if (isStored(node, parent, grand)) {
      if (framed || (named && kind !== 'location')) return null;
      if (!named && node.property.type === 'Identifier')
        return parent.type === 'AssignmentExpression' && parent.operator === '=' ? guardReceiver(node, source, lineStarts) : null;
      return wrapReceiver(node.object);
    }
    if (isHelperArgument(node, parent, grand)) return null;   // `__vt$loc(window.location)`, one pass ago
    if (isCallee(node, parent, grand)) return null;    // `stack.parent()`: a wrapped callee has no `this`
    // Neither can be the window, and `arguments[k]` is hot.
    if (!named && (node.object.type === 'ArrayExpression'
      || (node.object.type === 'Identifier' && node.object.name === 'arguments'))) return null;
    return wrapRead(node, parent, named ? NAMES[kind] : '__vt$get', source);
  }

  // `const {location} = window`: the names are taken by the pattern, so there is no read to wrap —
  // the *source* is handed over as something that answers them.
  {
    const [pattern, from] = node.type === 'VariableDeclarator' ? [node.id, node.init]
      : node.type === 'AssignmentPattern' || (node.type === 'AssignmentExpression' && node.operator === '=')
        ? [node.left, node.right] : [null, null];
    if (pattern && from && patternTakesName(pattern) && !isHelperCall(from, '__vt$win'))
      return wrapWhole(from, '__vt$win');
  }

  // `import.meta.url` is the module's own address, and the page must read the
  // site's address; the server knows it, so this one edit needs no helper.
  // `import.meta` alone, or `import.meta["url"]`, are runtime questions.
  if (node.type === 'MetaProperty' && baseUrl && node.meta && node.meta.name === 'import'
    && parent && parent.type === 'MemberExpression' && !parent.computed && parent.object === node
    && parent.property && parent.property.name === 'url')
    return {start: parent.start, end: parent.end, text: JSON.stringify(baseUrl)};
  // `import.meta.resolve(x)` looks `x` up in the import map and answers an address: the map is
  // written in proxy addresses and the page reads site ones, so both ends are translated.
  if (node.type === 'MetaProperty' && node.meta && node.meta.name === 'import'
    && parent && parent.type === 'MemberExpression' && !parent.computed && parent.object === node
    && parent.property && parent.property.name === 'resolve')
    return {start: parent.start, end: parent.end, prefix: '__vt$moduleUrl(', suffix: ',' + JSON.stringify(baseUrl || '') + ')'};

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
      // A bare name is the import map's, here as in a static import.
      const resolved = normalizeModuleSpecifier(arg.value) && resolve(arg.value);
      // Declined, or already an answer this builder gave: leave the literal be.
      if (!resolved || resolved === arg.value) return null;
      return {start: arg.start, end: arg.end, text: JSON.stringify(resolved)};
    }
    // Not a literal the server could resolve: the helper resolves it at run
    // time, against the same base — embedded, because a chunk loader inside a
    // worker has no document to fall back to.
    return wrapWhole(arg, '__vt$moduleUrl', ', ' + JSON.stringify(baseUrl || '') + ')');
  }

  // The sinks. `eval(x)` keeps its callee, so it stays a *direct* eval — only the string is handed
  // to the helper, which runs this same pass over it. `(0, eval)(x)` and `window.eval(x)` are the
  // two spellings of an indirect one.
  if (node.type === 'CallExpression' || node.type === 'NewExpression') {
    const addressee = node.type === 'CallExpression' && messageTarget(node.callee);
    if (addressee) return addressee.type === 'SequenceExpression' ? wrapWhole(addressee, '__vt$to')
      : wrapRead(addressee, node.callee, '__vt$to', source);
    const sink = sinkName(node.callee);
    if (sink === 'Function') return functionSink(node);
    if (node.type === 'CallExpression' && sink === 'eval') {
      if (node.arguments.length !== 1) return null;
      const arg = node.arguments[0];
      if (arg.type === 'SpreadElement' || isCodeCall(arg)) return null;
      return wrapWhole(arg, '__vt$code');
    }
  }
  return null;
}

// The object of `w.postMessage(…)`. The browser says a message came from the window whose function
// made the call, and another window's patched `postMessage` is that window's function: a frame that
// wrote to its parent was announced as the parent itself. `__vt$to` answers with the caller's own.
function messageTarget(callee) {
  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.name !== 'postMessage') return null;
  const to = callee.object;
  if (to.type === 'Super' || to.type === 'ThisExpression' || isHelperCall(to, '__vt$to')) return null;
  return to.type === 'Identifier' && /^(?:self|window|globalThis)$/.test(to.name) ? null : to;
}

function sinkName(callee) {
  if (!callee) return null;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'SequenceExpression') return sinkName(callee.expressions[callee.expressions.length - 1]);
  if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier'
    && NEVER_NULLISH_RECEIVERS.has(callee.object.name)) return callee.property.name;
  return null;
}

// Is `name` a variable of one of these nested nodes, rather than the window's? At the top of a
// classic script `var location` *is* the window's; a module's is its own.
function declaredWithin(name, scopes) {
  const binds = pattern => !!pattern && (pattern.type === 'Identifier' ? pattern.name === name
    : pattern.type === 'ObjectPattern' ? pattern.properties.some(item => binds(item.value || item.argument))
      : pattern.type === 'ArrayPattern' ? pattern.elements.some(binds)
        : pattern.type === 'AssignmentPattern' ? binds(pattern.left)
          : pattern.type === 'RestElement' && binds(pattern.argument));
  const declares = (node, kinds) => !!node && (node.type === 'VariableDeclaration'
    ? kinds.test(node.kind) && node.declarations.some(item => binds(item.id))
    : /^(?:Function|Class)Declaration$/.test(node.type) && binds(node.id));
  // `var` belongs to the whole function, however deep it is written.
  const hoists = node => {
    if (declares(node, /^var$/)) return true;
    if (/Function|^Class/.test(node.type)) return false;
    return Object.keys(node).some(key => {
      const value = node[key];
      return Array.isArray(value) ? value.some(item => isNode(item) && hoists(item)) : isNode(value) && hoists(value);
    });
  };
  return scopes.some(scope => {
    if (/Function/.test(scope.type))
      return scope.params.some(binds) || scope.type === 'FunctionExpression' && binds(scope.id) || hoists(scope.body);
    if (scope.type === 'ClassExpression') return binds(scope.id);
    if (scope.type === 'CatchClause') return binds(scope.param);
    if (/^For/.test(scope.type)) return declares(scope.init || scope.left, /./);
    const body = scope.type === 'SwitchStatement' ? scope.cases.flatMap(item => item.consequent)
      : scope.type === 'BlockStatement' || scope.type === 'StaticBlock' || scope.type === 'Program' && scope.sourceType === 'module' ? scope.body : [];
    return body.some(item => declares(item, /./) || /^Export/.test(item.type) && declares(item.declaration, /./));
  });
}

function collect(ast, source, options) {
  const edits = [];
  // The head of a `new a.b.C()` callee. `new` takes the first call it meets as its own, so a wrap
  // there — `new __vt$top(top).Foo()` — constructs the *helper*; parentheses keep it a member read.
  const constructed = new Set();
  let counters = new Set();
  const lineStarts = new Set(), scopes = [];   // the nodes around the one being visited
  (function visit(node, parent, grand) {
    // The closures inside `__vt$ref(…)` are this pass's own output and name the binding on purpose.
    if (isHelperCall(node, '__vt$ref')) return;
    if (node.type === 'ExpressionStatement') lineStarts.add(node.start);
    const edit = decide(node, parent, grand, {...options, source, counters, lineStarts, scopes});
    if (edit) {
      if (constructed.has(node)) {
        if (edit.text !== undefined) edit.text = '(' + edit.text + ')';
        else { edit.prefix = '(' + edit.prefix; edit.suffix += ')'; }
      }
      edits.push(edit);
    }
    if (node.type === 'NewExpression')
      for (let link = node.callee; link.type === 'MemberExpression';) constructed.add(link = link.object);
    const outer = counters;
    scopes.push(node);
    if (FUNCTION_TYPES.test(node.type) || node.type === 'ArrowFunctionExpression') counters = new Set();
    else if (/^(?:For|While|DoWhile)Statement$/.test(node.type)) counters = new Set([...outer, ...loopCounters(node)]);
    for (const key of Object.keys(node)) {
      if (key === 'type') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) visit(item, node, parent);
      } else if (isNode(value)) visit(value, node, parent);
    }
    counters = outer;
    scopes.pop();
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

const WORTH_PARSING = /\b(?:location|top|parent|eval|Function|import|export|frames|postMessage)\b|\b(?:window|self)\s*\[|[\w$)\]]\s*\[(?!\s*[\d\]])/;

// Ad-Shield (yahoo.com and many news sites) empties the whole page when it finds its ads blocked or its
// own code changed. Lite does both. Its loader is one script, known by the address it reports to, and the
// page needs nothing from it. Next.js also carries it as data, inside a string of another script: there
// the quote before the address is escaped, and that script must run.
const isAdblockWall = source => source.includes('report.error-report.com') && /(?:^|[^\\])["'`]https:\/\/report\.error-report\.com/.test(source);

function rewriteJs(source, {sourceType = 'script', baseUrl = null, resolve = null} = {}) {
  if (!source || typeof source !== 'string') return source;
  if (isAdblockWall(source)) return '';
  // A script that never mentions one of the named constructs needs no parse: this test is cheap and
  // the parse is not. `export` is on the list because a barrel file — `export * from "./a.js"` —
  // carries a specifier and none of the other names; the bracket is a computed read, whose key may
  // spell any of them at run time.
  if (!WORTH_PARSING.test(source)) return source;
  let ast = parseScript(source, sourceType);
  if (!ast && sourceType !== 'module') ast = parseScript(source, 'module');
  if (!ast) return source;   // grammar the vendored parser predates: untouched, not a 500
  // The walk recurses, and a generated file can nest deeper than the stack: that is one missed
  // rewrite, never a 500.
  try { return applyEdits(source, collect(ast, source, {baseUrl, resolve})); }
  catch (error) { if (error instanceof RangeError) return source; throw error; }
}

module.exports = {rewriteJs, JS_HELPERS, WORKLET_PRELUDE};
