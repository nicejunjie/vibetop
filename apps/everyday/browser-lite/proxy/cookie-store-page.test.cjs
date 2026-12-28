'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const createCookieStore=require('./cookie-store-page.js');
function setup(cookies={}) {
  const jar=new Map(Object.entries(cookies)),writes=[];
  const document={get cookie(){return [...jar].map(([k,v])=>k+'='+v).join('; ');},
    set cookie(line){writes.push(line);const [pair]=line.split('; '),at=pair.indexOf('='),name=pair.slice(0,at);
      if(/Expires=Thu, 01 Jan 1970/.test(line))jar.delete(name);else jar.set(name,pair.slice(at+1));}};
  return {writes,store:createCookieStore({document,EventTarget,Event})};
}
test('reads the cookies the site sees',async()=>{
  const {store}=setup({a:'1',b:'x=y'});
  assert.deepEqual(await store.get('a'),{name:'a',value:'1'});
  assert.deepEqual(await store.get({name:'b'}),{name:'b',value:'x=y'});
  assert.equal(await store.get('none'),null);
  assert.equal((await store.getAll()).length,2);assert.equal((await store.getAll('a')).length,1);
  await assert.rejects(store.get(),TypeError);
});
test('writes and deletes through document.cookie and reports the change',async()=>{
  const {store,writes}=setup(),events=[];
  store.addEventListener('change',e=>events.push([e.changed.length,e.deleted.length]));
  let handled=0;store.onchange=()=>handled++;
  await store.set('t','1');
  await store.set({name:'u',value:'2',expires:Date.UTC(2030,0,1),domain:'site.example',sameSite:'lax'});
  assert.equal(writes[0],'t=1; Path=/; Secure; SameSite=strict');
  assert.equal(writes[1],'u=2; Path=/; Secure; SameSite=lax; Domain=site.example; Expires=Tue, 01 Jan 2030 00:00:00 GMT');
  await store.delete('t');assert.equal(await store.get('t'),null);
  await store.delete('never');
  assert.deepEqual(events,[[1,0],[1,0],[0,1]]);assert.equal(handled,3);
  await assert.rejects(store.set('x','a;Domain=evil.example'),TypeError);
});
test('the methods are on the interface, as in a browser, and refuse another object',async()=>{
  class CookieStore extends EventTarget{getAll(){throw new TypeError('the browser\'s own');}}
  const document={cookie:'a=1'},store=createCookieStore({document,EventTarget,Event,prototype:CookieStore.prototype});
  assert.ok(store instanceof CookieStore);assert.deepEqual(Object.keys(store),[]);
  assert.deepEqual(await CookieStore.prototype.getAll.call(store),[{name:'a',value:'1'}]);
  await assert.rejects(CookieStore.prototype.getAll.call({}),TypeError);
  let seen=0;store.onchange=()=>seen++;await store.set('b','2');assert.equal(seen,1);
});
