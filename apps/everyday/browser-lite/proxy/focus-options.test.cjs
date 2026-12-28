'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const Module=require('node:module');
const engineRequire=Module.createRequire(require.resolve('rammerhead/package.json'));
const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
const {patchFocusOptions}=require('./focus-options-patch.cjs');
const code=fs.readFileSync(file,'utf8');
test('focus() hands the caller\'s options to the browser, and only for that call',()=>{
  const at=code.indexOf('/* vt-focus-options */'),body=code.slice(at,code.indexOf('\n',at));
  const native=[];
  // The two built lines, joined the way the engine joins them.
  const call=/FocusBlurSandbox\._getNativeMeth\(el, type\)\.call\([^\n]*;/.exec(code)[0];
  const raise=new Function('FocusBlurSandbox','el','type',call);
  const sandbox={focus(el){raise.call(this,{_getNativeMeth:(e,type)=>options=>native.push([type,options])},el,'blur');
    raise.call(this,{_getNativeMeth:(e,type)=>options=>native.push([type,options])},el,'focus');}};
  const focus=new Function('focusBlurSandbox','return function(){'+body+'}')(sandbox);
  focus.call({},{preventScroll:true});focus.call({});
  assert.deepEqual(native,[['blur',undefined],['focus',{preventScroll:true}],['blur',undefined],['focus',undefined]]);
  assert.equal(sandbox.vtFocusOptions,undefined);
});
test('the patch can run on an engine that already has it',()=>{
  patchFocusOptions(engineRequire);assert.equal(fs.readFileSync(file,'utf8'),code);
});
