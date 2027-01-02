'use strict';
const zlib=require('node:zlib');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http'),net=require('node:net');
const {createNativeServe,asUtf8,workerBanner,moduleWorkerEntry,SHEBANG}=require('./native-serve.cjs');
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
    // A chunk of a module worker's graph arrives as a plain script (its URL carries no type
    // token — `engine/resource-type.cjs` gives a specifier found in a body nothing), so this
    // is also the assertion that the runtime is spliced once per worker, not once per file.
    const plain=await site.serve({url:'http://site.example/app.js',requested:'script'});
    assert.equal(plain.body.toString(),SCRIPT,'a page script already has the bundle in its document');
  } finally {await site.close();}
});

test('a module worker is the runtime and then the site\'s module under the address every import gives it',async()=>{
  // pdf.js's worker is why there is a runtime: its `parent` read became `__vt$parent(parent)`, and with
  // nothing defining that name it died on its first statement.
  let asked=0;
  const site=await up((req,res)=>{asked++;res.writeHead(200,{'content-type':'application/javascript; charset=windows-1252'});
    res.end(req.url==='/m/worker.mjs'?'export const x=parent,y="\u4f60";\n':'import {x} from "./worker.mjs";\n');});
  try {
    const worker=await site.serve({url:'http://site.example/m/worker.mjs',requested:'worker-module'});
    const entry=worker.body.toString();
    assert.match(entry,/^import "\/__vt\/realm\.js";import "([^"]+)";$/,'the runtime is evaluated first');
    assert.equal(asked,0,'the site is asked once, by the import');
    assert.equal(Number(worker.headers['content-length']),worker.body.length);
    const chunk=(await site.serve({url:'http://site.example/m/chunk.mjs',requested:'script',utf8:true})).body.toString();
    assert.equal(/"([^"]+)"/.exec(chunk)[1],/;import "([^"]+)"/.exec(entry)[1],'a chunk that imports the entry names the same module');
    const body=(await site.serve({url:'http://site.example/m/worker.mjs',requested:'script',utf8:true})).body.toString();
    assert.equal(body,'export const x=__vt$parent(parent),y="\u4f60";\n','a worker\'s script is UTF-8 whatever its header says');
  } finally {await site.close();}
});

test('the worker banner is one import per bundle source, quoted',()=>{
  assert.equal(workerBanner(['/__vt/engine/client.js?v=a b']),'importScripts("/__vt/engine/client.js?v=a b");');
  assert.equal(workerBanner([]),'','no bundle, no banner');
  assert.equal(moduleWorkerEntry(['/__vt/config.js','/__vt/client.js?v=a b'],'E','c/p'),
    'import "/__vt/config.js?cap=c%2Fp";import "/__vt/client.js?v=a b&cap=c%2Fp";import "E";',
    'a worker that sends no cookie shows the capability instead');
  assert.ok(SHEBANG.test('#!/usr/bin/env node\nexport;'), 'a shebang ends at a newline');
  assert.ok(SHEBANG.test('#!/x\u2028export;'), 'and at the two separators a `[^\\r\\n]` class does not see');
  assert.ok(!SHEBANG.test('x#!/y\n'), 'only at byte zero');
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
  const site=await up((req,res)=>{res.writeHead(302,{location:'/moved','content-type':'text/html'});res.end('');});
  try {
    const moved=await site.serve({url:'http://site.example/start'});
    assert.equal(moved.statusCode,302);
    assert.equal(moved.headers.location,'https://realm.test/sess1/http://site.example/moved');
    assert.equal(moved.redirectTo,'http://site.example/moved');
    assert.equal(moved.body.toString(),'','the entity a 3xx carries is handed back, not dropped');
    assert.deepEqual(site.hits,['/start'],'following it here would answer history with a destination the proxy URL never mentioned');
  } finally {await site.close();}
});

