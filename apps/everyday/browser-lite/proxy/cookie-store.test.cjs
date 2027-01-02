'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {NativeCookieJar}=require('./native-session.cjs');
const {CookieStore:Store}=require('./cookie-store.cjs');
class CookieStore extends Store {constructor(options){super({jarFor:()=>new NativeCookieJar(),...options});}}
test('restart restores separate cookie partitions, expiry and HttpOnly attributes',()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'vt-cookie-test-')),file=path.join(directory,'cookies.json');
 try {
  const store=new CookieStore({file}),main=store.get('main'),third=store.get('https://top.example');
  main._set('https://a.example','session=private;Secure;HttpOnly;SameSite=Strict;Path=/',false);
  third._set('https://a.example','session=partition;Secure;SameSite=None;Path=/',false);
  store.close();
  const restored=new CookieStore({file});
  assert.equal(restored.get('main').getHeader({url:'https://a.example'}),'session=private');
  assert.equal(restored.get('main').getCookiesSync('https://a.example')[0].httpOnly,true);
  assert.equal(restored.get('https://top.example').getHeader({url:'https://a.example'}),'session=partition');
  assert.equal(fs.statSync(file).mode&0o777,0o600);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('cookie limits apply across partitions and preserve newest state',()=>{
 const store=new CookieStore({maxCookies:2});
 store.get('main')._set('https://a.example','old=1;Path=/',false);
 store.get('b')._set('https://b.example','new=2;Path=/',false);
 store.get('c')._set('https://c.example','newest=3;Path=/',false);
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
  for(let i=0;i<50;i++)main._set('https://a.example','c'+i+'='+i+';Path=/',false);
  assert.equal(saves,0);
  await until(()=>saves);assert.equal(saves,1);
  assert.match(new CookieStore({file}).get('main').getHeader({url:'https://a.example'}),/c49=49/);
  store.close();assert.equal(saves,1,'nothing waiting, nothing written');
  store.file=path.join(directory,'missing','cookies.json');console.error=()=>{told++;};
  main._set('https://a.example','late=1;Path=/',false);await until(()=>told);assert.equal(told,1);
  store.file=file;main._set('https://a.example','later=1;Path=/',false);store.close();
  assert.match(new CookieStore({file}).get('main').getHeader({url:'https://a.example'}),/late=1; later=1/);
 }finally{console.error=error;fs.rmSync(directory,{recursive:true,force:true});}
});
