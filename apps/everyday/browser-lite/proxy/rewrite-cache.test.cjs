'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createRewriteCache}=require('./rewrite-cache.cjs');
const {createNativeEngine}=require('./engine/adapter.cjs');

const url=tab=>(destination,options={})=>'https://realm.test/'+tab+'!'+(options.resourceType||'')+'/'+destination;
const direct=(tab,options)=>createNativeEngine({url:url(tab)}).rewrite(options);
const FILES=[
  {kind:'script',baseUrl:'https://site.example/a/app.js',text:'import x from "./b.js?q=\\\\";import("./c.js#a\\\\b");import(x);const here=import.meta.url,l=window.location.href;'
    +'const {parent:p}=(1,window);"vt0u0x";'},
  {kind:'css',baseUrl:'https://site.example/a/app.css',text:'@import "x.css";a[href^="/x"]{background:url(i.png)}@font-face{src:url("f f.woff2")}.it\\\'s{b:url(/z)}'},
  {kind:'script',baseUrl:'https://site.example/empty.js',text:'const nothing=1;'},
];
async function using(options,use) {
  const cache=createRewriteCache({size:2,minLength:0,...options});
  try { return await use(cache); } finally { await cache.close(); }
}

test('a kept answer is the engine\'s own, for whichever tab asks',()=>using({},async cache=>{
  for(const file of FILES)for(const tab of ['one','two'])
    assert.equal(await cache.rewrite({...file,url:url(tab)}),direct(tab,file));
  assert.deepEqual({...cache.stats},{hits:FILES.length,disk:0,made:FILES.length});
}));

test('two tabs asking at once are one rewrite, and a changed file is another',()=>using({},async cache=>{
  const [file]=FILES;
  await Promise.all(['one','two','three'].map(tab=>cache.rewrite({...file,url:url(tab)})));
  assert.equal(cache.stats.made,1);
  const changed={...file,text:file.text+'top.x=1'};
  assert.equal(await cache.rewrite({...changed,url:url('one')}),direct('one',changed));
  assert.equal(cache.stats.made,2);
}));

test('entries outlive the door, and one that was cut short is made again',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-rewritten-'));
  const kept=()=>fs.readdirSync(dir).filter(name=>name.endsWith('.json'));
  const [file]=FILES;
  try {
    await using({dir},async cache=>{await cache.rewrite({...file,url:url('one')});for(let i=0;i<100&&!kept().length;i++)await new Promise(done=>setTimeout(done,20));});
    assert.equal(kept().length,1);
    assert.equal(fs.statSync(path.join(dir,kept()[0])).mode&0o777,0o600);
    await using({dir},async cache=>{
      assert.equal(await cache.rewrite({...file,url:url('two')}),direct('two',file));
      assert.deepEqual({...cache.stats},{hits:0,disk:1,made:0});
    });
    await using({dir,revision:'another engine'},async cache=>{await cache.rewrite({...file,url:url('one')});assert.equal(cache.stats.made,1);});
    for(const name of kept())fs.writeFileSync(path.join(dir,name),'{"text":["a"');
    await using({dir},async cache=>{assert.equal(await cache.rewrite({...file,url:url('one')}),direct('one',file));assert.equal(cache.stats.made,1);});
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('the disk and the memory both have an end',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-rewritten-'));
  try {
    for(let i=0;i<8;i++){const at=path.join(dir,i+'.json');fs.writeFileSync(at,'x'.repeat(1000));fs.utimesSync(at,i+1,i+1);}
    await using({dir,diskBytes:3000,memoryBytes:300},async cache=>{
      for(let i=0;i<100&&fs.readdirSync(dir).length>3;i++)await new Promise(done=>setTimeout(done,20));
      assert.deepEqual(fs.readdirSync(dir).sort(),['5.json','6.json','7.json'],'the longest unused went');
      for(const letter of 'abc')await cache.rewrite({kind:'script',baseUrl:'https://s.example/',text:'var '+letter.repeat(200),url:url('one')});
      await cache.rewrite({kind:'script',baseUrl:'https://s.example/',text:'var '+'c'.repeat(200),url:url('one')});
      assert.equal(cache.stats.hits,1);
    });
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('what is not worth keeping, and a pool that is gone, leave the work to the caller',async()=>{
  await using({minLength:4096},async cache=>assert.equal(await cache.rewrite({...FILES[0],url:url('one')}),null));
  await using({},async cache=>assert.equal(await cache.rewrite({kind:'page',baseUrl:'https://s.example/',text:'<p>',url:url('one')}),null));
  const cache=createRewriteCache({size:1,minLength:0});await cache.close();
  assert.equal(await cache.rewrite({...FILES[0],url:url('one')}),null);
});