test('a redirect on a body the pipeline never reads still points at the proxy',async()=>{
  // The rewrite used to live below the `raw` return, so this response — the common shape of a
  // CDN moving an image — went out with the site's own address in it. The browser then walks
  // to that host by itself, past the door, and shows the tab the host Lite exists to hide.
  const site=await up((req,res)=>{res.writeHead(302,{location:'https://cdn.example/x.png','content-type':'image/png'});res.end('');});
  try {
    const moved=await site.serve({url:'http://site.example/pic'});
    assert.equal(moved.kind,'raw','an image is a body this pipeline does not read: '+moved.kind);
    assert.equal(moved.headers.location,'https://realm.test/sess1/https://cdn.example/x.png',
      'a raw redirect is followed on the browser\'s own, so it must not name the origin: '+moved.headers.location);
    assert.equal(moved.redirectTo,'https://cdn.example/x.png');
    assert.equal(moved.body,null,'and it is still streamed rather than buffered: the rewrite must not cost a read');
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

test('a body labelled with a word the door does not know is served, not refused',async()=>{
  // `Content-Encoding: none` is a real server's spelling of "not encoded". Throwing on the
  // unknown word answered Desmos's telemetry beacon with a 500 (measured 2026-12-30) where
  // the engine being replaced delivers the body — a plain browser ignores a word it does not
  // know and reads the bytes, so the door passes them through with the word attached, and
  // the rewrite still runs underneath.
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'text/html','content-encoding':'none'});res.end(PAGE);});
  try {
    const page=await site.serve({url:'http://site.example/a/b'});
    assert.equal(page.kind,'page','the body was read, not refused');
    assert.ok(page.body.toString().includes('https://realm.test/sess1/http://site.example/a/p.png'),'and rewritten: '+page.body);
    assert.equal(page.headers['content-encoding'],'none','the word the site used travels on: '+JSON.stringify(page.headers['content-encoding']));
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

test('a rewrite storm cannot hold the door’s other traffic behind it',async()=>{
  // ChatGPT asks for ~30 script bundles at once. Their responses arrive together, each
  // `collect` resolves in the same microtask/nextTick chain, and a rewrite is synchronous
  // CPU — 240 ms for ChatGPT's startup bundle, measured 2026-12-30 — so without a seam the
  // storm runs back to back and no macrotask runs until it ends. On prod that cost the app's
  // own `conversation/init` answer 4.7 s (400 ms of real work), its replacement was aborted
  // at the app's 5 s timeout, and the composer mounted, took the typed message, and never
  // started the send. Here every script rewrite burns 100 ms of CPU, the six bundles chain
  // through microtasks only, and the JSON answer arrives on a later turn — like a real one.
  // Without the seam the answer waits for all six burns; with it, at most one.
  const {Readable}=require('node:stream');
  const burn=()=>{const t=Date.now();while(Date.now()-t<100);};
  const engine={
    kind:({contentType})=>contentType.includes('json')?'raw':'script',
    charsetOf:()=>({charset:'utf-8',priority:0}),
    decode:bytes=>bytes.toString('utf8'),
    rewrite:({text})=>{burn();return text+'/*r*/';},
    url:destination=>destination,
  };
  const fetch=async({url})=>{
    if(url.endsWith('.js'))return {statusCode:200,headers:{'content-type':'application/javascript'},res:Readable.from([Buffer.from('location;')])};
    await new Promise(r=>setImmediate(r));   // the init answer arrives on a later turn, like a real one
    return {statusCode:200,headers:{'content-type':'application/json'},res:Readable.from([Buffer.from('{}')])};
  };
  const {serve}=createNativeServe({engine,fetch,inject:[]});
  const storm=Array.from({length:6},(_,i)=>serve({url:'http://site.example/b'+i+'.js'}));
  const t0=Date.now();
  const api=await serve({url:'http://site.example/api/conversation/init'});
  const waited=Date.now()-t0;
  await Promise.all(storm);
  assert.equal(api.kind,'raw','the shape the init POST is: an answer the pipeline does not read');
  assert.ok(waited<350,'the JSON answer waited '+waited+' ms for the loop — one burn is 100 ms and the storm is six');
});

test('a worklet has no window and no bundle, so its script brings the names it was given',async()=>{
  const {Readable}=require('node:stream');
  const {createNativeEngine}=require('./engine/adapter.cjs');
  const {requestedKind}=require('./native-request.cjs');
  const source='class P { process(i) { out.push(i[k], typeof location); } } new P().process({a: 7});';
  const fetch=async()=>({statusCode:200,headers:{'content-type':'application/javascript'},res:Readable.from([Buffer.from(source)])});
  const {serve}=createNativeServe({engine:createNativeEngine({url:value=>value,fetch}),fetch,inject:['/bundle.js']});
  const result=await serve({url:'http://site.example/w.js',requested:requestedKind('s',{dest:'audioworklet'})});
  const context=require('node:vm').createContext({k:'a',out:[]});
  require('node:vm').runInContext(result.body.toString(),context);
  assert.deepEqual([...context.out],[7,'undefined']);
  assert.ok(!result.body.toString().includes('/bundle.js'));
});

test('a page whose body breaks off is asked for once more over HTTP/1.1, and a write is not',async()=>{
  const {Readable}=require('node:stream');
  const {createNativeEngine}=require('./engine/adapter.cjs');
  const whole=zlib.gzipSync('<p>hello</p>'),asked=[];
  const fetch=async({method,http1})=>{asked.push([method,http1]);
    return {statusCode:200,headers:{'content-type':'text/html','content-encoding':'gzip'},
      res:Readable.from([http1?whole:whole.subarray(0,15)])};};
  const {serve}=createNativeServe({engine:createNativeEngine({url:value=>value,fetch}),fetch,inject:[]});
  const page=await serve({url:'https://site.example/'});
  assert.match(page.body.toString(),/hello/);
  assert.deepEqual(asked,[['GET',false],['GET',true]]);
  asked.length=0;
  await assert.rejects(serve({url:'https://site.example/',method:'POST',body:Buffer.from('x')}));
  assert.deepEqual(asked,[['POST',false]]);
});

test('bytes served as text/plain, or as nothing at all, arrive as the bytes they were',async()=>{
  const bytes=Buffer.from([0x44,0x1c,0,0xe0,2,0x99,0xf2,0xff,0x80]);
  for(const headers of [{'content-type':'text/plain'},{}]){
    const site=await up((req,res)=>{res.writeHead(200,headers);res.end(bytes);});
    try {
      const answer=await site.serve({url:'http://site.example/landing',ajax:true});
      const chunks=[];for await(const chunk of answer.res)chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks),bytes);
      assert.equal(answer.headers['content-type'],headers['content-type'],'and are described as they were');
    } finally {await site.close();}
  }
});

