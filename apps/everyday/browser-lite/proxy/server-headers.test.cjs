'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {SERVER_HEADERS,applyServerHeaders}=require('./server-headers.cjs');

// The gateway decides these headers at its own door, so the decision applies to
// every answer — a proxied page, one of Lite's own routes, and a refusal before
// the engine is even asked. These tests pin all three, because the code they
// replaced lived inside the rewrite engine's request handler and applied to the
// first two by accident.
function written(statusCode,...rest){
  const res={statusCode,headers:undefined,args:null,writeHead(...call){this.args=call;return this;}};
  applyServerHeaders(res);
  res.writeHead(statusCode,...rest);
  const headers=res.args[res.args.length-1];
  const decided={};
  if(Array.isArray(headers))for(let index=0;index<headers.length;index+=2)decided[String(headers[index]).toLowerCase()]=headers[index+1];
  else if(headers)for(const name of Object.keys(headers))decided[name.toLowerCase()]=headers[name];
  return decided;
}

test('the headers Lite answers with, whatever the upstream sent',()=>{
  const headers=written(200,{
    'content-type':'text/html; charset=utf-8',
    'referrer-policy':'no-referrer',
    'permissions-policy':'sync-xhr=(self https://shop.example)',
    'feature-policy':'fullscreen *',
    'cross-origin-embedder-policy':'require-corp',
    'link':'</style.css>; rel=preload',
    'report-to':'{"group":"default"}',
    'x-frame-options':'DENY',
  });
  assert.equal(headers['content-type'],'text/html; charset=utf-8','untouched');
  assert.equal(headers['referrer-policy'],'strict-origin-when-cross-origin');
  for(const name of ['permissions-policy','feature-policy','cross-origin-embedder-policy','link','report-to'])
    assert.equal(headers[name],undefined,name+' is dropped');
  assert.equal(headers['x-frame-options'],'DENY','a header this map says nothing about is left for the transform table');
});

test('a header the response did not carry is not invented, except the one that is',()=>{
  const headers=written(200,{'content-type':'text/plain'});
  assert.equal(headers['referrer-policy'],'strict-origin-when-cross-origin');
  assert.equal(headers['link'],undefined);
});

test('an array of headers is decided the same way, in place',()=>{
  const headers=written(200,['content-type','text/html','Link','</a>; rel=icon','Report-To','{}']);
  assert.equal(headers['content-type'],'text/html');
  assert.equal(headers['link'],undefined);
  assert.equal(headers['report-to'],undefined);
  assert.equal(headers['referrer-policy'],'strict-origin-when-cross-origin','appended when absent');
});

test('a status message survives, and a socket without writeHead is left alone',()=>{
  const res={args:null,writeHead(...call){this.args=call;return this;}};
  applyServerHeaders(res);
  assert.equal(res.writeHead(204,'No Content'),res,'the wrapper returns what writeHead returns');
  assert.deepEqual(res.args,[204,'No Content'],'a status message with no headers is passed through');
  const withHeaders={args:null,writeHead(...call){this.args=call;}};
  applyServerHeaders(withHeaders);
  withHeaders.writeHead(200,'OK',{'content-type':'text/plain'});
  assert.deepEqual(withHeaders.args,[200,'OK',{'content-type':'text/plain','referrer-policy':'strict-origin-when-cross-origin'}]);
});

test('the map is the whole policy — a policy is never called without its value',()=>{
  for(const [name,policy] of Object.entries(SERVER_HEADERS))
    assert.ok(policy('a value')===undefined||typeof policy('a value')==='string',name);
  assert.equal(SERVER_HEADERS['referrer-policy']('no-referrer'),'strict-origin-when-cross-origin');
});

