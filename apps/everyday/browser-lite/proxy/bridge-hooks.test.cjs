'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'client-bridge.js'),'utf8');
// Taobao's bot check puts a function of its own in Function.prototype.apply and
// then reads its byte code; it got that function's answer for every read.
test('reading, writing and calling still work while the page has replaced apply and call',()=>{
  const start=source.indexOf('const pass=Reflect.apply;'),end=source.indexOf('// This document is a popup tab:',start);
  assert.ok(start>0&&end>start);
  const window={'__get$':(o,k)=>o[k],'__set$':(o,k,v)=>o[k]=v,'__call$':(o,k,a)=>Reflect.apply(o[k],o,a),'__get$Loc':l=>l,'__set$Loc':(l,v)=>v};
  new Function('window','popups','popupIndex','send','popupLocation','navigatePopup',source.slice(start,end))(window,new WeakSet(),()=>-1,()=>{},()=>{},()=>{});
  const {apply,call}=Function.prototype;let result;
  try {
    Function.prototype.apply=Function.prototype.call=function(){return '[]';};
    const list=[39,1,4];
    result=[window.__get$(list,1),window.__set$(list,2,7),list[2],window.__call$(list,'indexOf',[39]),window.__get$Loc('here'),window.__set$Loc('here','there')];
  } finally {Function.prototype.apply=apply;Function.prototype.call=call;}
  assert.deepEqual(result,[1,7,7,0,'here','there']);
});
test('calling what is not a function throws a TypeError, as in a browser',()=>{
  const code=require('node:fs').readFileSync(require('./engine.cjs').engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),'utf8');
  const start=code.indexOf('MethodCallInstrumentation._error = '),end=code.indexOf('};',start)+2;
  const error=new Function('MethodCallInstrumentation',code.slice(start,end)+'return MethodCallInstrumentation._error;')({});
  assert.throws(()=>error("'x' is not a function"),TypeError);
});
