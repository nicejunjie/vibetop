'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http'),net=require('node:net');
const {createNativeServe,asUtf8,workerBanner}=require('./native-serve.cjs');
const {createNativeUpstream}=require('./native-upstream.cjs');
const {createNativeEngine}=require('./engine/adapter.cjs');
const {EgressProxy}=require('./egress.cjs');

// The whole native path, with nothing mocked that Lite already runs for real: a local
// origin, the guarded egress as an actual proxy, and the engine behind the four-part
// interface. What is faked is only the proxy-URL builder, which the gateway owns.
async function up(handler,{inject=['/__vt/realm.js'],resolve=async()=>[{address:'1.1.1.1',family:4}]}={}){
  const hits=[];
  const site=http.createServer((req,res)=>{hits.push(req.url);handler(req,res);});
  await new Promise(r=>site.listen(0,'127.0.0.1',r));
  const port=site.address().port;
  const egress=new EgressProxy({resolve,connect:()=>net.createConnection({host:'127.0.0.1',port})});
  const upstream=createNativeUpstream({proxy:await egress.listen()});
  const url=destination=>'https://realm.test/sess1/'+destination;
  const engine=createNativeEngine({url,fetch:upstream.fetch});
  const {serve,bundle}=createNativeServe({engine,inject});
  return {serve,url,hits,engine,bundle,async close(){await upstream.close();site.closeAllConnections();await egress.close();await new Promise(r=>site.close(r));}};
}
const PAGE='<html><head><script src="app.js"></script></head><body><img src="p.png"></body></html>';

test('a page comes back rewritten, with its bundle ahead of its own script',async()=>{
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end(PAGE);});
  try {
    const page=await site.serve({url:'http://site.example/a/b'});
    assert.equal(page.kind,'page');
    assert.ok(page.body.toString().includes('src="https://realm.test/sess1/http://site.example/a/p.png"'),
      'a relative image is resolved against the document, not the realm: '+page.body);
    const body=page.body.toString();
    assert.ok(body.indexOf('/__vt/realm.js')<body.indexOf('app.js'),'the bundle runs first');
    assert.equal(page.headers['content-type'],'text/html; charset=utf-8','a rewritten body says what it is now');
    assert.equal(Number(page.headers['content-length']),page.body.length,'and how long it is');
    assert.equal(page.destination,'http://site.example/a/b');
    assert.equal(page.rewritten,true);
  } finally {await site.close();}
});

test('a classic worker gets the runtime as an importScripts line, and a plain script does not',async()=>{
  const SCRIPT='importScripts("http://c.site/dep.js");postMessage(1);';
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'application/javascript'});res.end(SCRIPT);});
  try {
    const worker=await site.serve({url:'http://site.example/worker.js',requested:'worker'});
    assert.equal(worker.kind,'script');
    const body=worker.body.toString();
    assert.ok(body.startsWith('importScripts("/__vt/realm.js");'),
      'the banner is a script statement, relative so it resolves off the worker\'s own proxy URL: '+body);
    assert.ok(body.endsWith(SCRIPT),'and the site source follows it untouched');
    assert.equal(Number(worker.headers['content-length']),worker.body.length,'the length says what is served');
    const plain=await site.serve({url:'http://site.example/app.js',requested:'script'});
    assert.equal(plain.body.toString(),SCRIPT,'a page script already has the bundle in its document');
    const module=await site.serve({url:'http://site.example/m.js',requested:'worker-module'});
    assert.equal(module.body.toString(),SCRIPT,'importScripts is a ReferenceError in a module: no banner there either');
  } finally {await site.close();}
});

test('the worker banner is one import per bundle source, quoted',()=>{
  assert.equal(workerBanner(['/__vt/engine/client.js?v=a b']),'importScripts("/__vt/engine/client.js?v=a b");');
  assert.equal(workerBanner([]),'','no bundle, no banner');
});

test('a stylesheet has its url() proxied',async()=>{
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'text/css'});res.end('a{background:url(img/bg.png)}');});
  try {
    const css=await site.serve({url:'http://site.example/s/main.css'});
    assert.equal(css.kind,'css');
    assert.equal(css.body.toString(),'a{background:url(https://realm.test/sess1/http://site.example/s/img/bg.png)}');
    assert.equal(css.headers['content-type'],'text/css; charset=utf-8');
  } finally {await site.close();}
});

