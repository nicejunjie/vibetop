'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {ENGINE_READS,NATIVE_METHOD_READS,URL_READS}=require('./engine/client/engine-api.js');
const {BRIDGE_FILES}=require('./gateway.cjs');
const bridge=fs.readFileSync(path.join(__dirname,'client-bridge.js'),'utf8');
// The whole page bundle, not just the bridge file. The seam has two ends and the reading
// end is every file the door splices into a document: `document-history.js` asks the engine
// for three originals the bridge never mentions, and a pin that scanned `client-bridge.js`
// alone called that seam complete while a real page's Back button threw inside the journal.
const bundle=BRIDGE_FILES.map(name=>fs.readFileSync(path.join(__dirname,name),'utf8')).join('\n');

// The decoupling (docs/plans/browser-lite-engine.md, "Decoupling the page code") has
// two ends and fails silently at either: the bridge reads a name the seam does not
// answer (a page that throws on the native engine), or the seam answers names nobody
// reads (a second engine to maintain for no page). So the lists live in the seam and
// are proved here against the bridge's own text — the one place both ends meet.

const reads=(source,re,exclude=new Set())=>
  [...new Set([...source.matchAll(re)].map(m=>m[1]))].filter(n=>!exclude.has(n)).sort();

test('client-bridge.js asks the engine through window.__vtEngine, never by name',()=>{
  assert.ok(!bridge.includes('%hammerhead%'),'the old engine\'s namespace name is gone from the bridge');
  assert.match(bridge,/const engine = window\.__vtEngine;/);
});

test('the seam answers exactly what the page bundle reads',()=>{
  // `engine.md` is the plan's path in the header comment, not a read.
  assert.deepEqual(reads(bundle,/\bengine\.([A-Za-z_$][A-Za-z0-9_$]*)/g,new Set(['md'])),ENGINE_READS,
    'every engine.<name> read, and nothing else');
  assert.deepEqual(reads(bundle,/\bnative\.([A-Za-z_$][A-Za-z0-9_$]*)/g),NATIVE_METHOD_READS,
    'every nativeMethods read, and nothing else');
  // `url.` also names local `new URL()` results across the bundle — those properties are
  // not engine reads, and the list says so rather than trusting the prefix: `link-target.js`
  // builds a `URL` and assigns it a `search`, and the bridge's SVG-mask reader reads `href`.
  assert.deepEqual(reads(bundle,/\burl\.([A-Za-z_$][A-Za-z0-9_$]*)/g,new Set(['href','origin','protocol','search'])),URL_READS,
    'every utils.url read, and nothing else');
});

test('every file of the page bundle is scanned, and every scanned file exists',()=>{
  // The pin above is only as wide as this list, so the list is the door's own — and a file
  // named by it that is not on disk would be silently skipped by `readFileSync` in a
  // different test and loudly missing here.
  assert.ok(BRIDGE_FILES.includes('client-bridge.js')&&BRIDGE_FILES.includes('document-history.js'),
    'the two files that read the seam most are the two the list must name');
  for(const name of BRIDGE_FILES) assert.ok(fs.existsSync(path.join(__dirname,name)),name+' is spliced but missing');
});

/** Run the hammerhead alias (the foot of extra-url-attrs.js) against a stub window. */
function providerWindow({hammerhead=true,existing=null}={}) {
  const window={};
  if(hammerhead)window['%hammerhead%']={tag:'hammerhead'};
  if(existing)window.__vtEngine=existing;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'extra-url-attrs.js'),'utf8'),{window});
  return window;
}

test('the hammerhead path aliases the seam to the engine object',()=>{
  const window=providerWindow();
  assert.equal(window.__vtEngine,window['%hammerhead%'],
    'one object, not a copy: a vtChildFrame written through the seam is still read through %hammerhead%');
  const own={tag:'native'};
  assert.equal(providerWindow({hammerhead:false,existing:own}).__vtEngine,own,
    'a seam that already exists is kept — the native client bundle defines its own');
  assert.equal(providerWindow({hammerhead:false}).__vtEngine,undefined,'no engine, no seam');
});

test('requiring the shim in Node defines no page global',()=>{
  // The gateway requires this file for its server page pass; the alias is page-only.
  const shim=require('./extra-url-attrs.js');
  assert.equal(typeof shim.processExtraUrlAttrs,'function');
  assert.equal(globalThis.__vtEngine,undefined);
});

test('the blank-frame patch still asks the parent through %hammerhead%',()=>{
  // Deliberate: it is inlined into the old engine's own build (build-engine.cjs) and so
  // runs only on the hammerhead path, where the alias makes the two names one object.
  const source=fs.readFileSync(path.join(__dirname,'blank-frame.cjs'),'utf8');
  assert.match(source,/parent\['%hammerhead%'\]\.utils\.url/);
  assert.match(source,/parent\['%hammerhead%'\]\.vtChildFrame/);
});
