'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rewriteJs, JS_HELPERS } = require('./rewrite-js.cjs');

// The resolver marks what it was asked about and how the answer comes back —
// the `rewrite-css.test.js` trick — with one extra duty: it must answer its
// own output unchanged, because that is the resolver contract a real proxy-URL
// builder keeps (a proxy URL is already an address the browser can request),
// and the double-pass tests below depend on it. Like the real one it resolves
// against the script's own URL and proxies the answer.
const BASE = 'https://site.example/app/main.js';
const PROXY = spec => (/^P<.*>$/.test(spec) ? spec : 'P<' + new URL(spec, BASE).href + '>');
const run = (source, options) => rewriteJs(source, {baseUrl: BASE, resolve: PROXY, ...options});

test('the vendored parser is the file the header names', () => {
  // The provenance recorded in vendor/acorn.js: an upgrade replaces the file
  // and bumps this line, so a silent swap of parser copies is a test failure.
  assert.equal(require('./vendor/acorn.js').version, '8.19.2');
});

test('a bare location read becomes the realm location, and an assignment asks whose it is', () => {
  assert.equal(run('var here = location;'), 'var here = __vt$loc(location);');
  assert.equal(run('if (location.href) x();'), 'if (__vt$loc(location).href) x();');
  assert.equal(run('location = "/next";'), '__vt$ref(()=>location,$=>location=$).v = "/next";',
    'the binding decides: the window\'s location navigates, a page\'s own `let location` is stored');
  assert.equal(run('location.href = "/next";'), '__vt$loc(location).href = "/next";');
  assert.equal(run('location += "/x";'), '__vt$ref(()=>location,$=>location=$).v += "/x";',
    'compound assignment reads and writes through the same pair');
  assert.equal(run('f(location, location.hash);'), 'f(__vt$loc(location), __vt$loc(location).hash);');
});

test('storing into a variable called location is no navigation, whatever it holds', () => {
  const store = code => run(code).includes('__vt$ref(');
  for (const own of ['function f(){var a,location=window.location;location=a}', 'function f(location){location=1}', 'f=({location})=>{location=1}',
    'f=(a,[b,...location]=[])=>{location=1}', 'function f(){location=1;if(x){for(var location of y);}}', 'function f(){{let location=2;location=1}}',
    'try{}catch(location){location=1}', 'for(let location=0;;)location=1;', 'for(const x of y){function location(){}location=1}', 'switch(a){case 1:let location;default:location=1}',
    'function f(){var location;return()=>{class A{m(){location=1}}}}', '(function location(){location=1})'])
    assert.equal(store(own), false, own);
  for (const theirs of ['var location;location=1', 'function f(){{let location=2}location=1}', 'function f(){function g(){var location}location=1}', 'function f({location:a}){location=a}',
    'class A{m(){location=1}}', 'f=a=>location=a', 'try{}catch{location=1}', 'function f(){g({location:1});location=1}'])
    assert.equal(store(theirs), true, theirs);
  assert.equal(rewriteJs('let location=window.location;location=1;export{}', {sourceType: 'module'}).includes('__vt$ref('), false, 'a module has its own top');
});

test('top and parent are wrapped reads, and the weather.com loop is the fixture', () => {
  // The LiveIntent loop that grew an array until the tab ran out of memory
  // (top-level-patch.cjs): only the bare `top` is a free identifier here.
  assert.equal(run('for (o = window; o !== top; o = o.parent) a.push(o);'),
    'for (o = window; o !== __vt$top(top); o = __vt$parent(o.parent)) a.push(o);',
    'the member spelling is wrapped too, so the walk upward stops at the tab root either way');
  assert.equal(run('parent.postMessage(m, "*");'), '__vt$to(__vt$parent(parent)).postMessage(m, "*");');
  assert.equal(run('var t = top, p = parent;'), 'var t = __vt$top(top), p = __vt$parent(parent);');
});

test('a regex literal containing location is text', () => {
  assert.equal(run('var re = /=location/;'), 'var re = /=location/;');
  assert.equal(run('var re = /a\\/location/.test(s);'), 'var re = /a\\/location/.test(s);');
});

test('division that looks like a regex start is division', () => {
  // A scanner that reads `/ location /` as a regex skips the read; a parser
  // already knows the `/` after an operand divides.
  assert.equal(run('var r = a / location / 2;'), 'var r = a / __vt$loc(location) / 2;');
  assert.equal(run('var r = a / b / 2, here = location.href;'),
    'var r = a / b / 2, here = __vt$loc(location).href;');
});

