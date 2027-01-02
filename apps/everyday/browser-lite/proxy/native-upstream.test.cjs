'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),http=require('node:http'),http2=require('node:http2'),https=require('node:https'),net=require('node:net'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib');
const {execFileSync}=require('node:child_process');
const {createNativeUpstream,parseEgressProxy,acceptEncoding,forwardHeaders,header,decodeBody,egressRefusal,http2Headers,http2Retryable}=require('./native-upstream.cjs');
const {EgressProxy}=require('./egress.cjs');
const {pageErrorBlock,pageErrorReason}=require('./page-error.cjs');
const {createNativeEngine}=require('./engine/adapter.cjs');

// The same self-signed-certificate helper tunnel-pool.test.cjs and egress.test.cjs
// each carry: Node reads extra trusted CAs only at startup, and a TLS origin is the
// only way to exercise a real CONNECT without leaving the test.
function certificate(name='localhost'){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-upstream-'));
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:'+name,
    '-keyout',path.join(dir,'key.pem'),'-out',path.join(dir,'cert.pem')],{stdio:'ignore'});
  const pair={key:fs.readFileSync(path.join(dir,'key.pem')),cert:fs.readFileSync(path.join(dir,'cert.pem'))};
  fs.rmSync(dir,{recursive:true,force:true});
  return pair;
}
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server.address().port;}
async function closedPort(){const server=net.createServer();const port=await listen(server);await new Promise(resolve=>server.close(resolve));return port;}

test('the egress address is read in the shape both transports want',()=>{
  assert.deepEqual(parseEgressProxy('http://browser:secret@127.0.0.1:4321'),
    {host:'127.0.0.1:4321',hostname:'127.0.0.1',port:'4321',authHeader:'Basic '+Buffer.from('browser:secret').toString('base64')});
  assert.deepEqual(parseEgressProxy('http://127.0.0.1:8080'),
    {host:'127.0.0.1:8080',hostname:'127.0.0.1',port:'8080',authHeader:''},'a proxy without a credential is still a proxy');
  assert.throws(()=>parseEgressProxy('https://127.0.0.1:4321'),/reachable over http/);
  assert.throws(()=>parseEgressProxy('not a proxy'),/must be a URL/);
  assert.throws(()=>createNativeUpstream({}),/guarded egress proxy is required/);
});

test('zstd leaves the browser\'s Accept-Encoding only when this Node cannot undo it',()=>{
  const chrome='gzip, deflate, br, zstd';
  assert.equal(acceptEncoding(chrome,true),chrome,'a Node with zstd gets the header as the browser wrote it');
  assert.equal(acceptEncoding(chrome,false),'gzip, deflate, br','without it the site is told what we can decode');
  assert.equal(acceptEncoding('zstd;q=0.5, br',false),'br');
  assert.equal(acceptEncoding('zstd',false),'identity','and a browser that speaks only zstd still gets a body');
  assert.equal(acceptEncoding(undefined,false),undefined,'no header is the browser\'s own answer: identity');
});

test('hop-by-hop headers stop here, and the rest keep the case they arrived in',()=>{
  const sent=forwardHeaders({'User-Agent':'Mozilla/5.0','Accept-Language':'en-GB','Connection':'keep-alive','cookie':'a=1','Proxy-Authorization':'Basic stale'},
    {host:'site.example','accept-encoding':'gzip'});
  assert.deepEqual(sent,{'User-Agent':'Mozilla/5.0','Accept-Language':'en-GB',cookie:'a=1',host:'site.example','accept-encoding':'gzip'},
    'the credential is between this process and the egress, and a site must not find out one exists');
  const replaced=forwardHeaders({HOST:'stale.example',te:'trailers'},{host:'fresh.example'});
  assert.deepEqual(replaced,{host:'fresh.example'},'an override replaces a header whatever case it was written in');
  assert.deepEqual(forwardHeaders({via:'one',x:undefined},{}),{via:'one'},'a header with no value is not sent');
});

test('a header is read by name, whatever case the caller wrote it in',()=>{
  assert.equal(header({'Accept-Encoding':'gzip, zstd'},'accept-encoding'),'gzip, zstd');
  assert.equal(header({'ACCEPT-ENCODING':'br'},'accept-encoding'),'br','a browser that writes it loudly is still understood');
  assert.equal(header({},'accept-encoding'),undefined,'and no header is the browser\'s own answer');
});

test('an encoded body is undone, or the failure is named',()=>{
  const text='Browser Lite';
  assert.equal(decodeBody(Buffer.from(text),null).toString(),text,'an unencoded body comes back as it arrived');
  assert.equal(decodeBody(zlib.gzipSync(text),'gzip').toString(),text);
  assert.equal(decodeBody(zlib.brotliCompressSync(text),'br').toString(),text);
  assert.equal(decodeBody(zlib.deflateSync(text),'deflate').toString(),text);
  assert.throws(()=>decodeBody(zlib.gzipSync(text),'compress'),/cannot decode/);
  assert.throws(()=>decodeBody(Buffer.from('not gzip at all'),'gzip'),/could not be decoded/);
});