test('a document that declares its encoding only in a meta is read in it',async()=>{
  const shiftjis=Buffer.from([0x93,0xFA,0x96,0x7B,0x8C,0xEA]);   // 日本語
  const site=await up((req,res)=>{
    res.writeHead(200,{'content-type':'text/html'});   // no charset in the header
    res.end(Buffer.concat([
      Buffer.from('<html><head><meta charset="shift_jis"><title>'), shiftjis,
      Buffer.from('</title></head><body>'), shiftjis, Buffer.from('</body></html>')]));
  });
  try {
    const page=await site.serve({url:'http://site.example/jp/'});
    assert.equal(page.charset,'shift_jis','the meta outranks nothing having said anything, and the pipeline re-decodes');
    const text=page.body.toString();
    assert.equal(text.split('日本語').length-1,2,'both occurrences decode, the title and the body alike: '+text);
    assert.ok(!/[\uFFFD\u00C2-\u00F3]/.test(text),'and nothing was left as latin1 bytes or a replacement character: '+text);
  } finally {await site.close();}
});

test('a header charset outranks the meta, so there is nothing to re-read',async()=>{
  const site=await up((req,res)=>{
    res.writeHead(200,{'content-type':'text/html; charset=shift_jis'});
    res.end('<html><head><meta charset="utf-8"><title>日本</title></head></html>');
  });
  try {
    const page=await page_of(await site.serve({url:'http://site.example/jp/'}));
    assert.equal(page.charset,'shift_jis','the header won, as the ladder says');
    assert.ok(!/日本/.test(page.text),'so the bytes were read as they were told, and the meta is the site\'s problem');
  } finally {await site.close();}
});
const page_of=async result=>({...result,text:Buffer.isBuffer(result.body)?result.body.toString('utf8'):String(result.body)});

test('a redirect is handed to the browser as a proxy URL, and is not followed',async()=>{
  const site=await up((req,res)=>{res.writeHead(302,{location:'/moved'});res.end('');});
  try {
    const moved=await site.serve({url:'http://site.example/start'});
    assert.equal(moved.statusCode,302);
    assert.equal(moved.headers.location,'https://realm.test/sess1/http://site.example/moved');
    assert.equal(moved.redirectTo,'http://site.example/moved');
    assert.equal(moved.body.toString(),'','the entity a 3xx carries is handed back, not dropped');
    assert.deepEqual(site.hits,['/start'],'following it here would answer history with a destination the proxy URL never mentioned');
  } finally {await site.close();}
});

test('bytes the pipeline does not read keep everything they had',async()=>{
  const site=await up((req,res)=>{res.writeHead(206,{'content-type':'image/png','content-encoding':'gzip','content-range':'bytes 0-3/4','content-length':'4'});res.end(Buffer.from([1,2,3,4]));});
  try {
    const clip=await site.serve({url:'http://site.example/clip.png',headers:{range:'bytes=0-3'}});
    assert.equal(clip.kind,'raw');
    assert.equal(clip.body,null,'the pipeline never buffered it');
    const collected=await new Promise((resolve,reject)=>{const chunks=[];clip.res.on('data',c=>chunks.push(c));clip.res.on('end',()=>resolve(Buffer.concat(chunks)));clip.res.on('error',reject);});
    assert.deepEqual([...collected],[1,2,3,4],'and the bytes still arrive, unread');
    assert.equal(clip.headers['content-encoding'],'gzip','a body nobody read still needs its own decoder');
    assert.equal(clip.headers['content-range'],'bytes 0-3/4');
  } finally {await site.close();}
});

test('an XHR that answers HTML is data, not a document',async()=>{
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end(PAGE);});
  try {
    const response=await site.serve({url:'http://site.example/a/b',ajax:true});
    assert.equal(response.kind,'raw','the same bytes are data when script asked for them');
    const collected=await new Promise((resolve,reject)=>{const chunks=[];response.res.on('data',c=>chunks.push(c));response.res.on('end',()=>resolve(Buffer.concat(chunks).toString()));response.res.on('error',reject);});
    assert.equal(collected,PAGE,'and a bundle injected into data would be a bug');
  } finally {await site.close();}
});