test('a string "location" and a key location: are neither reads', () => {
  assert.equal(run('var s = "location";'), 'var s = "location";');
  assert.equal(run("var s = 'top' in window;"), "var s = 'top' in window;");
  assert.equal(run('var o = {location: 1, top: 2};'), 'var o = {location: 1, top: 2};');
  assert.equal(run('var o = {location() { return 1 }};'), 'var o = {location() { return 1 }};',
    'a method named location is a key too');
});

test('member access is not a bare read', () => {
  assert.equal(run('a.href; a["href"]; a?.href;'), 'a.href; a["href"]; a?.href;',
    'a property name is not a read of the name — that is what this test is about, and the three window'
      + 'properties with their own rules (`.location`, `.top`, `.parent`) are the exceptions');
  assert.equal(run('obj[location];'), '__vt$get(obj[__vt$loc(location)]);',
    'computed, the property really is a read of the name');
});

test('a .top or .parent read is the same family as .location, because a window cannot be patched', () => {
  // `top` and `parent` on a window are own, non-configurable accessors, so — exactly as with a
  // `Location`'s attributes — there is no accessor for the realm shim to install and the read itself
  // has to be edited. What that costs when it is not: pdf.js decides whether it may rename the
  // document with `isViewerEmbedded: window.parent !== window`, so a PDF kept the viewer's own title
  // while the engine being replaced and a plain browser both showed the file's name (2026-12-30).
  assert.equal(run('window.parent === window;'), '__vt$parent(window.parent) === window;');
  assert.equal(run('if (window.top !== window.self) embed();'),
    'if (__vt$top(window.top) !== window.self) embed();', 'only the frame read is a candidate');
  assert.equal(run('var p = v.parent, t = v.top;'), 'var p = __vt$parent(v.parent), t = __vt$top(v.top);',
    'under an alias, as the `.location` rule insists');
  assert.equal(run('frame.top.focus();'), '__vt$top(frame.top).focus();');
  assert.equal(run('a?.parent; o["top"];'), '__vt$parent(a?.parent); __vt$top(o["top"]);',
    'an optional chain is still a read of the frame, and so is the same name in brackets');
  assert.equal(run('node.parent = w;'), 'node.parent = w;',
    'storing a window into a property is not a read of where this document sits');
  assert.equal(run('typeof window.parent; delete node.parent;'), 'typeof window.parent; delete node.parent;',
    'the same guard the bare rule carries: `delete` needs a reference to delete, and a wrapped read is '
      + 'not one — and neither page is asking where this document sits');
  assert.equal(run('window.parent.parent;'), '__vt$parent(__vt$parent(window.parent).parent);',
    'walking up twice wraps twice, and the helper answers by identity each time');
  assert.equal(run('$("a").parent(); stack.top();'), '$("a").parent(); stack.top();',
    'a *method* named `parent` or `top` is not a frame read — and this pin is a regression: wrapping a '
      + 'callee takes its receiver away, and MediaWiki threw `undefined is not an object (evaluating '
      + '`this.length`)` for exactly that (2026-12-30, the same page passing on the engine being replaced)');
  assert.equal(run('o.parent?.(); o?.top();'), 'o.parent?.(); o?.top();',
    'an optional call is a call; `o?.top()` never read a frame in the first place');
  assert.equal(run('a?.parent.frames; window?.top.x;'), '__vt$parent(a?.parent)?.frames; __vt$top(window?.top).x;',
    'a chain that continues past an optional frame read keeps its short circuit on the next link, '
      + 'and needs none when the receiver is a name the browser always defines');
  assert.equal(run('window.parent.postMessage(m, "*");'), '__vt$to(__vt$parent(window.parent)).postMessage(m, "*");',
    'a call *on* the parent window is still a read *of* it — only the member being called is left alone');
  assert.equal(run('view.location();'), 'view.location();',
    'the same guard on the `.location` rule: a callee has to keep its receiver');
  assert.equal(run('window.location.assign(u);'), '__vt$loc(window.location).assign(u);',
    'but a call on the location object is a read of the location');
});

