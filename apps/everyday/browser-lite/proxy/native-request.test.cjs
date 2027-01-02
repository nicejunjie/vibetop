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
// The two names one tab has: the site origin the door put in the `Origin` the site was given,
// and the realm origin the tab actually wrote. `access-control-allow-origin` arrives in the
// first and is checked by the browser against the second, so a fixture with only one of them
// cannot tell a conversion from a coincidence.
const AT={registry:REALM,parentOrigin:'https://ui.example.com',
  reqOrigin:'https://shop.example',reqRealmOrigin:'https://bl-shop.example'};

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
  assert.equal(sent.origin,undefined,
    'the tab wrote a realm origin, and a realm is Lite\'s own address space: the site is told the requester in its own currency, or nothing at all');
  assert.equal(sent.referer,undefined,
    'the tab wrote a realm address, and a site matches referers by host: Lite\'s own name is no page of theirs, so the door converts it or says nothing');
});

test('the site is told which page asked, in the addresses it is written in',()=>{
  // The conversion itself is `origin-policy.cjs`'s `refererSite` (and `origin-policy.test.cjs`
  // measures it against the old engine's rule); what this module owns is that the answer *replaces*
  // the tab's header rather than joining it, and that no answer means no header.
  const wrote={referer:'https://bl-shop.example/S/https://shop.example/cart'};
  const asked=(over={})=>upstreamHeaders({headers:{...wrote,...over.headers},destination:SITE,...over});
  assert.equal(asked({referer:'https://shop.example/cart'}).referer,'https://shop.example/cart',
    'the page address, for a request that stays on the site that owns the referring page');
  assert.equal(asked({referer:'https://shop.example/'}).referer,'https://shop.example/',
    'only the origin across sites, which is what `strict-origin-when-cross-origin` sends');
  assert.equal(asked().referer,undefined,
    'a referer Lite cannot place names no page the site has seen, so it gets nothing rather than a realm address');
  const again=revisit=>asked({referer:'https://shop.example/cart',navigation:{sourceOrigin:null,revisit},headers:{'sec-fetch-site':'same-site'}});
  assert.equal(again(true)['sec-fetch-site'],'same-origin','Back repeats what the first visit said');
  assert.equal(again(false)['sec-fetch-site'],'none');
});

test('the site is told who is asking, in the currency it wrote its allow-list in',()=>{
  const wrote={origin:'https://bl-shop.example',referer:'https://bl-shop.example/S/https://shop.example/'};
  const asked=(over={})=>upstreamHeaders({headers:{...wrote,...over.headers},destination:SITE,...over});
  assert.equal(asked({reqOrigin:'https://shop.example'}).origin,'https://shop.example',
    'the requester\'s site origin, which is what the old engine\'s forced `origin` transform sends');
  assert.equal(asked({reqOrigin:'https://shop.example',navigation:{originTaint:'same-origin'}}).origin,'https://shop.example',
    'a navigation that stayed on the site keeps its origin');
  assert.equal(asked({reqOrigin:'https://shop.example',navigation:{originTaint:'cross-site'}}).origin,'null',
    'one that crossed a site on the way here really has stopped being that origin (gateway.cjs: the same `null`)');
  assert.equal(asked({reqOrigin:'https://other.example'}).origin,'https://other.example',
    'and it is the *requester*, not the destination: a cross-origin fetch says who asked');
  assert.equal(asked({reqOrigin:'null'}).origin,'null','a request the door cannot place is `null`, not a guess');
  assert.equal(asked({reqOrigin:'https://shop.example',headers:{origin:undefined}}).origin,undefined,
    'a same-origin GET wrote no Origin and the site is not told about one it never saw');
  assert.equal(upstreamHeaders({headers:{},method:'POST',navigation:{},reqOrigin:'https://shop.example'}).origin,
    'https://shop.example','a form submit gets one even though XHR-style callers write none');
});

