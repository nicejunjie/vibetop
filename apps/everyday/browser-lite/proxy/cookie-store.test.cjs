'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {CookieStore}=require('./cookie-store.cjs');
test('restart restores separate cookie partitions, expiry and HttpOnly attributes',()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'vt-cookie-test-')),file=path.join(directory,'cookies.json');
 try {
  const store=new CookieStore({file}),main=store.get('main'),third=store.get('https://top.example');
  main.setByServer('https://a.example','session=private;Secure;HttpOnly;SameSite=Strict;Path=/');
  third.setByServer('https://a.example','session=partition;Secure;SameSite=None;Path=/');
  store.close();
  const restored=new CookieStore({file});
  assert.equal(restored.get('main').getHeader({url:'https://a.example'}),'session=private');
  assert.equal(restored.get('main').getClientString('https://a.example'),'');
  assert.equal(restored.get('https://top.example').getHeader({url:'https://a.example'}),'session=partition');
  assert.equal(fs.statSync(file).mode&0o777,0o600);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('cookie limits apply across partitions and preserve newest state',()=>{
 const store=new CookieStore({maxCookies:2});
 store.get('main').setByServer('https://a.example','old=1;Path=/');
 store.get('b').setByServer('https://b.example','new=2;Path=/');
 store.get('c').setByServer('https://c.example','newest=3;Path=/');
 store.close();
 assert.equal(store.get('main').getHeader({url:'https://a.example'}),null);
 assert.equal(store.get('c').getHeader({url:'https://c.example'}),'newest=3');
});
test('a burst of changes is one save, it happens by itself, and a failed one does not take the door down',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'vt-cookie-test-')),file=path.join(directory,'cookies.json');
 const until=async check=>{for(let i=0;i<200&&!check();i++)await new Promise(done=>setTimeout(done,10));};
 const error=console.error;
 try {
  const store=new CookieStore({file,saveDelay:20}),main=store.get('main'),save=store.save;let saves=0,told=0;
  store.save=function(){saves++;return save.call(this);};
  for(let i=0;i<50;i++)main.setByServer('https://a.example','c'+i+'='+i+';Path=/');
  assert.equal(saves,0);
  await until(()=>saves);assert.equal(saves,1);
  assert.match(new CookieStore({file}).get('main').getHeader({url:'https://a.example'}),/c49=49/);
  store.close();assert.equal(saves,1,'nothing waiting, nothing written');
  store.file=path.join(directory,'missing','cookies.json');console.error=()=>{told++;};
  main.setByServer('https://a.example','late=1;Path=/');await until(()=>told);assert.equal(told,1);
  store.file=file;main.setByServer('https://a.example','later=1;Path=/');store.close();
  assert.match(new CookieStore({file}).get('main').getHeader({url:'https://a.example'}),/late=1; later=1/);
 }finally{console.error=error;fs.rmSync(directory,{recursive:true,force:true});}
});