test('a plain-HTTP request is one proxied request with an absolute path',async()=>{
  const seen=[];
  const egress=http.createServer((req,res)=>{
    seen.push({path:req.url,headers:req.headers});
    res.writeHead(200,{'content-type':'text/css','x-trace':'one'});
    res.end('body{}');
  });
  const port=await listen(egress);
  const upstream=createNativeUpstream({proxy:'http://browser:secret@127.0.0.1:'+port});
  try {
    const response=await upstream.fetch({url:'http://site.example/a/b.css?x=1#frag',headers:{Cookie:'a=1',Connection:'close',Accept:'text/css,*/*;q=0.1'}});
    assert.equal(response.statusCode,200);
    assert.equal(response.body.toString(),'body{}');
    assert.equal(response.headers['content-type'],'text/css','the site\'s own headers survive');
    assert.equal(response.headers['x-trace'],'one');
    assert.equal(seen[0].path,'http://site.example/a/b.css?x=1','the absolute URI is what makes this a proxied request, and a fragment is not sent');
    assert.equal(seen[0].headers.host,'site.example','the site sees its own Host, not the proxy\'s');
    assert.equal(seen[0].headers['proxy-authorization'],'Basic '+Buffer.from('browser:secret').toString('base64'));
    assert.equal(seen[0].headers.cookie,'a=1');
    assert.equal(seen[0].headers.connection,'keep-alive','the caller\'s `Connection: close` was dropped, so this is Node\'s own note to the proxy — which the egress strips before the site')
    assert.equal(seen[0].headers.accept,'text/css,*/*;q=0.1','header case is the caller\'s, and Node writes what it is given');
  } finally {await upstream.close();egress.closeAllConnections();await new Promise(resolve=>egress.close(resolve));}
});

test('a redirect is answered, not followed',async()=>{
  let hits=0;
  const egress=http.createServer((req,res)=>{hits++;res.writeHead(302,{location:'http://site.example/moved'});res.end();});
  const port=await listen(egress);
  const upstream=createNativeUpstream({proxy:'http://127.0.0.1:'+port});
  try {
    const response=await upstream.fetch({url:'http://site.example/start'});
    assert.equal(response.statusCode,302,'the old engine hands the 3xx to the browser, so the native one must too');
    assert.equal(response.headers.location,'http://site.example/moved','which is the header the gateway rewrites into a proxy URL');
    assert.equal(hits,1,'following it here would answer history with a destination the proxy URL never mentioned');
  } finally {await upstream.close();egress.closeAllConnections();await new Promise(resolve=>egress.close(resolve));}
});

test('a plain-HTTP policy refusal is an error, not a page',async()=>{
  const egress=new EgressProxy({resolve:async()=>[{address:'127.0.0.1',family:4}],connect:()=>{throw new Error('dialled after being refused');}});
  const upstream=createNativeUpstream({proxy:await egress.listen()});
  try {
    await assert.rejects(upstream.fetch({url:'http://site.example/'}),/VT-BLOCKED:local/);
    const error=await upstream.fetch({url:'http://site.example/'}).catch(error=>error);
    assert.equal(error.blocked,'local');
    assert.equal(pageErrorBlock(error),'local','and the tab\'s error page still knows what to say about it');
  } finally {await upstream.close();await egress.close();}
});

test('both engines\' error names are the ones page-error.cjs reads',()=>{
  // The HTTPS voice (a refused CONNECT, tunnel-pool-patch.cjs) and the plain-HTTP
  // voice (the egress answering the request itself) have to land on the same page.
  assert.equal(pageErrorBlock(new Error('Destination blocked (VT-BLOCKED:port)')),'port',
    'a block is not a failure to retry: the renderer picks its own text from this, not from the reason');
  assert.equal(pageErrorReason(new Error('Destination blocked (VT-BLOCKED:port)')),'The site could not be reached.',
    'which is why the reason it falls back to does not matter, and why the name still has to be exact');
  assert.match(pageErrorReason(new Error('ECONNREFUSED')),/refused the connection/);
  assert.match(pageErrorReason(new Error('Upstream timeout: the site took too long to respond')),/took too long/,
    'so the word `timeout` in the module\'s own message is part of the contract, not prose');
  assert.equal(egressRefusal(403,{'x-vt-blocked':'local'}),'Destination blocked (VT-BLOCKED:local)');
  assert.equal(egressRefusal(403,{'x-vt-blocked':'local'}),new Error('Destination blocked (VT-BLOCKED:local)').message,
    'the same message the tunnel pool raises, so one page explains both schemes');
  assert.match(egressRefusal(407,{}),/proxy credential/);
  assert.equal(egressRefusal(403,{}),null,'a site\'s own 403 is a response, not a refusal');
  assert.equal(egressRefusal(200,{'x-vt-blocked':'local'}),null,'a site may echo the header back at us');
});