test('a .location read is virtualised under whatever name the window has', () => {
  // A `Location`'s attributes are own, non-configurable accessors, so there is no accessor to
  // patch and no shim can intercept the read — the read itself has to be edited. And it has to be
  // edited whatever the receiver is called, because minification renames the window like anything
  // else: GitHub's router is TanStack's, and TanStack builds the initial location from
  // `${v.location.pathname}${v.location.search}${v.location.hash}`. With the rule restricted to
  // `window.location`, GitHub matched 1 route where plain WebKit matches 4 and hydrated nothing.
  assert.equal(run('window.location.href;'), '__vt$loc(window.location).href;');
  assert.equal(run('var {pathname, search, hash} = v.location;'),
    'var {pathname, search, hash} = __vt$loc(v.location);', 'the aliased window is the case that matters');
  assert.equal(run('self.location.reload();'), '__vt$loc(self.location).reload();');
  assert.equal(run('var o = globalThis.location.origin;'), 'var o = __vt$loc(globalThis.location).origin;');
  assert.equal(run('document.location.href;'), '__vt$loc(document.location).href;',
    '`document.location` is the same object, and just as unforgeable');
  assert.equal(run('window?.location.hash;'), '__vt$loc(window?.location).hash;',
    'a name the browser always defines cannot be the nullish one, so this `?.` cannot short-circuit '
      + 'and the read is still virtualised');
  assert.equal(run('x()?.location.locationAccuracy;'), '__vt$loc(x()?.location)?.locationAccuracy;',
    'the chain\'s short circuit is the page\'s: ChatGPT\'s geolocation module reads this with `x()` '
      + 'nullish on every page without the `oai-ll` cookie, and a wrap without the `?.` read '
      + '`.locationAccuracy` off the helper\'s `undefined` — the TypeError that unmounted the React '
      + 'root so the composer never mounted (2026-12-30)');
  assert.equal(run('cfg?.a.location.href.b;'), '__vt$loc(cfg?.a.location)?.href.b;',
    'the link that can end the chain need not be the one before the read');
  assert.equal(run('x()?.location?.y;'), '__vt$loc(x()?.location)?.y;',
    'an optional continuation travels in the text after the wrap, so the wrapped value is only ever '
      + 'read optionally and cannot throw');
  assert.equal(run('let v = a?.location;'), 'let v = __vt$loc(a?.location);',
    'nothing follows this chain, so nothing can read the helper\'s `undefined`');
  assert.equal(run('frame.location.href; a.location;'), '__vt$loc(frame.location).href; __vt$loc(a.location);',
    'any receiver — the helper tests the value, so an object that is not this window passes straight through');
  // Assigning to the location navigates, and a call is not a left-hand side: the edit has to say
  // `.href` here for the same reason the bare-name rule does. But only where a location write
  // *means* a navigation.
  assert.equal(run('window.location = "/next";'), '__vt$win(window).location = "/next";');
  assert.equal(run('window.location ||= "/next";'), '__vt$win(window).location ||= "/next";');
  assert.equal(run('window.location.href = "/next";'), '__vt$loc(window.location).href = "/next";',
    'a member of the location, not the location itself, is the target');
  assert.equal(run('state.location = next;'), '__vt$win(state).location = next;',
    'the helper answers the object itself when it is the page\'s own, so this still replaces a property');
  assert.equal(run('top.location = "/x";'), '__vt$win(__vt$top(top)).location = "/x";',
    'at the tab root `top` is this window, and assigning its location navigates it');
  assert.equal(run('top.location.href;'), '__vt$loc(__vt$top(top).location).href;',
    'the two rules nest rather than fight, and the helper still answers by identity');
  assert.equal(run('typeof window.location; delete window.location; window.location++;'),
    'typeof window.location; delete window.location; window.location++;',
    'property questions and a nonsense increment, neither a read of the address');
  const once = run('if (window.location.host) window.location = go();');
  assert.equal(run(once), once, 'the double-pass guard covers the member as it covers the name');
  const acorn = require('./vendor/acorn.js');
  assert.doesNotThrow(() => acorn.parse(once, {ecmaVersion: 'latest'}), once);
});

test('bindings are not reads, and a shadowed read still passes its value', () => {
  assert.equal(run('const location = {href: "x"};'), 'const location = {href: "x"};');
  assert.equal(run('function f(location) {}'), 'function f(location) {}');
  // The read inside is rewritten, but as `__vt$loc(location)` — the argument
  // is the parameter, and the helper only swaps in the realm location when it
  // is handed the native one. No scope analysis needed to be right.
  assert.equal(run('function f(location) { return location.href }'),
    'function f(location) { return __vt$loc(location).href }');
  assert.equal(run('const {location} = o; const {parent: p} = o;'),
    'const {location} = __vt$win(o); const {parent: p} = __vt$win(o);',
    'destructuring binds, and the source is asked whether it is the window');
  assert.equal(run('try { x() } catch (top) {}'), 'try { x() } catch (top) {}');
  assert.equal(run('class A { location = 1 }'), 'class A { location = 1 }');
});

