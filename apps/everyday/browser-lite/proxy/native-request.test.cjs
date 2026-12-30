'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {upstreamHeaders,responseHeaders,requestedKind,redirectContext,requestDescriptor,SANDBOX}=require('./native-request.cjs');

// The door's half of a native request, measured against what the old engine does. Each
// case quotes the rule it is matching, because the point of this module is that a tab
// behaves the same whichever engine served it — so a test that only checked "a header came
// back" would pass on a policy that had quietly drifted.

const REALM={isRealm:true,protocol:'https:',domain:'realms.proxy.example.com',port:443,realms:{records:new Map()}};
const SHARED={isRealm:false,protocol:'https:',domain:'proxy.example.com',port:443,byOrigin:new Map(),
  register:origin=>'https://'+new URL(origin).hostname+'.proxy.example.com'};
const SITE='https://shop.example/a';
const answer=(headers={},over={})=>({statusCode:200,headers,destination:SITE,...over});
const AT={registry:REALM,parentOrigin:'https://ui.example.com',realmOrigin:'https://bl-shop.example'};

test('what travels upstream: the browser said it, so the site gets it',()=>{
  const sent=upstreamHeaders({headers:{
    'User-Agent':'Mozilla/5.0','accept-encoding':'gzip, deflate',accept:'text/html',
    connection:'keep-alive','proxy-authorization':'Basic zzz','transfer-encoding':'chunked',
    cookie:'realm=mine; other=theirs',host:'bl-shop.example',
    origin:'https://bl-shop.example',referer:'https://bl-shop.example/S/https://shop.example/',
  },destination:SITE});
  assert.equal(sent['user-agent'],'Mozilla/5.0','names arrive lower-cased, once');
  assert.equal(sent['user-agent']!==undefined && !('User-Agent' in sent),true,'and not both ways');
  assert.equal(sent.accept,'text/html');
  assert.deepEqual(['connection','proxy-authorization','transfer-encoding'].filter(name => sent[name]!==undefined),[],
    'hop-by-hop headers are this socket\'s business, not the site\'s (RFC 9110 §7.6.1)');
  assert.equal(sent.cookie,undefined,'a tab\'s Cookie names the realm path space, and no jar feeds this path yet');
  assert.equal(sent.host,undefined,'the upstream sets Host from the destination');
  assert.equal(sent.origin,'https://bl-shop.example','the realm IS the origin the site should see');
  assert.equal(sent.referer,'https://bl-shop.example/S/https://shop.example/','and so is the referer');
});

test('the jar\'s cookie is the only one the site sees, when there is one',()=>{
  assert.equal(upstreamHeaders({headers:{cookie:'realm=mine'},destination:SITE}).cookie,undefined);
  assert.equal(upstreamHeaders({headers:{cookie:'realm=mine'},cookie:'session=abc',destination:SITE}).cookie,'session=abc');
  assert.equal(upstreamHeaders({headers:{},cookie:'session=abc',destination:SITE}).cookie,'session=abc','a jar cookie needs no header from the tab');
});

test('a playlist is fetched whole, because the rewrite changed its length',()=>{
  // hls-patch.cjs's own rule, which the old engine applies as a request transform.
  const headers={'range':'bytes=0-1023'};
  assert.equal(upstreamHeaders({headers,destination:'https://cdn.example/v/master.m3u8'}).range,undefined);
  assert.equal(upstreamHeaders({headers,destination:'https://cdn.example/v/seg-1.ts'}).range,'bytes=0-1023');
  assert.equal(upstreamHeaders({headers:{},destination:'https://cdn.example/v/seg-1.ts'}).range,undefined,
    'and a request with no range does not acquire one');
});

test('what the page asked for, read off the URL and one header',()=>{
  assert.deepEqual(
    Object.fromEntries([['',{}],['s',{}],['sa',{}],['sm',{}],['m',{}],['i',{}],['e',{}],['s',{'dest':'worker'}],['',{'dest':'worker'}]]
      .map(([type,options])=>[type+'/'+(options.dest||'-'),requestedKind(type,options)])),
    {'/-':null,'s/-':'script','sa/-':'script','sm/-':'worker-module','m/-':'worker-module','i/-':null,'e/-':null,
      // A classic worker is the one kind the URL does not mark: the browser says it.
      's/worker':'script','/worker':'worker'});
});

test('what a redirect inherits from the request that produced it',()=>{
  assert.deepEqual(redirectContext({}),{},'a plain document redirect carries what its own URL said, which is nothing');
  assert.deepEqual(redirectContext({resourceType:'i'}),{resourceType:'i'},
    'an iframe redirect is still an iframe, or it lands in another context\'s cookies');
  assert.deepEqual(redirectContext({resourceType:'sm'}),{resourceType:'sm',charset:'utf-8'},
    'a module worker\'s source is UTF-8 whatever the site\'s header says');
  assert.deepEqual(redirectContext({resourceType:'a',credentials:1,reqOrigin:'https://bl-shop.example'}),
    {resourceType:'a',credentials:1,reqOrigin:'https://bl-shop.example'},
    'an ajax redirect keeps the credential mode the door has to honour');
  assert.deepEqual(redirectContext({resourceType:'s',credentials:1,reqOrigin:'https://bl-shop.example'}),{resourceType:'s'},
    'and a script\'s does not, because the old engine only carries them for ajax');
});