test('a page and its asset reach the DOM through the guarded egress, HTTP and HTTPS alike',{timeout:30000},async()=>{
  const {key,cert}=certificate('secure.example');
  let requests=[],secureConnects=0;
  const secureSockets=new Set();
  const site=http.createServer((req,res)=>{requests.push(req.url);res.writeHead(200,{'content-type':'text/html'});res.end('<html><body>ok</body></html>');});
  const sitePort=await listen(site);
  const secure=https.createServer({key,cert},(req,res)=>{requests.push(req.url);secureSockets.add(req.socket);res.writeHead(200,{'content-type':'text/css','content-encoding':'gzip'});res.end(zlib.gzipSync('a{color:red}'));});
  const securePort=await listen(secure);
  // The egress checks a public address and pins it; the dial is steered to the test
  // servers, which is how egress.test.cjs keeps a real proxy in the loop without a
  // network. The URL keeps the standard port, because that is what the egress allows.
  const egress=new EgressProxy({resolve:async hostname=>[{address:hostname==='secure.example'?'93.184.216.34':'1.1.1.1',family:4}],
    connect:({host})=>{if(host==='93.184.216.34')secureConnects++;return net.createConnection({host:'127.0.0.1',port:host==='93.184.216.34'?securePort:sitePort});}});
  const upstream=createNativeUpstream({proxy:await egress.listen(),ca:cert});
  try {
    const page=await upstream.fetch({url:'http://site.example/'});
    assert.equal(page.body.toString(),'<html><body>ok</body></html>');
    const asset=await upstream.fetch({url:'https://secure.example/a.css',headers:{Accept:'text/css,*/*;q=0.1'}});
    assert.equal(asset.body.toString(),'a{color:red}','a gzipped stylesheet arrives as text, ready to rewrite');
    assert.equal(asset.headers['content-encoding'],undefined,'and the header describing bytes that are gone');
    assert.equal(asset.headers['content-length'],undefined,'including the length, which is no longer the one the site sent');
    assert.equal(asset.encoding,'gzip');
    const again=await upstream.fetch({url:'https://secure.example/b.css'});
    assert.equal(again.body.toString(),'a{color:red}');
    assert.equal(secureSockets.size,1,'two requests over one tunnel, which is the whole point of the pool');
    assert.equal(secureConnects,2,'and the site was dialled twice, not three times: the one HTTP/2 probe this site could not answer in kind, then the tunnel. The pool parks such a destination for ten minutes rather than probing per request — and the probe never reaches the site as a TLS session, because the door hangs up as soon as the ALPN answer is in.');
    assert.deepEqual(requests.filter(url=>url[0]==='/'),['/','/a.css','/b.css']);
  } finally {await upstream.close();site.closeAllConnections();secure.closeAllConnections();await egress.close();
    await Promise.all([new Promise(r=>site.close(r)),new Promise(r=>secure.close(r))]);}
});

test('a denied resource costs the site nothing',{timeout:20000},async()=>{
  let hits=0;
  const site=http.createServer((req,res)=>{hits++;res.end('ok');});
  const sitePort=await listen(site);
  const egress=new EgressProxy({resolve:async hostname=>[{address:hostname==='private.example'?'10.20.30.40':'1.1.1.1',family:4}],
    connect:()=>net.createConnection({host:'127.0.0.1',port:sitePort})});
  const upstream=createNativeUpstream({proxy:await egress.listen()});
  try {
    assert.equal((await upstream.fetch({url:'http://public.example/'})).body.toString(),'ok');
    await assert.rejects(upstream.fetch({url:'https://private.example/'}),/VT-BLOCKED:local/);
    assert.equal(hits,1,'the egress refused it before dialling, so the milestone\'s zero upstream requests holds');
  } finally {await upstream.close();site.closeAllConnections();await egress.close();await new Promise(r=>site.close(r));}
});

test('a CONNECT the egress refuses says why, in the words the error page wants',{timeout:20000},async()=>{
  const refused=await closedPort();
  const egress=new EgressProxy({resolve:async()=>[{address:'93.184.216.34',family:4}],connect:({port})=>net.createConnection({host:'127.0.0.1',port:refused})});
  const upstream=createNativeUpstream({proxy:await egress.listen()});
  try {
    const error=await upstream.fetch({url:'https://site.example/'}).catch(error=>error);
    assert.match(error.message,/ECONNREFUSED/,'the pool names a refused dial as Node would have named it');
    assert.match(pageErrorReason(error),/refused the connection/,'and the tab says so instead of blaming DNS');
  } finally {await upstream.close();await egress.close();}
});