test('a script is rewritten only where the named list reaches, and costs nothing when it does not',async()=>{
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'text/javascript'});res.end('const u="/api/x"; fetch(u);');});
  try {
    const script=await site.serve({url:'http://site.example/app.js'});
    assert.equal(script.kind,'script');
    assert.equal(script.body.toString(),'const u="/api/x"; fetch(u);',
      'no `location`, `top`, `parent`, `eval`, `Function` or `import` in it, so it is the bytes the site sent');
    assert.equal(script.headers['content-type'],'text/javascript; charset=utf-8');
  } finally {await site.close();}
  const named=await up((req,res)=>{res.writeHead(200,{'content-type':'text/javascript'});res.end('var here=location.href;');});
  try {
    const rewritten=await named.serve({url:'http://site.example/app.js'});
    assert.equal(rewritten.body.toString(),'var here=__vt$loc(location).href;',
      'and when the list does reach, the helper call is what the page gets — which is why the bundle installs the helpers first');
  } finally {await named.close();}
});

// What the charset guess costs when it is wrong for the body: the pipeline decodes by the guess and
// re-encodes as UTF-8, so a UTF-8 script read as ISO-8859-1 comes back double-encoded, and a
// non-ASCII byte *outside a string* becomes a character the parser rejects. GitHub's `96683-*.js`
// keys a Mac keymap with bare identifiers including the ligature `ﬂ`, which the double-encode wrote
// as `ï¬‚`, and the browser answered `Invalid character '¬'` — a 467 KB chunk lost, on a page whose
// HTML and URLs were fine.
test('a script that declares nothing comes back as the bytes it went in as',async()=>{
  const source='var keymap={ˆ:"I",ﬂ:"^",é:"e"}; // three identifiers a browser accepts\nvar here=location.href;';
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'application/javascript'});res.end(source);});
  try {
    const script=await site.serve({url:'http://site.example/keymap.js'});
    assert.equal(script.charset,'utf-8','nothing declared it, and a script is UTF-8');
    assert.equal(script.body.toString('utf8'),'var keymap={ˆ:"I",ﬂ:"^",é:"e"}; // three identifiers a browser accepts\nvar here=__vt$loc(location).href;',
      'only the rewrite changes a byte, so the identifiers survive to the parser — read as ISO-8859-1 they came back `ï¬‚`, which is not an identifier');
  } finally {await site.close();}
  // The other half: a `<meta>` is markup, so a script body that happens to contain the text
  // `charset=…` is not declaring its own encoding, and must not be re-read by it.
  const mention=await up((req,res)=>{res.writeHead(200,{'content-type':'application/javascript'});
    res.end('var meta="charset=shift_jis", key="ˆ";');});
  try {
    const script=await mention.serve({url:'http://site.example/mention.js'});
    assert.equal(script.charset,'utf-8','a label inside a script body is content, not a declaration');
    assert.ok(script.body.toString('utf8').includes('ˆ'),'so the bytes are still the character they were');
  } finally {await mention.close();}
});

test('a playlist has its segments proxied',async()=>{
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'});res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n');});
  try {
    const playlist=await site.serve({url:'http://site.example/media/master.m3u8'});
    assert.equal(playlist.kind,'hls');
    assert.ok(playlist.body.toString().includes('https://realm.test/sess1/http://site.example/media/low.m3u8'),playlist.body.toString());
    assert.ok(playlist.body.toString().includes('#EXT-X-STREAM-INF'),'and its directives survive');
  } finally {await site.close();}
});

test('a destination the egress refuses costs the origin nothing',async()=>{
  const site=await up((req,res)=>res.end(PAGE),{resolve:async()=>[{address:'10.20.30.40',family:4}]});
  try {
    await assert.rejects(site.serve({url:'http://private.example/'}),/VT-BLOCKED:local/);
    assert.deepEqual(site.hits,[],'zero upstream requests, which is the milestone\'s own assertion');
  } finally {await site.close();}
});

test('the pipeline says what it is missing',()=>{
  assert.throws(()=>createNativeServe({}),/needs an engine/);
  const engine={rewrite:()=>''};   // an engine with no way out yet
  assert.throws(()=>createNativeServe({engine}),/needs a way out/);
  assert.equal(asUtf8('text/html; charset=shift_jis'),'text/html; charset=utf-8');
  assert.equal(asUtf8(''),'text/plain; charset=utf-8','and a response with no type at all is text');
});

test('a pipeline with no bundle injects nothing and says so',async()=>{
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end(PAGE);},{inject:[]});
  try {
    assert.deepEqual(site.bundle,[],'the pipeline was handed nothing to inject');
    const page=await site.serve({url:'http://site.example/'});
    assert.ok(!page.body.toString().includes('/__vt/'),'and the page it produced mentions no bundle');
    assert.equal(Number(page.headers['content-length']),page.body.length,'so its length is the rewrite\'s, not a splice\'s');
  } finally {await site.close();}
});