test('the site is told how the requester relates to it, as a browser would tell it',()=>{
  // The tab stands on a realm host, so it writes `cross-site` for every cross-realm call —
  // including a page's fetch of its own site's API, a pair no real browser can produce and
  // one Google's `clients6` RPC endpoints refuse as a CSRF probe (measured on the deployed
  // door 2026-12-30; the launcher's widgets retried a refused `$rpc` forever). The door
  // computes what a browser at the requester's real origin would have written.
  const wrote={'sec-fetch-site':'cross-site','sec-fetch-mode':'cors','sec-fetch-dest':'empty'};
  const asked=(over={})=>upstreamHeaders({headers:{...wrote,...over.headers},destination:over.destination||SITE,...over});
  assert.equal(asked({reqOrigin:'https://www.google.com',destination:'https://clients6.google.com/$rpc'})['sec-fetch-site'],'same-site',
    'a page of www.google.com fetching a google.com API is same-site, and that is what the API is told');
  assert.equal(asked({reqOrigin:'https://shop.example',destination:'https://shop.example/api'})['sec-fetch-site'],'same-origin',
    'the same origin is same-origin even when the realm said otherwise');
  assert.equal(asked({reqOrigin:'http://shop.example',destination:'http://shop.example:8080/api'})['sec-fetch-site'],'same-site',
    'a port-only difference is same-site — a site ignores ports, which is what the fixture\'s integration test leans on');
  assert.equal(asked({reqOrigin:'https://shop.example',destination:'https://other.example/x'})['sec-fetch-site'],'cross-site',
    'a real stranger is still reported as one — the rewrite is a computation, not a blanket claim');
  assert.equal(asked({reqOrigin:'null'})['sec-fetch-site'],'cross-site',
    'a requester the door cannot place supports no claim, so the tab\'s own header stands');
  assert.equal(asked({reqOrigin:'https://shop.example',headers:{'sec-fetch-site':undefined}})['sec-fetch-site'],undefined,
    'and a request that wrote no Fetch Metadata does not acquire one');
  // The other requester a tab can be: one the door holds nothing for, because the toolbar opened
  // it. The tab's own answer is then `same-site` — true of the realm host it stands on, which is
  // same-site with Lite's page, and a relation to a domain the site has never seen.
  const at=(headers={},over={})=>upstreamHeaders({destination:SITE,headers:{'sec-fetch-site':'same-site',...headers},...over});
  assert.equal(at({'sec-fetch-mode':'navigate'})['sec-fetch-site'],'none',
    'a page the toolbar opened has no source page to be related to, which is what `none` says');
  assert.equal(at({'sec-fetch-mode':'navigate'},{navigation:{sourceOrigin:null}})['sec-fetch-site'],'none',
    'a navigation the door recorded as sourceless needs no requester to compute it');
  assert.equal(at({'sec-fetch-mode':'navigate'},{iframe:true})['sec-fetch-site'],'same-site',
    'only the tab\'s own page is sourceless: a frame the page embedded with no placeable source keeps the tab\'s claim');
  assert.equal(at({'sec-fetch-mode':'cors'})['sec-fetch-site'],'same-site',
    'and a subresource the door cannot place is not a navigation, so nothing is claimed for it');
});

test('the site is told what kind of thing it is being asked for',()=>{
  // The tab really does live in a frame of Lite's own page, so the browser writes `iframe` for
  // every document of the site's, and the gate on the tab's side reads that value to admit the
  // request. What the SITE is told is what a browser at the address would have written: the
  // tab's own page is a top-level `document`, and only a frame the page embedded stays an
  // `iframe`. Measured against a header echo on the deployed door 2026-12-30: `iframe` through
  // Lite where the same browser, going direct, answers `document`.
  const at=(headers={},over={})=>upstreamHeaders({destination:SITE,
    headers:{'sec-fetch-dest':'iframe','sec-fetch-mode':'navigate','sec-fetch-site':'same-site',...headers},...over});
  assert.equal(at()['sec-fetch-dest'],'document','the tab\'s own page is the page, not an embed');
  assert.equal(at({},{iframe:true})['sec-fetch-dest'],'iframe',
    'a frame the page embedded is still one — decided by the URL\'s own type token, never by this header');
  assert.equal(at({'sec-fetch-dest':'empty','sec-fetch-mode':'cors'})['sec-fetch-dest'],'empty',
    'a fetch is not a document and is not rewritten into one');
  assert.equal(at({'sec-fetch-dest':'script','sec-fetch-mode':'no-cors'})['sec-fetch-dest'],'script');
  assert.equal(at({'sec-fetch-dest':'image','sec-fetch-mode':'no-cors'})['sec-fetch-dest'],'image',
    'only the navigate-to-an-iframe shape is a page in the making');
  assert.equal(at({'sec-fetch-mode':'navigate','sec-fetch-dest':undefined})['sec-fetch-dest'],undefined,
    'and a request that wrote no Fetch Metadata does not acquire one');
});