test('a wrong proxy credential is named, over both transports',{timeout:20000},async()=>{
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:443})});
  const address=await egress.listen();
  const upstream=createNativeUpstream({proxy:address.replace('browser:','browser:notthesecret')});
  try {
    await assert.rejects(upstream.fetch({url:'http://site.example/'}),/proxy credential \(407\)/);
  } finally {await upstream.close();await egress.close();}
});

test('a body that is not read keeps its bytes, its encoding and its status',{timeout:20000},async()=>{
  const gzipped=zlib.gzipSync('a very long video indeed');
  const site=http.createServer((req,res)=>{
    res.writeHead(206,{'content-type':'video/mp4','content-encoding':'gzip','content-range':'bytes 0-22/23','content-length':String(gzipped.length)});
    res.end(gzipped);
  });
  const port=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port})});
  const upstream=createNativeUpstream({proxy:await egress.listen()});
  try {
    const response=await upstream.stream({url:'http://site.example/clip.mp4',headers:{range:'bytes=0-22'}});
    assert.equal(response.statusCode,206,'a partial video is answered, not rewritten');
    assert.equal(response.headers['content-range'],'bytes 0-22/23');
    assert.equal(response.res.readableEnded,false,'the body is still unread, for the caller to pipe');
    const collected=await new Promise(resolve=>{const chunks=[];response.res.on('data',c=>chunks.push(c));response.res.on('end',()=>resolve(Buffer.concat(chunks)));});
    assert.deepEqual(collected,gzipped,'streamed, not decoded: a video the proxy unzips is a video nobody can play');
  } finally {await upstream.close();site.closeAllConnections();await egress.close();await new Promise(r=>site.close(r));}
});

// THE VERSION OF HTTP THE SITE IS DIALED IN
//
// Measured through Lite's own `/cdn-cgi/trace`, the two engines were identical on ip,
// `tls=`, `kex=` and user agent and differed on one line — `http=http/2` for the engine
// being replaced, `http=http/1.1` for this door — and that one line decided whether
// Cloudflare answers a page or its managed challenge. So these tests pin the version, the
// header block the version allows, and the two ways the answer comes back as HTTP/1.1: a
// site that will not do h2 at the ALPN, and a stream refused before it was answered.
//
// Fixture note: the HTTP/2 pool does its own TLS and takes no `ca` (the site's certificate
// is the egress's business once the egress terminates TLS — hence `VT_EGRESS_MITM`, which
// is how tunnel-pool.test.cjs tests the same pool in-process), so these tests set that
// flag rather than booting a child with NODE_EXTRA_CA_CERTS. With it on, the probe is
// trusted, which is what makes "fell back to HTTP/1.1" mean "the site does not speak h2"
// and not "the certificate was not believed".

test('an https site that speaks HTTP/2 is dialled over HTTP/2, GETs on one session and a POST on its own',{timeout:30000},async()=>{
  const {key,cert}=certificate('h2.example');
  const seen=[];
  const site=http2.createSecureServer({key,cert,allowHTTP1:true},(req,res)=>{
    const chunks=[];
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{
      seen.push({version:req.httpVersion,authority:req.authority,url:req.url,headers:req.headers,body:Buffer.concat(chunks).toString()});
      res.writeHead(200,{'content-type':'text/css','content-encoding':'gzip'});
      res.end(zlib.gzipSync('a{color:red}'));
    });
  });
  // An HTTP/2 server has no `closeAllConnections`, and a session outlives the requests it
  // carried, so teardown ends the sockets themselves (the note above `upgrade()`).
  const siteSockets=new Set();
  site.on('secureConnection',socket=>siteSockets.add(socket));
  const sitePort=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'93.184.216.34',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:sitePort})});
  const upstream=createNativeUpstream({proxy:await egress.listen(),ca:cert});
  try {
    const page=await upstream.fetch({url:'https://h2.example/',headers:{'Accept-Encoding':'gzip, deflate, br','X-Trace-Case':'kept'}});
    assert.equal(page.body.toString(),'a{color:red}','a gzipped stylesheet arrives as text over h2 as it does over h1');
    // More GETs, to show they share one session however many there are; the POST is the one that
    // rides apart, so it cannot queue behind a bundle storm on the shared session.
    for (let i=0;i<3;i++) await upstream.fetch({url:'https://h2.example/asset/'+i,headers:{'Accept-Encoding':'gzip'}});
    const posted=await upstream.fetch({url:'https://h2.example/save',method:'POST',body:'hello'});
    assert.equal(posted.statusCode,200);
    assert.deepEqual(seen.map(row=>row.version),['2.0','2.0','2.0','2.0','2.0'],'a page, three assets and a POST, all over HTTP/2');
    // The GETs share one session; the POST opens its own (its own lane) — two connections, not the
    // eight tunnels-per-host an HTTP/1.1 pool would spend, and the split is deliberate: a mutation
    // must not queue behind a GET storm once the shared session's stream slots fill.
    assert.equal(siteSockets.size,2,'GETs on one session, the POST on its own — counted on the server, because Node hands each h2 request its own `req.socket` for one real connection');
    assert.deepEqual([...new Set(seen.map(row=>row.authority))],['h2.example'],'the site\'s own authority, not the egress\'s address');
    assert.equal(seen[seen.length-1].body,'hello','a POST keeps its body when the stream opens with `endStream: false`');
    assert.equal(seen[0].headers['x-trace-case'],'kept','and the header block crosses over, lower-cased as the version says it must be');
    assert.equal(seen[0].headers.connection,undefined,'the connection-specific headers stay off this wire');
    assert.equal(seen[0].headers['proxy-authorization'],undefined,'including the egress credential');
  } finally {await upstream.close();
    for(const socket of siteSockets)socket.destroy();
    await egress.close();await new Promise(r=>site.close(r));}
});

