'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {engineRequire}=require('./engine.cjs');
test('a sheet made by a script asks for its images through the proxy',()=>{
  const client=fs.readFileSync(engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),'utf8');
  const start=client.indexOf('/* vt-constructed-style */'),end=client.indexOf('var nativeMethods',start);
  assert.ok(start>0&&end>start);
  class CSSStyleSheet{replaceSync(css){this.css=css;}replace(css){this.css=css;return Promise.resolve(this);}}
  const context={window:{CSSStyleSheet},getProxyUrl:url=>'https://realm.test/s/https://site.test'+url,
    overrideFunction:(proto,name,fn)=>{proto[name]=fn;},
    styleProcessor:{_replaceStylesheetUrls:(css,map)=>css.replace(/url\(([^)]+)\)/g,(_,u)=>'url('+map(u)+')')}};
  vm.runInNewContext('(function(){'+client.slice(start,end)+'}).call({window})',context);
  const sheet=new CSSStyleSheet();
  sheet.replaceSync('a:hover{mask:url(/icon.svg)}');
  assert.equal(sheet.css,'a:hover{mask:url(https://realm.test/s/https://site.test/icon.svg)}');
  assert.ok(sheet.replace('b{}') instanceof Promise);
});