test('an arrow parameter binds, whatever the arrow is doing', () => {
  // The case the function-shaped rules missed: `(location) =>` came out of the door as
  // `(__vt$loc(location)) =>`, which is not a value with the wrong answer but a script that
  // does not parse — adobe.com's whole bundle, 2026-12-30, "Unexpected token '('. Expected a
  // parameter pattern or a ')' in parameter list".
  assert.equal(run('var f = (location) => location.href;'), 'var f = (location) => __vt$loc(location).href;');
  assert.equal(run('var f = location => location.href;'), 'var f = location => __vt$loc(location).href;',
    'the unparenthesised spelling, where a wrap would leave `__vt$loc(location) =>`');
  assert.equal(run('x.map(top => top.y);'), 'x.map(top => __vt$top(top).y);', 'the whole family, not just location');
  assert.equal(run('var f = (a, location = 1) => a;'), 'var f = (a, location = 1) => a;',
    'a defaulted parameter binds through its AssignmentPattern');
  assert.equal(run('class X extends location {}'), 'class X extends __vt$loc(location) {}',
    'a superclass is a read — and a ClassDeclaration has no params to ask, which used to throw out of decide');
});

test('a wrap never glues onto the word before it', () => {
  // Minified `return(0,r.H)().location` starts its span at `(`, so the wrap landed flush
  // against `return` and the lexer read one identifier `return__vt$loc` — live.com's
  // router module, 2026-12-30, "ReferenceError: Can't find variable: return__vt$loc".
  assert.equal(run('function o(){return(0,r.H)().location}'), 'function o(){return __vt$loc((0,r.H)().location)}');
  assert.equal(run('switch(x){case[1].location:break}'), 'switch(x){case __vt$loc([1].location):break}');
  assert.equal(run('var x = location.href;'), 'var x = __vt$loc(location).href;',
    'where a space already exists, the edit does not add a second one');
});

test('a shorthand property is a read wearing a key', () => {
  assert.equal(run('var o = {top};'), 'var o = {top: __vt$top(top)};');
  assert.equal(run('var o = {location};'), 'var o = {location: __vt$loc(location)};');
});

test('a destructuring target binds on its value side, renamed or not', () => {
  // A call cannot sit where a target must. CodeMirror's minified `({index, _parent: parent} = this._tree)`
  // was the renamed case the shorthand rule missed: the wrapped file did not parse, so the
  // editor never defined `CM` and the page was blank on a site whose HTML was fine.
  assert.equal(run('({index, _parent: parent} = tree);'), '({index, _parent: parent} = tree);');
  assert.equal(run('({a: location} = o);'), '({a: location} = o);');
  assert.equal(run('({a: {b: top}} = o);'), '({a: {b: top}} = o);');
  assert.equal(run('for (;top;({index, parent} = y)) {}'), 'for (;__vt$top(top);({index, parent} = __vt$win(y))) {}');
  // The other side of the same node type: in a literal, the value *is* a read.
  assert.equal(run('f({a: parent});'), 'f({a: __vt$parent(parent)});');
});

// The names of `Object.prototype` are the ones a page's own code is most likely to use for
// something else — `hasOwnProperty.call(obj, prop)` and `toString.call(e)` are how a polyfill and a
// type check are written — and a table consulted with `table[name]` answers *truthy* for all of
// them. The emitted text was then the stringified function, `[native code]` included, so the file
// stopped parsing: w3schools' `main.v1.0.24.js` and sparteo's `crossfire.js` both went out of the
// page this way, on scripts whose HTML and URLs were otherwise fine.
test('a name the table inherits is not a name in the table', () => {
  assert.equal(run('if (hasOwnProperty.call(obj, prop)) go();'), 'if (hasOwnProperty.call(obj, prop)) go();');
  assert.equal(run('var t = toString.call(e);'), 'var t = toString.call(e);');
  assert.equal(run('f(valueOf, constructor, isPrototypeOf);'), 'f(valueOf, constructor, isPrototypeOf);');
  assert.equal(run('var o = {toString};'), 'var o = {toString};', 'not even the shorthand rule may claim it');
  assert.equal(run('x(__proto__);'), 'x(__proto__);');
  // The control: the guard is about the table, not about which names are safe to rewrite.
  assert.equal(run('if (hasOwnProperty.call(obj, prop)) go(parent);'),
    'if (hasOwnProperty.call(obj, prop)) go(__vt$parent(parent));');
  // What the pass emits has to parse, because a span that does not is a lost script, not a lost
  // read — so the shape that broke is asserted as bytes *and* as grammar.
  const acorn = require('./vendor/acorn.js');
  for (const source of ['if (hasOwnProperty.call(o, k)) go();', 'var t = toString.call(e);', 'x(__proto__);'])
    assert.doesNotThrow(() => acorn.parse(run(source), {ecmaVersion: 'latest', sourceType: 'script'}), source);
});

