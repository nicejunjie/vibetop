'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const {hideWorkerGlobals}=require('./worker-globals.cjs');
const {engineRequire,hammerhead}=require('./engine.cjs');
const names=Object.values(hammerhead('processing/script/instruction'));
// What ChatGPT's answer worker does before it runs anything.
const WIPE=`for(const k of Reflect.ownKeys(globalThis))if(typeof k==='string' && !['Reflect','Object','undefined','globalThis'].includes(k)){try{Reflect.set(globalThis,k,void 0)}catch{}try{Reflect.deleteProperty(globalThis,k)}catch{}}`;
test('a sandbox that clears the worker leaves our helpers working, and cannot see them',()=>{
  const context=vm.createContext({});
  vm.runInContext('var __get$=(o,p)=>o[p],__vtChain=1,site=2;globalThis["%hammerhead%"]={};globalThis["hammerhead|x"]=1;('+hideWorkerGlobals+')(globalThis,'+JSON.stringify(names)+')',context);
  const seen=vm.runInContext('[...Reflect.ownKeys(globalThis),...Object.getOwnPropertyNames(globalThis),...Object.keys(globalThis),...Object.keys(Object.getOwnPropertyDescriptors(globalThis))].join()',context);
  assert.doesNotMatch(seen,/__|hammerhead/);assert.match(seen,/site/);
  vm.runInContext(WIPE,context);
  assert.equal(vm.runInContext('typeof site+typeof String+__get$({a:7},"a")+__vtChain',context),'undefinedundefined71');
});
test('other objects, and the functions themselves, look as before',()=>{
  const context=vm.createContext({});
  vm.runInContext('('+hideWorkerGlobals+')(globalThis,'+JSON.stringify(names)+')',context);
  assert.equal(vm.runInContext('Object.keys({__get$:1,__vtA:2}).join()',context),'__get$,__vtA');
  assert.match(vm.runInContext('Function.prototype.toString.call(Reflect.ownKeys)',context),/\[native code]/);
  assert.equal(vm.runInContext('Object.keys.name+Object.keys.length',context),'keys1');
});
// The server-side top/parent transform rewrites a bare top/parent read into
// __vt$top(top)/__vt$parent(parent) in every processed script — a classic
// worker's source included (it reaches processScript through the upload route
// or the script cache). A dedicated worker has no window, so the page client's
// helpers never run there: the worker branch of the script header must define
// them, or the first read of a bound `top` dies with ReferenceError. Identity
// is the right value — a worker's self is not a WindowProxy, so there is no
// tab root to hop to (as in worker-module-runtime.cjs for module workers).
const workerSettings={sessionId:'s1',windowId:'w1',origin:'https://realm.test',originalUrl:'https://site.test/w.js'};
function classicWorker(source){
  const processed=hammerhead('processing/script').processScript(source,true,false,url=>url,undefined,false,workerSettings);
  const context=vm.createContext({location:{origin:'https://realm.test',protocol:'https:',host:'realm.test'}});
  context.self=context;
  context.importScripts=()=>{}; context.importScripts.toString=()=>'function importScripts() { [native code] }';
  vm.runInContext(processed,context);
  return {processed,context};
}
test('a classic worker reads a bound top or parent without meeting a missing helper',()=>{
  const {processed,context}=classicWorker('var top=self,parent=7;var bound=[top,parent];');
  assert.match(processed,/var top=self/,'a declaration keeps its name');
  assert.match(processed,/__vt\$top\(top\)/,'the read is rewritten, so the worker scope must carry the helper');
  assert.equal(vm.runInContext('bound[0]===self&&bound[1]===7',context),true,'identity hands back the worker\'s own value');
});
test('the helpers live in the header\'s worker branch only: a page keeps its tab-root helper',()=>{
  const processed=hammerhead('processing/script').processScript('var top=self;var seen=top;',true,false,url=>url,undefined,false,workerSettings);
  const context=vm.createContext({location:{origin:'https://realm.test'}});
  context.window=context; context.self={name:'root'};
  context.__vt$top=()=>'tab-root'; // the window client's helper, as top-level-patch.cjs defines it
  vm.runInContext(processed,context);
  assert.equal(vm.runInContext('seen',context),'tab-root','the header did not overwrite the page helper with identity');
});
test('the worker engine starts on the default port, where the address has none',()=>{
  const code=fs.readFileSync(engineRequire.resolve('testcafe-hammerhead/lib/client/worker-hammerhead.js'),'utf8');
  const start=code.indexOf('var DEFAULT_PROXY_SETTINGS = '),end=code.indexOf('function getCharsetFromDocument',start);
  const settings=origin=>new Function('globalContextInfo','parseUrl','self','vtWorkerNativeOrigin',code.slice(start,end)+';return DEFAULT_PROXY_SETTINGS;')(
    {isInWorker:true},hammerhead('utils/url').parseUrl,{location:{origin}},undefined);
  assert.equal(String(settings('https://realm.example').port),'443');
  assert.equal(settings('https://realm.example:8443').port,'8443');
});
