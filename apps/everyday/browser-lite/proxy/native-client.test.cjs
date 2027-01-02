'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {clientBundleSource,clientBundlePath,CLIENT_BUNDLE,UMD}=require('./native-client.cjs');

// The gateway serves the native engine's client bundle as one script, built at boot from
// the files the engine names. These are the three things that can go wrong with that: a
// file missing from the deploy, a file that is not a UMD factory (so concatenation leaks
// its variables into the page), and the route and the bundle's own list disagreeing about
// the URL.

test('the bundle is the files the engine names, joined in that order',()=>{
  // The namespaces, in the order the installer needs them. Their names are pinned in
  // `engine/client-bundle.test.js`; what matters here is that the *served bytes* are in
  // that order, because a page runs one script and cannot reorder it. Five entries are spelled
  // outside `engine/client/` because the door and the page share them: `../url-codec.cjs` is
  // one wire format for two runtimes, `../../realm-host.js` is one realm digest — the
  // registry's `recover()` and a page's address book must not be able to disagree about which
  // host claims an origin — and `../srcset.cjs`, `../rewrite-css.cjs`, `../rewrite-html.cjs`
  // are one URL-attribute rule for the served bytes and for the markup a page assigns at
  // runtime. The first two are near the front because everything after them is built on the
  // answer they give; the scanner sits next to the sink that runs it, dependencies first.
  const NAMESPACES=['vibetopFrameRuntime','vibetopUrlCodec','vibetopRealmHost','vibetopRealm','vibetopDomUrls','vibetopFetchShim',
    'vibetopCookie','vibetopReferrer','vibetopDocumentUri','vibetopJsHelpers','vibetopRealmMap','vibetopHistory','vibetopWorker',
    'vibetopSrcset','vibetopRewriteCss','vibetopRewriteHtml','vibetopHtmlSink','vibetopCssSink','vibetopCodeSink','vibetopMessageShim',
    'vibetopPerformance','vibetopSocketShim','vibetopSri','vibetopFunctionSource','vibetopEngineApi','vibetopClient'];
  const source=clientBundleSource();
  assert.equal(CLIENT_BUNDLE.length,NAMESPACES.length,'a new shim needs a namespace here too');
  let at=-1;
  CLIENT_BUNDLE.forEach((name,index)=>{
    const found=source.indexOf(NAMESPACES[index],at+1);
    assert.ok(found>at,`${name} should publish ${NAMESPACES[index]}, after the file before it (at ${at}, found ${found})`);
    at=found;
  });
  // The count in the message rather than a word for it, because the word rots every time a shim
  // joins the bundle and a stale one makes a reader doubt the assertion next to it.
  assert.ok(source.length>4000,CLIENT_BUNDLE.length+' files is not a stub: '+source.length+' bytes');
});

// The temp fixture mirrors the real layout, not just `engine/client/`: the bundle names two
// entries that live outside it (`../url-codec.cjs`, which sits in `engine/`, and
// `../../realm-host.js`, which sits in `proxy/`), so `client` needs two parents for them to
// sit in — a fixture rooted at the temp dir itself would write the realm digest into the
// system temp directory, clean up without it, and then read whatever
// `$TMPDIR/realm-host.js` a previous run happened to leave there.
function tempClientDir(){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'vt-client-'));
  const root=path.join(temp,'proxy');
  const dir=path.join(root,'engine','client');
  fs.mkdirSync(dir,{recursive:true});
  return {root,dir};
}

test('a client file that is not a UMD factory is refused by name',()=>{
  const {root,dir}=tempClientDir();
  try {
    for(const name of CLIENT_BUNDLE) fs.writeFileSync(path.join(dir,name),UMD+'return{};})()\n');
    fs.writeFileSync(path.join(dir,'fetch-shim.js'),"'use strict';\nmodule.exports={};\n");
    assert.throws(()=>clientBundleSource({dir}),
      /concatenates UMD factories, and fetch-shim.js is not one/,
      'a plain CommonJS module would concatenate without complaint and then leak into the page');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('a bundle with a file missing says so at boot, naming the file',()=>{
  const {root,dir}=tempClientDir();
  try {
    // The two entries outside `engine/client/` are written because they are the bundle's first
    // two — reading them from their parent directories here also proves the `../` and `../../`
    // spellings resolve in a deploy, where the checkout has that shape.
    fs.writeFileSync(path.join(dir,'frame-runtime.js'),UMD+'return{};})()\n');
    fs.writeFileSync(path.join(dir,'../url-codec.cjs'),UMD+'return{};})()\n');
    fs.writeFileSync(path.join(dir,'../../realm-host.js'),UMD+'return{};})()\n');
    fs.writeFileSync(path.join(dir,'realm.js'),UMD+'return{};})()\n');
    assert.throws(()=>clientBundleSource({dir}),/cannot read dom-urls\.js/,
      'the walk stops at the first entry a deploy is missing, and names it');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('the route the gateway registers is the URL the engine lists',()=>{
  assert.equal(clientBundlePath,'/__vt/engine/client.js');
  const gateway=fs.readFileSync('gateway.cjs','utf8');
  assert.match(gateway,/require\('\.\/native-client\.cjs'\)/,'the gateway builds the bundle rather than copying it');
  assert.match(gateway,/this\.routes\.GET\(clientBundlePath/,'and registers the path the engine gave it, not a literal');
});

test('the route answers with the bundle, as a request would find it',()=>{
  // A source grep would have passed with a mistyped variable name; only asking the
  // router for the URL proves the pair (path, content) the gateway registers.
  const {GatewayRoutes}=require('./gateway-routes.cjs');
  const routes=new GatewayRoutes();
  routes.GET(clientBundlePath,{content:Buffer.from(clientBundleSource()),contentType:'application/javascript; charset=utf-8'});
  const headers={};let body=null,ended=false;
  const res={setHeader:(name,value)=>{headers[name.toLowerCase()]=value;},end(content){body=content;ended=true;}};
  assert.equal(routes.route({method:'GET',url:clientBundlePath+'?v=abc',headers},res),true,'the door answers it');
  assert.equal(headers['content-type'],'application/javascript; charset=utf-8');
  assert.match(headers['etag'],/^[0-9a-f]{32}$/,'a static body gets an etag, which is what `?v=` addresses it by');
  // Bytes, not characters: the sources carry em dashes, and a `content-length` computed
  // from a string length would be short by the difference on every response.
  assert.equal(body.length,Buffer.byteLength(clientBundleSource(),'utf8'),'and the whole bundle, not a piece of it');
  assert.ok(ended);
  assert.equal(routes.route({method:'GET',url:'/__vt/engine/not-a-shim.js',headers},res),false,
    'anything else under that prefix is a website request, not one of Lite\'s');
});

test('the bundle is read once, not per request',()=>{
  // `GatewayRoutes` hashes a static body into an etag at registration, so a per-request
  // read would re-read every file the bundle names on every navigation — and the source is built at
  // module scope in gateway.cjs, which is what makes it one read for the process.
  const gateway=fs.readFileSync('gateway.cjs','utf8');
  const line=gateway.split('\n').findIndex(l=>/const nativeClientSource = clientBundleSource\(\)/.test(l));
  const route=gateway.split('\n').findIndex(l=>/this\.routes\.GET\(clientBundlePath/.test(l));
  assert.ok(line>=0&&route>line,'built at module scope, registered in the constructor: '+line+' '+route);
});