test('typeof and delete keep the name bare, and so does a label', () => {
  assert.equal(run('if (typeof top === "undefined") go();'), 'if (typeof top === "undefined") go();',
    'a dedicated worker has no `top`; typeof is the only safe read of it');
  assert.equal(run('delete location;'), 'delete location;');
  assert.equal(run('top: for (;;) { break top; }'), 'top: for (;;) { break top; }');
});

test('a comment mentioning location is a comment', () => {
  assert.equal(run('// location is the realm host\nvar a = 1;'), '// location is the realm host\nvar a = 1;');
  assert.equal(run('/* top */ var a = location;'), '/* top */ var a = __vt$loc(location);');
});

test('a template literal is text up to its substitutions', () => {
  assert.equal(run('var t = `import.meta.url is not rewritten`;'), 'var t = `import.meta.url is not rewritten`;');
  assert.equal(run('var t = `${location.href}`;'), 'var t = `${__vt$loc(location).href}`;');
  assert.equal(run('var t = `${`nested ${parent}`}`;'), 'var t = `${`nested ${__vt$parent(parent)}`}`;',
    'nested templates still find the read');
});

test('a literal dynamic import is resolved by the server, an expression by the helper', () => {
  assert.equal(run('await import("./chunk.js");'), 'await import("P<https://site.example/app/chunk.js>");');
  assert.equal(run("await import('/deep/x.js');"), 'await import("P<https://site.example/deep/x.js>");',
    'an absolute-path specifier is exactly the one the browser cannot resolve against a proxy URL');
  assert.equal(run('import(name).then(go);'),
    'import(__vt$moduleUrl(name, "https://site.example/app/main.js")).then(go);');
  assert.equal(run('import(chunkMap[id]).then(go);'),
    'import(__vt$moduleUrl(__vt$get(chunkMap[id]), "https://site.example/app/main.js")).then(go);');
  assert.equal(run('import(`./dyn.js`).then(go);'),
    'import(__vt$moduleUrl(`./dyn.js`, "https://site.example/app/main.js")).then(go);',
    'a no-substitution template is still an expression to this pass');
});

test('a static import or export specifier is fetched by the browser, so the server resolves it', () => {
  // The fixture's `#module`, measured 2026-12-30: an absolute specifier is fetched *exactly* as
  // written, so `http://c.source-three.test/module.js` reached an HTTPS realm as a bare http URL
  // and Chromium refused it as mixed content. A relative one happens to work — a module's own
  // address is a proxy URL whose last path segment is the site's URL, so `./x.js` lands in the
  // right directory by construction — which is why this was never a total failure and why the
  // absolute case is the one to pin.
  assert.equal(run('import {message} from "http://cdn.example/module.js";'),
    'import {message} from "P<http://cdn.example/module.js>";');
  assert.equal(run('import "./chunk.js";'), 'import "P<https://site.example/app/chunk.js>";',
    'a side-effect import is the same fetch, with no binding to distract from the specifier');
  assert.equal(run('export * from "./api.js";'), 'export * from "P<https://site.example/app/api.js>";',
    'a barrel file names none of the other constructs, so the cheap pre-filter has to know `export`');
  assert.equal(run('export {a as b} from "/store.js";'), 'export {a as b} from "P<https://site.example/store.js>";',
    'an absolute-path specifier is the other one the browser cannot resolve against a proxy URL');
  assert.equal(run('import {x} from "chalk";'), 'import {x} from "chalk";',
    'a bare name is an import map\'s business (module-specifier.cjs: keep bare names bare)');
  assert.equal(run('import {x} from `./t.js`;'), 'import {x} from `./t.js`;',
    'a template specifier is left alone, as the old engine\'s transformer leaves it');
  assert.equal(run('const importFrom = 1;'), 'const importFrom = 1;',
    'a name that merely contains the word is not a declaration');
});

