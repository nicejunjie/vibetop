'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {hammerhead}=require('./engine.cjs');
const {REST,FROM}=require('./destructuring-patch.cjs');
const {processScript}=hammerhead('processing/script');
// The served script with its own header, as a worker without the engine runs it.
const run=code=>vm.runInNewContext(processScript(code,true,false,url=>url),{},{timeout:3000});
const same=(code,want)=>{assert.equal(vm.runInNewContext(code,{},{timeout:3000}),want,'the test itself');assert.equal(run(code),want);};
test('an object rest keeps symbol keys and drops what was taken, numbers too',()=>{
  same("var s=Symbol('s'),h=Symbol('h'),x={a:1,b:2,7:3,[s]:4};Object.defineProperty(x,h,{value:5});var {a,7:c,...r}=x;[a,c,Object.keys(r).join(),r[s],h in r].join('|')",'1|3|b|4|false');
  same("var s=Symbol('s'),{[s]:v,...r}={[s]:1,b:2};[v,s in r,r.b].join('|')",'1|false|2');
  same("var f=function({a,...r}){return Object.keys(r).join()};f({a:1,b:2,c:3})",'b,c');
  same("try{(function({...r}){})(null)}catch(e){e.name}",'TypeError');
});
test('an array pattern takes only what it names and closes the iterator',()=>{
  same("var closed=0;function* ids(){try{for(var i=1;;i++)yield i}finally{closed++}}var [a,,b]=ids();[a,b,closed].join('|')",'1|3|1');
  same("var [a,...r]=new Set([1,2,3]);a+'|'+r.join()",'1|2,3');
  same("var [a,b,c]=new Map([[1,2]]);a.join()+'|'+b+'|'+c",'1,2||'.replace('||','|undefined|undefined'));
  same("var [x,y]='ab';x+y",'ab');
  same("var [[p],{q}]=[[1],{q:2}];p+q",3);
});
test('the helpers survive a library that replaces Array.from',()=>{
  assert.equal(vm.runInNewContext('var f='+FROM+',g='+REST+';Array.from=Object.keys=Reflect.ownKeys=null;f(new Set([1,2])).join()+g({a:1,b:2},["a"]).b'),'1,22');
});
