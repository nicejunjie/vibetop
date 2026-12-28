'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {installWorkerFontFace}=require('./worker-font.cjs');
test('a font loaded inside a worker goes through the proxy',()=>{
  class FontFace {constructor(...args){this.args=args;}}
  const scope={};installWorkerFontFace(scope,FontFace,url=>'P/'+url,url=>new URL(url,'https://play.example/w.js').href);
  const source=value=>new scope.FontFace('Rubik',value,{weight:'300'}).args[1];
  assert.equal(source('url(/a.woff2)'),'url("P/https://play.example/a.woff2")');
  assert.equal(source('url("b.woff2") format("woff2"), url( \'c.woff\' )'),'url("P/https://play.example/b.woff2") format("woff2"), url("P/https://play.example/c.woff")');
  assert.equal(source('url(data:font/woff2;base64,AA)'),'url(data:font/woff2;base64,AA)');
  assert.ok(new scope.FontFace('a',new ArrayBuffer(1)).args[1] instanceof ArrayBuffer);
  const font=new scope.FontFace('a','local(b)');assert.ok(font instanceof scope.FontFace&&font.constructor===scope.FontFace);
  assert.doesNotThrow(()=>installWorkerFontFace({},undefined));
});
test('the built worker engine installs it',()=>{
  assert.ok(fs.readFileSync(require('./engine.cjs').engineRequire.resolve('testcafe-hammerhead/lib/client/worker-hammerhead.js'),'utf8').includes('installWorkerFontFace'));
});