test('without the server pieces, imports go through the helper rather than being skipped', () => {
  assert.equal(rewriteJs('import("./chunk.js");', {baseUrl: BASE}),
    'import(__vt$moduleUrl("./chunk.js", "https://site.example/app/main.js"));');
  assert.equal(rewriteJs('import(name);', {resolve: PROXY}),
    'import(__vt$moduleUrl(name, ""));',
    'no base to embed: the helper falls back to the document, which is all anyone has');
  assert.equal(rewriteJs('import(name);'), 'import(__vt$moduleUrl(name, ""));');
});

test('import.meta.url becomes the script destination', () => {
  assert.equal(run('const u = import.meta.url;'), 'const u = "https://site.example/app/main.js";');
  assert.equal(rewriteJs('const u = import.meta.url;', {baseUrl: BASE}),
    'const u = "https://site.example/app/main.js";');
  assert.equal(rewriteJs('const u = import.meta.url;'), 'const u = import.meta.url;',
    'without the script own address there is nothing honest to write');
  assert.equal(run('const m = import.meta;'), 'const m = import.meta;', 'only .url is on the list');
  assert.equal(run('const u = import.meta["url"];'), 'const u = import.meta["url"];');
  assert.equal(run('import(import.meta.url);'),
    'import(__vt$moduleUrl("https://site.example/app/main.js", "https://site.example/app/main.js"));',
    'the WASM-worker idiom: the replacement lands inside the wrap, not instead of it');
});

test('a declaration with no source has no specifier to resolve', () => {
  // This test used to read "static import and export specifiers travel untouched" and pinned the
  // opposite of the one above: the specifier was deferred to runtime. It was deferred because
  // nothing was *asking* for it — the only module in the fixture is inline, and the inline body
  // never reached this pass (rewrite-html.cjs defers `<script>` bodies). The specifier is on the
  // list now, so what is left to pin is the shape with no `from` clause at all: `export {def}`
  // re-exports a local binding, there is no module to fetch and no source node to edit.
  assert.equal(run('const def = 1; export {def};'), 'const def = 1; export {def};');
  assert.equal(run('export default location;'), 'export default __vt$loc(location);',
    'the rewrite reaches the expression next to the untouched keyword');
});

test('eval keeps its callee and the string goes to the helper', () => {
  assert.equal(run('eval(code);'), 'eval(__vt$code(code));',
    'the callee stays the identifier eval, so it is still a direct eval');
  assert.equal(run('eval("x" + location.href);'), 'eval(__vt$code("x" + __vt$loc(location).href));',
    'a nested read renders inside the wrap');
  assert.equal(run('window.eval(code); (0, eval)(code);'), 'window.eval(__vt$code(code)); (0, eval)(__vt$code(code));',
    'both spellings of an indirect eval run the same kind of string');
  assert.equal(run('sandbox.eval(code);'), 'sandbox.eval(code);', 'somebody\'s own method is not the sink');
  assert.equal(run('const e = eval;'), 'const e = eval;', 'a bare sink reference is not a call');
});

test('Function takes its body at the sink, and nothing else', () => {
  assert.equal(run('var f = new Function("a", "b", "return a+b");'),
    'var f = new Function("a", "b", __vt$code("return a+b"));', 'only the last argument is the body');
  assert.equal(run('var f = new Function("return 1");'), 'var f = new Function(__vt$code("return 1"));');
  assert.equal(run('var f = Function("return 1");'), 'var f = Function(__vt$code("return 1"));',
    'the call form builds a function too');
  assert.equal(run('new Function(...parts);'), 'new Function(...parts);', 'a spread body is not inspectable');
  assert.equal(run('new Function();'), 'new Function();');
});

test('the new-syntax tax is paid as a miss, not a break', () => {
  // The frozen-parser failure the plan names: pdf.js shipped a v-flag regex
  // worker and the old engine 500ed. Here it is a script that parses and an
  // edit that lands.
  assert.equal(run('var re = /\\p{L}+/v; var h = location.href;'),
    'var re = /\\p{L}+/v; var h = __vt$loc(location).href;');
});

const CORPUS = [
  'var here = location; location = "/next";',
  'window.location.href = "/x"; window.location = go(); if (self.location) document.location.reload();',
  'for (o = window; o !== top; o = o.parent) a.push(o);',
  'var re = /=location/; var r = a / location / 2;',
  'const location = {href: "x"}; function f(loc) { return loc.location; }',
  'var o = {location: 1, top: 2, parent};',
  'await import("./chunk.js"); import(name).then(go);',
  'import {m} from "http://cdn.example/m.js"; export * from "./api.js";',
  'const u = import.meta.url; import(import.meta.url);',
  'eval("x" + location.href); new Function("a", "return a");',
  'if (typeof top === "undefined" || delete parent) go();',
  'top: for (;;) { break top; }',
  '// location\nvar t = `${location.href}`;',
  'var h = window[f(1)][g(2)]; w[f(3)] = u; const {location: l} = window; x?.y.location.href.z;',
  'location = u; location += "#a"; [w.location, b.parent] = pair; new top.Foo(); new a[k].B();',
];