test('a page is asked for in the encodings a browser would offer',()=>{
  // The tab reaches its own door through Cloudflare's edge, and the edge rewrites
  // `Accept-Encoding` into the list *it* sends to origins (`gzip, br` with Brotli on). So what
  // arrives here is not what the browser offered, and the site is addressed in an encoding list
  // no browser uses — measured against a header echo 2026-12-30: all four direct, `gzip, br`
  // through Lite, same browser, same tab.
  const page=(headers={},over={})=>upstreamHeaders({destination:SITE,headers:{
    'sec-fetch-dest':'iframe','sec-fetch-mode':'navigate',
    accept:'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-encoding':'gzip, br',...headers},...over});
  assert.equal(page()['accept-encoding'],'gzip, deflate, br, zstd',
    'a document is asked for the way Chrome asks for it');
  assert.equal(page({},{iframe:true})['accept-encoding'],'gzip, br',
    'a frame inside the page keeps the tab\'s list — a body streamed through is not decoded here');
  assert.equal(page({'sec-fetch-mode':'cors','sec-fetch-dest':'empty'})['accept-encoding'],'gzip, br',
    'and so does a fetch, whatever it fetches');
  assert.equal(page({accept:'*/*'})['accept-encoding'],'gzip, br',
    'a navigation that names no html may answer with bytes the door will not read');
  assert.equal(page({'user-agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1'})['accept-encoding'],'gzip, deflate, br','Safari has no zstd');
  assert.equal(page({'accept-encoding':undefined})['accept-encoding'],'gzip, deflate, br, zstd',
    'and a client that named no encoding is still asked in the browser\'s list');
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

test('`Sec-Fetch-Dest: iframe` is not the door\'s answer to "is this document nested?"',()=>{
  // The trap this pins: Lite runs the whole site inside its own iframe, so the tab's *own*
  // document arrives with `sec-fetch-dest: iframe` too. Reading that as nesting silences the
  // stage frame — measured on GitHub 2026-12-30, a README click navigated the frame and the
  // toolbar's address sat where it was, because the new document never told the app about
  // itself. Nesting is decided from the request's parent instead (`nativeDocumentInject`).
  const stage=requestDescriptor({},{dest:'iframe'});
  assert.equal(stage.type,'','a frame the page created itself carries no type segment at all');
  assert.equal(stage.iframe,false,'and the header alone does not make it nested');
  assert.equal(stage.requested,null,'nor does it make it a script or a worker');
  assert.equal(requestDescriptor({resourceType:'i'},{dest:'document'}).iframe,true,
    'the URL saying iframe — an iframe the page\'s own rewriting mapped — still does');
});

test('the headers the door decides for itself are gone, whatever the site sent',()=>{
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

test('the site\'s report-only policy does not travel, because its reports would', () => {
  // Measured on YouTube: the enforcing header is replaced by the door's own, but the site's
  // *report-only* policy survived — and with it its `report-uri`, a site URL the browser POSTs
  // to directly. Three such reports per load left the door on the native engine where the engine
  // being replaced sends none. A report-only policy blocks nothing, so dropping it costs the page
  // no behaviour — only telemetry about Lite, sent to the site's analytics.
  const out = responseHeaders(answer({
    'content-security-policy': "script-src 'nonce-abc'; report-uri https://csp.example/report",
    'content-security-policy-report-only': "img-src https://img.example; report-uri https://csp.example/report",
  }), {...AT, document: true});
  assert.equal(out['content-security-policy-report-only'], undefined, 'dropped with the rest the door decides');
  assert.ok(out['content-security-policy'].includes('frame-ancestors'), 'and the realm\'s policy still answers');
});

test('a CORS answer is converted into the currency the browser checks it in',()=>{
  // The fixture's `/cors-allow` and every hand-written allow-list: the site answers with the
  // origin it was told, `https://shop.example`, and the tab — standing on
  // `https://bl-shop.example` — would refuse that as an answer about somebody else. This is
  // the old engine's transform (`gateway.cjs`: `value === ctx.dest.reqOrigin ?
  // ctx.getProxyOrigin() : undefined`), stated with the two names spelled out.
  const kept=(value,over={})=>responseHeaders(answer({'access-control-allow-origin':value}),{...AT,...over})['access-control-allow-origin'];
  assert.equal(kept('*'),'*','`*` means anybody, in either currency');
  assert.equal(kept('https://shop.example'),'https://bl-shop.example',
    'a permission naming the requester in site currency becomes the realm the tab is on');
  assert.equal(kept('https://bl-shop.example'),'https://bl-shop.example',
    'and one that already names the tab is right the first time');
  assert.equal(kept('https://elsewhere.example'),undefined,
    'a permission for a third site is dropped: the browser then refuses a fetch the other engine refused too');
  assert.equal(kept('https://shop.example',{reqRealmOrigin:null}),'https://shop.example',
    'a tab that wrote no Origin is not doing a CORS check, so its header is left as the site said it');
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

test('a module worker\'s import is a script, though the browser calls it a worker',()=>{
  assert.equal(requestedKind('',{dest:'worker',mode:'same-origin'}),'worker');
  assert.equal(requestedKind('',{dest:'worker',mode:'cors'}),'script');
});

test('a site is told which element asked for the page it is framed in',()=>{
  const told=(dest,mode,element)=>upstreamHeaders({headers:{'sec-fetch-dest':dest,'sec-fetch-mode':mode},destination:'https://a.example/',iframe:true,element})['sec-fetch-dest'];
  assert.equal(told('iframe','navigate',null),'iframe');
  assert.equal(told('iframe','navigate','frame'),'frame');
  assert.equal(told('image','no-cors','embed'),'embed');
});
