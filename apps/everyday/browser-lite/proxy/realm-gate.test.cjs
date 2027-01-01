'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {RealmRegistry,mainContext,childContext}=require('./realm-policy.cjs');
const {authorizeRequest}=require('./realm-gate.cjs');
function fixture(){const r=new RealmRegistry({uid:1000,profile:'a'.repeat(32),secret:'test',domain:'proxy.example.com'});
 const a=r.register('https://a.example',mainContext('https://a.example'));
 return {r,a,b:r.register('https://b.example',childContext(a.context,'https://b.example')),css:r.register('https://cdn.example',a.context)};}
function headers(source,dest='image',extra={}){return {'sec-fetch-mode':dest==='iframe'?'navigate':'no-cors','sec-fetch-dest':dest,'sec-fetch-site':'same-site',referer:source.physical+'/',...extra};}
test('native WebSocket Origin proves context without Fetch Metadata',()=>{
 const {r,a,b,css}=fixture();
 for(const target of [a,css])assert.equal(authorizeRequest({origin:a.physical},target,r,{websocket:true}).allowed,true);
 for(const origin of [undefined,'null','https://unknown.example',b.physical])
  assert.equal(authorizeRequest({origin,referer:a.physical},a,r,{websocket:true}).allowed,false);
 assert.equal(authorizeRequest({origin:a.physical},a,r).allowed,false);
});
test('valid stylesheet chains retain document cookies but a foreign frame cannot load those stylesheet URLs',()=>{
 const {r,a,b,css}=fixture();
 assert.equal(authorizeRequest(headers(a,'style'),css,r).allowed,true);
 assert.equal(authorizeRequest(headers(css),a,r).allowed,true);
 assert.equal(authorizeRequest(headers(b,'style'),css,r).allowed,false);
 assert.equal(authorizeRequest(headers(b),a,r).allowed,false);
});
test('an unknown initiator is served anonymously at most, also with a copied signed target URL',()=>{
 const {r,a,css}=fixture();
 // about:blank documents send no source; the gateway withholds cookies and caching.
 for(const dest of ['style','script','image'])for(const target of [css,a])
  assert.deepEqual(authorizeRequest(headers(css,dest,{referer:undefined}),target,r),{allowed:true,source:null,navigation:false,anonymous:true},dest);
 assert.equal(authorizeRequest(headers(a,'image'),css,r).anonymous,undefined);
 const none={referer:undefined};
 for(const more of [{origin:'null'},{referer:'https://unknown.example/'},{'sec-fetch-mode':'cors'},{'sec-fetch-site':'cross-site'}])
  assert.equal(authorizeRequest(headers(css,'style',{...none,...more}),css,r).allowed,false,JSON.stringify(more));
 for(const dest of ['iframe','worker','font','empty','manifest'])assert.equal(authorizeRequest(headers(css,dest,none),a,r).allowed,false,dest);
});
test('only a validated main transaction upgrades a nested frame context',()=>{
 const {r,a,b}=fixture();
 assert.equal(authorizeRequest(headers(a,'iframe'),b,r).allowed,true);
 assert.equal(authorizeRequest(headers(b,'iframe'),a,r).allowed,false);
 assert.equal(authorizeRequest(headers(b,'iframe'),a,r,{approvedMain:true}).allowed,true);
});
test('resource-only hosts cannot become execution contexts and service workers stay denied',()=>{
 const {r,a,css}=fixture();
 for(const dest of ['iframe','document','frame','worker','sharedworker','serviceworker','object','embed'])
  assert.equal(authorizeRequest(headers(a,dest),css,r).allowed,false,dest);
 assert.equal(authorizeRequest(headers(a,'worker',{'sec-fetch-site':'same-origin'}),a,r).allowed,true);
 assert.equal(authorizeRequest(headers(a,'sharedworker',{'sec-fetch-site':'same-origin'}),a,r).allowed,false);
 assert.equal(authorizeRequest(headers(a,'serviceworker',{'sec-fetch-site':'same-origin'}),a,r).allowed,false);
});
test('an opaque origin names nobody, so the gate reads its referer instead',()=>{
 const {r,a,b,css}=fixture();
 // codemirror.net/try/'s sandbox frame, measured: opaque document (the site's own `sandbox`
 // attribute has no `allow-same-origin`), so WebKit sends its module fetches as
// `Origin: null` with `sec-fetch-site: cross-site` and the frame's realm URL as referer.
 const module={...headers(a,'script',{'sec-fetch-mode':'cors','sec-fetch-site':'cross-site'}),origin:'null'};
 assert.equal(authorizeRequest(module,css,r).allowed,true,'a module of the realm the frame stands on');
 assert.equal(authorizeRequest(module,a,r).allowed,true,'and its own document\'s realm, same answer');
 assert.equal(authorizeRequest(module,b,r).allowed,false,'but not a second site\'s realm: the referer names one, and only one');
 assert.equal(authorizeRequest({...module,referer:undefined},css,r).allowed,false,'no Origin, no referer: nobody is provably asking');
 assert.equal(authorizeRequest({...module,referer:'https://stranger.example/'},css,r).allowed,false,'a realm address copied by a document we never served');
 assert.equal(authorizeRequest({...module,'sec-fetch-site':'same-origin'},b,r).allowed,true,
  'standing on the realm it asks about is the browser\'s own proof, opaque origin or not');
});
test('module dependency worker/cors metadata permits resources without promoting entries',()=>{
 const {r,a,b,css}=fixture();
 const dependency=headers(a,'worker',{'sec-fetch-mode':'cors',origin:a.physical});
 assert.equal(authorizeRequest(dependency,css,r,{workerModule:true}).allowed,true);
 assert.equal(authorizeRequest(dependency,css,r).allowed,false);
 for(const mode of ['same-origin','no-cors'])assert.equal(authorizeRequest({...dependency,'sec-fetch-mode':mode},css,r,{workerModule:true}).allowed,false);
 for(const dest of ['sharedworker','serviceworker','iframe'])assert.equal(authorizeRequest({...dependency,'sec-fetch-dest':dest},css,r,{workerModule:true}).allowed,false);
 assert.equal(authorizeRequest({...dependency,origin:b.physical},css,r,{workerModule:true}).allowed,false);
 assert.equal(authorizeRequest({...dependency,origin:'null'},css,r,{workerModule:true}).allowed,true,
  'an opaque worker is still the referring realm\'s worker — the referer is the evidence, the `null` Origin is nobody');
 assert.equal(authorizeRequest({...dependency,origin:'null',referer:undefined},css,r,{workerModule:true}).allowed,false,
  'without it there is nothing left to read, and a copied URL is not proof');
});