// What the text above *means*, run. A page's window and its aliases on one side, the realm's
// answers on the other, and every script goes through the pass before it runs.
function page(source) {
  const vm = require('node:vm');
  const { createJsHelpers } = require('./client/js-helpers.js');
  const native = {host: 'bl-u1-0123456789abcdef0123456789abcdef.lite.example'};
  const went = [];
  const realm = {destination: 'https://site.example/a', location: {pathname: '/a', get href() { return 'https://site.example/a'; },
    set href(value) { went.push(value); }, toString() { return this.href; }}};
  const window = {location: native, name: 'w'};
  window.window = window.top = window.parent = window;
  const helpers = createJsHelpers({realm, url: value => value, globals: window, loadRewriter: () => rewriteJs});
  const context = vm.createContext({window, location: native, top: window, out: {}, ...helpers.named});
  vm.runInContext(rewriteJs(source), context);
  return {out: context.out, went, window};
}

test('a location used as a condition is still a location', () => {
  assert.equal(page('var l = window.location || {}; out.path = l.pathname;').out.path, '/a');
  assert.equal(page('var l = location && location; out.path = l.pathname;').out.path, '/a');
});

test('an obfuscated or aliased window answers and navigates like the plain one', () => {
  assert.equal(page('var k = ["loc" + "ation", "pathname"], g = i => k[i]; out.path = window[g(0)][g(1)];').out.path, '/a',
    'the AWS WAF shape: no name in the source at all');
  assert.deepEqual(page('var e = window; e.location = "/n";').went, ['/n']);
  assert.deepEqual(page('var g = () => "location"; window[g()] = "/n";').went, ['/n']);
  assert.deepEqual(page('location = "/n";').went, ['/n']);
  assert.deepEqual(page('location += "?q";').went, ['https://site.example/a?q']);
  assert.equal(page('const {location: l, name} = window; out.path = l.pathname + name;').out.path, '/aw');
  assert.equal(page('eval("out.path = location.pathname");').out.path, '/a', 'and a string it evaluates goes through the same pass');
});

test('a page\'s own variable or property called location is only that', () => {
  const local = page('(function () { var location; location = {pathname: "/mine"}; out.path = location.pathname; })();');
  assert.equal(local.out.path, '/mine', 'the old `.href` form threw here before the variable held anything');
  assert.deepEqual(local.went, []);
  const state = page('var s = {}; s.location = "/kept"; s["loc" + "ation"] += "!"; out.kept = s.location;');
  assert.deepEqual([state.out.kept, state.went], ['/kept!', []]);
});

test('no edit lands where only a target or a constructor may stand', () => {
  assert.equal(page('var a = {}, b; [a.parent, b] = [1, 2]; ({x: a.top} = {x: 3}); out.v = [a.parent, b, a.top].join();').out.v, '1,2,3');
  assert.equal(page('var a = {}; for (a.parent of [1, 2]) ; for (a.location of ["z"]) ; out.v = a.parent + a.location;').out.v, '2z');
  assert.equal(page('var n = {parent: {F: function () { this.ok = 1; }}}, k = "parent"; out.v = new n.parent.F().ok + new n[k].F().ok;').out.v, 2);
  assert.equal(page('var u; out.v = String(u?.a.location.href.x);').out.v, 'undefined');
});

test('an array walk is not taxed', () => {
  const loop = 'for (var i = 0; i < n; i++) s += a[i] * b[i + 1] + h[i >> 2]; while (n--) c[n] = d[n];';
  assert.equal(run(loop), loop);
  assert.equal(run('for (;;i++) f(() => a[i]);'), 'for (;;i++) f(() => __vt$get(a[i]));', 'an inner function may be handed any i');
});

test('rewriting an already-rewritten script returns the same bytes', () => {
  for (const source of CORPUS) {
    const once = run(source);
    assert.equal(run(once), once, JSON.stringify(source));
  }
});

test('a script keeps everything that is not on the list, byte for byte', () => {
  const source = [
    '#!/usr/bin/env node',
    '/* realm note */',
    'const /*keep*/ a = 1 / 2, s = "location", t = `top ${parent} bottom`;',
    'if (a) for (const x of [location]) console.log(x, a?.location);',
  ].join('\n');
  const out = run(source);
  assert.equal(out.replace(/__vt\$(?:loc|top|parent)\(((?:[A-Za-z_$]+\?\.)?(?:location|top|parent))\)/g, '$1'), source,
    'the edits only ever inserted around a name; the rest is the author\'s bytes');
});