test('a page, a route and a refusal all get the same headers through the real gateway',{timeout:20000},async()=>{
  const http=require('node:http'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {BrowserGateway}=require('./gateway.cjs');const {RealmOrigins}=require('./realm-origins.cjs');const {EgressProxy}=require('./egress.cjs');
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'vt-server-headers-'));
  const source=http.createServer((req,res)=>{res.writeHead(200,{
    'content-type':'text/html; charset=utf-8','referrer-policy':'no-referrer',
    'permissions-policy':'sync-xhr=(self https://shop.example)','link':'</style.css>; rel=preload',
    'report-to':'{"group":"default"}'});res.end('<p>page</p>');});
  await new Promise(resolve=>source.listen(0,'127.0.0.1',resolve));
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:source.address().port})});
  const registry=new RealmOrigins({uid:1000,profile:'a'.repeat(32),secret:'test',domain:'realms.proxy.example.com'});
  const identity={uid:1000,profile:'a'.repeat(32),epoch:1};
  const parentOrigin='https://ui.proxy.example.com';
  const gateway=new BrowserGateway({registry,ingressIdentity:identity,engineSessionId:'stableTestEngine',externalProxy:await egress.listen(),parentOrigin});
  const socketPath=path.join(temporary,'g.sock');await gateway.listen(socketPath);
  const authorization={...identity,lease:'b'.repeat(32),relay:'test.relay',expires:Math.floor(Date.now()/1000)+60};
  const get=(url,referer,role='auth')=>new Promise((resolve,reject)=>{
    const request=http.request({socketPath,path:url.pathname+url.search,headers:{Host:url.host,'X-VT-Browser-Role':role,
      Accept:'text/html,application/xhtml+xml','Sec-Fetch-Dest':'iframe','Sec-Fetch-Mode':'navigate','Sec-Fetch-Site':'same-site',Referer:referer,
      ...Object.fromEntries(Object.entries(authorization).map(([k,v])=>['X-VT-Browser-'+k,String(v)]))}},res=>{
        let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));});
    request.on('error',reject);request.end();});
  try {
    const opened=registry.scope.run({authorization},()=>gateway.open('http://shop.example/',{tabId:'tab-1',epoch:1}));
    const entry=await get(new URL(opened.entry),parentOrigin+'/');
    assert.equal(entry.status,303);
    assert.equal(entry.headers['referrer-policy'],'strict-origin-when-cross-origin','a redirect at the gate carries the policy');
    assert.equal(entry.headers['cache-control'],'no-store');
    const page=await get(new URL(entry.headers.location),parentOrigin+'/');
    assert.equal(page.status,200);
    assert.ok(page.text.includes('<p>page</p>'),page.text.slice(0,200));
    assert.equal(page.headers['referrer-policy'],'strict-origin-when-cross-origin','the upstream value is not the tab\'s');
    assert.equal(page.headers['permissions-policy'],undefined);
    assert.equal(page.headers['link'],undefined);
    assert.equal(page.headers['report-to'],undefined);
    assert.match(page.headers['content-security-policy'],/frame-ancestors/,'the engine still owns the frame policy');
    // One of Lite's own routes, answered without the engine at all.
    const bridge=new URL(entry.headers.location);bridge.pathname='/__vt/bridge.js';
    const asset=await get(bridge,entry.headers.location);
    assert.equal(asset.status,200);
    assert.match(asset.headers['cache-control'],/max-age=31536000/,'the engine still serves its own static assets');
    assert.equal(asset.headers['referrer-policy'],undefined,'a static asset answers through setHeader, and has no document to give a policy to');
    // And a refusal: no session cookie, no relay role.
    const denied=await get(new URL(entry.headers.location),parentOrigin+'/','entry');
    assert.ok(denied.status===401||denied.status===403,'denied: '+denied.status);
    assert.equal(denied.headers['cache-control'],'no-store');
    assert.equal(denied.headers['referrer-policy'],'strict-origin-when-cross-origin');
  } finally {
    await gateway.close();await egress.close();source.close();fs.rmSync(temporary,{recursive:true,force:true});
  }
});