test('bytes a page fetches under the type of a script arrive as they were, and a script is still rewritten',async()=>{
  const bytes=Buffer.from([0,0,0,0x0a,0x7b,0x7d,1,0,0,0x82,0x81]);
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'application/javascript','content-encoding':'gzip'});res.end(zlib.gzipSync(req.url==='/data'?bytes:'top.location.href'));});
  try {
    const data=await site.serve({url:'http://site.example/data',ajax:true});
    assert.deepEqual(data.body,bytes);
    assert.deepEqual([data.headers['content-type'],data.headers['content-length'],data.headers['content-encoding']],['application/javascript','11',undefined]);
    assert.equal((await site.serve({url:'http://site.example/code',ajax:true})).rewritten,true);
  } finally {await site.close();}
});

test('an answer without a body is passed on, and a 304 does not undo the type of the copy kept',async()=>{
  const site=await up((req,res)=>{
    if(req.method==='HEAD'){res.writeHead(200,{'content-type':'text/javascript','content-length':'5081'});return res.end();}
    if(req.url==='/typed.js'){res.writeHead(304,{etag:'"a"','content-type':'text/javascript; charset=gbk'});return res.end();}
    res.writeHead(req.url==='/none'?204:304,{etag:'"a"'});res.end();});
  try {
    for(const [path,status] of [['/a.js',304],['/none',204]]) {
      const answer=await site.serve({url:'http://site.example'+path,requested:'script'});
      assert.equal(answer.statusCode,status);assert.equal(answer.kind,'raw');
      assert.equal(answer.headers['content-type'],undefined);assert.equal(answer.headers.etag,'"a"');
      assert.notEqual(answer.headers['content-length'],'0');answer.res.resume();
    }
    const typed=await site.serve({url:'http://site.example/typed.js',requested:'script'});
    assert.match(typed.headers['content-type'],/^text\/javascript; ?charset=utf-8$/i,'the copy kept is the rewritten one');typed.res.resume();
    const head=await site.serve({url:'http://site.example/a.js',method:'HEAD',requested:'script'});
    assert.equal(head.headers['content-length'],'5081');head.res.resume();
  } finally {await site.close();}
});

test('a tab on a file gets a page that shows it; what a page asks for is the file',async()=>{
  const files={'/a.json':['application/json','{"a":1,"n":12345678901234567890}'],'/b.png':['image/png','PNG'],'/c.txt':['text/plain','<b>\n\u00e9']};
  const site=await up((req,res)=>{const [type,body]=files[req.url];
    res.writeHead(200,{'content-type':type,'content-encoding':'gzip','content-security-policy':"default-src 'none'; sandbox",etag:'"x"'});res.end(zlib.gzipSync(body));});
  try {
    const get=async(path,view)=>site.serve({url:'http://site.example'+path,view});
    const json=await get('/a.json',true),text=json.body.toString();
    assert.equal(json.kind,'page');assert.match(text,/&quot;n&quot;: 12345678901234567890/);assert.match(text,/\/__vt\/realm\.js/,'with the code that tells the toolbar');
    assert.deepEqual(['content-encoding','content-security-policy','etag'].filter(name=>name in json.headers),[]);
    assert.equal(json.headers['content-type'],'text/html; charset=utf-8');assert.equal(json.headers['content-length'],String(json.body.length));
    assert.match((await get('/b.png',true)).body.toString(),/<img [^>]*src="https:\/\/realm\.test\/sess1\/http:\/\/site\.example\/b\.png"/);
    assert.match((await get('/c.txt',true)).body.toString(),/&lt;b&gt;\n\u00e9/);
    const raw=await get('/b.png',false);assert.equal(raw.kind,'raw');raw.res.resume();
  } finally {await site.close();}
});

test('Alibaba Cloud\'s challenge does not run its scripts, and its marker stays for the toolbar to see',async()=>{
  const site=await up((req,res)=>{res.writeHead(200,{'content-type':'text/html'});
    res.end('<!doctype html><html><head>'+(req.url==='/waf'?'<meta name="aliyun_waf_aa" content="1">':'')+'<script>for(;;){}</script><script src="/x"></script></head></html>');});
  try {
    const count=async path=>(await site.serve({url:'http://site.example'+path})).body.toString().split('<script type="text/vt-blocked-challenge"').length-1;
    assert.equal(await count('/waf'),2);assert.equal(await count('/'),0);
  } finally {await site.close();}
});