test('a stream the site refuses before answering is sent again over HTTP/1.1',{timeout:30000},async()=>{
  const {key,cert}=certificate('refused.example');
  const versions=[];
  const site=http2.createSecureServer({key,cert,allowHTTP1:true},(req,res)=>{
    versions.push(req.httpVersion);
    if(req.httpVersion==='2.0'){req.stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);return;}
    res.writeHead(200,{'content-type':'text/plain'});res.end('over http/1.1');
  });
  const siteSockets=new Set();
  site.on('secureConnection',socket=>siteSockets.add(socket));
  const sitePort=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'93.184.216.34',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:sitePort})});
  const upstream=createNativeUpstream({proxy:await egress.listen(),ca:cert});
  try {
    const page=await upstream.fetch({url:'https://refused.example/'});
    assert.equal(page.body.toString(),'over http/1.1','the page is served rather than failed: a stream refused before its answer was never processed upstream');
    assert.deepEqual(versions,['2.0','1.1'],'asked over HTTP/2, refused, answered over the tunnel');
    const again=await upstream.fetch({url:'https://refused.example/again'});
    assert.equal(again.body.toString(),'over http/1.1');
    assert.deepEqual(versions,['2.0','1.1','2.0','1.1'],'and a site that refuses every stream is not decided for the whole session: it is asked, refused and served, each time');
  } finally {await upstream.close();
    for(const socket of siteSockets)socket.destroy();
    await egress.close();await new Promise(r=>site.close(r));}
});

test('a body that is not read keeps its bytes, its encoding and its 206 over HTTP/2 as well',{timeout:30000},async()=>{
  const gzipped=zlib.gzipSync('a very long video indeed');
  const {key,cert}=certificate('h2.example');
  const site=http2.createSecureServer({key,cert,allowHTTP1:true},(req,res)=>{
    res.writeHead(206,{'content-type':'video/mp4','content-encoding':'gzip','content-range':'bytes 0-22/23','content-length':String(gzipped.length)});
    res.end(gzipped);
  });
  const siteSockets=new Set();
  site.on('secureConnection',socket=>siteSockets.add(socket));
  const sitePort=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'93.184.216.34',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:sitePort})});
  const upstream=createNativeUpstream({proxy:await egress.listen(),ca:cert});
  try {
    const response=await upstream.stream({url:'https://h2.example/clip.mp4',headers:{range:'bytes=0-22'}});
    assert.equal(response.statusCode,206,'the answer is the same shape over h2: a status, headers with no pseudo-headers, and a live body');
    assert.equal(response.headers['content-range'],'bytes 0-22/23');
    assert.equal(response.headers[':status'],undefined,'the frame\'s business is not part of the header block a caller may forward');
    assert.equal(response.res.readableEnded,false,'the body is still unread, for the caller to pipe');
    const collected=await new Promise(resolve=>{const chunks=[];response.res.on('data',c=>chunks.push(c));response.res.on('end',()=>resolve(Buffer.concat(chunks)));});
    assert.deepEqual(collected,gzipped,'streamed, not decoded, over HTTP/2 too');
  } finally {await upstream.close();
    for(const socket of siteSockets)socket.destroy();
    await egress.close();await new Promise(r=>site.close(r));}
});

test('the HTTP/2 header block is the one the version allows',()=>{
  assert.deepEqual(http2Headers('GET','/a?b=1','site.example',{Host:'site.example',Connection:'keep-alive','Accept-Encoding':'gzip, br','X-Custom-Case':'1'}),
    {':method':'GET',':authority':'site.example',':scheme':'https',':path':'/a?b=1','accept-encoding':'gzip, br','x-custom-case':'1'},
    'Host becomes the authority, the connection-specific pair is dropped, and names are lower-cased');
  assert.deepEqual(http2Headers('HEAD','/','site.example',{'http2-settings':'AAEAAQAAAAAA','keep-alive':'timeout=5','transfer-encoding':'chunked','upgrade':'websocket'}),
    {':method':'HEAD',':authority':'site.example',':scheme':'https',':path':'/'},'every header the version forbids on a request');
});

