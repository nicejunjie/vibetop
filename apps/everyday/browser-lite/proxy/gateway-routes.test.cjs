'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {GatewayRoutes}=require('./gateway-routes.cjs');

function response(){
  return {statusCode:200,headers:{},body:undefined,ended:false,
    setHeader(name,value){this.headers[name.toLowerCase()]=value;},
    end(body){this.body=body;this.ended=true;}};
}
function call(routes,method,url,headers={}){
  const res=response();
  return {handled:routes.route({method,url,headers},res),res};
}

test('a static body is cached for a year and addressed by its own hash',()=>{
  const content=Buffer.from('bridge source');
  const routes=new GatewayRoutes().GET('/__vt/bridge.js',{content,contentType:'application/javascript; charset=utf-8'});
  const {handled,res}=call(routes,'GET','/__vt/bridge.js');
  assert.ok(handled,'the gateway answered for itself');
  assert.equal(res.headers['cache-control'],'max-age=31536000','no must-revalidate: the URL carries the version');
  assert.equal(res.headers['content-type'],'application/javascript; charset=utf-8');
  assert.equal(res.headers.etag,crypto.createHash('md5').update(content).digest('hex'));
  assert.equal(res.body,content);
});

test('a revalidation is a bare 304, so the browser keeps its copy',()=>{
  const routes=new GatewayRoutes().GET('/a.js',{content:Buffer.from('a'),contentType:'text/javascript'});
  const etag=call(routes,'GET','/a.js').res.headers.etag;
  const {res}=call(routes,'GET','/a.js?v=anything',{'if-none-match':etag});
  assert.equal(res.statusCode,304);
  assert.equal(res.body,undefined,'no body, and no freshness headers to rewrite');
});

test('the query string does not hide a route, and the method does',()=>{
  const routes=new GatewayRoutes().GET('/__vt/client.js',(req,res)=>res.end('config')).POST('/__vt/worker',(req,res)=>res.end(''));
  assert.ok(call(routes,'GET','/__vt/client.js?document=http%3A%2F%2Fa%2F&cap=r').handled);
  assert.equal(call(routes,'POST','/__vt/client.js').handled,false,'a GET is not a POST');
  assert.equal(call(routes,'GET','/__vt/worker').handled,false,'and a POST is not a GET');
  assert.equal(call(routes,'GET','/__vt/unknown').handled,false,'anything else is the engine\'s');
});

test('a function route is handed the request untouched',()=>{
  const seen=[];
  const routes=new GatewayRoutes().GET('/__vt/map',(req,res)=>{seen.push([req.url,res]);res.end('mapped');});
  const {res}=call(routes,'GET','/__vt/map?windowId=abc');
  assert.equal(res.body,'mapped');
  assert.deepEqual(seen[0][0],'/__vt/map?windowId=abc','the handler still parses its own query');
  assert.equal(seen[0][1],res);
});

test('only a static body can be versioned into the injected script URL',()=>{
  const routes=new GatewayRoutes()
    .GET('/__vt/bridge.js',{content:Buffer.from('b'),contentType:'text/javascript'})
    .GET('/__vt/client.js',(req,res)=>res.end('c'));
  assert.match(routes.etagFor('/__vt/bridge.js'),/^[0-9a-f]{32}$/);
  assert.equal(routes.etagFor('/__vt/client.js'),undefined,'a per-document body has no content version');
  assert.equal(routes.etagFor('/hammerhead.js'),undefined,"the engine's bundles are not this table's");
});

test('a route this table cannot serve fails at registration, not as a silent 404',()=>{
  assert.throws(()=>new GatewayRoutes().GET('/__vt/thing/:id',(req,res)=>res.end()),/not supported/);
  assert.throws(()=>new GatewayRoutes().GET('/__vt/thing',{content:Buffer.from('x')}),/contentType/);
});
