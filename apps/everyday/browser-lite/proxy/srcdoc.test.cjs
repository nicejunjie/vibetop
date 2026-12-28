'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {engineRequire}=require('./engine.cjs');
const {patchSrcdoc}=require('./srcdoc-patch.cjs');
const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),code=fs.readFileSync(file,'utf8');
const start=code.indexOf('function isIframeWithoutSrc(iframe) {'),end=code.indexOf('function isIframeWithSrcdoc(iframe) {');
const web=url=>/^(https?|blob):/.test(url);
const without=new Function('getIframeLocation','nativeMethods','INTERNAL_PROPS','isSupportedProtocol',code.slice(start,end)+';return isIframeWithoutSrc;')(
  f=>({srcLocation:f.attrs.src,documentLocation:f.at}),
  {contentWindowGetter:{call:()=>({})},contentDocumentGetter:{call:f=>f.sandboxed?null:{location:{href:f.at}}},getAttribute:{call:(f,n)=>f.attrs[n]},hasAttribute:{call:(f,n)=>n in f.attrs}},{documentWasCleaned:'c'},web);
test('a frame that shows its srcdoc counts as one without an address, whatever its src says',()=>{
  assert.equal(without({at:'about:srcdoc',attrs:{srcdoc:'<p>',src:'blob:https://a/1'}}),true);
  assert.equal(without({at:'about:srcdoc',attrs:{srcdoc:'<p>',src:'https://video.example/embed'}}),true);
  assert.equal(without({at:'about:blank',attrs:{src:'https://video.example/embed'}}),false);
  assert.equal(without({at:'https://a.example/',attrs:{src:'https://a.example/'}}),false);
  assert.equal(without({at:'about:blank',attrs:{}}),true);
});
test('but not once it has moved on to a page, nor when it is closed to us',()=>{
  assert.equal(without({at:'https://a.example/next',attrs:{srcdoc:'<p>',src:'https://a.example/'}}),false);
  assert.equal(without({at:null,sandboxed:true,attrs:{srcdoc:'<p>',src:'blob:https://a/1'}}),false);
});
test('patching twice changes nothing',()=>{patchSrcdoc(engineRequire);assert.equal(fs.readFileSync(file,'utf8'),code);});