// The order is a second, separate fact about the same object: `deepEqual` cannot see it, and it
// is the fact Cloudflare reads. Node's own order (`:method, :path, :authority`, with `:scheme`
// appended) is what made Lite's requests say Node under Chrome's ClientHello.
test('the pseudo-headers are written in Chrome\'s order, because the order is on the wire',()=>{
  const keys=Object.keys(http2Headers('GET','/a','site.example',{'user-agent':'x'}));
  assert.deepEqual(keys.slice(0,4),[':method',':authority',':scheme',':path'],
    'Chrome sends method, authority, scheme, path; the Akamai fingerprint names it m,a,s,p');
  assert.deepEqual(keys.slice(4),['user-agent'],'ordinary headers follow the pseudo-headers, in the order given');
  assert.equal(http2Headers('GET','/','site.example',{})[':scheme'],'https','the egress only opens h2 over TLS, so that is the scheme by default');
  assert.equal(http2Headers('GET','/','site.example',{},'http')[':scheme'],'http','and a caller that knows otherwise can say so');
});

test('only a stream that died before its answer can be sent again',()=>{
  const refused={code:'ERR_HTTP2_STREAM_ERROR',message:'Stream closed with error code NGHTTP2_REFUSED_STREAM'};
  assert.equal(http2Retryable(refused,false),true,'the code Node gives a stream the site closed, as measured');
  assert.equal(http2Retryable({code:'ERR_HTTP2_INVALID_SESSION',message:'Session closed'},false),true,'a session that closed between asking and sending');
  assert.equal(http2Retryable({code:'ERR_HTTP2_SESSION_ERROR',message:'GOAWAY'},false),true,'and one hung up under the stream');
  assert.equal(http2Retryable(refused,true),false,'once the site has answered the status is the page\'s: a truncated body is an error, not a retry');
  assert.equal(http2Retryable({code:'ERR_HTTP2_STREAM_ERROR',message:'Received RST_STREAM with code 1 (NGHTTP2_PROTOCOL_ERROR)'},true),true,
    'a session that turned out to want HTTP/1.1 is sent again even after a response, because it was never processed');
  assert.equal(http2Retryable({code:'ERR_HTTP2_STREAM_ERROR',message:'Stream closed with error code NGHTTP2_INTERNAL_ERROR'},false,'POST'),false,
    'the site may have acted before it failed, so a write is not repeated');
  assert.equal(http2Retryable(new Error('ECONNRESET'),false),false,'a socket reset is named by Node, and the tunnel path is where that name is produced');
});

test('the engine\'s fetch slot is filled by this, and only by this',async()=>{
  const site=http.createServer((req,res)=>res.end('hello from '+req.url));
  const port=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port})});
  const upstream=createNativeUpstream({proxy:await egress.listen()});
  const engine=createNativeEngine({url:destination=>'http://realm.test/sess/'+destination,fetch:upstream.fetch});
  try {
    assert.equal(engine.name,'native');
    const response=await engine.fetch({url:'http://site.example/'});
    assert.equal(response.body.toString(),'hello from /','the adapter hands its third job straight to this');
    await assert.rejects(engine.fetch({url:'ftp://site.example/'}),/carries http and https/);
    assert.throws(()=>createNativeEngine({url:()=>''}).fetch({url:'http://site.example/'}),/cannot fetch/);
  } finally {await upstream.close();site.closeAllConnections();await egress.close();await new Promise(r=>site.close(r));}
});


// `upgrade()` — the same way out, without the body handling. The policy around it (which
// headers the site is given, what the tab is answered with) is `native-websocket.test.cjs`;
// what is proved here is the dial: the wire form it writes, the socket it hands back, and that a
// socket it consumed is not left in the request pool for a later page to trip over.
//
// Teardown note, because it cost a debugging session: a site that took an upgrade keeps its half
// of the conversation open after the caller destroys its own socket — the door is what closes it
// in production, by hanging up at the egress — so these tests end the site's sockets themselves
// before waiting for `server.close()`.

