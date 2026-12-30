'use strict';
// A Browser Lite tab is an iframe inside Lite's UI, so a page saw
// window.top !== window.self, a parent in another origin, and the UI as its
// document.referrer. Sites read that as "embedded" and change: claude.ai
// switches to its embedded mode with no sidebar. A real tab is top-level, so
// emulate it for page code:
// - `x.top` and `x.parent` are instrumented like `location`. For a window in
//   this tab, top is the tab's root page and the root's parent is itself, so
//   page code can no longer reach Lite's UI through them either.
// - document.referrer is '' when the native referrer is not a proxied page
//   (the tab was opened from the UI), as for a typed address.
// The tab root is found natively: walk up while location.ancestorOrigins are
// realms of this user (bl-u<uid>-…, same parent domain). Without
// ancestorOrigins (Firefox) the native values stay.
// Hammerhead's own code is not processed, and its window.top/window.parent
// were already redirected by Rammerhead's build, so the engine is unaffected.
// Bracket access below keeps Rammerhead's `window.top` substitutions off it.
const fs=require('node:fs');
function tabRoot() {
  if (window.vibetopTabRoot !== void 0) return window.vibetopTabRoot;
  var root = null;
  try {
    var here = window["location"], ancestors = here.ancestorOrigins, m = /^(bl-u\d+-)[^.]+(\..+)$/.exec(here.host || here.hostname);
    if (ancestors && m) {
      var w = window, i = 0;
      while (i < ancestors.length) {
        var o = String(ancestors[i]);
        if (o.indexOf('https://' + m[1]) !== 0 || o.slice(-m[2].length) !== m[2] || o.slice(8).indexOf('/') !== -1) break;
        w = w["parent"]; i++;
      }
      root = w;
    }
  } catch (e) { root = null; }
  Object.defineProperty(window, 'vibetopTabRoot', {value: root, configurable: true});
  return root;
}
const ACCESSORS=" top: { condition: isWindow, get: function (owner) { var r = vtTabRoot(); return r || owner[\"top\"]; }, set: function (owner, value) { try { owner[\"top\"] = value; } catch (e) {} return value; } },"+
  " parent: { condition: isWindow, get: function (owner) { var r = vtTabRoot(); return r && owner === r ? r : owner[\"parent\"]; }, set: function (owner, value) { owner[\"parent\"] = value; return value; } },";
// Bare `top` and `parent` (not `x.top`) are free identifiers that the
// instrumentation above never sees: `for (o = window; o !== top; o = o.parent)`
// (LiveIntent's ID module, loaded by Prebid on weather.com) compared the native
// top with the instrumented parent, never matched, and grew an array until the
// tab ran out of memory, freezing all of Vibetop on iPhone. Rewrite them to
// __vt$top(top) / __vt$parent(parent). The helper maps only the native window
// to the tab root, so a local variable named `top` passes through unchanged.
function vtTopParentTransformer(Syntax) {
  var NAMES = {top: '__vt$top', parent: '__vt$parent'};
  return {
    name: 'vt-top-parent-get',
    nodeReplacementRequireTransform: false,
    nodeTypes: Syntax.Identifier,
    condition: function (node, parent) {
      if (!parent || !Object.prototype.hasOwnProperty.call(NAMES, node.name)) return false;
      var t = parent.type;
      if (t === Syntax.VariableDeclarator && parent.id === node) return false;
      if ((t === Syntax.AssignmentExpression || t === Syntax.AssignmentPattern) && parent.left === node) return false;
      if ((t === Syntax.FunctionExpression || t === Syntax.FunctionDeclaration || t === Syntax.ClassDeclaration || t === Syntax.ClassExpression) && parent.id === node) return false;
      if ((t === Syntax.FunctionExpression || t === Syntax.FunctionDeclaration || t === Syntax.ArrowFunctionExpression) && parent.params.indexOf(node) !== -1) return false;
      if (t === Syntax.MemberExpression && parent.property === node && !parent.computed) return false;
      if ((t === Syntax.Property || t === Syntax.MethodDefinition || t === 'PropertyDefinition') && parent.key === node && !parent.computed) return false;
      if (t === Syntax.Property && parent.shorthand) return false;
      if (t === Syntax.UpdateExpression || t === Syntax.RestElement || t === Syntax.ArrayPattern || t === Syntax.ObjectPattern) return false;
      if (t === Syntax.LabeledStatement || t === Syntax.BreakStatement || t === Syntax.ContinueStatement || t === Syntax.CatchClause) return false;
      if (t === Syntax.ExportSpecifier || t === Syntax.ImportSpecifier || t === Syntax.ImportDefaultSpecifier || t === Syntax.ImportNamespaceSpecifier) return false;
      if ((t === Syntax.ForInStatement || t === Syntax.ForOfStatement) && parent.left === node) return false;
      if (t === Syntax.UnaryExpression && (parent.operator === 'typeof' || parent.operator === 'delete')) return false;
      if (t === Syntax.CallExpression && parent.callee.type === Syntax.Identifier && (parent.callee.name === '__vt$top' || parent.callee.name === '__vt$parent')) return false;
      return true;
    },
    run: function (node) {
      return {type: Syntax.CallExpression, callee: {type: Syntax.Identifier, name: NAMES[node.name]}, arguments: [{type: Syntax.Identifier, name: node.name}], optional: false};
    }
  };
}
// Page-visible helpers for the rewritten identifiers, defined on every window
// the client runs in (bracket access: see the note at the top).
const HELPERS=" try { Object.defineProperty(window, '__vt$top', {configurable: true, value: function (v) { var r = vtTabRoot(); return r && v === window[\"top\"] ? r : v; }});"+
  " Object.defineProperty(window, '__vt$parent', {configurable: true, value: function (v) { var r = vtTabRoot(); return r && window === r && v === window[\"parent\"] ? r : v; }}); } catch (e) {}";
