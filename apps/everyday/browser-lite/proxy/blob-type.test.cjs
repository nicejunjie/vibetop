'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const {engineRequire}=require('./engine.cjs');

// Extract the patched predicate from the client bundle the browser actually
// loads, with the two helpers it calls, and drive it directly.
function loadPredicate() {
  const source=fs.readFileSync(engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),'utf8');
  const start=source.indexOf('WindowSandbox.isProcessableBlob = function (array, opts) {');
  const end=source.indexOf('WindowSandbox.getBlobProcessingSettings = function',start);
  assert.ok(start>=0&&end>start,'isProcessableBlob region not found');
  return vm.runInNewContext(source.slice(start,end)+';({isProcessableBlob:WindowSandbox.isProcessableBlob})',
   {WindowSandbox:{},JAVASCRIPT_MIME_TYPES:['text/javascript','application/javascript','application/x-javascript'],
    getMimeType:()=>''}).isProcessableBlob;
}
const isProcessableBlob=loadPredicate();

test('an untyped Blob stays raw — a download and a size probe see their own bytes',()=>{
  // The p5.js preview asks new Blob(['hi']).size===2; wrapping answered 2930.
  assert.equal(isProcessableBlob(['hi']),false);
  assert.equal(isProcessableBlob(['a,b\n1,2']),false); // CSV export
  assert.equal(isProcessableBlob(['x'],{}),false);
});

test('a Blob the page typed as JavaScript is still processed, whatever the casing',()=>{
  assert.equal(isProcessableBlob(['x'],{type:'text/javascript'}),true);
  assert.equal(isProcessableBlob(['x'],{type:'Text/JAVASCRIPT'}),true);
  assert.equal(isProcessableBlob(['x'],{type:'application/javascript'}),true);
});

test('a Blob typed as anything else is not processed',()=>{
  for(const type of ['application/json','text/csv','text/plain','image/png'])
    assert.equal(isProcessableBlob(['x'],{type}),false,type);
});

test('the string-parts rule survives: numbers and booleans join a script, objects do not',()=>{
  // GH-2115 shape: parts may mix strings with numbers and booleans.
  assert.equal(isProcessableBlob(['a',1,true],{type:'text/javascript'}),true);
  assert.equal(isProcessableBlob([1,true],{type:'text/javascript'}),false); // no string part
  assert.equal(isProcessableBlob(['a',{}],{type:'text/javascript'}),false); // a Blob part joins later
});

test('build-engine wires the blob type patch',()=>{
  assert.match(fs.readFileSync('build-engine.cjs','utf8'),/require\('\.\/blob-type-patch\.cjs'\)\.patchBlobTypeAssumption\(engineRequire\)/);
});