test('a ws: destination is dialled as an upgrade, and the socket comes back instead of a body',{timeout:20000},async()=>{
  const seen=[],siteSockets=[];
  const site=http.createServer();
  site.on('upgrade',(req,socket,head)=>{
    siteSockets.push(socket);
    seen.push({url:req.url,headers:req.headers,head:head.length});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc\r\n\r\n');
    if(head.length)socket.write(head);
    socket.on('data',chunk=>socket.write('echo:'+chunk));
  });
  const sitePort=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:sitePort})});
  const upstream=createNativeUpstream({proxy:await egress.listen()});
  try {
    // Only the tab's own headers: the dial asserts `Connection`/`Upgrade` itself, so a caller
    // that forgot them still gets a socket rather than a `200` with a body.
    const answer=await upstream.upgrade({url:'http://site.example/socket?x=1',headers:{
      host:'site.example',origin:'http://site.example',cookie:'sid=1',connection:'keep-alive, Upgrade',upgrade:'websocket','sec-websocket-key':'k'}});
    assert.equal(answer.statusCode,101,'the switch is the answer, not a response with a body');
    assert.equal(answer.headers['sec-websocket-accept'],'abc','and its headers are handed on for the door to relay');
    assert.ok(answer.socket,'a socket, which is the rest of the conversation');
    assert.equal(answer.head.length,0,'no frame had arrived by the time the switch was read');
    const echoed=await new Promise(resolve=>{answer.socket.once('data',chunk=>resolve(chunk.toString()));answer.socket.write('ping');});
    assert.equal(echoed,'echo:ping','and the socket speaks for itself from here');
    assert.equal(seen[0].url,'/socket?x=1','the egress rewrote the absolute form: '+seen[0].url);
    assert.equal(seen[0].headers.host,'site.example','the site is named, though the socket went to the proxy');
    assert.equal(seen[0].headers.upgrade,'websocket');
    assert.equal(seen[0].headers.connection,'Upgrade','the tab wrote `keep-alive, Upgrade`; the site gets the upgrade');
    assert.equal(seen[0].headers['proxy-authorization'],undefined,'the egress credential stops at the egress');
    answer.socket.destroy();
  } finally {
    await upstream.close();await egress.close();siteSockets.forEach(socket=>socket.destroy());
    await new Promise(resolve=>site.close(resolve));
  }
});

test('a site that answers a handshake like a request is answered, not hung on',{timeout:20000},async()=>{
  const siteSockets=[];
  const site=http.createServer((req,res)=>{res.writeHead(401,{'www-authenticate':'Bearer'});res.end('no socket here');});
  site.on('upgrade',(req,socket)=>{siteSockets.push(socket);socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');});
  const sitePort=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:sitePort})});
  const upstream=createNativeUpstream({proxy:await egress.listen()});
  try {
    const answer=await upstream.upgrade({url:'ws://site.example/socket'});
    assert.equal(answer.statusCode,401,'the site\'s own refusal, which the door relays as it is');
    assert.equal(answer.socket,null,'and no socket to pipe: nobody is reading a handshake\'s error body');
    await assert.rejects(upstream.upgrade({url:'ftp://site.example/socket'}),/dials ws or wss/,'a scheme that is not a socket is named, not dialled');
  } finally {
    await upstream.close();await egress.close();siteSockets.forEach(socket=>socket.destroy());
    await new Promise(resolve=>site.close(resolve));
  }
});

test('a wss socket dials through its own tunnel, and the request pool never sees it',{timeout:30000},async()=>{
  const {key,cert}=certificate('secure.example');
  const siteSockets=[];let upgrades=0;
  const site=https.createServer({key,cert},(req,res)=>{res.writeHead(200);res.end('a page');});
  site.on('upgrade',(req,socket)=>{
    upgrades++;siteSockets.push(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc\r\n\r\n');
    socket.on('data',chunk=>socket.write(chunk));
  });
  const sitePort=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'93.184.216.34',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:sitePort})});
  const upstream=createNativeUpstream({proxy:await egress.listen(),ca:cert});
  async function socketRoundTrip(label){
    const answer=await upstream.upgrade({url:'wss://secure.example/socket'});
    assert.equal(answer.statusCode,101,label);
    const echoed=await new Promise(resolve=>{answer.socket.once('data',chunk=>resolve(chunk.toString()));answer.socket.write(label);});
    assert.equal(echoed,label,'a frame came back over the tunnel: '+echoed);
    // A WebSocket's socket is its own, to the end: the door destroys it and the tunnel it was
    // dialled through goes with it, exactly as a browser's would.
    answer.socket.destroy();
    await new Promise(resolve=>answer.socket.once('close',resolve));
  }
  try {
    await socketRoundTrip('first');
    await socketRoundTrip('second');
    assert.equal(upgrades,2,'two sockets, both dialled: '+upgrades);
    const page=await upstream.fetch({url:'https://secure.example/'});
    assert.equal(page.body.toString(),'a page','a page read after two sockets is undamaged: '+page.body.toString());
    await socketRoundTrip('third');
  } finally {
    await upstream.close();await egress.close();siteSockets.forEach(socket=>socket.destroy());
    await new Promise(resolve=>site.close(resolve));
  }
});

