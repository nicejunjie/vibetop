'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const Module=require('node:module');
const {patchInertDocument}=require('./inert-document-patch.cjs');
const engineRequire=Module.createRequire(require.resolve('rammerhead/package.json'));
const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
// The engine's own resolve(), with resolver documents that resolve like a browser does.
function resolver() {
  const code=fs.readFileSync(file,'utf8'),at=code.indexOf('\t    resolve: function (url, doc) {');
  const body=code.slice(at,code.indexOf('\n\t    updateBase:',at));
  const document={defaultView:{},base:'https://site.example/dir/'};
  const native={removeAttribute:{call(){}},anchorHrefSetter:{call(el,v){el.href=v;}},
    anchorHrefGetter:{call:el=>{try{return new URL(el.href,el.doc.base||undefined).href;}catch{return el.href;}}}};
  const object=new Function('nativeMethods','ensureTrailingSlash','document','window','return {'+body+'}')(native,(u,h)=>h,document,{});
  Object.assign(object,{getResolverElement:doc=>({doc}),getBaseUrl:doc=>doc.base||null,_isNestedIframeWithoutSrc:()=>false});
  return {document,resolve:(url,doc)=>object.resolve(url,doc)};
}
test('a relative URL of a node from a <template> is resolved against the page',()=>{
  const {document,resolve}=resolver();
  assert.equal(resolve('/img/a.png',{defaultView:null}),'https://site.example/img/a.png');
  assert.equal(resolve('/img/a.png',document),'https://site.example/img/a.png');
});
test('a document with an address of its own keeps it',()=>{
  const {resolve}=resolver();
  assert.equal(resolve('x.png',{defaultView:null,base:'https://other.example/'}),'https://other.example/x.png');
  assert.equal(resolve('x.png',{defaultView:{},base:'https://frame.example/'}),'https://frame.example/x.png');
});
test('the patch can run on an engine that already has it',()=>{
  const before=fs.readFileSync(file,'utf8');patchInertDocument(engineRequire);
  assert.equal(fs.readFileSync(file,'utf8'),before);assert.ok(before.includes('vt-inert-document'));
});