test('a source the parser cannot place travels untouched and nothing throws', () => {
  for (const source of ['function (', 'const = ;', 'a b c c c', '}', ''])
    assert.doesNotThrow(() => run(source), JSON.stringify(source));
  assert.equal(run('function ('), 'function (');
  assert.equal(rewriteJs('export default location;', {sourceType: 'module'}),
    'export default __vt$loc(location);', 'module grammar parses when it is asked for');
});

test('a script with nothing on the list is returned as the same string', () => {
  const source = 'var allocation = 1; // no constructs here\n';
  assert.equal(rewriteJs(source), source);
  assert.equal(rewriteJs(undefined), undefined);
  assert.equal(rewriteJs(null), null);
  assert.equal(rewriteJs(''), '');
});

test('the helper vocabulary is a closed list and the page code names all of them', () => {
  assert.deepEqual([...JS_HELPERS].sort(),
    ['__vt$code', '__vt$get', '__vt$loc', '__vt$moduleUrl', '__vt$parent', '__vt$ref', '__vt$to', '__vt$top', '__vt$win']);
  const kitchen = run('location; top; parent; w[k]; w.location = location = u; w.postMessage(m); import(name); eval(code); import.meta.url;');
  for (const name of JS_HELPERS) assert.ok(kitchen.includes(name), kitchen);
});

test('a frame reached without contentWindow is recognised too', () => {
  assert.equal(run('window[0].fetch(u); frames.preview.go(); w.frames[name].fetch;'),
    '__vt$get(window[0]).fetch(u); __vt$get(frames.preview).go(); __vt$get(w.frames[name]).fetch;');
  assert.equal(run('frames.length; frames[0] = x; list[0];'), 'frames.length; frames[0] = x; list[0];');
});

test('a message to another window goes out in the name of the one that sent it', () => {
  const to = code => rewriteJs(code);
  assert.equal(to('w.postMessage(m, o)'), '__vt$to(w).postMessage(m, o)');
  assert.equal(to('e.source.postMessage(m)'), '__vt$to(e.source).postMessage(m)');
  assert.equal(to('parent.postMessage(m)'), '__vt$to(__vt$parent(parent)).postMessage(m)');
  assert.equal(to('w?.postMessage(m)'), '__vt$to(w)?.postMessage(m)');
  assert.equal(to('a?.b.postMessage(m)'), '__vt$to(a?.b)?.postMessage(m)', 'a chain that stops still stops');
  assert.equal(to('(a, b).postMessage(m)'), '(__vt$to((a, b))).postMessage(m)');
  for (const own of ['postMessage(m)', 'self.postMessage(m)', 'window.postMessage(m)', 'x.postMessage', '__vt$to(w).postMessage(m)'])
    assert.equal(to(own), own);
});

test('a write through a key that is a plain name asks the key, and never joins the line before it', () => {
  assert.equal(rewriteJs('f(a[k] = v)'), 'f((k==="location"?__vt$win(a):a)[k] = v)');
  assert.equal(rewriteJs('x\na.b[k] = v, d()'), 'x\nvoid 0,(k==="location"?__vt$win(a.b):a.b)[k] = v, d()');
  for (const same of ['for (let i = 0; i < 9; i++) a[i] = 0', 'a[k] += 1', 'arguments[k] = 1'])
    assert.equal(rewriteJs(same), same);
  const went = [], vm = require('node:vm');
  const window_ = {}, store = {};
  vm.runInNewContext(rewriteJs('const say = () => {}\nsay()\nw[k] = "/next"\nstore[k] = 1\nstore[n] = 2'),
    {w: window_, k: 'location', n: 7, store, __vt$win: v => v === window_ ? {set location(to) { went.push(to); }} : v});
  assert.deepEqual([went, window_, store], [['/next'], {}, {location: 1, 7: 2}]);
});

test('the script that empties a page whose ads are blocked is left out, and one that carries it as data is not', () => {
  const wall = '!function(){const y="https://report.error-report.com/";document.body.innerHTML="";location.href=y}()';
  assert.equal(run(wall), '');
  const data = run('self.__next_f.push([1,' + JSON.stringify(wall) + ']);a=location.href');
  assert.match(data, /error-report/); assert.match(data, /__vt\$loc/);
});
