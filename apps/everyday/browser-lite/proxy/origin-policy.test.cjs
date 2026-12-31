'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {OriginRegistry,useCookieJar,uniqueCookie,requestOrigin,refererSite}=require('./origin-policy.cjs');
// The door's own codec, named rather than taken from `engine-choice.cjs`: this file has to run with
// the old engine absent (`engine/independence.test.js`), and the rule below is the door's, not the
// engine's.
const nativeCodec=require('./engine/url-codec.cjs');
const options={uid:1000,profile:'a'.repeat(32),secret:Buffer.alloc(32,7),domain:'proxy.example'};
test('scheme, host, port and profile have real separate origins',()=>{
 const r=new OriginRegistry(options);
 const urls=['https://accounts.google.com/','https://www.google.com/','http://www.google.com/','https://www.google.com:8443/'];
 const mapped=urls.map(x=>r.register(x));assert.equal(new Set(mapped).size,4);
 const other=new OriginRegistry({...options,profile:'b'.repeat(32)});
 assert.notEqual(other.register(urls[0]),mapped[0]);
 assert.equal(r.register('https://www.google.com:443/foo'),mapped[1]);
});
test('Host A cannot serve B even when URL descriptor is forged',()=>{
 const r=new OriginRegistry(options);const a=new URL(r.register('https://a.example/')).host;
 r.register('https://b.example/');
 assert.equal(r.verify(a,'https://a.example/private'),true);
 assert.equal(r.verify(a,'https://b.example/private'),false);
 assert.equal(r.verify('unknown.proxy.example','https://b.example/'),false);
});
test('origin floods cannot permanently exhaust a profile or invalidate old hosts',()=>{
 const r=new OriginRegistry({...options,limit:16});const first=r.register('https://first.example');
 for(let i=0;i<5000;i++)r.register('https://site'+i+'.example');
 assert.equal(r.byOrigin.size,16);assert.equal(r.verify(new URL(first).host,'https://first.example/path'),true);
 assert.ok(r.register('https://fresh.example'));assert.equal(r.register('https://first.example'),first);
});
test('relay never reads a private jar, regardless of descriptor',()=>{
 for(const credentials of [undefined,0,1,2])assert.equal(useCookieJar({role:'relay',credentials,sourceOrigin:'https://a.test',targetOrigin:'https://a.test'}),false);
 assert.equal(useCookieJar({role:'auth',credentials:1,sourceOrigin:'https://a.test',targetOrigin:'https://b.test'}),false);
 assert.equal(useCookieJar({role:'auth',credentials:0,sourceOrigin:'https://a.test',targetOrigin:'https://b.test'}),true);
 assert.equal(useCookieJar({role:'auth',credentials:2,sourceOrigin:'https://a.test',targetOrigin:'https://a.test'}),false);
});
test('duplicate auth cookies fail closed',()=>{
 assert.equal(uniqueCookie('auth=one; auth=two','auth'),null);
 assert.equal(uniqueCookie('other=x; auth=one','auth'),'one');
});
test('actual physical Origin wins, URL claims are not an input',()=>{
 const r=new OriginRegistry(options), a=r.register('https://a.example'), b=r.register('https://b.example');
 assert.equal(requestOrigin({origin:a,referer:b+'/invented'},r),'https://a.example');
 assert.equal(requestOrigin({origin:'null',referer:a},r),'null');
 assert.equal(requestOrigin({referer:a+'/'},r),'https://a.example');
 assert.equal(requestOrigin({},r),'null');
});
test('the referer the site is told is the referring page, in the addresses the site is written in',()=>{
 // codemirror.net's `/try/mods/` measured it 2026-12-30: 403 to a realm referer, 200 to none — its
 // nginx matches referers by host and Lite's realm host is not its domain. The old engine answers in
 // site currency too (`gateway.cjs`'s `dispatch` hook, asserted at the site by `origin-fixture.cjs`),
 // so the two columns of these cases are the two halves of its rule.
 const r=new OriginRegistry(options), a=r.register('https://a.example');
 const page=(dest,type='')=>`${a}/S${type}/${dest}`;   // a tab's referer: realm host, page in the path
 const ask=(referer,destination)=>refererSite({referer},r,destination,nativeCodec);
 assert.equal(ask(page('https://a.example/cart'),'https://a.example/style/main.css'),'https://a.example/cart',
   'same site: the whole page address, as `strict-origin-when-cross-origin` sends it');
 assert.equal(ask(page('https://a.example/cart'),'https://cdn.example/x.png'),'https://a.example/',
   'across sites: only the origin — the path is not the stranger\'s business');
 assert.equal(ask(page('https://a.example/cart'),''),'https://a.example/',
   'and a destination this cannot read gets the safe half, not no referer');
 assert.equal(ask(page('https://b.example/invented'),'https://b.example/'),'https://a.example/',
   'a realm host that does not verify against the page it names is a copied URL: it names a site, not a page');
 assert.equal(ask(a+'/','https://a.example/'),'https://a.example/',
   'a realm address that names no page still names a site');
 assert.equal(ask('https://ui.vt-proxy.example.com/','https://a.example/'),null,
   'a referer that is not one of Lite\'s names no page the site has ever seen: no header');
 assert.equal(ask('','https://a.example/'),null,'and no referer at all stays nothing');
 assert.equal(ask('nonsense','https://a.example/'),null,'a header that is not a URL answers nothing either');
});