function patchTopLevel(engineRequire) {
  const lib=name=>engineRequire.resolve('testcafe-hammerhead/lib/'+name);
  const marker='/* vt-top-level */';
  const edit=(code,from,to,file)=>{
    if(code.split(from).length!==2)throw new Error('Top-level patch anchor changed: '+file+': '+JSON.stringify(from));
    return code.replace(from,()=>to);
  };
  const server=lib('processing/script/instrumented.js');
  let code=fs.readFileSync(server,'utf8');
  if(!code.includes(marker)) fs.writeFileSync(server,edit(code,"    'location',\n];","    'location',\n    'top',\n    'parent',\n]; "+marker,server));
  const transformers=lib('processing/script/transformers/index.js');
  code=fs.readFileSync(transformers,'utf8');
  if(!code.includes('vt-top-parent-get'))
    fs.writeFileSync(transformers,edit(code,"    location_get_1.default,\n","    location_get_1.default,\n    ("+vtTopParentTransformer.toString()+")(esotope_hammerhead_1.Syntax),\n",transformers));
  // The transform above rewrites bare top/parent reads in every processed
  // script, so a classic worker's source (which reaches this same processScript
  // through the upload route or the script cache) carries __vt$top(...) calls.
  // The window client defines the helpers, but a dedicated worker has no
  // window and worker-hammerhead.js does not define them either, so the first
  // read of a bound `top` died with ReferenceError: __vt$top is not defined.
  // This anchor is the header's no-window branch — the one a dedicated worker
  // takes and a page skips. A `var` here was the bug: `header.add` is
  // `header + code` with no function wrapper, so a declaration in the header is a
  // declaration *of the script being served*. In a classic script that is
  // harmless (a `var` naming an existing global leaves the client's value alone,
  // and the branch's assignment never runs), but in a **module** it is a
  // module-scope binding that exists whether or not the branch ran — so the
  // module's own `__vt$top` was `undefined`, `__vt$top(top)` threw, and
  // `window.__vt$top` was a function the whole time: codemirror's sandbox frame,
  // pdf.js and Excalidraw, on either engine. Assign instead of declare, and on
  // `self`, since this is the branch where `window` may not exist at all. The
  // worker still gets identity, because a worker's self is not a WindowProxy and
  // there is no tab root to reconcile (as in worker-module-runtime.cjs, whose
  // scripts get no header at all).
  const header=lib('processing/script/header.js');
  code=fs.readFileSync(header,'utf8');
  // Match the whole line, not just the marker: an update reuses an installed
  // release's node_modules and runs this patch over it again, so a patch that only
  // asks "is the marker there?" silently keeps the previous release's text. (The
  // tabRoot below already rewrites itself for the same reason.)
  const headerLine=marker+" if (typeof self !== 'undefined' && !self.__vt$top) self.__vt$top = function (v) { return v; }, self.__vt$parent = function (v) { return v; };";
  if(!code.includes(headerLine)) {
    if(code.includes(marker)) {
      const at=code.indexOf(marker), end=code.indexOf("\n",at);
      code=code.slice(0,at)+headerLine+code.slice(end);
    } else code=edit(code,"        ${IMPORT_WORKER_HAMMERHEAD}","        "+headerLine+"\n        ${IMPORT_WORKER_HAMMERHEAD}",header);
    fs.writeFileSync(header,code);
  }
  const client=lib('client/hammerhead.js');
  code=fs.readFileSync(client,'utf8');
  if(!code.includes(marker)) {
    code=edit(code,"    'location',\r\n\t];","    'location', 'top', 'parent',\r\n\t]; "+marker+" var vtTabRoot = "+tabRoot.toString().replace(/\n\s*/g,' ')+";",client);
    code=edit(code,'set: PropertyAccessorsInstrumentation._setLocation,\r\n\t        },','set: PropertyAccessorsInstrumentation._setLocation,\r\n\t        },'+ACCESSORS,client);
    code=edit(code,"var referrer = getDestinationUrl(nativeMethods.documentReferrerGetter.call(this));",
      "var vtNativeReferrer = nativeMethods.documentReferrerGetter.call(this); if (vtNativeReferrer && !parseProxyUrl(vtNativeReferrer)) return ''; var referrer = getDestinationUrl(vtNativeReferrer);",client);
    fs.writeFileSync(client,code);
  }
  // An engine reused from a previous release already carries an older tabRoot.
  const root=/ var vtTabRoot = function tabRoot\(\) \{.*? return root; \};/,fresh=" var vtTabRoot = "+tabRoot.toString().replace(/\n\s*/g,' ')+";";
  if(!code.includes(fresh)) {
    if(!root.test(code))throw new Error('Top-level patch anchor changed: '+client+': tabRoot');
    code=code.replace(root,()=>fresh);fs.writeFileSync(client,code);
  }
  if(!code.includes('vt-top-parent-get')) {
    const list=/forOfTransformer,(\r?\n\t    )transformer\$9,/;
    if(code.split(list).length!==3)throw new Error('Top-level patch anchor changed: '+client+': transformer list');
    code=code.replace(list,(_m,gap)=>'forOfTransformer,'+gap+'transformer$9, ('+vtTopParentTransformer.toString()+')(Syntax_1),');
    code=edit(code,"]; "+marker,"]; "+marker+HELPERS,client);
    fs.writeFileSync(client,code);
  }
}
module.exports={patchTopLevel,tabRoot,vtTopParentTransformer};
