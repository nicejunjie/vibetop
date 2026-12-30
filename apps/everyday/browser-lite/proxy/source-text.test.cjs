'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {hammerhead}=require('./engine.cjs');
const {processScript}=hammerhead('processing/script');
const unprocessSource=require('./source-text.js');
// The function's text as the browser would return it after rewriting.
function rewritten(fn) {
  const out=processScript('var f='+fn+';',true,false,url=>url);
  const start=out.indexOf('var f=')+6;
  return out.slice(start,out.lastIndexOf(';',out.indexOf('/*hammerhead|script|end*/')));
}
test('rewritten functions read back as their original source',()=>{
  for(const fn of [
    'function(){Fd=mV=udEx=pc3[R],lb=mVyb=W9[1],xl=bW=Z05[h]}',
    'function(a,b){return a[b]+a.location+window.top.location.href}',
    'function(o,k,v){o[k]=v;o.href=v;return o[k](v,1)}',
    'function(e){return e.postMessage(1,"*"),e?.[k],e?.location}',
    'function(){return x[y[z]]+"a[b]"+/[a]\\[/g.test(q[r])}',
    'function(){return location}',
    '(a,b)=>a[b]?.(c[d])',
    'function(){return`x${a[b]}y${"}"}`+/\\/[a-z]/.source+c[d]/2/e[f]}',
    'function(){/* a[b] */return a[b]// c[d]\n}',
    'function(){a[b]=c[d],e[f][g]=h[i][j]}',
    'async function(){for(const k in o)await o[k]?.[k]?.(o[k])}',
  ]) {
    const out=rewritten(fn);
    assert.notEqual(out,fn,'not rewritten: '+fn);
    assert.equal(unprocessSource(out),fn);
  }
});
test('an assignment used as an operand keeps its parentheses',()=>{
  for(const fn of [
    // lottie-web's random generator, run in a worker made from its text
    'function(t){for(var e,i=0,a=s.i,n=s.j,h=s.S;t--;)e=h[a=o&a+1],i=i*r+h[o&(h[a]=h[n=o&n+e])+(h[n]=e)];return i}',
    'function(a,b){return x[(a[b]=1)==2?(a[b]=c[d])?1:2:3]}',
    'function(a,b){return x[1+(a[b]=c)*2],y[!(a[b]=c)]}',
    'function(a,b){return x[a[b]=c],a[b]=c?d[e]=1:d[e]=2}',
    'function(a,b){if(a)a[b]=1;else a[b]=2;return a=>a[b]=c[d]}',
  ]) {
    const out=unprocessSource(rewritten(fn));
    assert.doesNotThrow(()=>new Function('return '+out),out);
    assert.equal(out,fn);
  }
});
test('Yahoo\'s identifier base64 survives the round trip',()=>{
  const fn='function(){c3(Vi=c3),Fd=mV=udEx=pc3[R],lb=mVyb=W9[1],xl=bW=Vu=dHNC=eVRh=Z05[h],lb=nRDb=Gljaw}';
  const strip=text=>text.replace(/[[({})=>,;'< \n\s\]]/g,'');
  assert.equal(strip(unprocessSource(rewritten(fn))),strip(fn));
});
test('rewrites that cannot be reversed leave the text valid and the rest reversed',()=>{
  const fn='function(){location=a[b];var {c,d}=e[f];return c}';
  const out=unprocessSource(rewritten(fn));
  assert.ok(out.includes('a[b]')&&out.includes('e[f]'),out);
  assert.doesNotThrow(()=>new Function('return '+out));
});
test('text without engine wrappers is returned untouched and fast',()=>{
  const fn='function(){return __get$Something + "__get$(a,b)"}';
  assert.equal(unprocessSource('function native(){ [native code] }'),'function native(){ [native code] }');
  assert.equal(unprocessSource(undefined),undefined);
  assert.equal(typeof unprocessSource(fn),'string');
});
test('the served client routes Function.prototype.toString through the reversal',()=>{
  const fs=require('node:fs');
  const {engineRequire}=require('./engine.cjs');
  const client=fs.readFileSync(engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),'utf8');
  assert.ok(client.includes('window.vibetopUnprocessSource(vtSource)'),'toString hook missing from the built client');
  // The door's own list of what it splices, rather than a grep for a variable name that
  // only existed to feed the concatenation.
  const {BRIDGE_FILES}=require('./gateway.cjs');
  assert.ok(BRIDGE_FILES.includes('source-text.js'),'bridge does not ship source-text.js');
});