test('a page is not queued behind a dozen sockets opening at once',{timeout:30000},async()=>{
  // The property the socket path is built to keep: a tab's sockets never hold up its page. A
  // chat page opens a dozen on load and keeps fetching besides, and a fetch that waited for a
  // handshake to finish would look like a site that had stopped answering.
  //
  // Measured, and it is not the queueing story this file first claimed for itself. A live
  // upgraded socket leaves its agent's accounting the moment it switches — twelve live ones
  // leave the agent counting zero, and a page over that same agent answers in milliseconds — and
  // a burst of handshakes holds a slot only for the CONNECT, which is milliseconds here. So
  // sharing the request pool passes this test today as well; what the second pool actually buys
  // is the lifetime isolation `upgrade()`'s header describes. This assertion guards the property,
  // which is the thing a future change could break (an upgrade dialling through an agent whose
  // budget binds is enough) rather than the existence of a second Map.
  //
  // The site answers every handshake 120 ms late so the ordering says something: if the page
  // ever has to wait for a socket, it arrives after the first switch and this fails.
  const {key,cert}=certificate('secure.example');
  const siteSockets=[];
  const site=https.createServer({key,cert},(req,res)=>{res.writeHead(200,{'content-type':'text/plain'});res.end('a page');});
  site.on('upgrade',(req,socket)=>{siteSockets.push(socket);
    setTimeout(()=>socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc\r\n\r\n'),120);});
  const sitePort=await listen(site);
  const egress=new EgressProxy({resolve:async()=>[{address:'93.184.216.34',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:sitePort})});
  const upstream=createNativeUpstream({proxy:await egress.listen(),ca:cert});
  let opening;
  try{
    opening=Array.from({length:12},()=>upstream.upgrade({url:'wss://secure.example/socket'}));
    const raced=await Promise.race([upstream.fetch({url:'https://secure.example/'}).then(page=>'page '+page.body.toString(),()=>'the page failed'),
      Promise.race(opening).then(()=>'a socket switched first')]);
    assert.equal(raced,'page a page','the page was dialled while every slot was still held by a handshake: '+raced);
    const answers=await Promise.all(opening);
    assert.deepEqual(answers.map(answer=>answer.statusCode),Array(12).fill(101),'and every socket still switched');
    answers.forEach(answer=>answer.socket.destroy());
  }finally{
    await upstream.close();await egress.close();siteSockets.forEach(socket=>socket.destroy());
    await new Promise(resolve=>site.close(resolve));
  }
});

test('an internal error before the answer repeats a read, never a write',()=>{
  const died=Object.assign(new Error('Stream closed with error code NGHTTP2_INTERNAL_ERROR'),{code:'ERR_HTTP2_STREAM_ERROR'});
  assert.equal(http2Retryable(died,false,'GET'),true);
  assert.equal(http2Retryable(died,false,'POST'),false);
  assert.equal(http2Retryable(died,true,'GET'),false);
});

test('a connection that died without a word is found out, and its request goes out again on a new one',{timeout:25000},async()=>{
  const {key,cert}=certificate('quiet.example');
  let connections=0,slow=0;
  const site=http2.createSecureServer({key,cert},(req,res)=>{
    const answer=()=>{res.writeHead(200,{'content-type':'text/plain'});res.end(req.method+' answered');};
    if(req.url==='/slow'){slow++;setTimeout(answer,11000);}else answer();
  });
  const sitePort=await listen(site),wires=[];
  // What a router does when it forgets a connection: both ends stay open, nothing gets through.
  const router=net.createServer(near=>{
    const far=net.createConnection({host:'127.0.0.1',port:sitePort}),wire={dead:false};
    connections++;wires.push(wire);
    near.on('data',data=>wire.dead||far.write(data));far.on('data',data=>wire.dead||near.write(data));
    for(const [one,other] of [[near,far],[far,near]]){one.on('error',()=>{});one.on('close',()=>other.destroy());}
  });
  const routerPort=await listen(router);
  const egress=new EgressProxy({resolve:async()=>[{address:'93.184.216.34',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port:routerPort})});
  const upstream=createNativeUpstream({proxy:await egress.listen(),ca:cert});
  try {
    const get=async(path,method='GET')=>(await upstream.fetch({url:'https://quiet.example'+path,method,...(method==='POST'?{body:'x'}:{})})).body.toString();
    await get('/');await get('/','POST');assert.equal(connections,2);
    for(const wire of wires)wire.dead=true;
    const began=Date.now();
    assert.deepEqual(await Promise.all([get('/'),get('/'),get('/','POST')]),['GET answered','GET answered','POST answered']);
    assert.ok(Date.now()-began<13000,'not after the 30 s a silent site is given');
    assert.equal(connections,4,'one new connection for each dead one');
    assert.equal(await get('/slow'),'GET answered','a site that is only slow is waited for');
    assert.equal(slow,1);assert.equal(connections,4);
  } finally {await upstream.close();router.close();await egress.close();site.close();}
});