test('the descriptor is one read of the URL, not four',()=>{
  const descriptor=requestDescriptor({resourceType:'ia',credentials:0,reqOrigin:'https://bl-shop.example'},{dest:'document'});
  assert.equal(descriptor.type,'ia');
  assert.equal(descriptor.ajax,true);
  assert.equal(descriptor.iframe,true);
  assert.equal(descriptor.eventSource,false);
  assert.equal(descriptor.requested,null);
  assert.deepEqual(descriptor.redirectContext,{resourceType:'ia',credentials:0,reqOrigin:'https://bl-shop.example'});
});

test('the two headers the door decides for itself are gone, whatever the site sent',()=>{
  const out=responseHeaders(answer({'x-frame-options':'DENY','set-cookie':'a=1; Path=/','content-type':'text/html; charset=utf-8',
    'content-encoding':'gzip','content-length':'2048'}),{...AT,document:true});
  assert.equal(out['x-frame-options'],undefined,'a realm tab is framed by Lite, not by the site');
  assert.equal(out['set-cookie'],undefined,'the realm\'s jar is not yet fed from this path — a named gap, not a wrong cookie');
  assert.equal(out['content-type'],'text/html; charset=utf-8');
  assert.equal(out['content-encoding'],'gzip','bytes this path did not read keep the encoding they arrived with');
  assert.equal(out['content-length'],'2048');
});

test('the embed sandbox is enforced whether or not the site has a policy',()=>{
  const none=responseHeaders(answer({'content-security-policy':'default-src \'none\''}),{...AT,document:true});
  assert.ok(none['content-security-policy'].includes('frame-ancestors'),none['content-security-policy']);
  assert.ok(none['content-security-policy'].includes('https://ui.example.com'),'Lite is an allowed ancestor');
  assert.ok(none['content-security-policy'].endsWith('; '+SANDBOX),'and the sandbox rides on every policy');
  assert.ok(!none['content-security-policy'].includes('default-src'),'the door\'s policy replaces the site\'s, as a forced transform does');
  const absent=responseHeaders(answer({}),{...AT,document:true});
  assert.ok(absent['content-security-policy'],
    'forced means set even when the site sent no such header — the old engine\'s transformHeaders proves it');
  assert.equal(responseHeaders(answer({'content-security-policy':'default-src \'none\''}),
    {...AT,workerCsp:"default-src 'self'"})['content-security-policy'],"default-src 'self'",
    'a worker\'s own policy is the whole answer, sandbox included or not (gateway.cjs: `ctx.req.vtWorkerCsp || …`)');
});

test('a CORS answer is only kept if it answers the request the door actually made',()=>{
  const kept=value=>responseHeaders(answer({'access-control-allow-origin':value}),{...AT})['access-control-allow-origin'];
  assert.equal(kept('*'),'*');
  assert.equal(kept('https://bl-shop.example'),'https://bl-shop.example','the realm is what the site was told');
  assert.equal(kept('https://shop.example'),undefined,
    'the site answering for itself is a coincidence, and dropping it fails the fetch closed');
  assert.equal(responseHeaders(answer({}),{...AT})['access-control-allow-origin'],undefined,'no header, no permission');
});

test('freshness is the door\'s, by role and by realm',()=>{
  const cache=(over={})=>responseHeaders(answer({'cache-control':'public, max-age=60'}),{...AT,...over})['cache-control'];
  assert.equal(cache({document:true}),'no-store','a realm document is never stale: it is a rewritten body');
  assert.equal(cache({}),'private, max-age=60','an asset keeps the site\'s freshness, with `public` dropped: this cache is one user\'s');
  assert.equal(cache({role:'relay'}),'no-store','a relay request is a one-off');
  assert.equal(cache({anonymous:true}),'no-store','and so is one with no identity to cache under');
  assert.equal(responseHeaders(answer({'cache-control':'public, max-age=60'}),
    {...AT,registry:SHARED})['cache-control'],'private, no-cache','a shared origin cannot key a cache by realm');
  assert.equal(responseHeaders(answer({}),{...AT})['cache-control'],'private','a site that said nothing still gets the door\'s answer');
});

test('a site\'s own no-store survives as no-store, not as a freshened private',()=>{
  assert.equal(responseHeaders(answer({'cache-control':'no-store, max-age=0'}),{...AT})['cache-control'],'no-store');
});

test('the hop-by-hop pair that must not be relayed is gone in both directions',()=>{
  const out=responseHeaders(answer({connection:'keep-alive','keep-alive':'timeout=5','proxy-authenticate':'Basic realm="egress"',
    'transfer-encoding':'chunked','content-type':'text/plain'}),{...AT});
  assert.deepEqual(Object.keys(out).filter(name => !['content-type','content-security-policy','cache-control'].includes(name)),[],
    'what is left is what the tab needs: '+JSON.stringify(out));
});
