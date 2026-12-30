'use strict';
const {describe,before,after,test}=require('node:test');
const assert=require('node:assert/strict');
// Said before `gateway.cjs` is required, because the door's URL vocabulary is a process-wide
// choice (`codec()` is memoised per engine): this file is what proves a native-mode door
// writes and reads its proxy URLs with `engine/url-codec.cjs` rather than with the parser it
// is replacing, which is a different claim from "the body was rewritten natively".
process.env.VT_BROWSER_ENGINE='native';
const http=require('node:http'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {BrowserGateway}=require('./gateway.cjs');
const {RealmOrigins}=require('./realm-origins.cjs');
const {EgressProxy}=require('./egress.cjs');
const codec=require('./engine/url-codec.cjs');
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
    body:'<!doctype html><title>Shop</title><script src="/app.js"></script><img src="/i.png"><a href="/next">next</a>'},
  '/app.js':{status:200,headers:{'content-type':'application/javascript','cache-control':'public, max-age=600'},body:'import("/chunk.js")'},
  '/moved':{status:302,headers:{'content-type':'text/html','location':'/arrived','cache-control':'no-cache'},body:'<p>gone</p>'},
  // Not text, and not the whole file: what a media request must come back as.
  '/clip.mp4':{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 0-3/8','content-encoding':'gzip','cache-control':'public, max-age=86400'},body:'abcd'},
  '/arrived':{status:200,headers:{'content-type':'text/html'},body:'<p>here</p>'},
  // A cookie scoped to a path no other request is on, so that "the jar was fed" cannot be
  // proved by a cookie that would have travelled anyway.
  '/private':{status:200,headers:{'content-type':'text/html','set-cookie':'priv=1; Path=/private'},body:'<p>private</p>'},
};

describe('a request the native engine answers',{timeout:25000},()=>{
  let source,egress,registry,gateway,door,seen,epoch=0;
  before(async()=>{
    door={};seen=[];
    source=http.createServer((req,res)=>{
      const route=UPSTREAM[req.url];
      if(!route){res.writeHead(404,{'content-type':'text/plain'});res.end('no route '+req.url);return;}
      seen.push({url:req.url,headers:req.headers});
      res.writeHead(route.status,{...route.headers,'content-length':Buffer.byteLength(route.body)});
      res.end(route.body);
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
    const authorization={...identity,lease:'b'.repeat(32),relay:'test.relay',expires:Math.floor(Date.now()/1000)+120};
    const identityHeaders=Object.fromEntries(Object.entries(authorization).map(([k,v])=>['X-VT-Browser-'+k,String(v)]));
    door.get=(url,{referer=parentOrigin+'/',method='GET',range=null}={})=>new Promise((resolve,reject)=>{
      const request=http.request({socketPath,method,path:url.pathname+url.search,
        headers:{...identityHeaders,Host:url.host,'X-VT-Browser-Role':'auth',Accept:'text/html,application/xhtml+xml',
          'User-Agent':'Mozilla/5.0 (test)','Sec-Fetch-Dest':'iframe','Sec-Fetch-Mode':'navigate','Sec-Fetch-Site':'same-site',
          Referer:referer,Cookie:'realm=mine',...(range?{Range:range}:{})}},res=>{
            const chunks=[];res.on('data',chunk=>chunks.push(chunk));
            res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString('utf8')}));});
      request.on('error',reject);request.end();});
    // One tab, navigating: the door refuses a stale epoch, so each open is a newer one. The
    // scope is the ingress's own — `open()` records the lease the entry request must carry.
    door.open=async(sitePath='/')=>{
      const opened=registry.scope.run({authorization},()=>gateway.open(SITE+sitePath,{tabId:'tab-1',epoch:++epoch}));
      const entry=await door.get(new URL(opened.entry));
      const page=await door.get(new URL(entry.headers.location));
      return {entry,page,host:new URL(entry.headers.location).host,location:entry.headers.location};
    };
  });
  after(async()=>{await gateway.close();await egress.close();source.close();});

  test('the door knows which engine it chose, and wires only that one',()=>{
    assert.equal(gateway.engine,'native');
    assert.equal(gateway.native,true);
    assert.ok(gateway.nativeUpstream,'the native path has its own way out through the egress');
    assert.deepEqual(gateway.nativeInject,['/__vt/engine/client.js?v='+gateway.routes.etagFor('/__vt/engine/client.js')],
      'one script, addressed by the hash of its own bytes');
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

  test('the header policy is the door\'s, whichever engine answered',()=>{
    const headers=door.opened.page.headers;
    assert.equal(headers['x-frame-options'],undefined,'a realm tab is framed by Lite, not by the site');
    assert.equal(headers['set-cookie'],undefined,'the jar is not fed from this path yet — a named gap');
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
    // `/` set `sid=1; Path=/` on the way in and the tab never saw it (the realm's cookie space
    // is not the site's), so the only way it can reach the site again is through the door's jar.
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
    assert.equal(tab.headers['set-cookie'],undefined,'the tab still sees no cookie of the site\'s: '+JSON.stringify(tab.headers['set-cookie']));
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

  test('a method the pipeline cannot carry yet is refused by name, not answered wrongly',async()=>{
    const {location}=await door.open();
    const posted=await door.get(new URL(location),{method:'POST'});
    assert.equal(posted.status,501,'a form POST says what is missing: '+posted.status+' '+posted.text);
    assert.equal(posted.headers['cache-control'],'no-store');
  });
});
