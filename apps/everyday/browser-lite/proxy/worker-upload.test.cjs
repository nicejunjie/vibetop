'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mainContext}=require('./realm-policy.cjs');
// Its own file: the gateway allows one browser profile per process.
// The page starts a blob worker before its source upload finishes (a
// synchronous upload froze Yahoo Finance for 10 s), so the worker's script
// request must wait for the upload rather than fail.
test('a worker started before its upload receives the rewritten source',{timeout:15000},async()=>{
  const http=require('node:http'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {BrowserGateway}=require('./gateway.cjs');const {RealmOrigins}=require('./realm-origins.cjs');const {EgressProxy}=require('./egress.cjs');
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'vt-worker-'));
  const source=http.createServer((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end('<p>page</p>');});
  await new Promise(r=>source.listen(0,'127.0.0.1',r));
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:source.address().port})});
  const registry=new RealmOrigins({uid:1000,profile:'a'.repeat(32),secret:'test',domain:'realms.proxy.example.com'});
  const identity={uid:1000,profile:'a'.repeat(32),epoch:1};
  const gateway=new BrowserGateway({registry,ingressIdentity:identity,engineSessionId:'stableTestEngine',externalProxy:await egress.listen(),parentOrigin:'https://ui.proxy.example.com'});
  const socketPath=path.join(temporary,'g.sock');await gateway.listen(socketPath);
  const authorization={...identity,lease:'b'.repeat(32),relay:'test.relay',expires:Math.floor(Date.now()/1000)+60};
  const page=new URL(registry.scope.run({authorization},()=>gateway.url('http://shop.example/',{context:mainContext('http://shop.example')})));
  const auth=Object.fromEntries(Object.entries(authorization).map(([k,v])=>['X-VT-Browser-'+k,String(v)]));
  const call=(method,pathname,headers,body)=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath,method,path:pathname,headers:{Host:page.host,'X-VT-Browser-Role':'auth',Referer:page.href,...auth,...headers}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,text}));});
    req.on('error',reject);req.end(body);});
  const upload=(id,body)=>call('POST','/__vt/worker',{Origin:page.origin,'Sec-Fetch-Dest':'empty','Sec-Fetch-Mode':'cors','Sec-Fetch-Site':'same-origin',
    'X-Browser-Worker-URL':'blob:'+page.origin+'/0f8fad5b-d9cb-469f-a165-70867728950e','X-Browser-Worker-Id':id,'Content-Type':'text/plain'},body);
  const start=id=>call('GET','/__vt/worker?id='+id,{'Sec-Fetch-Dest':'worker','Sec-Fetch-Mode':'same-origin','Sec-Fetch-Site':'same-origin'});
  try {
    const id='w'.repeat(43);
    const worker=start(id);
    await new Promise(r=>setTimeout(r,100));
    assert.equal((await upload(id,'fetch("/api/data");postMessage(1);')).status,200);
    const response=await worker;
    assert.equal(response.status,200);
    assert.match(response.text,/hammerhead\|script\|start/,'the source was rewritten before it ran');
    assert.notEqual((await upload(id,'postMessage(2)')).status,200,'an id cannot be reused');
    // A blob: or data: module worker runs at an address of this site that only
    // the upload answers, so its imports and its runtime keep the session.
    const {hammerhead}=require('./engine.cjs'),urls=hammerhead('utils/url'),kind=urls.getResourceTypeString({isScript:true,isWorkerModule:true});
    const own=urls.parseProxyUrl(page.href),windowId=own.windowId.split('~')[0]+'~tab~test.relay';
    const address=(name,origin='http://shop.example')=>registry.scope.run({authorization},()=>gateway.url(origin+'/.vibetop-worker/'+name,{resourceType:kind,windowId,charset:'utf-8'}));
    const uploadModule=(name,body,target,from='data:')=>call('POST','/__vt/worker',{Origin:page.origin,'Sec-Fetch-Dest':'empty','Sec-Fetch-Mode':'cors','Sec-Fetch-Site':'same-origin',
      'X-Browser-Worker-URL':from,'X-Browser-Worker-Id':name,'X-Browser-Worker-Module':target,'Content-Type':'text/plain'},body);
    const load=(target,dest='worker')=>{const u=new URL(target);return call('GET',u.pathname+u.search,{'Sec-Fetch-Dest':dest,'Sec-Fetch-Mode':'same-origin','Sec-Fetch-Site':'same-origin'});};
    const module='m'.repeat(43),loading=load(address(module));
    await new Promise(r=>setTimeout(r,50));
    assert.equal((await uploadModule(module,'import "http://cdn.example/a.js";await import("http://cdn.example/b.js");',address(module))).status,200);
    const served=await loading;
    assert.equal(served.status,200);
    assert.match(served.text,/vt-worker-module-start/);
    assert.match(served.text,/import\s+"https:[^"]*!sm!utf-8\/http:\/\/cdn\.example\/a\.js"/,'static imports stay in the module graph');
    assert.equal((await load(address(module),'script')).status,403,'only a worker may load it');
    for(const [name,target] of [['n'.repeat(43),address('o'.repeat(43))],['p'.repeat(43),address('p'.repeat(43)).replace('!sm!','!s!')],['q'.repeat(43),'nonsense']])
      assert.notEqual((await uploadModule(name,'postMessage(1)',target)).status,200,'the address must be the upload\'s own');
    assert.notEqual((await uploadModule('r'.repeat(43),'import "./x.js"',address('r'.repeat(43)))).status,200,'a data: module has no folder to import from');
    // A source that cannot be rewritten fails the waiting worker at once.
    const broken='x'.repeat(43),failing=start(broken),began=Date.now();
    await new Promise(r=>setTimeout(r,50));
    assert.notEqual((await upload(broken,'let = = ;')).status,200);
    assert.notEqual((await failing).status,200);
    assert.ok(Date.now()-began<5000,'did not wait for the timeout');
  } finally {
    await gateway.close();await egress.close();await new Promise(r=>source.close(r));fs.rmSync(temporary,{recursive:true,force:true});
  }
});
