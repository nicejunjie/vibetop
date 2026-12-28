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
test('the worker engine starts on the default port, where the address has none',()=>{
  const code=fs.readFileSync(engineRequire.resolve('testcafe-hammerhead/lib/client/worker-hammerhead.js'),'utf8');
  const start=code.indexOf('var DEFAULT_PROXY_SETTINGS = '),end=code.indexOf('function getCharsetFromDocument',start);
  const settings=origin=>new Function('globalContextInfo','parseUrl','self','vtWorkerNativeOrigin',code.slice(start,end)+';return DEFAULT_PROXY_SETTINGS;')(
    {isInWorker:true},hammerhead('utils/url').parseUrl,{location:{origin}},undefined);
  assert.equal(String(settings('https://realm.example').port),'443');
  assert.equal(settings('https://realm.example:8443').port,'8443');
});
