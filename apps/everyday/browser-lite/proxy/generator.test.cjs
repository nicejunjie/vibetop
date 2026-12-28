'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),Module=require('node:module');
const {engineRequire}=require('./engine.cjs');
const inner=Module.createRequire(engineRequire.resolve('testcafe-hammerhead'));
const {generate}=inner('esotope-hammerhead'),acorn=inner('acorn-hammerhead');
const options={ecmaVersion:2022,allowReturnOutsideFunction:true};
const generated=source=>generate(acorn.parse(source,options),{format:{quotes:'double',escapeless:true,compact:true}});
const tree=source=>JSON.stringify(acorn.parse(source,options),(key,value)=>['start','end','raw','range','loc'].includes(key)?undefined:value);
test('code the engine writes out again means the same',()=>{
  const members=['static type=`a`','static x','static #p=1;static g(){return this.#p}','static ["k"]=1','static 5=1','static async m(){}','static async *m(){yield 1}',
    'static *m(){yield 1}','static m(){}','static get v(){return 1}','static async=1','static static=1','static{this.z=1}','static async ["m"](){}','static async #m(){}',
    'async *m(){}','get;set;x=1','x=(1,2)','static x=class{static y=1}'].map(member=>'(class{'+member+'})');
  for(const source of [...members,'({a=1})=>a','function f({a=1,b:c=2,...d}){}','let {a=b,c}=d','([a,b=2,...c])=>a','(a**b)**c','a**b**c','(-a)**b','a**-b','a*b**c','(a??b)||c',
    'new (a())()','async()=>{(await a).b}','a=>({b:1})','(a,b)','a- -b','a+ +b','`a${b}c`','if(a){if(b)c}else d','class A extends (b,c){}','(class extends(b=c){})','class A extends(b||c){}','class A extends b.c(d){}','({...a}=b)','({...a})=>a'])
    assert.equal(tree(generated(source)),tree(source),source+' became '+generated(source));
});
test('the page\'s copy of the generator has the same fixes',()=>{
  const client=fs.readFileSync(engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),'utf8');
  assert.ok(client.includes('/* vt-generator */')&&!client.includes("'static' + _.optSpace"));
});
