'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {ENGINE_READS,NATIVE_METHOD_READS,URL_READS}=require('./engine/client/engine-api.js');
const bridge=fs.readFileSync(path.join(__dirname,'client-bridge.js'),'utf8');

// The decoupling (docs/plans/browser-lite-engine.md, "Decoupling the page code") has
// two ends and fails silently at either: the bridge reads a name the seam does not
// answer (a page that throws on the native engine), or the seam answers names nobody
// reads (a second engine to maintain for no page). So the lists live in the seam and
// are proved here against the bridge's own text — the one place both ends meet.

const reads=(re,exclude=new Set())=>
  [...new Set([...bridge.matchAll(re)].map(m=>m[1]))].filter(n=>!exclude.has(n)).sort();

test('client-bridge.js asks the engine through window.__vtEngine, never by name',()=>{
  assert.ok(!bridge.includes('%hammerhead%'),'the old engine\'s namespace name is gone from the bridge');
  assert.match(bridge,/const engine = window\.__vtEngine;/);
});

test('the seam answers exactly what the bridge reads',()=>{
  // `engine.md` is the plan's path in the header comment, not a read.
  assert.deepEqual(reads(/\bengine\.([A-Za-z_$][A-Za-z0-9_$]*)/g,new Set(['md'])),ENGINE_READS,
    'every engine.<name> read, and nothing else');
  assert.deepEqual(reads(/\bnative\.([A-Za-z_$][A-Za-z0-9_$]*)/g),NATIVE_METHOD_READS,
    'every nativeMethods read, and nothing else');
  // `url.` also names local `new URL()` results in the bridge — those properties are
  // not engine reads, and the list says so rather than trusting the prefix.
  assert.deepEqual(reads(/\burl\.([A-Za-z_$][A-Za-z0-9_$]*)/g,new Set(['href','origin','protocol'])),URL_READS,
    'every utils.url read, and nothing else');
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
