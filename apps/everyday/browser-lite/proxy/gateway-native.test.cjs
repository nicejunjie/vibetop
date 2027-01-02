'use strict';
const {describe,before,after,test}=require('node:test');
const assert=require('node:assert/strict');
// Said before `gateway.cjs` is required, because the door's URL vocabulary is a process-wide
// choice (`codec()` is memoised per engine): this file is what proves a native-mode door
// writes and reads its proxy URLs with `engine/url-codec.cjs` rather than with the parser it
// is replacing, which is a different claim from "the body was rewritten natively".
process.env.VT_BROWSER_ENGINE='native';
const http=require('node:http'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process'),vm=require('node:vm');
const {BrowserGateway}=require('./gateway.cjs');
const {RealmOrigins}=require('./realm-origins.cjs');
const {EgressProxy}=require('./egress.cjs');
const {mainContext}=require('./realm-policy.cjs');
const realmHost=require('./realm-host.js');
const codec=require('./engine/url-codec.cjs');
// The page's own cookie shim, so that a test can ask what the *tab* would send rather than write out what
// we think it sends: the mirror copies the door hands a document go into the real shim, and the keys it
// writes come back out. Both are UMD modules, so this is the same code the bundle concatenates.
const {createCookieShim}=require('./engine/client/cookie.js');
const {createRealm}=require('./engine/client/realm.js');
const {codec:seamCodec}=require('./engine-choice.cjs');

// The switch, end to end: a real gateway, a real egress, a real site, and requests through
// the door answered by the native pipeline instead of the engine's request path. This is
// what says `VT_BROWSER_ENGINE=native` is a route through the code and not a label on it.
//
// One gateway for the whole file, because a process holds one browser profile
// (`gateway.cjs`'s `installed` guard) — hence the suite, and hence the control lives
// elsewhere: `server-headers.test.cjs` drives the same door on the default engine and
// asserts the same policy headers, so the fork is measured against a path known to answer.
//
// The assertions read the rewritten URLs back with the shared codec rather than matching
// strings: the claim is that a URL the native engine wrote is the URL the door can read,
// which a regex on a realm host and a base64 context can both miss and over-fit.

const PROFILE='a'.repeat(32);
const SITE='http://shop.example';
const UPSTREAM={
  '/':{status:200,headers:{'content-type':'text/html; charset=utf-8','x-frame-options':'DENY','set-cookie':'sid=1; Path=/','cache-control':'public, max-age=120'},
    body:'<!doctype html><title>Shop</title><script src="/app.js"></script><img src="/i.png"><a href="/next">next</a>'
      // An inline module: a document's own script body is not a request the door can rewrite on
      // its way out, and this is the shape the fixture's `#module` came to on.
      +'<script type="module">import {m} from "http://cdn.example/lib.js";const here=location.href;</script>'},
  '/app.js':{status:200,headers:{'content-type':'application/javascript','cache-control':'public, max-age=600'},body:'import("/chunk.js")'},
  // Big enough for the door's compression threshold (~1 KB), for the test that asks for it
  // once with `Accept-Encoding: gzip` and once without.
  '/big.js':{status:200,headers:{'content-type':'application/javascript'},body:'location.href;'+'// pad '.repeat(1000)},
  // A module, whose *static* specifiers the browser fetches itself before any of its code runs.
  // The door never sees those requests — it only has to hand back names the browser can request.
  '/entry.js':{status:200,headers:{'content-type':'text/javascript'},
    body:'import {m} from "./chunk.js"; export * from "http://cdn.example/lib.js"; import chalk from "chalk";'},
  '/moved':{status:302,headers:{'content-type':'text/html','location':'/arrived','cache-control':'no-cache'},body:'<p>gone</p>'},
  // Not text, and not the whole file: what a media request must come back as.
  '/clip.mp4':{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 0-3/8','content-encoding':'gzip','cache-control':'public, max-age=86400'},body:'abcd'},
  '/arrived':{status:200,headers:{'content-type':'text/html'},body:'<p>here</p>'},
  // A second page on the same origin, answering the way a site answers a *second* visit: no
  // `Set-Cookie` of its own, because its lines were spent on the first load. What this page is
  // owed is what the jar holds, not what this response set — the mirror test below is about that.
  '/again':{status:200,headers:{'content-type':'text/html'},body:'<p>again</p>'},
  // A page whose cookie is scoped to the *domain* rather than to the host that set it — the shape
  // Wikipedia's `GeoIP` and GitHub's `tz` have, and the one a host-only assumption gets wrong.
  // Two cookies on purpose: one scoped to the parent domain, one host-only on the host that was
  // asked, so a test can show a page's delete removing exactly one of them.
  '/wide':{status:200,headers:{'content-type':'text/html',
    'set-cookie':['wide=1; Path=/; Domain=shop.example','keep=1; Path=/']},body:'<p>wide</p>'},
  // What a form submit answers: the page below, so a POST's reply is proven *rewritten* and
  // not merely delivered — a pipeline that special-cased a body-carrying request into a
  // pass-through would pass a status-only assertion.
  '/submit':{status:200,headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store'},
    body:'<title>Posted</title><img src="/sent.png">'},
  // A cookie scoped to a path no other request is on, so that "the jar was fed" cannot be
  // proved by a cookie that would have travelled anyway.
  '/private':{status:200,headers:{'content-type':'text/html','set-cookie':'priv=1; Path=/private'},body:'<p>private</p>'},
  // Served from a second origin, so its realm is resource-only (no document reads it).
  '/p.gif':{status:200,headers:{'content-type':'image/gif','set-cookie':'hit=1; Path=/'},body:'GIF89a'},
  // The same second origin, answering a page's `fetch` with whatever it was told is asking. The
  // CORS test then reads the door's `Origin` rewrite at the *site*, which is the only place the
  // site's own answer can be seen to be about the right tab.
  '/cors-echo':{status:200,headers:{'content-type':'application/json'},body:'{"site":"beacon"}',
    allow:headers=>headers.origin},
  // A Google-style strict RPC endpoint (reached below on two hosts, so one test can stand on the
  // page's own *site* and on a stranger's): it grants CORS to one allow-listed origin, answers a
  // preflight the way Google's `clients6.google.com/$rpc` does, and enforces the same CSRF check —
  // an origin it allows must not claim `Sec-Fetch-Site: cross-site` against its own site, because
  // a page of that origin never would. Measured on the deployed door 2026-12-30: Google answers
  // the impossible pair with no CORS grant at all, and the launcher's widgets retry forever.
  '/rpc':{status:200,headers:{'content-type':'application/json'},body:'{"ok":1}',strict:true},
  // The same strict endpoint on a path shaped like Google's gRPC-web RPCs: a `$` segment and
  // dotted service names, which a door that over- or under-encodes the path on the way out
  // would deliver as a 404 at the site.
  '/$rpc/google.internal.waa.v1.Waa/Create':{status:200,headers:{'content-type':'application/json'},body:'{"ok":1}',strict:true},
};

describe('a request the native engine answers',{timeout:25000},()=>{
  let source,egress,registry,gateway,door,seen,authorization,epoch=0;
  before(async()=>{
    door={};seen=[];
    source=http.createServer((req,res)=>{
      const route=UPSTREAM[req.url];
      if(!route){res.writeHead(404,{'content-type':'text/plain'});res.end('no route '+req.url);return;}
      // A method that is not a read carries bytes the tests want to see, so the stub takes
      // them before it answers and can say what arrived — which is how the POST assertions
      // read the site's own view of the request rather than the door's account of it.
      const chunks=[];
      req.on('data',chunk=>chunks.push(chunk));
      req.on('end',()=>{
        const text=Buffer.concat(chunks).toString('utf8');
        seen.push({url:req.url,method:req.method,headers:req.headers,body:text});
        // The strict route answers for itself: CORS only to its allow-listed origin, a
        // preflight carrying the grants a credentialed POST needs, and the refusal Google
        // gives an allowed origin that claims `cross-site` against its own site.
        if(route.strict){
          const listed=req.headers.origin===SITE;
          const impossible=listed&&req.headers['sec-fetch-site']==='cross-site';
          const cors=listed&&!impossible?{'access-control-allow-origin':req.headers.origin,'access-control-allow-credentials':'true'}:{};
          if(req.method==='OPTIONS'){
            res.writeHead(impossible?403:204,impossible?{}:{...cors,
              'access-control-allow-methods':req.headers['access-control-request-method']||'POST',
              'access-control-allow-headers':req.headers['access-control-request-headers']||'',
              'access-control-max-age':'600'});
            res.end();return;
          }
          if(impossible){res.writeHead(403,{'content-type':'text/plain'});res.end('impossible');return;}
          res.writeHead(route.status,{...route.headers,...cors,'content-length':Buffer.byteLength(route.body)});
          res.end(route.body);return;
        }
        const body=typeof route.body==='function'?route.body(text):route.body;
        // A route may answer for itself which origin it allows, so a test can see what the door
        // told the site rather than read the door's account of it.
        const allow=typeof route.allow==='function'?route.allow(req.headers):route.allow;
        res.writeHead(route.status,{...route.headers,...(allow?{'access-control-allow-origin':allow}:{}),
          'content-length':Buffer.byteLength(body)});
        res.end(body);
      });
    });
    await new Promise(resolve=>source.listen(0,'127.0.0.1',resolve));
    egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],
      connect:()=>net.createConnection({host:'127.0.0.1',port:source.address().port})});
    registry=new RealmOrigins({uid:1000,profile:PROFILE,secret:'test',domain:'realms.proxy.example.com'});
    const identity={uid:1000,profile:PROFILE,epoch:1},parentOrigin='https://ui.proxy.example.com';
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'vt-native-')),socketPath=path.join(directory,'g.sock');
    gateway=new BrowserGateway({registry,ingressIdentity:identity,engineSessionId:'stableTestEngine',
      externalProxy:await egress.listen(),parentOrigin,cookieFile:path.join(directory,'cookies.json'),engine:'native'});
    await gateway.listen(socketPath);
    authorization={...identity,lease:'b'.repeat(32),relay:'test.relay',expires:Math.floor(Date.now()/1000)+120};
    const identityHeaders=Object.fromEntries(Object.entries(authorization).map(([k,v])=>['X-VT-Browser-'+k,String(v)]));
    // `cookie` replaces the tab's whole `Cookie` header (a test asking the door to read a
    // mirror copy out of it sends the realm's own session cookie beside that copy);
    // `image:true` asks as an image would, which is how a resource-only realm is reached,
    // `script:true` as a `<script>` would, which is how a page reads Lite's own files, and
    // `worker:true` as `new Worker(…)` would, which is the only way to see the banner a
    // classic worker is served.
    door.get=(url,{referer=parentOrigin+'/',method='GET',range=null,cookie='realm=mine',image=false,script=false,
      worker=false,fetch=false,origin=null,body=null,acceptEncoding=null,preflight=false,identity=true,
      contentType='application/x-www-form-urlencoded',bare=null}={})=>new Promise((resolve,reject)=>{
      const request=http.request({socketPath,method,path:url.pathname+url.search,
        headers:{...(identity?identityHeaders:{}),Host:url.host,...(identity?{'X-VT-Browser-Role':'auth'}:{}),Accept:'text/html,application/xhtml+xml',
          'User-Agent':'Mozilla/5.0 (test)',
          ...(acceptEncoding?{'Accept-Encoding':acceptEncoding}:{}),
          // What the browser wrote, which for a cross-origin `fetch` is the *realm* the page is
          // standing on — the door reads it to find out who is asking, and answers in it.
          ...(origin?{Origin:origin}:{}),
          ...(bare?{Accept:bare}:{'Sec-Fetch-Site':'same-site'}),   // `bare`: no Fetch Metadata, this Accept
          ...(bare?{}:image?{'Sec-Fetch-Dest':'image','Sec-Fetch-Mode':'no-cors'}
            :script?{'Sec-Fetch-Dest':'script','Sec-Fetch-Mode':'no-cors'}
            :worker?{'Sec-Fetch-Dest':'worker','Sec-Fetch-Mode':'same-origin'}
            // A page's `fetch` of a second origin: `empty`/`cors`/`cross-site` is what a browser
            // writes, and the gate reads all three — a `navigate` ask for a resource-only realm
            // is refused as a navigation, not admitted as a fetch.
            :fetch?{'Sec-Fetch-Dest':'empty','Sec-Fetch-Mode':'cors','Sec-Fetch-Site':'cross-site'}
            :{'Sec-Fetch-Dest':'iframe','Sec-Fetch-Mode':'navigate'}),
          // A body is announced the way a browser announces one. The door reads the bytes and
          // forwards this header rather than re-deriving it, so a wrong length here is a wrong
          // request upstream — which is exactly what the oversize test is about.
          ...(body===null?{}:{'Content-Type':contentType,'Content-Length':String(Buffer.byteLength(body))}),
          // A CORS preflight is the one browser request that carries no `Referer` (and `null`
          // here means the test is writing one), and it names the method/headers it wants
          // allowed — the pair the strict site reads together with `Origin`.
          ...(preflight?{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}:{}),
          ...(referer?{Referer:referer}:{}),Cookie:cookie,...(range?{Range:range}:{})}},res=>{
            const chunks=[];res.on('data',chunk=>chunks.push(chunk));
            res.on('end',()=>{const bytes=Buffer.concat(chunks);
        resolve({status:res.statusCode,headers:res.headers,bytes,text:bytes.toString('utf8')});});});
      request.on('error',reject);request.end(body===null?undefined:body);});
    // One tab, navigating: the door refuses a stale epoch, so each open is a newer one. The
    // scope is the ingress's own — `open()` records the lease the entry request must carry. A test
    // that needs a second origin asks for it (`site`), because a document realm is only admitted once
    // it has been opened — minting a proxy URL for a stranger and asking for its page is a 403.
    door.open=async(sitePath='/',site=SITE,pageAsk={})=>{
      const opened=registry.scope.run({authorization},()=>gateway.open(site+sitePath,{tabId:'tab-1',epoch:++epoch}));
      const entry=await door.get(new URL(opened.entry));
      const page=await door.get(new URL(entry.headers.location),pageAsk);
      return {entry,page,host:new URL(entry.headers.location).host,location:entry.headers.location};
    };
  });
  after(async()=>{await gateway.close();await egress.close();source.close();});

  test('the door knows which engine it chose, and wires only that one',()=>{
    assert.equal(gateway.engine,'native');
    assert.equal(gateway.native,true);
    assert.ok(gateway.nativeUpstream,'the native path has its own way out through the egress');
    assert.deepEqual(gateway.nativeInject,
      ['/__vt/engine/config.js','/__vt/engine/client.js?v='+gateway.routes.etagFor('/__vt/engine/client.js')],
      'the realm config, then one runtime script addressed by the hash of its own bytes — in that '
      + 'order, because the installer reads the config while it installs');
    // The claim this file exists for, stated directly: in this process the door's URL
    // vocabulary *is* Lite's codec. Every URL below is then written and read through it, so
    // the parity tests are not the only place `engine/url-codec.cjs` is load-bearing.
    const urls=seamCodec();
    assert.equal(urls.parseProxyUrl,codec.parseProxyUrl,'the door reads proxy URLs with `engine/url-codec.cjs`');
    assert.equal(urls.getProxyUrl.name,'realmUrl',
      'and writes them with Lite\'s own realm policy, installed over the codec\'s name — which in this process is the same codec');
    assert.equal(codec.parseProxyUrl(urls.getProxyUrl('https://shop.example/a',{sessionId:gateway.session.id})).destUrl,
      'https://shop.example/a','policy and codec round-trip together, which is what the door runs on');
    assert.throws(()=>new BrowserGateway({registry:{protocol:'https:'},externalProxy:'http://x:1',
      parentOrigin:'https://ui.proxy.example.com',engine:'hammerhead'}),
      /This process chose the native engine; a gateway cannot be hammerhead/,
      'a door cannot write URLs with one codec and read them back with the other');
  });

  test('a page arrives rewritten, injected, and with the door\'s headers',async()=>{
    const opened=await door.open();
    door.opened=opened;
    const {page,host}=opened;
    assert.equal(page.status,200,page.text.slice(0,300));
    assert.ok(page.text.includes('<title>Shop</title>'),'the site\'s own body is still there');
    assert.match(page.text,/src="\/__vt\/engine\/client\.js\?v=[0-9a-f]{32}"/,'Lite\'s own bundle, cache-busted: '+page.text.slice(0,300));
    assert.ok(!page.text.includes('hammerhead.js'),'and not the old engine\'s 590 KB sandbox');
    assert.equal(page.text.split('/__vt/engine/client.js').length-1,1,'injected once, not per script tag');
    // And before the bundle, in the document exactly as in the worker banner: the installer
    // reads `__vtClientConfig` while it installs, so a page that got the runtime first is a
    // page that names every stranger after its own realm — the 403 this whole unit is about.
    assert.ok(page.text.includes('/__vt/engine/config.js')
      && page.text.indexOf('/__vt/engine/config.js') < page.text.indexOf('/__vt/engine/client.js'),
      'the realm config is spliced before the runtime: '+page.text.slice(0,300));
    // Every URL the page was handed is a proxy URL on this realm host, in the format the
    // toolbar, the cache and the door itself already read.
    const rewritten=[...page.text.matchAll(/(?:src|href)="(https:\/\/[^"]+)"/g)].map(match=>match[1]);
    assert.equal(rewritten.length,3,'the script, the image and the link: '+rewritten.length);
    const parsed=rewritten.map(url=>codec.parseProxyUrl(url));
    assert.deepEqual(parsed.map(entry=>entry&&[entry.destUrl,entry.resourceType]),[
      [SITE+'/app.js','s'],[SITE+'/i.png',null],[SITE+'/next',null]],
      'a script says so, an image and a link say nothing: '+JSON.stringify(parsed.map(entry=>entry&&entry.resourceType)));
    assert.deepEqual([...new Set(parsed.map(entry=>entry.sessionId))],['stableTestEngine'],'one session, the door\'s own');
    assert.deepEqual([...new Set(rewritten.map(url=>new URL(url).host))],[host],'and one realm host, the page\'s own');
    door.scriptUrl=rewritten[0];
  });

  test('a document\'s own inline script is rewritten, in the document',async()=>{
    // The fixture's `#module` came to this: an inline `<script type="module">` is not a request, so
    // nothing but the document pass can turn what it names into proxy URLs — and the browser asked
    // an HTTPS realm for a bare `http://…` and was refused it as mixed content.
    const {page,host}=door.opened;
    const inline=/import \{m\} from "([^"]+)"/.exec(page.text);
    assert.ok(inline,'the inline module came through with its specifier rewritten: '+page.text.slice(-300));
    assert.equal(codec.parseProxyUrl(inline[1]).destUrl,'http://cdn.example/lib.js',
      'the specifier is an address the browser can request: '+inline[1]);
    assert.match(new URL(inline[1]).hostname,/^bl-u1000-[0-9a-f]{32}\.realms\.proxy\.example\.com$/,
      'and it names a realm rather than the site — this one the stranger\'s own, since the module is '
      + 'from a second origin: '+inline[1]);
    assert.match(page.text,/const here=__vt\$loc\(location\)\.href;/,
      'a bare `location` read in an inline script is the realm\'s, not the tab\'s: '+page.text.slice(-220));
    // And the runtime has to exist before the page's own script runs, or the helper above is a
    // ReferenceError: the splice goes before the first script the document has.
    assert.ok(page.text.indexOf('/__vt/engine/client.js')<page.text.indexOf('import {m} from'),
      'the bundle is spliced before the page\'s own inline module: '+page.text.slice(0,300));
    assert.ok(host,'the realm the page is on: '+host);
  });

  test('the header policy is the door\'s, whichever engine answered',()=>{
    const headers=door.opened.page.headers;
    assert.equal(headers['x-frame-options'],undefined,'a realm tab is framed by Lite, not by the site');
    // `/` set `sid=1; Path=/`. The tab does not see that raw line — it sees the mirror copy
    // `engine/client/cookie.js` reads: the site's name, domain and path inside a `__Host-s|…`
    // key carrying this session's id, bounded to ten minutes of transport.
    const mirrors=headers['set-cookie'];
    assert.ok(Array.isArray(mirrors)&&mirrors.length===1,'one mirror copy for the cookie the site set: '+JSON.stringify(mirrors));
    assert.match(mirrors[0],/^__Host-s\|stableTestEngine\|sid\|shop\.example\|%2F\|\|/,'the shim\'s own key format, not the site\'s name: '+mirrors[0]);
    assert.ok(mirrors[0].endsWith(';path=/;Secure;max-age=600'),'a live server copy is ten-minute transport: '+mirrors[0]);
    assert.ok(!mirrors.some(line=>line.startsWith('sid=')),'and never the site\'s raw line: '+JSON.stringify(mirrors));
    assert.match(headers['content-security-policy'],/frame-ancestors/,'the embed policy is the door\'s');
    assert.match(headers['content-security-policy'],/sandbox allow-scripts/,'and the sandbox rides on it');
    assert.equal(headers['cache-control'],'no-store','a rewritten document is never stale');
    assert.equal(headers['referrer-policy'],'strict-origin-when-cross-origin','applied at the door, for both engines');
    assert.equal(headers['content-type'],'text/html; charset=utf-8','the body left as UTF-8 and said so');
  });

  test('what the site was told: its own Host, the tab\'s headers, and no cookie of the tab\'s',()=>{
    const upstream=seen.find(entry=>entry.url==='/');
    assert.ok(upstream,'the page reached the site');
    assert.equal(upstream.headers.host,'shop.example','the site sees its own Host, though the socket goes to the proxy');
    assert.equal(upstream.headers['user-agent'],'Mozilla/5.0 (test)','the tab\'s own headers travel — the UA Google and the egress care about');
    assert.equal(upstream.headers.accept,'text/html,application/xhtml+xml');
    assert.equal(upstream.headers.cookie,undefined,
      'the tab\'s own Cookie names the realm path space and does not travel, and this origin had no cookie stored yet');
  });

  test('a sub-resource is asked for with the type its construct said, and is not rewritten as a page',async()=>{
    const {host,location}=door.opened;
    const asset=await door.get(new URL(door.scriptUrl),{referer:location});
    assert.equal(asset.status,200,asset.text);
    assert.equal(asset.headers['content-type'],'application/javascript; charset=utf-8',
      'still a script — and the charset the tab is told is the one the bytes now are, because a body this path reads leaves as UTF-8');
    assert.equal(asset.headers['cache-control'],'private, max-age=600','an asset keeps the site\'s freshness, keyed to one user');
    // The rewrite is on, so this body is no longer the site's bytes: a literal dynamic import
    // is resolved to a proxy URL, which carries the site's address inside it. The count is the
    // point — a second copy would mean the resolver wrapped a realm inside a realm.
    assert.match(asset.text,/^import\("https:\/\//,'a literal dynamic import became a proxy URL: '+asset.text);
    assert.ok(asset.text.includes(host),'and it names the realm the page is on: '+asset.text);
    assert.equal(asset.text.split('http://shop.example/chunk.js').length-1,1,
      'the chunk appears once, as the destination inside one proxy URL: '+asset.text);
    assert.ok(host,'the realm host the page is on: '+host);
  });

  test('a module\'s static specifiers leave as addresses the browser can request',async()=>{
    // The browser fetches `import … from "…"` itself, before a line of the module runs, so no
    // runtime shim can intercept it: the door has to have written the answer. This is the fixture's
    // `#module` failure seen from the door — there it was an absolute specifier reaching an HTTPS
    // realm as a bare `http://` URL and being refused as mixed content.
    const {host,location}=door.opened;
    const entry=await door.get(new URL(door.scriptUrl.replace(/\/app\.js$/,'/entry.js')),{referer:location});
    assert.equal(entry.status,200,entry.text);
    const specifiers=[...entry.text.matchAll(/from "([^"]+)"/g)].map(match=>match[1]);
    assert.equal(specifiers[2],'chalk','a bare name stays bare — applying an import map is the browser\'s job: '+entry.text);
    const resolved=specifiers.slice(0,2).map(value=>codec.parseProxyUrl(value));
    assert.deepEqual(resolved.map(parsed=>parsed&&parsed.destUrl),
      ['http://shop.example/chunk.js','http://cdn.example/lib.js'],
      'relative and absolute both became proxy URLs — the absolute one is the case that was broken: '+entry.text);
    assert.deepEqual([...new Set(resolved.map(parsed=>parsed&&parsed.sessionId))],['stableTestEngine'],
      'one session, the door\'s own');
    assert.deepEqual([...new Set(specifiers.slice(0,2).map(value=>new URL(value).hostname))].length,2,
      'and each origin got its *own* realm host — the module graph crosses origins, so one host for the '
      + 'page would have put a stranger\'s bytes on the page\'s own origin: '+specifiers.join(' '));
    assert.equal(new URL(specifiers[0]).host,host,
      'the module that shares the document\'s origin shares its realm, so the import is same-origin to the tab');
    assert.equal(entry.text.split('http://shop.example/chunk.js').length-1,1,
      'each site URL appears once, inside one proxy URL: '+entry.text);
    assert.equal(seen.filter(entry=>entry.url==='/chunk.js').length,0,
      'the door resolved the name; it did not fetch it');
  });

  test('a media request is piped, not read: its 206 and its bytes survive untouched',async()=>{
    const {location}=door.opened;
    const clip=door.scriptUrl.replace('!s/','/').replace(/\/app\.js$/,'/clip.mp4');
    const media=await door.get(new URL(clip),{referer:location,range:'bytes=0-3'});
    assert.equal(media.status,206,'a partial response stays partial: '+media.status);
    assert.equal(media.headers['content-range'],'bytes 0-3/8','and the door did not lose what it is a part of');
    assert.equal(media.headers['content-encoding'],'gzip',
      'the body was never inflated here, so the encoding the site sent is the one the tab decodes (a gzip of "abcd" would have thrown)');
    assert.equal(media.text,'abcd','the bytes the site sent are the bytes the tab got');
    assert.equal(media.headers['cache-control'],'private, max-age=86400','an asset keeps the site\'s freshness');
    const upstream=seen.filter(entry=>entry.url==='/clip.mp4').pop();
    assert.equal(upstream.headers.range,'bytes=0-3','and the tab\'s range reached the site');
  });

  test('the jar is fed from this path: what a site set comes back, and only where it belongs',async()=>{
    const {location}=door.opened;
    // `/` set `sid=1; Path=/` on the way in; the tab saw a mirror copy of it but never the
    // raw line (the realm's cookie space is not the site's), so the only way it can reach the
    // site again is through the door's jar.
    await door.get(new URL(door.scriptUrl),{referer:location});
    const upstream=seen.filter(entry=>entry.url==='/app.js').pop();
    assert.equal(upstream.headers.cookie,'sid=1','the site gets its own cookie back: '+upstream.headers.cookie);
    const priv=await door.get(new URL(door.scriptUrl.replace('/app.js','/private')),{referer:location});
    assert.equal(priv.status,200,priv.text);
    const privUpstream=seen.filter(entry=>entry.url==='/private').pop();
    assert.equal(privUpstream.headers.cookie,'sid=1','a second request to the same origin carries it too: '+privUpstream.headers.cookie);
    await door.get(new URL(door.scriptUrl),{referer:location});
    const again=seen.filter(entry=>entry.url==='/app.js').pop();
    assert.equal(again.headers.cookie,'sid=1',
      'and a cookie scoped to Path=/private is not sent for /app.js — the jar is doing the matching, not the door: '+again.headers.cookie);
    const tab=await door.get(new URL(door.scriptUrl),{referer:location});
    assert.equal(tab.headers['set-cookie'],undefined,
      'a response that set no cookie sends no header at all — nothing to mirror never falls back to the site\'s raw lines: '+JSON.stringify(tab.headers['set-cookie']));
  });

  test('a document is answered with what the jar holds, not with what this response set',async()=>{
    // `/again` sets no cookie, which is exactly how a site answers the second load of a page it has
    // already cookie-dropped: `Set-Cookie` says what the site wants *changed*, and the tab's mirror
    // copy is ten-minute transport that a fresh tab never had. Wikipedia is the measured case —
    // `GeoIP` is set once per session, so every later load mirrored nothing and the page read one
    // cookie where the same page in a plain browser reads three. The document must be refilled from
    // the store; the `/app.js` assertion above is the other half, that a subresource is not.
    const second=await door.open('/again');
    const mirrors=second.page.headers['set-cookie'];
    assert.ok(Array.isArray(mirrors)&&mirrors.length===1,
      'the cookie the jar holds travels to a document that set none: '+JSON.stringify(mirrors));
    assert.match(mirrors[0],/^__Host-ss\|stableTestEngine\|sid\|shop\.example\|%2F\|/,
      'in the shim\'s own key, so the page reads it as its own: '+mirrors[0]);
    const upstream=seen.filter(entry=>entry.url==='/again').pop();
    assert.equal(upstream.headers.cookie,'sid=1','and the site was asked with it, in its own terms: '+upstream.headers.cookie);
  });

  test('a page that deletes a Domain-scoped cookie is not handed it back by the next document',async()=>{
    // The document refill and the page's delete, meeting on the cookie shape that exposes both. A
    // *parent* domain is the shape that decides it — `en.wikipedia.org` setting `Domain=wikipedia.org`:
    // a tombstone folded as host-only becomes a cookie of `www.shop.example`, whose name matches but
    // whose domain does not, so the jar keeps the real one and the next document is refilled with a
    // cookie the page deleted. A `Domain=` equal to the host shows nothing, because there the two
    // spellings name the same domain.
    const WIDE_ORIGIN='http://www.shop.example';
    const mirrored=headers=>[].concat(headers['set-cookie']||[]).filter(line => !/expires=Thu, 01 Jan 1970/.test(line))
      .map(pair => decodeURIComponent(String(pair).split('|')[2]||''));
    const wide=await door.open('/wide',WIDE_ORIGIN);
    assert.equal(wide.page.status,200,wide.page.text);
    assert.ok(mirrored(wide.page.headers).includes('wide'),
      'a document is mirrored with the domain-scoped cookie its response set: '+
      JSON.stringify(wide.page.headers['set-cookie']));
    // The delete as the *page* writes it, through the real shim rather than by hand: hand the shim the
    // mirror copies this document was sent, delete `wide` the way a page does, and take back the key it
    // wrote. That is what the tab carries, and the door has to fold it — the seam a hand-written copy
    // cannot test, since the shim is the half that decides the tombstone's domain scope.
    const pageJar=new Map();
    const proto={};
    Object.defineProperty(proto,'cookie',{
      get(){ return [...pageJar].map(([name,value]) => name+'='+value).join('; '); },
      set(line){
        const [pair,...attrs]=String(line).split(';');
        const at=pair.indexOf('='),name=at<0?pair:pair.slice(0,at);
        const dead=attrs.some(attr=>{ const text=attr.trim().toLowerCase();
          if(text.startsWith('max-age=')) return Number(text.slice(8))<=0;
          if(text.startsWith('expires=')) return Date.parse(text.slice(8))<=Date.now();
          return false; });
        if(dead) pageJar.delete(name); else pageJar.set(name,at<0?'':pair.slice(at+1));
      },
      configurable:true,enumerable:true,
    });
    const shim=createCookieShim({realm:createRealm({physical:wide.location,destination:WIDE_ORIGIN+'/wide',proxy:d => d}),
      document:Object.create(proto),sessionId:'stableTestEngine'});
    for(const line of wide.page.headers['set-cookie']) {
      const [pair]=String(line).split(';');
      const at=pair.indexOf('=');
      pageJar.set(at<0?pair:pair.slice(0,at),at<0?'':pair.slice(at+1));
    }
    assert.ok(shim.read().includes('wide'),'the page reads the cookie it was mirrored: '+shim.read());
    shim.write('wide=; Domain=shop.example; Max-Age=0');
    const tombstone=[...pageJar.keys()].find(key => key.startsWith('__Host-cw|') && key.split('|')[2]==='wide');
    assert.ok(tombstone,'the shim wrote a tombstone: '+JSON.stringify([...pageJar.keys()]));
    const deleted=await door.open('/again',WIDE_ORIGIN,{cookie:'realm=mine; '+tombstone+'='});
    assert.ok(mirrored(deleted.page.headers).includes('keep'),
      'the jar still answers the cookie that was not deleted: '+JSON.stringify(deleted.page.headers['set-cookie']));
    assert.ok(!mirrored(deleted.page.headers).includes('wide'),
      'and the document that carried the delete is already without it — folded before the jar was asked: '+
      JSON.stringify(deleted.page.headers['set-cookie']));
    assert.ok([].concat(deleted.page.headers['set-cookie']).some(line => line.startsWith(tombstone+'=;')&&/expires=Thu, 01 Jan 1970/.test(line)),
      'and the removal, now done, is taken from the tab: said again it would undo a later login');
    const asked=seen.filter(entry=>entry.url==='/again').pop();
    assert.ok(!/(^|; )wide=/.test(asked.headers.cookie||''),'the site was not sent it either: '+asked.headers.cookie);
    const next=await door.open('/again',WIDE_ORIGIN);
    assert.ok(!mirrored(next.page.headers).includes('wide'),
      'and the removal outlives the tombstone, because it left the jar: '+JSON.stringify(next.page.headers['set-cookie']));
  });

  test('a cookie the page wrote reaches the site, and a tombstone removes one from the jar',async()=>{
    const {location}=door.opened;
    // Mirror copies exactly as `engine/client/cookie.js` writes them: the site's name, domain
    // and path URI-encoded inside the key, this session's id, the times base-36, the flags
    // JSON, and the value encoded for `%` and `;`. The door must read them back in the site's
    // own terms — and a copy whose key says it is already expired must not travel at all.
    const stamp=Date.now(),b36=n=>n.toString(36);
    const flags=encodeURIComponent(JSON.stringify({secure:false,sameSite:'',hostOnly:true}));
    const copy=(name,value,{expires=''}={})=>
      `__Host-cw|stableTestEngine|${name}|shop.example|%2F|${expires}|${b36(stamp)}||${flags}=${value}`;
    await door.get(new URL(door.scriptUrl),{referer:location,
      cookie:'realm=mine; '+copy('theme','dark')+'; '+copy('pair','a%3Bb%25c')+'; '+copy('stale','x',{expires:b36(stamp-60000)})});
    const upstream=seen.filter(entry=>entry.url==='/app.js').pop();
    assert.match(upstream.headers.cookie||'',/(?:^|; )theme=dark(?:;|$)/,
      'the page\'s copy reached the site under the site\'s own name: '+upstream.headers.cookie);
    assert.match(upstream.headers.cookie||'',/(?:^|; )pair=a;b%c(?:;|$)/,
      'the value came back decoded — `%3B` was a `;` and `%25` a `%`: '+upstream.headers.cookie);
    assert.ok(!/(^|; )stale=/.test(upstream.headers.cookie||''),
      'a copy whose key\'s expiry has passed is not sent: '+upstream.headers.cookie);
    // The shim's spelling of a delete: the key with a past `expires` and an empty value.
    await door.get(new URL(door.scriptUrl),{referer:location,
      cookie:'realm=mine; '+copy('sid','',{expires:b36(Date.now())})});
    const tombstone=seen.filter(entry=>entry.url==='/app.js').pop();
    assert.ok(!/(^|; )sid=1/.test(tombstone.headers.cookie||''),
      'the tombstone removed the jar\'s copy before the site was asked: '+tombstone.headers.cookie);
    assert.match(tombstone.headers.cookie||'',/(?:^|; )theme=dark(?:;|$)/,'and removed only that one: '+tombstone.headers.cookie);
    await door.get(new URL(door.scriptUrl),{referer:location});
    const after=seen.filter(entry=>entry.url==='/app.js').pop();
    assert.ok(!/(^|; )sid=/.test(after.headers.cookie||''),
      'the removal outlives the tombstone — it left the jar, not just that request: '+after.headers.cookie);
  });

  test('a resource-only realm gets no mirror copies: the pile-up guard, natively',async()=>{
    // A tracking-pixel realm — a second origin under the page's context, so no document on it
    // can read a sync cookie. Without `sync-cookie-policy.cjs` here, every beacon's cookies
    // would pile onto the realm host until the browser's per-site cap evicted Lite's session
    // (weather.com left ~80); remove the filter and this test fails on the first assertion.
    const pixel=registry.scope.run({authorization},()=>gateway.url('http://pixel.example/p.gif',{context:mainContext(SITE)}));
    // Asked for *by the shop page*, so the tab sends that page's address as its Referer: a
    // resource-only realm has no document of its own, and `realm-gate.cjs`'s `sourceRecord`
    // reads the referer to decide which context asked. Without it the ask is anonymous, which
    // is a real answer the door gives — just not the one that carries SameSite cookies.
    const asked={image:true,referer:door.opened.location};
    const first=await door.get(new URL(pixel),asked);
    assert.equal(first.status,200,first.text);
    assert.equal(first.headers['set-cookie'],undefined,
      'the site set `hit=1` and this realm sees no copy of it: '+JSON.stringify(first.headers['set-cookie']));
    await door.get(new URL(pixel),asked);
    const upstream=seen.filter(entry=>entry.url==='/p.gif').pop();
    assert.equal(upstream.headers.cookie,undefined,
      'and a third party may not keep a cookie that is not SameSite=None, as in any browser: '+upstream.headers.cookie);
  });

  test('a site embedded in another is sent, shown and allowed to keep only what a browser would allow a third party',()=>{
    const {mainContext,childContext,cookieContext}=require('./realm-policy.cjs');
    const parsed={destUrl:SITE+'/'};
    const ask=context=>{const vtRealm={origin:new URL(SITE).origin,context};
      return {vtRole:'auth',vtRealm,vtCookieContext:cookieContext(vtRealm),headers:{},method:'GET'};};
    const own=ask(mainContext(SITE)),framed=ask(childContext(mainContext('http://other.example/'),SITE));
    gateway.jar(own.vtRealm)._set(SITE+'/',['first=1; Path=/'],false);
    registry.scope.run({authorization},()=>{
      assert.match(gateway.nativeCookie(own,parsed)||'',/first=1/);
      assert.equal(gateway.nativeCookie(framed,parsed),null,'the user\'s own session does not travel in somebody\'s frame');
      assert.deepEqual(gateway.nativeCookies(framed,parsed).readable(SITE+'/',{}),[]);
      assert.deepEqual(gateway.nativeCookies(framed,parsed).acceptable(['a=1','b=1; Secure; SameSite=None']),['b=1; Secure; SameSite=None']);
    });
    assert.equal(gateway.nativeCookie({...own,vtRole:'relay'},parsed),null,'nor with a request that proved nothing');
  });

  test('a cross-origin ask is answered by the destination\'s realm, and the page\'s own host is not',async()=>{
    // The measured first blocker of the fixture's CORS step: a page on one origin fetching a
    // second gets `403 Browser request unavailable`, because the client built the proxy URL on
    // *its own* realm host and `registry.recover()` reads a realm host as a claim about which
    // origin's bytes these are (digest of the context key and the destination's origin —
    // `realm-policy.cjs`'s "Wrong realm host").
    //
    // The refusal is the thing being pinned, not the 403: the tempting fix for a red fixture is
    // to let the door serve a foreign destination from the page's realm, and that would undo the
    // fence — one origin, one realm host, so cookies, storage and a site's own view of `Origin`
    // all have somewhere to live. The client has to name the destination's realm (the old engine
    // does it in the page, from `resourceKey` and `realm-host.js`); this says the door will not
    // paper over it. Both halves are asserted so the pair cannot be satisfied by a destination
    // that was never reachable from here at all.
    const page=await door.open('/');
    const beacon=registry.scope.run({authorization},()=>gateway.url('http://beacon.example/p.gif',{context:mainContext(SITE)}));
    const asked={image:true,referer:page.location};
    const before=seen.filter(entry=>entry.url==='/p.gif').length;
    const served=await door.get(new URL(beacon),asked);
    assert.equal(served.status,200,'the destination\'s realm answers for it: '+served.status+' '+served.text.slice(0,80));
    assert.equal(seen.filter(entry=>entry.url==='/p.gif').length,before+1,'and the site was dialled for it');
    const misaddressed=new URL(beacon);
    misaddressed.host=page.host;
    assert.notEqual(misaddressed.host,new URL(beacon).host,'the page is on its own realm, so this really is a different host');
    const refused=await door.get(misaddressed,asked);
    assert.equal(refused.status,403,'the same destination on the wrong realm is a different claim: '+refused.status);
    assert.equal(seen.filter(entry=>entry.url==='/p.gif').length,before+1,
      'and it is refused before the dial, so a mistargeted ask costs the site nothing');
  });

  test('a cross-origin fetch is answered in the currency the tab is standing in',async()=>{
    // The fixture's CORS step, in one request. A browser sitting on a realm writes that realm in
    // `Origin`; the site is told the requester's *site* origin, because the `Host` it is handed is
    // already the site's own and a `bl-…` there reads as a stranger writing its own name into an
    // allow-list; and the permission coming back has to name the realm again, or the browser
    // refuses a fetch the site just allowed. Measured 2026-12-30 without that last step: the tab
    // fails with `Failed to fetch` over an answer that was meant to allow it.
    const page=await door.open('/');
    const realmOrigin='https://'+page.host;
    const asked=registry.scope.run({authorization},()=>gateway.url('http://beacon.example/cors-echo',
      {context:mainContext(SITE),resourceType:'a',credentials:1}));
    assert.notEqual(new URL(asked).host,page.host,'the bytes live on another realm, so this is a real cross-origin ask');
    const served=await door.get(new URL(asked),{referer:page.location,origin:realmOrigin,fetch:true});
    assert.equal(served.status,200,served.status+' '+served.text.slice(0,80));
    const atSite=seen.filter(entry=>entry.url==='/cors-echo').pop();
    assert.equal(atSite.headers.origin,SITE,
      'the site is told who asked, in its own currency, as the old engine\'s forced transform does: '+atSite.headers.origin);
    assert.equal(served.headers['access-control-allow-origin'],realmOrigin,
      'and the tab is handed a permission naming the address it is actually on: '+served.headers['access-control-allow-origin']);
  });

  test('the ad blocker fails what a page asks for itself, and gives scripts an empty answer',async()=>{
    const page=await door.open('/'),origin='https://'+page.host;
    const at=(url,resourceType)=>new URL(registry.scope.run({authorization},()=>gateway.url(url,{context:mainContext(SITE),resourceType,credentials:1})));
    gateway.applyPrefs({adblock:true});
    try {
      const refused=await door.get(at('https://dpm.demdex.net/id?d_ver=2','a'),{referer:page.location,origin,fetch:true});
      assert.equal(refused.status,403);
      assert.equal(refused.headers['access-control-allow-origin'],undefined,'so the browser calls onerror, which Adobe\'s library waits for');
      const id=await door.get(at('https://googleads.g.doubleclick.net/pagead/id','a'),{referer:page.location,origin,fetch:true});
      assert.equal(id.status,204,'YouTube asks for this every two minutes');assert.equal(id.headers['access-control-allow-origin'],origin);
      assert.equal((await door.get(at('https://dpm.demdex.net/x.js','s'),{referer:page.location,script:true})).status,204);
    } finally {gateway.applyPrefs({adblock:false});}
  });

  test('a credentialed cross-realm POST survives its credentialless preflight and the CSRF check at the site',async()=>{
    // Two independent walls stood between a realm page and a credentialed cross-origin POST,
    // and the deployed door showed both on 2026-12-30 (Google's `clients6` widgets retried
    // forever). **(1) The preflight:** the Fetch spec sends it with credentials mode
    // `same-origin`, so across realm hosts it carries no Lite identity — it can never pass the
    // identity gate, and a refused preflight kills the POST before it is sent. The door now
    // answers the shape itself (Origin + `Access-Control-Request-Headers`, a pair only the
    // browser can write) with an empty 204 granting what was asked about, in the tab's realm
    // currency — and the site never sees it. **(2) The POST itself:** the tab's browser writes
    // `Sec-Fetch-Site: cross-site` for every cross-realm call, and a strict site reads Origin +
    // that claim as a CSRF probe; the door reports the requester's real relationship instead.
    const page=await door.open('/');
    const realmOrigin='https://'+page.host;
    // Same host, explicit port 443 on an `http:` origin: cross-*origin* (so the browser really
    // does CORS and a preflight) but same-*site* (a site ignores ports) — the exact shape of
    // www.google.com → clients6.google.com. The fixture's `.example` hosts cannot express this
    // pair another way: the door's `site()` falls back to whole-hostname sites below an
    // unlisted TLD, and the egress dials only 80/443.
    const rpc=registry.scope.run({authorization},()=>gateway.url('http://shop.example:443/rpc',
      {context:mainContext(SITE),resourceType:'a',credentials:1}));
    assert.notEqual(new URL(rpc).host,page.host,'the API is on its own realm, so the browser really does CORS here');
    // The production shape of a preflight: no Lite identity, no referer, no cookies.
    const pre=await door.get(new URL(rpc),{referer:null,origin:realmOrigin,fetch:true,method:'OPTIONS',preflight:true,identity:false,cookie:''});
    assert.equal(pre.status,204,'the door answers the credentialless preflight in place of the gate it cannot pass: '+pre.status+' '+pre.text.slice(0,60));
    assert.equal(pre.headers['access-control-allow-origin'],realmOrigin,'answered in the currency the tab stands in');
    assert.equal(pre.headers['access-control-allow-credentials'],'true','a credentialed POST needs the credential grant on the preflight too');
    assert.match(String(pre.headers['access-control-allow-methods']||''),/POST/i,'the method the tab asked about, echoed');
    assert.match(String(pre.headers['access-control-allow-headers']||''),/content-type/i,'and the headers it asked about');
    assert.match(String(pre.headers.vary||''),/Origin/i,'a reply built from Origin says so');
    assert.equal(seen.filter(entry=>entry.url==='/rpc'&&entry.method==='OPTIONS').length,0,
      'the preflight never reaches the site: the door answered it, and the site sees only the request that carries identity');
    const post=await door.get(new URL(rpc),{referer:page.location,origin:realmOrigin,fetch:true,method:'POST',body:'{"r":[]}',contentType:'application/json'});
    assert.equal(post.status,200,'the POST the preflight unlocked is answered, not refused: '+post.status+' '+post.text.slice(0,60));
    assert.equal(post.headers['access-control-allow-origin'],realmOrigin);
    assert.equal(post.headers['access-control-allow-credentials'],'true');
    const atSite=seen.filter(entry=>entry.url==='/rpc').pop();
    assert.equal(atSite.method,'POST');
    assert.equal(atSite.headers.origin,SITE,'the site is told who asked, in its own currency');
    assert.equal(atSite.headers['sec-fetch-site'],'same-site',
      'page and API share a site, and the site is told what a real browser at that page would have said: '+atSite.headers['sec-fetch-site']);
    assert.deepEqual(JSON.parse(atSite.body),{r:[]},'the body arrives as the page wrote it');
    // And the path survives the round trip with its `$` and dots intact — Google's `$rpc`
    // endpoints 404 a path that arrives encoded differently from what the page wrote.
    const dollar=await door.get(new URL(registry.scope.run({authorization},()=>gateway.url(
      'http://shop.example:443/$rpc/google.internal.waa.v1.Waa/Create',{context:mainContext(SITE),resourceType:'a',credentials:1}))),
      {referer:page.location,origin:realmOrigin,fetch:true,method:'POST',body:'{"r":[1]}',contentType:'application/json'});
    assert.equal(dollar.status,200,'a $-shaped RPC path is served, not 404d: '+dollar.status+' '+dollar.text.slice(0,60));
    assert.equal(seen.filter(entry=>entry.url==='/rpc'||entry.url.includes('$rpc')).pop().url,'/$rpc/google.internal.waa.v1.Waa/Create',
      'the site sees the path exactly as the page wrote it');
    // And the rewrite is a computation, not a blanket claim: a destination truly on another
    // site is still reported as one — so the strict site's refusal, and a real site's check,
    // stay reachable.
    const far=await door.get(new URL(registry.scope.run({authorization},()=>gateway.url('http://beacon.example/rpc',
      {context:mainContext(SITE),resourceType:'a',credentials:1}))),{referer:page.location,origin:realmOrigin,fetch:true,method:'POST',body:'{}',contentType:'application/json'});
    assert.equal(seen.filter(entry=>entry.url==='/rpc').pop().headers['sec-fetch-site'],'cross-site',
      'a stranger really on another site is still reported as one');
    assert.equal(far.status,403,'and the strict site says no to it, as it would to a real cross-site caller');
  });

  test('a page the toolbar opened arrives at the site as a page, asked for by nobody',async()=>{
    // The pair a top-level navigation carries, read where the site reads it. Lite shows the site
    // in a frame of its own page, so the browser writes `Sec-Fetch-Dest: iframe` for it — and,
    // because the realm host the tab stands on shares a site with Lite's page, `Sec-Fetch-Site:
    // same-site`. Both are true of the realm and nonsense at the destination: a document claiming
    // to be an embed, asked for by a domain the destination has never heard of. That is the shape
    // a bot score reads as a proxy, and it is what every Lite navigation said while the door
    // forwarded the tab's own answers. (Measured against a header echo on the deployed door,
    // 2026-12-30: `iframe`/`same-site` through Lite, `document`/nothing from the same browser
    // going direct.)
    const opened=await door.open('/');
    assert.equal(opened.page.status,200,opened.page.text.slice(0,120));
    const atSite=seen.filter(entry=>entry.url==='/').pop();
    assert.equal(atSite.headers['sec-fetch-dest'],'document',
      'the tab\'s own page is the top-level document of its site, whatever frame Lite renders it in: '
      +atSite.headers['sec-fetch-dest']);
    assert.equal(atSite.headers['sec-fetch-site'],'none',
      'and it was asked for out of the address bar, so there is no page behind it to name: '
      +atSite.headers['sec-fetch-site']);
    // And it is asked for in the browser's own encoding list, not in the one the ingress's edge
    // rewrote it into (`gzip, br`, which is what Cloudflare sends to origins). The fixture's tab
    // writes no `Accept-Encoding` at all, which is the harder case for the rule and the same one
    // a real tab arrives in.
    assert.equal(atSite.headers['accept-encoding'],
      'gzip, deflate, br'+(require('./zstd-patch.cjs').zstdSupported()?', zstd':''),
      'a page is offered the encodings a browser would offer (less zstd on a Node that cannot undo '
      +'it), so the site answers in one the door always decodes: '+atSite.headers['accept-encoding']);
  });

  test('a synchronous XHR, which WebKit sends without Fetch Metadata, is answered for its own document',async()=>{
    const page=await door.open('/');
    const mark=page.location.indexOf('/',10),end=page.location.indexOf('/',mark+1);
    const typed=flag=>new URL(page.location.slice(0,end)+'!'+flag+page.location.slice(end));
    const ask=(url,headers)=>door.get(url,{bare:'*/*',...headers});
    assert.equal((await ask(typed('a'),{referer:page.location})).status,200,'the Referer is the browser\'s own word for who asked');
    assert.equal((await ask(typed('a'),{referer:null})).status,403,'and without it nobody is known to have');
    assert.equal((await ask(typed('a'),{referer:'https://elsewhere.example/'})).status,403);
    assert.equal((await ask(typed('a'),{referer:'https://elsewhere.example/',origin:'https://elsewhere.example'})).status,403,'an Origin that is no page of this session');
    assert.equal((await ask(typed('a'),{referer:'https://elsewhere.example/',origin:'null'})).status,403,'nor a Referer that is none, after a redirect');
    assert.equal((await ask(typed('a'),{referer:page.location,bare:'text/html,*/*'})).status,403,
      'a browser too old for the headers navigates bare as well, and a page is not data');
    assert.equal((await ask(new URL(page.location),{referer:page.location})).status,403,'nor is an address that does not say it is');
  });

  test('the lookup routes answer a cross-realm caller with the header it needs',async()=>{
    // A child frame lives on its own realm host and calls `/__vt/origin` and `/__vt/map`
    // across realms; an answer without `Access-Control-Allow-Origin` is a browser error
    // for a request that succeeded (astrumu.io, qq.com, top-500 sweep 2026-12-30).
    const page=await door.open('/');
    // The real caller is a sandboxed/opaque frame on the same realm: the gate admits it
    // on the referer (sourceRecord steps past `Origin: null`), and WebKit then requires
    // an answer header to let that frame read the 200.
    const asked=await door.get(new URL('http://'+page.host+'/__vt/origin?physical='+encodeURIComponent('http://'+page.host)),{referer:page.location,origin:'null'});
    assert.equal(asked.status,200,asked.text.slice(0,80));
    assert.equal(asked.headers['access-control-allow-origin'],'null',
      'a caller that sent Origin gets its own origin back: '+JSON.stringify(asked.headers));
    const unregistered=await door.get(new URL('http://'+page.host+'/__vt/origin?physical='+encodeURIComponent('https://nowhere.example')),{referer:page.location,origin:'null'});
    assert.equal(unregistered.status,200,'an unregistered physical answers 200, not 500: '+unregistered.status);
    assert.equal(JSON.parse(unregistered.text).origin,null);
    assert.equal(unregistered.headers['access-control-allow-origin'],'null');
    const mapped=await door.get(new URL('http://'+page.host+'/__vt/map?origin='+encodeURIComponent(SITE)),{referer:page.location,origin:'null'});
    assert.equal(mapped.status,200,mapped.text.slice(0,80));
    assert.equal(mapped.headers['access-control-allow-origin'],'null','/__vt/map answers the same caller too');
  });

  test('the door hands a page the key to name a stranger\'s realm',async()=>{
    // The other half of the assertion above. A page cannot ask the door which host a
    // third party's bytes live on — rewriting is synchronous, and a round trip per origin is
    // what used to block weather.com — so the door gives it the *digest ingredients* once, and
    // `engine/client/realm-map.js` names hosts locally from then on. What makes that safe
    // rather than hopeful is that the two compute the same thing: the config's key and affixes
    // fed to `realm-host.js` must equal what the registry registers, which is asserted here
    // rather than assumed from the bridge, where the same pair is already pinned.
    const page=await door.open('/');
    const asked=await door.get(new URL('http://'+page.host+'/__vt/engine/config.js'),{referer:page.location,script:true});
    assert.equal(asked.status,200,'a page reads its own config without document proof: '+asked.status+' '+asked.text.slice(0,80));
    assert.match(asked.text,/^self\.__vtClientConfig=\{/, 'a script the page executes: '+asked.text.slice(0,60));
    const config=JSON.parse(asked.text.slice('self.__vtClientConfig='.length).replace(/;\s*$/,''));
    assert.equal(config.realmMode,true);
    assert.equal(config.documentOrigin,SITE,'the realm the request arrived on is the document\'s origin: '+config.documentOrigin);
    assert.equal(config.self.physical,registry.realms.describe(SITE+'/',mainContext(SITE)).physical,
      'the page is told the host the door already serves it from: '+config.self.physical);
    assert.ok(config.resourceKey && config.realmHost && config.realmHost.prefix,'a document realm gets its context key');
    const cdn=realmHost(config.resourceKey,'http://cdn.example',config.realmHost);
    assert.equal(cdn,registry.realms.describe('http://cdn.example/app.js',mainContext(SITE)).physical,
      'a host the page names is a host the door reads back: '+cdn);
    // A pixel's realm has no document to be the origin *of*, so it gets no key: guessing a
    // digest from nothing would name a host the door then refuse.
    const pixel=registry.scope.run({authorization},()=>gateway.url('http://beacon2.example/p.gif',{context:mainContext(SITE)}));
    const pixelHost=new URL(pixel).host;
    const resourceConfig=await door.get(new URL('http://'+pixelHost+'/__vt/engine/config.js'),{referer:page.location,script:true,image:true});
    assert.equal(resourceConfig.status,200,resourceConfig.text.slice(0,80));
    const parsed=JSON.parse(resourceConfig.text.slice('self.__vtClientConfig='.length).replace(/;\s*$/,''));
    assert.equal(parsed.documentOrigin,undefined,'a resource-only realm has no document origin to report');
    assert.equal(parsed.resourceKey,undefined,'and no key, so the page asks rather than guesses');
    assert.equal(parsed.sessionId,gateway.session.id,'the session still travels, because it is not per-document');
    // The same bytes run in a context with no `window` at all. `nativeInject` is both the
    // document's script list and the classic worker's banner (`native-serve.cjs`), so this
    // route is a worker's first statement as much as a page's, and a `window.` there would
    // throw before the worker's own code ran. Run rather than read: the claim is that the
    // script executes there, not that it mentions `self`.
    const scope={self:{}};
    vm.runInNewContext(asked.text,scope,{filename:'config.js'});
    assert.equal(scope.self.__vtClientConfig.documentOrigin,SITE,
      'a worker with only `self` reads its own config: '+JSON.stringify(scope.self.__vtClientConfig));
  });

  test('a classic worker is bannered with its config before its runtime',async()=>{
    // The order claim, in the second runtime. A worker's bytes are prefixed with one
    // `importScripts` per injectable, so a bundle that arrived before the config would leave
    // the installer building its realm map with no key — a worker that asks its own realm for
    // every stranger, which is the answer that gets a 403.
    const page=await door.open('/');
    // Without the `!s` the rewritten `<script src>` carries: a classic worker's URL says no
    // type, which is why the door reads `Sec-Fetch-Dest` for it
    // (`native-request.cjs`'s `requestedKind`). Asking the script-typed URL as a worker would
    // prove only that the type wins, which is a different test.
    const served=await door.get(new URL(door.scriptUrl.replace('!s/','/')),{referer:page.location,worker:true});
    assert.equal(served.status,200,'a worker script is served through the door: '+served.status+' '+served.text.slice(0,80));
    assert.match(served.text,
      /^importScripts\("\/__vt\/engine\/config\.js"\);importScripts\("\/__vt\/engine\/client\.js\?v=[0-9a-f]+"\);/,
      'config first, then the content-versioned runtime, then the site\'s own code: '+served.text.slice(0,140));
  });

  test('a resource another context owns is refused, and the site is never dialled for it',async()=>{
    // The milestone's own words: a denied resource produces **zero upstream requests**. A second
    // document, on a realm of its own under a different top site, asks for the shop's script — so
    // the realm host says whose bytes are wanted, the referer says who asked, and
    // `realm-gate.cjs` compares the two by context key. This is the fence and not the fallback:
    // an *anonymous* ask is admitted (the pixel test above is what that answer looks like), so a
    // 403 here means the two contexts were read and found to differ.
    //
    // The count is the assertion, not the status. A refusal that still dialled the site would
    // leak a request — with the context's cookies on it — for bytes the tab will never see, and
    // it would look exactly like this 403 from the tab's side.
    const opened=registry.scope.run({authorization},()=>gateway.open('http://other.example/',{tabId:'tab-3',epoch:++epoch}));
    const entry=await door.get(new URL(opened.entry));
    const foreign=await door.get(new URL(entry.headers.location));
    assert.equal(foreign.status,200,'the second document is a real page on its own realm: '+foreign.status);
    const before=seen.filter(entry=>entry.url==='/app.js').length;
    assert.ok(before,'the shop script was fetched upstream once already, so the count below means something');
    const refused=await door.get(new URL(door.scriptUrl),{referer:entry.headers.location});
    assert.equal(refused.status,403,
      'a document from another context does not get to read these bytes: '+refused.status);
    assert.equal(seen.filter(entry=>entry.url==='/app.js').length,before,
      'and the refusal happened before the dial — the site saw no request for bytes it was never asked for');
  });

  test('a redirect becomes a proxy URL the tab can follow, and lands on the site',async()=>{
    const {page,host}=await door.open('/moved');
    assert.equal(page.status,302,page.text.slice(0,200));
    // The address has to be the door's own, or the browser leaves the realm and the site
    // answers a page no rewrite ever ran over.
    const location=new URL(page.headers.location);
    assert.equal(location.host,host,'a proxy URL on the same realm, not a bare site address: '+page.headers.location);
    const redirect=codec.parseProxyUrl(page.headers.location);
    assert.equal(redirect.destUrl,SITE+'/arrived','and it names the site\'s answer: '+page.headers.location);
    assert.equal(redirect.resourceType,null,'a top-level document redirect carries the type the request had, which was none');
    const arrived=await door.get(location,{referer:page.headers.location});
    assert.equal(arrived.status,200,arrived.text);
    assert.ok(arrived.text.includes('<p>here</p>'),'and the tab lands on the site, through the same door');
  });

  test('a form submit reaches the site with its bytes, and its answer is rewritten like any other page',async()=>{
    const {location}=await door.open('/submit');
    const asked=seen.filter(entry=>entry.url==='/submit').length;
    const posted=await door.get(new URL(location),{method:'POST',body:'q=search&x=1'});
    assert.equal(posted.status,200,'a POST is answered by the site, not by the door: '+posted.status+' '+posted.text);
    const upstream=seen.filter(entry=>entry.url==='/submit').pop();
    assert.equal(upstream.body,'q=search&x=1','the bytes arrived: '+JSON.stringify(upstream.body));
    assert.equal(upstream.headers['content-type'],'application/x-www-form-urlencoded',
      'and so did the type the tab announced: '+upstream.headers['content-type']);
    // Not merely delivered: a submit's reply is a document, and a document gets the same pass
    // a GET's document gets. A pipeline that special-cased a body-carrying request into a
    // pass-through would answer 200 with a site path the realm cannot serve.
    const rewritten=[...posted.text.matchAll(/<img [^>]* src="(https:\/\/[^"]+)"/g)].map(match=>match[1]);
    assert.equal(rewritten.length,1,'the submit answer is rewritten: '+posted.text);
    assert.equal(codec.parseProxyUrl(rewritten[0]).destUrl,SITE+'/sent.png','and reads back: '+rewritten[0]);
    // A POST with nothing in it is still a POST: the door must not read "no bytes" as "no
    // body" and quietly turn the request into a read the site answers with a page.
    const empty=await door.get(new URL(location),{method:'POST',body:''});
    assert.equal(empty.status,200,empty.text);
    assert.equal(seen.filter(entry=>entry.url==='/submit').pop().body,'','an empty body travels as empty, not as absent');
    assert.equal(seen.filter(entry=>entry.url==='/submit').length,asked+2,'both submits reached the site: '+asked);
  });

  test('a body the door will not carry is refused before the site is asked',async()=>{
    const {location}=await door.open('/submit');
    const asked=seen.filter(entry=>entry.url==='/submit').length;
    const limit=gateway.navigations.maxBytesPerTab;      // the door's own knob, turned for the test
    gateway.navigations.maxBytesPerTab=32;
    let oversize;
    try { oversize=await door.get(new URL(location),{method:'POST',body:'x'.repeat(64)}); }
    finally { gateway.navigations.maxBytesPerTab=limit; }
    assert.equal(oversize.status,400,'the budget names its own answer: '+oversize.status+' '+oversize.text);
    assert.equal(oversize.headers['cache-control'],'no-store','a refusal is still an answer the tab may not cache');
    // The point of reading the body *before* dialling: the alternative is a site that gets a
    // truncated request and answers it as if it were whole.
    assert.equal(seen.filter(entry=>entry.url==='/submit').length,asked,
      'the site was never asked with half a body: '
      +JSON.stringify(seen.filter(entry=>entry.url==='/submit').map(entry=>entry.body)));
  });

  test('a rewritten body the tab can decode goes back compressed, and only to a tab that asked',async()=>{
    // The door's last mile is the host's uplink to the Cloudflare edge and back, on the
    // tab's own connection: ChatGPT's ~30 plain-text bundles (~14 MB where gzip sends
    // ~4 MB) pushed its own 307-byte `conversation/init` answer 4.6 s behind them — past
    // the app's 5 s timeout — while the same POST direct is 0.4 s. So the bytes the
    // rewrite made plain go back compressed. And a client that named no encoding (this
    // harness, Node's own fetch, a tool) must keep getting plain bytes: an encoding
    // nobody asked for is a broken body to them, not a saving.
    // `door.scriptUrl` is this realm's proxied `app.js` (set by the page test); the routes
    // beside it are reached the way the cookie tests reach `/private`.
    const {gunzipSync}=require('node:zlib');
    const {location}=await door.open();
    const bigUrl=new URL(door.scriptUrl.replace(/\/app\.js$/,'/big.js'));
    const big=await door.get(bigUrl,{referer:location,acceptEncoding:'gzip, deflate, br'});
    assert.equal(big.status,200,'the route is served: '+big.status);
    assert.equal(big.headers['content-encoding'],'gzip','a tab that speaks gzip gets it: '+big.headers['content-encoding']);
    assert.equal(Number(big.headers['content-length']),big.bytes.length,'and the length says what is on the wire');
    assert.match(String(big.headers.vary || ''),/accept-encoding/i,'and the negotiation is visible to any cache on the way');
    const text=gunzipSync(big.bytes).toString('utf8');
    assert.ok(text.includes('__vt$loc(location).href'),'gzip wraps the rewritten text, not the site\'s: '+text.slice(0,60));
    assert.ok(text.length>5000,'and the body is the whole thing, not a frame of it');
    const plain=await door.get(bigUrl,{referer:location});
    assert.ok(!plain.headers['content-encoding'],'a tab that named no encoding gets plain bytes');
    assert.ok(plain.text.includes('__vt$loc(location).href'),'plain, and still rewritten');
    const small=await door.get(new URL(door.scriptUrl),{referer:location,acceptEncoding:'gzip'});
    assert.ok(!small.headers['content-encoding'],'and a body under the threshold is not worth a frame');
    assert.match(small.text,/import\("[^"]*chunk\.js"\)/,'still the rewritten import, byte for byte');
  });
});

// The milestone's central claim, made where it can be true. In the process above the old engine
// is *installed*, so "the native path never asked for it" is unfalsifiable there; here the same
// resolver guard `engine-choice.test.cjs` uses — `Module._resolveFilename` refusing `rammerhead`
// and `testcafe-hammerhead` by name, patched before anything is required — runs a whole door:
// boot, entry flow, a rewritten page, a sub-resource that arrives with the site's own cookie
// re-dialled from the door's jar, and the serialisation the cookie store would write. The
// control picks the old engine in the same guarded process and must fail on the guard, which is
// what stops "it booted" from meaning the guard missed.
const GUARD_HEAD=`
const Module=require('node:module');const resolve=Module._resolveFilename;
Module._resolveFilename=function(request,...rest){
  if(/^(rammerhead|testcafe-hammerhead)(\\/|$)/.test(request))throw new Error('vt-no-old-engine: '+request);
  return resolve.call(this,request,...rest);
};
const here=process.argv[1];
`;
const BOOT=GUARD_HEAD+`
const http=require('node:http'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {BrowserGateway}=require(here+'/gateway.cjs');
const {RealmOrigins}=require(here+'/realm-origins.cjs');
const {EgressProxy}=require(here+'/egress.cjs');
const out=[];
const source=http.createServer((req,res)=>{
  if(req.url==='/'){res.writeHead(200,{'content-type':'text/html; charset=utf-8','set-cookie':'sid=1; Path=/'});
    res.end('<!doctype html><title>NoEngine</title><script src="/app.js"></script>');return;}
  if(req.url==='/app.js'){res.writeHead(200,{'content-type':'application/javascript'});
    res.end('globalThis.upstreamCookie='+JSON.stringify(req.headers.cookie||''));return;}
  res.writeHead(404,{'content-type':'text/plain'});res.end('no route '+req.url);});
source.listen(0,'127.0.0.1',async()=>{
 try {
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],
    connect:()=>net.createConnection({host:'127.0.0.1',port:source.address().port})});
  const registry=new RealmOrigins({uid:1000,profile:'a'.repeat(32),secret:'test',domain:'realms.proxy.example.com'});
  const identity={uid:1000,profile:'a'.repeat(32),epoch:1};
  const authorization={...identity,lease:'b'.repeat(32),relay:'test.relay',expires:Math.floor(Date.now()/1000)+120};
  const gateway=new BrowserGateway({registry,ingressIdentity:identity,engineSessionId:'stableBootTest',
    externalProxy:await egress.listen(),parentOrigin:'https://ui.proxy.example.com',
    cookieFile:path.join(fs.mkdtempSync(path.join(os.tmpdir(),'vt-native-boot-')),'cookies.json')});
  const port=(await gateway.listen(0)).port;
  const get=(url,{referer='https://ui.proxy.example.com/'}={})=>new Promise((resolve,reject)=>{
    const target=new URL(url);
    const request=http.request({host:'127.0.0.1',port,path:target.pathname+target.search,headers:{
      Host:target.host,'X-VT-Browser-Role':'auth',
      ...Object.fromEntries(Object.entries(authorization).map(([key,value])=>['X-VT-Browser-'+key,String(value)])),
      'Sec-Fetch-Dest':'iframe','Sec-Fetch-Mode':'navigate','Sec-Fetch-Site':'same-site',
      Referer:referer,Cookie:'realm=mine',Accept:'text/html,application/xhtml+xml','User-Agent':'Mozilla/5.0 (boot)'}},
      res=>{const chunks=[];res.on('data',chunk=>chunks.push(chunk));
        res.on('end',()=>{const bytes=Buffer.concat(chunks);
        resolve({status:res.statusCode,headers:res.headers,bytes,text:bytes.toString('utf8')});});});
    request.on('error',reject);request.end();});
  const opened=registry.scope.run({authorization},()=>gateway.open('http://shop.example/',{tabId:'tab-1',epoch:1}));
  const entry=await get(opened.entry);
  const page=await get(entry.headers.location);
  out.push('boot '+gateway.session.constructor.name+' '+gateway.proxy.constructor.name);
  out.push('entry '+entry.status);
  out.push('page '+page.status+' '+page.text.includes('<title>NoEngine</title>'));
  out.push('mirror '+String((page.headers['set-cookie']||[]).join(',')));
  const script=/(?:src|href)="(https:\\/\\/[^"]+)"/.exec(page.text);
  const asset=await get(script[1],{referer:entry.headers.location});
  out.push('asset '+asset.status+' '+/globalThis\\.upstreamCookie="sid=1"/.test(asset.text)+' '+JSON.stringify(asset.text));
  const bundle=await get(new URL('/__vt/engine/client.js',entry.headers.location).href);
  out.push('client '+bundle.status+' '+bundle.text.includes('vibetopRealm'));
  out.push('jar '+gateway.session.cookies.serializeJar().slice(0,42));
  // The one jar the store is never handed: a partition jar, for a context it has just met. This
  // is where a native door used to reach back for rammerhead after booting without it.
  const partition=gateway.cookieStore.get('partition:http://shop.example');
  partition._set('http://shop.example/',['probe=1; Path=/']);
  out.push('partition '+partition.constructor.name+' '+JSON.stringify(partition.getHeader({url:'http://shop.example/',hostname:'shop.example'})));
  await gateway.close();await egress.close();source.close();
  fs.writeSync(1,out.join('\\n')+'\\n');
  process.exit(0);
 } catch (error) {
  fs.writeSync(2,String((error&&error.stack)||error)+'\\n');
  process.exit(1);
 }});
`;
function bootWithoutTheOldEngine(engine){
  return cp.execFileSync(process.execPath,['-e',BOOT,__dirname],
    {env:{...process.env,VT_BROWSER_ENGINE:engine},encoding:'utf8',timeout:25000,stdio:['ignore','pipe','pipe']});
}

test('a native door boots, serves a page and keeps its cookies where the old engine cannot be resolved',()=>{
  const out=bootWithoutTheOldEngine('native');
  assert.match(out,/^boot NativeSession NativeProxy/m,
    'the door built Lite\'s own session and proxy, not hammerhead\'s: '+out.split('\n')[0]);
  assert.match(out,/entry 303/,'the entry flow ran with no old engine in the process: '+out.split('\n')[1]);
  assert.match(out,/page 200 true/,'and a page arrived, rewritten, through the real egress: '+out.split('\n')[2]);
  assert.match(out,/mirror __Host-s\|stableBootTest\|sid\|shop\.example/,'the site\'s cookie reached the tab as the mirror the shim reads: '+out.split('\n')[3]);
  assert.match(out,/asset 200 true/,'and reached the site again under its own name on the next request: '+out.split('\n')[4]);
  assert.match(out,/client 200 true/,'and Lite\'s own client bundle is readable, which is the request the gate answers without ever naming the engine\'s worker runtime: '+out.split('\n')[5]);
  assert.match(out,/jar \{"version":"tough-cookie@/,'the jar the store saves is tough-cookie JSON — the bytes already on disk: '+out.split('\n')[6]);
  assert.match(out,/partition NativeCookieJar "probe=1"/,
    'and so is a partition jar, which is the one jar the store is never handed — the branch that '+
    'used to reach back for rammerhead after the door had booted without it: '+out.split('\n')[7]);
});

test('and the same boot with the hammerhead door still fails on the guard, which is what makes the claim above mean anything',()=>{
  let failed=false,why='';
  try { bootWithoutTheOldEngine('hammerhead'); }
  catch (error) { failed=true; why=String(error.stderr||'')+String(error.message||''); }
  assert.ok(failed,'a hammerhead door booted in a process that cannot resolve rammerhead — the guard missed it');
  assert.match(why,/vt-no-old-engine/,'it failed for the engine, not something else: '+why.slice(0,200));
});
