'use strict';
// Hammerhead rewrites `let {a,...rest}=x` and `let [a]=x` into calls of two
// helpers that were not faithful:
// - The object rest used Object.keys(), so symbol-keyed properties vanished
//   (GitHub hangs a decoder on one: its issue lists failed to load), and a
//   numeric key such as {0:a,...rest} stayed in the rest.
// - The array one read the iterator to its end, so `let [id]=ids()` with an
//   endless generator froze the page. The pattern's length is passed now, and
//   like the language, the iterator is closed after that many values.
// The helpers exist three times: in the window, in every script's header (for
// workers) and in worker-module-runtime.cjs.
const fs=require('node:fs');
function restObject(o,p) {
  if(o==null)throw new TypeError('Cannot destructure '+o);
  p=p.map(function(x){return typeof x=='symbol'?x:''+x});var n={},k=vtNative.keys(Object(o)),i;
  for(i=0;i<k.length;i++)if(p.indexOf(k[i])<0&&vtNative.own.call(o,k[i]))n[k[i]]=o[k[i]];
  return n;
}
function arrayFrom(r,c) {
  if(!r||vtNative.isArray(r)||typeof r[Symbol.iterator]!='function')return r;
  if(c===undefined)return vtNative.from.call(Array,r);
  var a=[],t=r[Symbol.iterator](),x;
  while(a.length<c){x=t.next();if(x.done)return a;a.push(x.value)}
  if(t.return)t.return();
  return a;
}
// Natives are read once: old libraries replace Array.from with their own.
const helper=fn=>('(function(vtNative){return '+fn+'})({keys:Reflect.ownKeys,own:Object.prototype.propertyIsEnumerable,isArray:Array.isArray,from:Array.from})').replace(/\s*\n\s*/g,'');
const REST=helper(restObject),FROM=helper(arrayFrom);
const MARKER='/* vt-destructuring */';
function patchDestructuring(engineRequire) {
  const lib=name=>engineRequire.resolve('testcafe-hammerhead/lib/'+name);
  function edit(file,edits) {
    let code=fs.readFileSync(file,'utf8');if(code.includes(MARKER))return;
    for(const [from,to] of edits) {
      if((code.match(new RegExp(from.source,'g'))||[]).length!==1)throw new Error('Destructuring patch anchor changed: '+file+': '+from);
      code=code.replace(from,to);
    }
    fs.writeFileSync(file,code+'\n'+MARKER+'\n');
  }
  // How many values the pattern takes; a rest element takes them all.
  const limit=type=>'(value, pattern.elements.some(function (e) { return e && e.type === '+type+'; }) ? void 0 : pattern.elements.length);';
  const builder=[/function createArrayWrapper\(array\) \{([\s\S]{0,160}?), \[array\]\);/,
    (_,body)=>'function createArrayWrapper(array, limit) {'+body+', limit === void 0 ? [array] : [array, createSimpleLiteral(limit)]);'];
  const header=[
    [/function\(o,p\)\{var k=Object\.keys\(o\),n=\{\};.{0,90}?return n\}/,()=>REST],
    [/function\(r\)\{if\(!r\)return r;return!Array\.isArray\(r\).{0,90}?Array\.from\(r\):r\}/,()=>FROM]];
  edit(lib('processing/script/node-builder.js'),[builder]);
  edit(lib('processing/script/header.js'),header);
  edit(lib('processing/script/destructuring.js'),[
    [/value = \(0, node_builder_1\.createArrayWrapper\)\(value\);/,()=>'value = (0, node_builder_1.createArrayWrapper)'+limit('esotope_hammerhead_1.Syntax.RestElement')]]);
  edit(lib('client/hammerhead.js'),[builder,...header,
    [/value = createArrayWrapper\(value\);/,()=>'value = createArrayWrapper'+limit('Syntax_1.RestElement')],
    [/value: function \(obj, excludeProps\) \{[\s\S]{0,500}?return rest;\s*\}/,()=>'value: '+REST],
    [/value: function \(target\) \{\s*if \(!target\)\s*return target;[\s\S]{0,420}?arrayFrom\.call\(nativeMethods\.Array, target\) : target;\s*\}/,()=>'value: '+FROM]]);
}
module.exports={patchDestructuring,REST,FROM};