test('a sandboxed document that names nobody is a stranger: served without an identity',()=>{
 const {r,a}=fixture(),nobody=(dest,mode,extra)=>headers(a,dest,{'sec-fetch-site':'cross-site','sec-fetch-mode':mode,origin:undefined,referer:undefined,...extra});
 const anonymous={allowed:true,source:null,navigation:false,anonymous:true,cookies:false},on={opaque:true};
 assert.deepEqual(authorizeRequest(nobody('script','no-cors'),a,r,on),anonymous);
 assert.deepEqual(authorizeRequest(nobody('empty','cors',{origin:'null'}),a,r,on),anonymous);
 for(const [dest,mode] of [['worker','same-origin'],['object','no-cors']])
  assert.equal(authorizeRequest(nobody(dest,mode),a,r,on).allowed,false,dest);
 const framed={allowed:true,source:null,navigation:true,anonymous:true,cookies:false,sandboxed:true},go=extra=>nobody('iframe','navigate',extra);
 assert.deepEqual(authorizeRequest(go(),a,r,on),framed,'a frame inside it, as Chromium asks');
 assert.deepEqual(authorizeRequest(go({referer:a.physical+'/x'}),a,r,on),framed,'and as WebKit does');
 assert.equal(authorizeRequest(go({referer:'https://stranger.example/'}),a,r,on).allowed,false,'another site embedding the address');
 assert.equal(authorizeRequest(go({origin:'https://stranger.example'}),a,r,on).allowed,false);
 assert.equal(authorizeRequest(go(),a,r).allowed,false);
 assert.equal(authorizeRequest(nobody('script','no-cors'),a,r).allowed,false,'not on the other engine');
 assert.equal(authorizeRequest(nobody('empty','cors',{origin:'https://stranger.example'}),a,r,on).allowed,false);
});
