'use strict';
const {scriptCacheKey,cacheTab}=require('./script-cache-key.cjs');
// Marks the tab token inside cached rewritten scripts (per process, unguessable).
globalThis.vtCacheTabMark ||= 'vtTab'+require('node:crypto').randomBytes(12).toString('hex')+'x';
// The old engine's module-worker runtime, required on first use: a native-mode process loads
// the door without it (the native engine has its own worker story, still a named gap).
let workerRuntime=null;
const workerModule=()=>workerRuntime||(workerRuntime=require('./worker-module-runtime.cjs'));
// One user/profile per process. Production listens on a private Unix socket in a
// PrivateNetwork namespace; the root ingress must authenticate before routing.
const fs = require('node:fs');
const http = require('node:http');
const zlib = require('node:zlib');
const {promisify} = require('node:util');
const gzipAsync = promisify(zlib.gzip);
const path = require('node:path');
const {Duplex} = require('node:stream');
const crypto = require('node:crypto');
const {LeaseConnections}=require('./lease-connections.cjs');
const {applyServerHeaders}=require('./server-headers.cjs');
const {GatewayRoutes}=require('./gateway-routes.cjs');
const {engineRequire, hammerhead} = require('./engine.cjs');
// The engine this process chose, and its codec — asked for before anything else, because the
// door's URL vocabulary comes from here (see `urls` below), and because everything the old
// engine owns below is only built when the choice says the old engine is the one running.
const {engineChoice, codec, toughCookie: toughCookieFor, CHOICES} = require('./engine-choice.cjs');
const nativeDoor = engineChoice() === 'native';
// The old engine's three server classes, resolved on first use instead of at require time:
// they are what *runs* the old request pipeline, so a process that chose the native engine
// never asks for them. That is the difference between a native-mode host needing the old
// engine on disk and not needing it at all.
let engineClasses = null;
const oldEngine = () => engineClasses || (engineClasses = {
  Proxy: engineRequire('./src/classes/RammerheadProxy'),
  Session: engineRequire('./src/classes/RammerheadSession'),
  JSMemCache: engineRequire('./src/classes/RammerheadJSMemCache'),
});
// The door's URL vocabulary, from whichever engine this process chose: for `hammerhead` the
// seam hands back the old engine's module object itself, so this line is the same object it
// always was; for `native` it is `engine/url-codec.cjs` wearing the door's names. The
// five names the door calls are pinned against the seam by `engine-choice.test.cjs`, which
// reads them out of this file rather than from a typed list.
const urls = codec();
if (!nativeDoor) {
  // Everything in here patches the old engine's request pipeline, so a native-mode process
  // neither pays for it nor is changed by it; the rest of those patches live in
  // `installHooks()`, which returns early on that path.
  require('./response-coalesce.cjs').installResponseCoalescing(hammerhead('request-pipeline/context'));
  // A plain-http page the egress refused by policy arrives as the egress's own
  // 403 (X-VT-Blocked), which the tab showed as bare text. Give it the error page
  // an HTTPS refusal gets (page-error.cjs).
  const pipelineUtils = hammerhead('request-pipeline/utils');
  const sendDestinationRequest = pipelineUtils.sendRequest;
  pipelineUtils.sendRequest = async function(ctx) {
    await sendDestinationRequest.call(this, ctx);
    const kind = ctx.destRes?.statusCode === 403 && ctx.destRes.headers['x-vt-blocked'];
    if ((kind === 'local' || kind === 'port') && ctx.isPage && !ctx.isIframe && !ctx.res.headersSent) {
      ctx.destRes.resume(); ctx.goToNextStage = false;
      ctx.session.handlePageError(ctx, 'Destination blocked (VT-BLOCKED:' + kind + ')');
    }
  };
  if(process.env.VT_BROWSER_DIAGNOSTICS==='1'){require('./stage-timing.cjs').installStageTiming(hammerhead('request-pipeline/stages'));require('./stage-timing.cjs').installRawCookieCheck(require('node:http'));}
}
const {requestOrigin, uniqueCookie, refererSite} = require('./origin-policy.cjs');
const {cookieView,sameSite,registrableDomain} = require('./cookie-policy.cjs');
const {rewriteImportMap} = require('./import-map.cjs');
const {framePolicies} = require('./frame-policy.cjs');
const {authorizeRequest,sourceRecord} = require('./realm-gate.cjs');
const {cookieContext,mainContext,childContext,authorizeChild,authorizeResource,site} = require('./realm-policy.cjs');
const {importLogins,SyncTimes} = require('./login-import.cjs');
const {WorkerStore} = require('./worker-store.cjs');
const {NavigationTransactions} = require('./navigation.cjs');
const {BodyBudget} = require('./body-budget.cjs');
const {playlistRange} = require('./hls-patch.cjs');
const {realmSyncCookies,expiredCopy,askedFromElsewhere} = require('./sync-cookie-policy.cjs');
const {CookieStore} = require('./cookie-store.cjs');
const {TabStore} = require('./tab-store.cjs');
const {ShortcutStore} = require('./shortcut-store.cjs');
const {PrefsStore} = require('./prefs-store.cjs');
const {ClearTimes,clearScript} = require('./clear-data.cjs');
const adblock = require('./adblock-list.cjs');
const youtubeAdblock = require('./youtube-adblock.cjs');
const {redirectTaint,navigationFetchSite,mainFrameFetchDest} = require('./redirect-policy.cjs');
const {ControlLedger} = require('./control-ledger.cjs');
const {realmCacheControl} = require('./cache-policy.cjs');
const {renderPageError} = require('./page-error.cjs');
const {clientBundleSource, clientBundlePath, rewriterSource, rewriterPath} = require('./native-client.cjs');
const nativeClientSource = clientBundleSource();
// The realm-derived config a native page reads before its bundle installs: the door's answer
// to "which host do *this* origin's bytes live on", as a key and a pair of affixes rather than
// as a table, so a page can name a host it has never seen.
const clientConfigPath = '/__vt/engine/config.js';
// The second engine, and the door's half of what it needs (`VT_BROWSER_ENGINE`,
// engine-choice.cjs). Requiring these at boot is not the same as asking for them: the
// native path is only walked when the choice says so, and the old engine is still loaded
// either way until gateway.cjs stops needing it at all.
const {createNativeEngine, clientBundle} = require('./engine/adapter.cjs');
const {starter, frameLoaders} = require('./engine/client/frame-runtime.js');
const {createNativeServe} = require('./native-serve.cjs');
const {createRewriteCache} = require('./rewrite-cache.cjs');
const {createNativeUpstream} = require('./native-upstream.cjs');
const {upstreamHeaders, responseHeaders, requestDescriptor} = require('./native-request.cjs');
// Both directions of the cookie mirror for the native path: the `__Host-s|…` copies the jar's
// new cookies become on their way to the tab, and the `__Host-c|`/`__Host-cw|` copies the page
// wrote become a fold on their way to the jar (`native-cookie.cjs`).
const {serverSyncCookies, clientSyncCopies, cookiesForAsker, scriptWithCookies, parseMirrorPair} = require('./native-cookie.cjs');
// The native door's own WebSocket answer: dial the site, hand the tab its `101`, then pipe.
// Not the request path — a socket has no body to rewrite (`native-websocket.cjs`).
const {relayUpgrade} = require('./native-websocket.cjs');
// The native door's session (an id and a tough-cookie jar) and its named answer to a WebSocket
// upgrade — what lets the constructor skip hammerhead's Session/Proxy/JSMemCache entirely,
// which is the difference between a native-mode host needing the old engine on disk and not
// needing it at all (`native-session.cjs`).
const {NativeSession, NativeProxy} = require('./native-session.cjs');
// Which physical host a destination is served from — the door's own policy, and the reason
// `realm-origins.cjs` and `realm-policy.cjs` exist. It used to live inside a monkeypatch of
// the old engine's URL builder; see the header of `realm-url.cjs` for why that changed.
const {createRealmUrl, webUrl} = require('./realm-url.cjs');
// Lite's own page code, in the order it is concatenated. The order is load order — each
// file publishes a global the next one takes — and the list is exported because the seam
// between this bundle and an engine has two ends: one file answers it (`engine/client/engine-api.js`)
// and every file here reads it. `engine-seam.test.cjs` therefore pins the answer against
// this list rather than against `client-bridge.js` alone; the history journal reads three
// originals that no line of the bridge mentions, and a seam proved against the bridge only
// shipped a page whose Back button threw.
const BRIDGE_FILES=['message-target.js','message-gate.js','cookie-store-page.js','link-target.js','blob-frame.js',
  'source-text.js','document-history.js','realm-host.js','extra-url-attrs.js','client-bridge.js'];
// The bridge (54 KB) is the same for every document; only its config line
// differs. It is a static, etag-versioned asset the browser keeps, instead
// of a no-store download per page and per iframe.
const bridgeSource=BRIDGE_FILES.map(name => fs.readFileSync(path.join(__dirname, name), 'utf8')).join('\n');
// Server page pass: URL attributes the engine's table misses (extra-url-attrs.js).
if (!nativeDoor) {
  const DomProcessor=hammerhead('processing/dom');
  const processElement=DomProcessor.prototype.processElement;
  if(!processElement.vtExtra) {
    const {processExtraUrlAttrs}=require('./extra-url-attrs.js');
    // Alibaba Cloud's WAF challenge (xueqiu.com) loops forever under Lite and
    // froze the page, and on iPhone all of Lite with it. Do not run it: past
    // its marker, the page's own scripts are disabled, and the bridge reports
    // a bot wall so the toolbar offers the full Browser. Nothing is solved.
    const challengeRoots=new WeakSet();
    const rootOf=node=>{while(node && node.parentNode)node=node.parentNode;return node;};
    const engineScript=(adapter,el)=>/hammerhead|\/__vt\/|(^|\/)(task|iframe-task|rammerhead|transport-worker)\.js/i.test((adapter.getAttr(el,'src')||'')+' '+(adapter.getAttr(el,'class')||''));
    DomProcessor.prototype.processElement=Object.assign(function(el,urlReplacer){
      try {
        const tag=String(this.adapter.getTagName(el)||'').toLowerCase();
        if(tag==='meta' && /^aliyun_waf/i.test(this.adapter.getAttr(el,'name')||''))challengeRoots.add(rootOf(el));
        else if(tag==='script' && challengeRoots.has(rootOf(el)) && !engineScript(this.adapter,el))this.adapter.setAttr(el,'type','text/vt-blocked-challenge');
      } catch {}
      const result=processElement.call(this,el,urlReplacer);
      if(typeof urlReplacer==='function')try{processExtraUrlAttrs(this.adapter,el,{rewrite:url=>urlReplacer(url),
        rewriteSet:value=>urls.handleUrlsSet(urlReplacer,value),isProxied:url=>!!urls.parseProxyUrl(url)});}catch{}
      return result;
    },{vtExtra:true});
  }
}
let installed = false;
// The desktop UA every Google request is pinned to (the full Browser is
// Chromium on Linux and the user's Mac is desktop Safari; Google accepts both,
// but rejects the same carried session under a phone's mobile UA). A desktop
// Safari UA matches the no-client-hints requests Lite sends; keep it current.
const GOOGLE_PINNED_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6.2 Safari/605.1.15';
const GOOGLE_UA_DOMAINS = ['google.com','youtube.com','youtube-nocookie.com','googleusercontent.com','googleapis.com','gstatic.com','ggpht.com','ytimg.com','googlevideo.com','gmail.com','withgoogle.com'];
const GOOGLE_COUNTRY_HOST = /(^|\.)google\.(com?\.)?[a-z]{2,3}$/;
const GOOGLE_CLIENT_HINTS = ['sec-ch-ua','sec-ch-ua-mobile','sec-ch-ua-platform','sec-ch-ua-platform-version','sec-ch-ua-full-version','sec-ch-ua-full-version-list','sec-ch-ua-arch','sec-ch-ua-model','sec-ch-ua-bitness','sec-ch-ua-wow64','sec-ch-ua-form-factors'];
function isGoogleHost(host) {
  host = String(host || '').toLowerCase().replace(/\.$/, '');
  if (GOOGLE_COUNTRY_HOST.test(host)) return true;
  return GOOGLE_UA_DOMAINS.some(domain => host === domain || host.endsWith('.' + domain));
}
// The realm's own lookup routes are same-origin for the frame that runs the bridge,
// but a child frame lives on a different realm host and calls them cross-realm:
// without an answer header the browser refuses the reply and the page logs a CORS
// error for a request that succeeded (astrumu.io, qq.com, top-500 sweep 2026-12-30).
// Echo, as the ad-block 204 does — these answers name nothing the caller did not
// already hold, and the bridge sends no credentials.
function answerOriginCors(req, res) {
  if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
}
// A page's address without its fragment, which neither a request nor a referrer carries.
const pageKey = address => String(address).replace(/#.*/, '');
// An answer a browser does not show: it saves the file, or does nothing, and the page stays. A type
// listed here that it does show after all costs nothing (`awaitKept`).
const staysPut = ({statusCode, headers = {}}) => statusCode === 204 || statusCode === 205
  || statusCode < 300 && (/^\s*attachment/i.test(String(headers['content-disposition'] || ''))
    || /^\s*application\/(octet-stream|zip|gzip|java-archive|vnd\.(?!apple\.mpegurl)|x-(?!javascript|httpd|php|sh\b|json|yaml|mpegurl))/i.test(String(headers['content-type'] || '')));
function deny(res, code = 403) {
  if(process.env.VT_BROWSER_DIAGNOSTICS==='1')console.error('Browser request denied',code,new Error().stack.split('\n')[2]?.trim());
  if (res.writeHead) { res.writeHead(code, {'Cache-Control':'no-store'}); res.end('Browser request unavailable'); }
  else res.end(`HTTP/1.1 ${code} Forbidden\r\nConnection: close\r\n\r\n`);
  return true;
}
function uploadedModuleId(url,origin) {
  const prefix=origin+'/.vibetop-worker/';
  return String(url).startsWith(prefix)?String(url).slice(prefix.length):null;
}
/** `example.com` for a host of it; a host that belongs to nobody else is its own. */
const siteName = host => registrableDomain(host) || host;
class BrowserGateway {
  constructor({registry, authority, externalProxy, parentOrigin,cookieFile,engineSessionId,relayCapability,ingressIdentity,trustedAncestors=[],
    // `VT_BROWSER_ENGINE`, unless a caller names one: a test says which engine it is testing
    // instead of inheriting whatever the host it runs on happens to have set.
    engine = engineChoice(), nativeUpstream = null, nativeServe = null} = {}) {
    // Refused before any of it is built, and before the profile guard: an engine name nobody
    // knows is a typo in a caller, and silently serving with the default would hide it in
    // whichever path the host runs.
    if (!CHOICES.includes(engine)) throw new Error('Unknown browser engine ' + JSON.stringify(engine));
    // …and it cannot be a *different* engine from the process's. The door's URL vocabulary is
    // built once per process (`codec()` is memoised, and the guard below allows one
    // gateway per process), so a gateway of another engine would write a page's URLs with one codec
    // and read them back with the other — which fails as a wrong destination, not as an error.
    if (engine !== engineChoice()) throw new Error('This process chose the ' + engineChoice() + ' engine; a gateway cannot be ' + engine + ' (say which engine with VT_BROWSER_ENGINE)');
    if (installed) throw new Error('Only one browser profile per process');
    if (!externalProxy) throw new Error('A guarded egress proxy is required');
    if (registry.protocol !== 'https:') throw new Error('Browser content requires HTTPS origins');
    installed = true;
    this.registry = registry; this.authority = authority; this.parentOrigin = new URL(parentOrigin).origin;
    this.ingressIdentity=ingressIdentity;
    if(ingressIdentity && (!registry.isRealm || ingressIdentity.uid!==registry.uid || ingressIdentity.profile!==registry.profile || !Number.isSafeInteger(ingressIdentity.epoch) || !engineSessionId))throw new Error('Invalid ingress identity');
    this.trustedAncestors=trustedAncestors.map(origin=>{const url=new URL(origin);if(url.protocol!=='https:')throw new Error('Invalid trusted ancestor');return url.origin;});
    for(const origin of [this.parentOrigin,...this.trustedAncestors]) {
      const host=new URL(origin).hostname;
      if(host===registry.domain || (host.endsWith('.'+registry.domain) && host.startsWith('bl-')))throw new Error('Trusted origins must not use the bl- realm namespace');
    }
    this.dependencies = new Map();
    this.tickets = new Map();
    this.admissions = new Map();
    this.partitionJars = new Map();
    this.kept = new Map();   // link -> did the browser stay where it was (`awaitKept`)
    this.workers = new WorkerStore();
    this.navigations=new NavigationTransactions();this.tabs=new Map();this.tabTokens=new Map();this.frameGrants=new Map();
    this.controls=new ControlLedger({perform:(command,body)=>{
      const tab=this.tabs.get(body.tabId),lease=this.registry.scope?.getStore()?.authorization?.lease;
      if(this.ingressIdentity && tab && tab.lease!==lease)throw new Error('Browser session mismatch');
      if(command==='open')return this.open(body.url,{tabId:body.tabId,epoch:body.epoch,opener:body.opener,revisit:body.revisit===true});
      if(command==='approve')return this.approveNavigation(body.challenge,{tabId:body.tabId,epoch:body.epoch});
      if(command==='close')return this.closeTab({tabId:body.tabId,epoch:body.epoch});
      throw new Error('Unknown browser command');
    },expire:tabId=>{const tab=this.tabs.get(tabId);if(tab)this.closeTab(tab);}});
    this.leases=new LeaseConnections({expire:lease=>this.controls.revoke(lease)});
    this.collectionTimer=setInterval(()=>{this.controls.collect();this.navigations.collect();},30000);this.collectionTimer.unref();
    this.replayBodies=new WeakMap();
    this.bodyBudget=new BodyBudget();
    this.cookieName = (registry.protocol === 'https:' ? '__Secure-' : '') + 'vt_browser_' + registry.profile;
    this.relayCapability=ingressIdentity?'':relayCapability||authority.sign('relay',86400);
    if(registry.isRealm)registry.relayCapability=this.relayCapability;
    // The stable engine ID retains cookie identity across restart. The expiring
    // public-only relay credential has its own field in the proxy descriptor.
    const sessionId = registry.isRealm?(engineSessionId||authority.engineSessionId()):this.relayCapability;
    // The native path reads two facts off a session — the id every proxy URL carries, and the
    // jar `serveNative()` feeds — and builds none of the request pipeline hammerhead's `Session`
    // exists to run. `native-session.cjs` is those two facts, with a jar whose serialisation is
    // tough-cookie's own JSON: the same bytes hammerhead's `Cookies` class has always written to
    // the profile, so a host can change its mind about an engine without a data migration.
    // Building hammerhead's session here anyway is what made a host without rammerhead unable
    // to *start* a native door; on this path `oldEngine()` is never called.
    this.session = nativeDoor ? new NativeSession({id:sessionId})
      : new (oldEngine().Session)({id:sessionId, disableShuffling:true, prependScripts:['/__vt/client.js','/__vt/bridge.js']});
    if(!nativeDoor) {
      this.session.setExternalProxySettings(externalProxy.replace(/^http:\/\//,''));
      this.session.disableHttp2();
    }
    // The store builds a jar of its own whenever `get` is not handed one, and the only jar it is
    // not handed today is a *partition* jar — so on the native path the store has to know the
    // door's class, or a native-only host resolves rammerhead on the first partitioned context
    // even though it booted without it. Left unset for hammerhead: that door builds what it
    // always built.
    this.cookieStore=new CookieStore({file:cookieFile, jarFor:nativeDoor?()=>this.session.newJar():null});
    this.tabStore=new TabStore(cookieFile?path.join(path.dirname(cookieFile),'tabs.json'):null);
    this.shortcutStore=new ShortcutStore(cookieFile?path.join(path.dirname(cookieFile),'shortcuts.json'):null);this.cookieStore.get('main',this.session.cookies);
    // Ad blocker: on by default, per-user toggle synced like tabs/shortcuts. The
    // flag drives both the display-ad host block in gate() and (via the session)
    // the YouTube in-stream ad strip the engine runs.
    this.loginSync=new SyncTimes(cookieFile?path.join(path.dirname(cookieFile),'login-sync.json'):null);
    this.clearTimes=new ClearTimes(cookieFile?path.join(path.dirname(cookieFile),'cleared.json'):null);
    this.prefsStore=new PrefsStore(cookieFile?path.join(path.dirname(cookieFile),'prefs.json'):null);
    this.applyPrefs(this.prefsStore.load());
    if(!nativeDoor) {
      // Both are knobs of the old engine's request pipeline, which this path does not run: the
      // first makes every response a candidate for its per-document cookie list, the second
      // answers TestCafe's service messages, which a native document never sends.
      this.session.requestHookEventProvider.hasRequestEventListeners = () => true;
      this.session.handleServiceMessage = async () => { throw new Error('Unsupported browser service command'); };
    }
    if(registry.isRealm&&!nativeDoor) {
      const task=this.session.getTaskScript;
      this.session.getTaskScript=async options=>{
        const req=registry.scope.getStore()?.req;
        if(!req?.vtRealm || req.vtRealm.resourceOnly)throw new Error('Unknown document context');
        const session=Object.create(this.session);
        session.pageLoadCount=this.session.pageLoadCount++;
        session.cookies=cookieView(this.jar(req.vtRealm),{role:req.vtRole,sourceOrigin:req.vtRealm.origin,
          targetOrigin:req.vtRealm.origin,sameSiteContext:cookieContext(req.vtRealm)});
        return task.call(session,options);
      };
    }
    if(!nativeDoor) {
      // A site that cannot be reached gets an error page the tab can show and
      // the toolbar understands (page-error.cjs). A 502 never reached the tab:
      // Cloudflare swaps in its own page, which refuses to be framed. Called by
      // the old engine's pipeline as `ctx.session.handlePageError`; the native
      // path's failures are answered at the door (`deny()`, `native-request.cjs`).
      this.session.handlePageError = (ctx, error) => {
        if (ctx.res.headersSent) { ctx.res.end(); return; }
        const tab=registry.isRealm?this.tabTokens.get(String(ctx.windowId||'').split('~')[1]):null;
        const navigation=tab && tab.physical===ctx.req.vtRealm?.physical?{tabId:tab.tabId,epoch:tab.epoch}:null;
        const page=renderPageError({url:ctx.dest.url,error,navigation,parentOrigin:this.parentOrigin});
        ctx.res.writeHead(page.status,{...page.headers,'Content-Security-Policy':page.headers['Content-Security-Policy']
          +'; frame-ancestors '+[this.parentOrigin,...this.trustedAncestors].join(' ')});
        ctx.res.end(page.body);
      };
    }
    this.installHooks();
    // On the native path the door is the proxy: every admitted request is answered by
    // `serveNative()` and every admitted upgrade by `serveNativeUpgrade()`, so nothing is left
    // routed through `this.proxy` — which is why `NativeProxy` can stand in for the old
    // engine's `Proxy` object without implementing any of it (`native-session.cjs`). Keeping
    // hammerhead's upgrade answer here would have meant handing its websocket pipeline Lite's
    // session and jar, and that pairing is a unit's work with its own tests — not a
    // precondition for booting.
    this.proxy = nativeDoor ? new NativeProxy() : new (oldEngine().Proxy)({dontListen:true,crossDomainPort:null,disableLocalStorageSync:true,disableHttp2:true,
      jsCache:new (oldEngine().JSMemCache)(192*1024*1024),
      getServerInfo:req => {
        let hostname='invalid';try {hostname=new URL(registry.protocol+'//'+req.headers.host).hostname;}catch{}
        return {hostname,port:registry.port || 443,protocol:registry.protocol};
      }});
    // The gateway owns the door: it accepts connections, decides admission, and
    // hands an authorized request to the engine. An engine is a rewriting service
    // behind this server, which is what lets a second one stand in (docs/plans/
    // browser-lite-engine.md). 80 KiB is the header limit the engine's own server
    // was built with — sync cookies can pass Node's 16 KiB default.
    this.server = http.createServer({maxHeaderSize:80*1024},(req,res) => this.receive(req,res));
    this.server.on('upgrade',(req,socket,head) => this.receive(req,socket,head));
    if(registry.isRealm)registry.wrap(this.server);
    if(!nativeDoor) {
      // The engine's own bundles (hammerhead.js alone is 590 KB) are addressed with
      // ?v=<etag>, so a new build is a new URL: let the browser keep them instead
      // of revalidating every 30 s, a round trip per script on every page load.
      // This is the engine router's setting — Lite's routes carry their own.
      this.proxy.options.staticContentCaching={maxAge:31536000,mustRevalidate:false};
      // Upstream "disabled" logging currently logs everything (rank 0). Avoid
      // putting browsing URLs and capabilities in the service journal.
      this.proxy.logger.logger = () => {};
      // Rammerhead would otherwise decide response headers inside its own request
      // handler; the gateway has just decided them for every answer it gives.
      this.proxy.rewriteServerHeaders = {};
    }
    // Rammerhead installs compatibility transforms in its constructor/module;
    // override CORS only after loading it, using original upstream permission.
    this.installCors();
    // The engine's session table is where its routes look an id up (`/api/shuffleDict`,
    // `syncLocalStorage`); the native door has no engine routes to look anything up in.
    if(!nativeDoor) this.proxy.openSessions.set(this.session.id,this.session);
    // Lite's own routes, answered at the door before an engine is asked — the
    // engine's router served them only because it owned the request.
    this.routes=new GatewayRoutes();
    // The hammerhead module-worker runtime is an engine bundle: its path is a hash of the
    // bundle hammerhead's `worker-hammerhead.js` is spliced into, so naming the route resolves
    // the old engine. The native path has its own worker story (still a named gap) and does
    // not register it, which is what keeps `new BrowserGateway` free of the engine.
    if(!nativeDoor) this.routes.GET(workerModule().runtimePath,(req,res)=>{res.setHeader('Content-Type','application/javascript; charset=utf-8');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Cache-Control','private, max-age=31536000, immutable');res.end(workerModule().source);});
    this.routes.GET('/__vt/bridge.js',{content:Buffer.from(bridgeSource),contentType:'application/javascript; charset=utf-8'});
    // The native engine's client bundle, concatenated from `engine/client/` at boot. It
    // is served whether or not this process chose that engine: four files, no behaviour,
    // and a route the door answers before an engine is asked either way.
    this.routes.GET(rewriterPath,{content:Buffer.from(rewriterSource()),contentType:'application/javascript; charset=utf-8',anyOrigin:true});
    this.routes.GET(clientBundlePath,{content:Buffer.from(nativeClientSource),contentType:'application/javascript; charset=utf-8'});
    // What a native page needs in order to name a *third party's* realm host without asking:
    // the context key and the host affixes, which is what `realm-host.js` digests. The bridge
    // gets the same facts from `/__vt/client.js?document=…`; this route does not take a
    // `document` because in realm mode it would be redundant — the realm host the request
    // arrived on already says which origin this document is, and reading it from the realm is
    // the truth rather than a parameter the caller could get wrong.
    //
    // A resource-only realm (a pixel's, a beacon's) has no document to be the origin *of*, so
    // it gets the mode and the session and nothing else — the same guard
    // `/__vt/client.js` applies, and the reason `engine/client/realm-map.js` treats a missing
    // key as "ask the door, or stand where you are" rather than as a digest of nothing.
    //
    // A classic worker reads this route too (it is in the banner list), and which answer it
    // gets follows from the definition (`realm-policy.cjs`: resource-only means its origin is
    // not its context's document origin). A worker whose script is same-origin as its document
    // is not resource-only, so it gets the key and can name a stranger itself; a worker loaded
    // from a CDN is, and its own cross-origin `importScripts` keeps the answer it has today —
    // the realm it is standing on, which the door refuses. That is the known gap, not a new one.
    this.routes.GET(clientConfigPath,(req,res) => {
      const realm = req.vtRealm;
      const config = {realmMode:!!registry.isRealm, sessionId:this.session.id, frame:this.framePaths};
      if(registry.isRealm && realm && !realm.resourceOnly) {
        config.documentOrigin = realm.origin;
        config.thirdParty = cookieContext(realm) === 'none';
        config.registrable = registrableDomain(new URL(realm.origin).hostname);
        config.self = registry.map(realm.origin);
        config.realmHost = registry.realms.hostAffixes();
        config.resourceKey = registry.realms.resourceKey(realm.context).toString('base64url');
      }
      res.setHeader('Content-Type','application/javascript; charset=utf-8');
      res.setHeader('Cache-Control','no-store');
      // The same `<` escape `/__vt/client.js` uses: this is a script the page executes, and a
      // value containing `</script>` must not be able to end it.
      //
      // `self.`, not `window.`: the same list is what a *classic worker* is bannered with
      // (`native-serve.cjs`), and a dedicated worker has no `window` — a `window.` here would
      // throw on the worker's first statement, before its own code ran. `self` is the window on
      // a page and the worker's global scope in a worker, which is the same root every file in
      // the client bundle publishes its namespace on.
      if(realm)res.write(clearScript(this.clearedAt(realm,new URL(realm.origin).hostname)));
      res.end('self.__vtClientConfig='+JSON.stringify(config).replace(/</g,'\\u003c')+';\n');
    });
    this.routes.GET('/__vt/client.js',(req,res) => {
      res.setHeader('Content-Type','application/javascript'); res.setHeader('Cache-Control','no-store');
      const params = new URL(req.url,'http://internal').searchParams;
      const document = params.get('document');
      const origins = this.dependencies.get(req.headers.host+'\0'+document) || new Set([new URL(document).origin]);
      const config = {origins:Object.fromEntries([...origins].map(origin=>[origin,registry.isRealm?registry.map(origin):registry.register(origin)])),
        realmMode:!!registry.isRealm,documentOrigin:new URL(document).origin,parentOrigin:this.parentOrigin, sessionId:this.session.id, nested:params.get('nested') === '1'};
      // A document names its own context's third-party hosts locally (see
      // RealmRegistry.resourceKey); only iframes still need the server.
      if(registry.isRealm && req.vtRealm && !req.vtRealm.resourceOnly) {
        config.self=registry.map(config.documentOrigin);
        config.selfOrigin=registry.original(registry.protocol+'//'+req.headers.host);
        config.realmHost=registry.realms.hostAffixes();
        config.resourceKey=registry.realms.resourceKey(req.vtRealm.context).toString('base64url');
      }
      const tab=registry.isRealm && this.tabTokens.get(String(params.get('windowId')||'').split('~')[1]);
      if(tab && !config.nested && tab.physical==='https://'+req.headers.host)config.navigation={tabId:tab.tabId,epoch:tab.epoch,...(tab.opener!==undefined?{opener:tab.opener}:{}),referrer:tab.referers.get(pageKey(document))||''};
      const parent=registry.isRealm && registry.realm(params.get('parent'));
      if(parent && authorizeChild(parent,req.vtRealm))config.messageParent={physical:parent.physical,original:parent.origin};
      // YouTube's feed ads and a directly opened video's pre-roll are inlined in
      // the page's data, so the ad blocker also prunes them in the page.
      let adblockScript='';
      if(this.adblock){try{adblockScript=youtubeAdblock.pageScript(new URL(document).hostname);}catch{}}
      res.end('window.__vtBrowserConfig='+JSON.stringify(config).replace(/</g,'\\u003c')+';\n'+adblockScript);
    });
    this.routes.GET('/__vt/map',(req,res) => {
      try {
        const origin = new URL(req.url,registry.protocol+'//'+req.headers.host).searchParams.get('origin');
        const query=new URL(req.url,registry.protocol+'//'+req.headers.host).searchParams;
        const mapped=registry.isRealm?registry.map(origin,{resourceType:query.get('kind')==='iframe'?'i':undefined}):null;
        const physical = mapped?.physical || registry.register(origin);
        res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
        answerOriginCors(req,res);
        res.end(JSON.stringify({physical,windowId:mapped?.windowId}));
      } catch { deny(res,400); }
    });
    this.routes.GET('/__vt/origin',(req,res)=>{
      const physical=new URL(req.url,'http://internal').searchParams.get('physical');
      res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
      answerOriginCors(req,res);
      res.end(JSON.stringify({origin:registry.isRealm && registry.realm(physical)?.resourceOnly?null:registry.original(physical)}));
    });
    this.routes.GET('/__vt/message-target',(req,res)=>{
      try {
        const query=new URL(req.url,'http://internal').searchParams;
        if(!registry.isRealm)throw new Error('Realm required');
        let owner=req.vtRealm;
        if(query.get('relation')==='sibling') {
          owner=registry.realm(query.get('parent'));
          if(!authorizeChild(owner,req.vtRealm))throw new Error('Invalid parent context');
        } else if(query.get('relation')!=='child' && query.get('relation')!=='top')throw new Error('Invalid relationship');
        const origin=new URL(query.get('origin')).origin;
        // Compute a hypothetical destination without storing a visited origin
        // or revealing whether any window currently uses this context.
        // "top": a popup tab or its opener, a main document of that origin.
        const target=registry.realms.describe(origin,query.get('relation')==='top'?mainContext(origin):childContext(owner.context,origin));
        res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
        res.end(JSON.stringify({physical:target.physical}));
      }catch{deny(res,400);}
    });
    this.routes.POST('/__vt/worker',async(req,res)=>{
      const clientId=req.headers['x-browser-worker-id'];
      try {
        const originalUrl=require('./worker-location.cjs').validatedBlobIdentity(req.headers['x-browser-worker-url'],req.vtRealm.physical);
        const body=await this.bodyBudget.read(req,this.workers.maxBytes);
        // Blob sources assembled from typed arrays, fetched responses or other
        // Blobs bypass the engine's string-only Blob hook. Rewrite every source
        // here as well, before it can make requests from the user's network.
        const target=req.headers['x-browser-worker-module'];
        const script=target!==undefined?this.uploadedModule(body.toString('utf8'),target,clientId,req.vtRealm,originalUrl)
          :hammerhead('processing/script').processScript(body.toString('utf8'),true,false,
          url=>this.url(new URL(url,req.vtRealm.origin).href,{resourceType:'s'}),undefined,false,
          {sessionId:this.session.id,windowId:registry.map(req.vtRealm.origin).windowId,origin:req.vtRealm.origin,originalUrl});
        if(target===undefined && !script.includes('/*hammerhead|script|start*/'))throw new Error('Worker syntax could not be rewritten');
        const id=this.workers.put(req.vtRealm.physical,Buffer.from(script),{originalUrl},clientId);
        res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
        res.end(JSON.stringify({url:req.vtRealm.physical+'/__vt/worker?id='+id}));
      } catch {
        if(clientId!==undefined)this.workers.fail(req.vtRealm.physical,clientId);
        deny(res,400);
      }
    });
    this.routes.GET('/__vt/worker',(req,res)=>this.serveWorker(req,res,new URL(req.url,'http://internal').searchParams.get('id')));
    // Which engine answers a request the door has admitted. Both are loaded either way at
    // this milestone — the fork decides *who serves*, not what is in the process — and a tab
    // must not be able to tell: the gate, Lite's own routes and `server-headers.cjs` are
    // shared, and `native-request.cjs` is the native path making the header decisions the
    // old engine used to make inside its own pipeline. After the routes, because the client
    // bundle is addressed by the etag one of them hashes it to.
    this.engine = engine;
    this.native = this.engine === 'native';
    if (this.native) {
      this.nativeUpstream = nativeUpstream || createNativeUpstream({proxy: externalProxy});
      const bundleVersion = this.routes.etagFor(clientBundlePath);
      // Config first, then the bundle: the installer reads `window.__vtClientConfig` while it
      // installs, so a page that got the bundle without the config is a page that names every
      // realm after its own host. The config is `no-store` (it is per-realm, and a realm's key
      // is not something to cache across a context change) while the bundle is content-versioned.
      // Where a frame that sees neither the door's cookie nor its parent finds the same two files.
      this.framePaths = {client: clientBundlePath + '?v=' + bundleVersion, bridge: '/__vt/bridge.js?v=' + this.routes.etagFor('/__vt/bridge.js')};
      this.nativeInject = [clientConfigPath].concat(
        clientBundle().map(source => bundleVersion ? source + '?v=' + bundleVersion : source));
      // Lite's own page code, for documents only — see `nativeDocumentInject`. The bridge is one
      // concatenated file the door already serves (the tab's history journal, the message gate,
      // the cookie store, the link targets, the state report), and like the runtime bundle it is
      // the same bytes for every document, so it is addressed by the hash of those bytes.
      const bridgeVersion = this.routes.etagFor('/__vt/bridge.js');
      this.bridgeInject = ['/__vt/bridge.js' + (bridgeVersion ? '?v=' + bridgeVersion : '')];
      // A test's own pipeline, for a fork test that means to watch the door rather than a
      // site. Production leaves it null and `serveNative` builds the real one per request,
      // because the engine it wraps is bound to the request's window.
      this.nativeServe = nativeServe;
      this.rewriteCache = createRewriteCache({dir: cookieFile ? path.join(path.dirname(cookieFile), 'rewritten') : null});
    }
  }
  // One door, for a request and for a protocol upgrade alike. The header policy
  // is applied first, so a refusal at the gate carries it too; the gate then
  // either answers or hands the authorized request to the engine. An upgrade
  // needs no second gate on its way through the engine's request path, because
  // the gate is no longer inside it.
  async receive(req,res,head) {
    if (res.writeHead) applyServerHeaders(res);
    const upgrade = res instanceof Duplex;
    try {
      // Awaiting matters: a gate that captures a cross-site navigation reads the
      // POST body first, so its answer is a promise. Compared to `true` while
      // still pending, the engine would serve a request the door already spent —
      // a form submitted twice, and a second writeHead on a finished response.
      if (await this.gate(req,res,upgrade) === true) return;
      // Lite's own routes never reach an engine: they are the gateway answering
      // for itself, on the other side of admission. An upgrade is a website's
      // WebSocket, so it is never one of these.
      if (!upgrade && this.routes.route(req,res)) return;
      // An upgrade is a website's WebSocket. It carries no body to rewrite, so nothing about
      // the fork changes how it is answered — except that the native door dials its own way
      // out and holds the socket itself, rather than asking the old engine's pipeline to do
      // both with Lite's session and jar.
      if (upgrade) {
        if (this.native) await this.serveNativeUpgrade(req, res, head);
        else this.proxy._onUpgradeRequest(req, res, head);
      } else if (this.native) await this.serveNative(req, res);
      else this.proxy._onRequest(req, res);
    } catch (error) {
      // A door that throws must not take the runtime down with it: say so, and
      // answer something, as the engine's own last-resort guard does.
      console.error('Browser request failed:',String(error&&error.message||error).slice(0,200));
      if (upgrade) res.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
      else if (res.headersSent) res.end();
      else deny(res,500);
    }
  }
  // One admitted request, answered by the native pipeline instead of the engine's request
  // path. Nothing the door had already decided is decided again: `gate()` has admitted it,
  // read its realm and hung the request's context on it, and `server-headers.cjs` has run.
  // What is left is the part between the door and the wire (`native-serve.cjs`) and the two
  // header decisions that used to live inside the old engine's pipeline
  // (`native-request.cjs`).
  /**
   * The scripts a native **document** gets, in order: the realm config, the engine runtime, this
   * document's bridge config, and Lite's page code.
   *
   * The last two are what a native page did not have, and their absence was not a page error — it
   * was a page that worked and told nobody. With no bridge there is no `{action:'state'}` report
   * to the shell, so an SPA that routes with `pushState` leaves the toolbar's address box and its
   * Back button behind: measured on GitHub 2026-12-30, the realm moved, the browser's address
   * moved, the new page rendered, and the box sat where it was while the frame posted nothing at
   * all. A classic worker is bannered with `nativeInject` alone, because the bridge is `window`
   * and `document` from its first line — which is why this is per-request rather than a longer
   * `nativeInject`.
   *
   * `nested` is the one decision here that is not just plumbing, because it decides who a
   * document thinks it is talking to. A **nested** frame has no line to the app: its clicks
   * bubble to the frame that owns the tab, and it never reports its own address. The URL's own
   * type token is the only honest answer, and writing it is the page's job: the server's HTML
   * pass types an `<iframe src>` (`engine/resource-type.cjs`) and `engine/client/dom-urls.js`
   * types the one a script writes (`frame.src = 'sandbox.html'`).
   *
   * What the door cannot work out for itself is worth stating, because it looks like it should:
   * `Sec-Fetch-Dest` reads `iframe` for **every** document this door serves, because Lite runs
   * the site inside its own iframe; and a same-origin frame stands on the tab's own realm, so
   * neither the realm policy (`authorizeChild` is true of a self-navigation too) nor the
   * source's physical host separates it from the stage frame navigating itself. Reading the
   * header as nesting silences the stage frame — measured on GitHub 2026-12-30: a README click
   * navigated the frame, the page rendered, and the toolbar's address sat where it was, because
   * the new document believed it was somebody else's frame and never told the app about itself.
   */
  nativeDocumentInject(req, destination, {iframe = false} = {}) {
    const query = new URLSearchParams({document: destination,
      cap: this.registry.isRealm ? this.registry.relay() : this.relayCapability,
      nested: iframe ? '1' : '0'});
    if (iframe && req.vtSource && authorizeChild(req.vtSource, req.vtRealm)) query.set('parent', req.vtSource.physical);
    if (this.registry.isRealm && req.vtWindowId) query.set('windowId', String(req.vtWindowId));
    return this.nativeInject.concat('/__vt/client.js?' + query.toString(), this.bridgeInject);
  }
  /**
   * The first scripts of frames that cannot wait for the door: one for the `srcdoc` documents inside
   * this page, and one for this page itself when it may be a sandboxed frame, whose requests come
   * without the door's cookie and so found none of its scripts.
   */
  frameStarters(req, origin, parsed, iframe) {
    const first = (parent, served) => starter(frameLoaders({origin, document: parsed.destUrl, windowId: parsed.windowId,
      paths: this.framePaths, parent}), {served});
    const around = req.vtSource && authorizeChild(req.vtSource, req.vtRealm) ? req.vtSource.physical : '';
    return {frameStarter: first(origin, false), servedStarter: iframe ? first(around, true) : ''};
  }
  async serveNative(req,res) {
    // A method that is not a read has a body, and the bytes have to be *had* before they can
    // travel — otherwise a form submit reaches the site as a POST with nothing in it, which is
    // a request nobody made. A navigation the door captured already has them: `gate()` read
    // them into the navigation ledger and hung the replayed copy on this request (with its
    // `Content-Length` corrected to match). Anything else still sits on the socket, so it is
    // read here, with the same budget the old path reads a navigation with and the same answer
    // when it cannot be taken (`captureNavigation`'s 400, not a 500 — the tab asked for
    // something this door will not carry, and the door is fine). `GET`/`HEAD` wait for nothing,
    // so a plain page read is byte-for-byte what it was before a body existed on this path.
    let body = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        body = this.replayBodies.has(req) ? this.replayBodies.get(req)
          : await this.bodyBudget.read(req,this.navigations.maxBytesPerTab);
      } catch { return deny(res,400); }
    }
    const physical = this.registry.protocol+'//'+req.headers.host;
    const parsed = urls.parseProxyUrl(physical+req.url);
    if (!parsed?.destUrl) return deny(res,400);
    const windowId = req.vtWindowId;
    const descriptor = requestDescriptor(parsed,{dest:req.headers['sec-fetch-dest'],mode:req.headers['sec-fetch-mode']});
    // Bound for a rewriting pass, which has no business deriving any of this: this session,
    // this window. No `proxy*` options, because that is how the door builds its own URLs
    // (`open()`, `bindChildFrame`) — the realm's address and port come from the codec's
    // defaults, which is what keeps a rewritten URL spelled exactly like the one the tab was
    // sent to. It is the door's `getProxyUrl` rather than the codec's directly, because that
    // is the builder the URL the tab already holds was written with — Lite's patch for an
    // already-proxied URL included. A URL a body carries says its own type and inherits
    // nothing; only a redirect does, and that is `descriptor.redirectContext`.
    const url = (destination,options = {}) => this.url(destination,{windowId,...options});
    // The jar is the door's, and on this path it is fed and read here. One rule with the
    // socket path (`nativeCookie`); `jar` and `jarHost` are read again below, for the response
    // side of the same mirror.
    const jar = this.registry.isRealm ? this.jar(req.vtRealm) : this.session.cookies;
    let jarHost = ''; try { jarHost = new URL(parsed.destUrl).hostname; } catch {}
    const cookies = this.nativeCookies(req,parsed);
    const cookie = this.nativeCookie(req,parsed,cookies);
    // Who is asking, in both currencies. The site gets the **site** origin (the same reader the
    // old engine's `dest.reqOrigin` uses — a navigation transaction's own source origin when it
    // has one, else the tab's `Origin`/`Referer` mapped back through the registry), because the
    // `Host` it is being handed is already the site's own and a `bl-…` origin there reads as a
    // stranger. The **realm** origin the tab actually wrote travels with it so the answer can be
    // converted back (`native-request.cjs`'s `access-control-allow-origin` rule).
    const reqOrigin = req.vtNavigation?.sourceOrigin || req.vtPostedFrom || requestOrigin(req.headers,this.registry);
    const reqRealmOrigin = req.headers.origin || null;
    // The referring page, in the **site's** currency: the tab's referer is a realm address, and a
    // site's hot-link rule matches referers by host, so a `bl-…` host is no page of theirs
    // (`refererSite`, and the codemirror.net `/try/mods/` 403 that measured it). A navigation that
    // brought no referer — a link under `Referrer-Policy: no-referrer`, a redirect — still has a
    // source the door itself recorded, and the old engine's hook names that (`installHooks`'s
    // `dispatch`: `vtNavigation.sourceOrigin + '/'`), so this does too rather than saying nothing.
    //
    // A page the toolbar opened arrives with the toolbar's own address as its referer. What the site
    // is told is the page the link was on, which the door noted when it let the tab leave there; for
    // Back and Reload it is what the site was told the first time. ebay.com/help/sr sends a visitor
    // without one back to the start page.
    const referer = req.vtNavigation ? req.vtNavigation.referer || null : refererSite(req.headers,this.registry,parsed.destUrl);
    const tab = !descriptor.iframe && req.headers['sec-fetch-mode'] === 'navigate' && this.tabTokens.get(String(windowId||'').split('~')[1]);
    if (tab && tab.physical === physical) {
      const key=pageKey(parsed.destUrl);tab.referers.delete(key);tab.referers.set(key,referer);
      if(tab.referers.size>200)tab.referers.delete(tab.referers.keys().next().value);
    }
    const pipeline = this.nativeServe || (options => createNativeServe({
      engine:createNativeEngine({url,fetch:this.nativeUpstream.fetch}),
      inject:this.nativeInject,cache:this.rewriteCache,
    }).serve(options));
    // A tab's own page, as opposed to what a page asks for: it may be a file, or no answer at all.
    const inTab = tab && tab.physical === physical;
    let result;
    try { result = await pipeline({
      url:parsed.destUrl,
      method:req.method,
      // `iframe` is the descriptor's word, the same one `nativeDocumentInject` below is handed:
      // one read of the URL's type token for "frame or page", so the header the site is told and
      // the page code the tab is served cannot disagree about which the tab is.
      headers:upstreamHeaders({element:req.vtFrameElement,headers:req.headers,cookie,referer,destination:parsed.destUrl,
        reqOrigin,navigation:req.vtNavigation||null,method:req.method,iframe:descriptor.iframe}),
      ajax:descriptor.ajax,
      body,
      requested:descriptor.requested,utf8:descriptor.utf8,
      capability:req.vtRole==='relay'?String(parsed.windowId||'').split('~')[2]||'':'',
      redirectContext:descriptor.redirectContext,
      // A document gets Lite's page code on top of the runtime; the pipeline uses this list for
      // `kind === 'page'` bodies only, so a worker or a script never sees it.
      inject: this.nativeDocumentInject(req, parsed.destUrl, {iframe: descriptor.iframe}),
      ...this.frameStarters(req, physical, parsed, descriptor.iframe),
      view:!!inTab,
    }); } catch (error) {
      if (req.headers['sec-fetch-mode'] !== 'navigate' || res.headersSent) throw error;
      // A browser says why a page cannot be shown, and the toolbar has to hear that the load is over.
      const page = renderPageError({url:parsed.destUrl,error,navigation:inTab ? {tabId:tab.tabId,epoch:tab.epoch} : null,parentOrigin:this.parentOrigin});
      res.writeHead(page.status,{...page.headers,'Content-Security-Policy':page.headers['Content-Security-Policy']
        +'; frame-ancestors '+(descriptor.iframe ? '*' : [this.parentOrigin,...this.trustedAncestors].join(' '))});
      res.end(page.body);
      return;
    }
    // A worker's own script may not come from another site, by redirect either, and a browser says so
    // for the script it was given. This one is an import of ours (`native-serve.cjs`), so the door does.
    if (result.redirectTo && descriptor.utf8 && new URL(result.redirectTo).origin !== new URL(parsed.destUrl).origin) {
      const importer = urls.parseProxyUrl(req.headers.referer);
      if (importer && importer.destUrl === parsed.destUrl && urls.parseResourceType(importer.resourceType).isWorkerModule) return deny(res);
    }
    // The site's own wish not to be named to others. Its header is replaced on the way to the tab.
    if (tab && result.kind === 'page') tab.quiet = /(^|,)\s*(no-referrer|same-origin)\s*$/i.test(String(result.headers?.['referrer-policy'] || ''));
    const challenge = !descriptor.iframe && result.redirectTo && this.redirectChallenge(req,{
      windowId,status:result.statusCode,location:result.redirectTo,from:parsed.destUrl,body:body||Buffer.alloc(0)});
    if (challenge) { result.statusCode = 303; result.headers.location = challenge; }
    // Into the jar; what of it the tab is told comes below, and first what the asking page needs at once.
    // aliexpress.com's shop front signs each call with a cookie its API host set on the one before.
    const stored = jar && jarHost && result.headers?.['set-cookie']
      ? [].concat(jar._set(parsed.destUrl,cookies.acceptable(result.headers['set-cookie']),false) || []) : [];
    const told = stored.length && this.registry.isRealm && askedFromElsewhere(req.headers) ? cookiesForAsker(stored,reqOrigin,{sid:this.session.id}) : [];
    let tellAsker = null;
    if (told.length && req.headers['sec-fetch-dest'] === 'script' && result.kind === 'script' && result.body) {
      result.body = scriptWithCookies(result.body,told);
      result.headers['content-length'] = String(result.body.length);
      result.headers['cache-control'] = 'no-store';   // run again from a cache, it would set them again
    } else if (told.length && req.headers['sec-fetch-dest'] === 'empty' && req.headers.origin) tellAsker = told;
    // A rewritten body goes back to the tab compressed as well as it arrived at the door.
    //
    // The pipeline undoes the site's `Content-Encoding` to read the text and answers plain
    // UTF-8; on the deployed door, leaving it plain is a decision about the last mile, and
    // the last mile is the host's uplink to the Cloudflare edge and back on the tab's own
    // connection. A ChatGPT-class load is ~30 script bundles — ~14 MB plain where gzip
    // would send ~4 MB — and the tab's small answers queue behind those megabytes: the
    // 307-byte `conversation/init` (0.4 s direct) was measured arriving 4.6 s late, past
    // the app's own 5 s timeout, which reads as a broken chat rather than a slow pipe. So
    // the bytes the rewrite made plain go back on the wire compressed — gzip, because
    // every browser speaks it, and only when the tab asked for it, because a client that
    // named no encoding must not be handed one it did not request. Async because a
    // megabyte-class pass belongs on a worker thread, not the loop the pipeline's `turn()`
    // just handed back, and only above ~1 KB, under which a frame is not worth compressing. A `raw`
    // body was never opened here and keeps whatever encoding it arrived with.
    if (result.body && result.body.length >= 1024 && !result.headers['content-encoding']
      && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
      result.body = await gzipAsync(result.body);
      result.headers['content-encoding'] = 'gzip';
      result.headers['content-length'] = String(result.body.length);
      // The bytes now depend on a request header, and the edge between here and the tab can
      // cache: say so, or a shared cache answers a no-gzip client with these bytes.
      const vary = String(result.headers.vary || '');
      if (!/(^|,)\s*accept-encoding\s*($|,)/i.test(vary)) {
        result.headers.vary = vary ? vary + ', accept-encoding' : 'accept-encoding';
      }
    }
    // Into the jar, and out of the tab's headers as its mirror: `responseHeaders` drops the
    // site's raw `set-cookie` because the realm's cookie space is not the site's, and what the
    // tab gets instead is one `__Host-s|…` copy per cookie this response put in the jar — for a
    // document, per cookie the jar *holds*, which is what the block below is about (HttpOnly ones
    // excluded, `native-cookie.cjs`) — the format `engine/client/cookie.js` consumes. A realm
    // no document can read gets none of them, and its unreadable leftovers are expired on the
    // way past: the pile-up guard of `sync-cookie-policy.cjs`, the same one the old engine's
    // transform runs (`installCors`).
    let syncCookies = [];
    if (jar && jarHost) {
      // A **document** gets the jar's whole answer rather than this response's lines, because the
      // tab's copy of a cookie is a cache of this store and this response is the one moment the
      // door can refill it. A site sends `Set-Cookie` for what it wants *changed*, not for what the
      // page still needs: measured on en.wikipedia.org (2026-12-30), the document response sets
      // `GeoIP` and `NetworkProbeLimit` on a session's first load and never again — echo those two
      // back with `curl` and the only `Set-Cookie` that comes back is `WMF-Uniq` — while the mirror
      // copies are ten-minute transport (`max-age=600`) that the shim consumes, re-writing an `s` copy
      // into a `w` copy of its own and letting it lapse from there. So every later load, and every fresh
      // tab on a session that already has the cookies, mirrored
      // nothing: the page saw one cookie (the one its own script wrote) where the same page in a
      // plain browser sees three, and where the engine being replaced sees three. A subresource keeps
      // the narrow answer — it is the same document asking again, and a page's hundred images are
      // not each owed a copy of the jar.
      const news = new Set(stored.map(cookie => cookie?.key)), sid = this.session.id;
      const held = result.kind === 'page' ? cookies.readable(parsed.destUrl,{hostname:jarHost}) : stored;
      syncCookies = [...serverSyncCookies(held.filter(cookie => news.has(cookie?.key)),{sid}),
        ...serverSyncCookies(held.filter(cookie => !news.has(cookie?.key)),{sid,type:'ss'})];
    }
    if (this.registry.isRealm && askedFromElsewhere(req.headers)) syncCookies = [];
    syncCookies = realmSyncCookies(syncCookies,this.registry.isRealm?req.vtRealm:null,req.headers.cookie);
    // Removals the jar has now taken: said again with the next request, they would undo a later login.
    if (req.vtRemovals) syncCookies = [...syncCookies,...req.vtRemovals.map(expiredCopy)];
    if (tab && !challenge && staysPut(result)) {
      // WebKit saves such a file when it is the page itself, and drops it when it is a frame, as all are here.
      if (result.statusCode === 200 && !result.headers['content-disposition']) result.headers['content-disposition'] = 'attachment';
      if (req.vtChallenge) this.keep(req.vtChallenge);
    }
    const headers = responseHeaders(result,{
      registry:this.registry,parentOrigin:this.parentOrigin,trustedAncestors:this.trustedAncestors,
      reqOrigin,reqRealmOrigin,
      role:req.vtRole,anonymous:!!req.vtAnonymous,sandboxed:!!req.vtSandboxed,workerCsp:req.vtWorkerCsp||null,
      syncCookies,
      // The old engine's rule, whose `ctx.isPage` is what this pipeline calls kind `page`.
      document:result.kind === 'page' || descriptor.iframe || descriptor.eventSource,
    });
    if (tellAsker) {
      headers['x-vt-cookies'] = encodeURIComponent(JSON.stringify(tellAsker));
      const exposed = headers['access-control-expose-headers'];
      headers['access-control-expose-headers'] = exposed ? exposed + ', x-vt-cookies' : 'x-vt-cookies';
    }
    // Diagnostics only (`VT_BROWSER_DIAGNOSTICS=1`), and the sibling of the egress's
    // `Browser upstream` line: when a site answers badly, the status names the request but
    // not the reason — Google's `$rpc` 404 reads as a routing failure until you see it says
    // "Method Not Found" (2026-12-30). This is the one place every answer passes: a buffered
    // kind is already bytes, and a raw one is tapped beside the `pipe` — a second `data`
    // listener sees the same chunks, so the tab's bytes are not held. Status, URL and the
    // first 300 bytes, never a header.
    if (process.env.VT_BROWSER_DIAGNOSTICS === '1' && result.statusCode >= 400) {
      const answer = (bytes) => console.error('Browser answer ' + result.statusCode + ' '
        + String(parsed.destUrl).slice(0, 160) + ' :: ' + bytes.replace(/\s+/g, ' '));
      if (result.kind === 'raw') {
        let seen = '', done = false;
        const flush = () => { if (!done && seen) { done = true; answer(seen); } };
        result.res.on('data', (chunk) => {
          if (done) return;
          seen = (seen + chunk.toString('latin1')).slice(0, 300);
          if (seen.length >= 300) flush();
        });
        result.res.on('end', flush);
      } else answer(result.body.toString('latin1').slice(0, 300));
    }
    if (result.kind === 'raw') {
      // Bytes the door does not read: a video keeps its `206`, its `Content-Range` and its
      // `Content-Encoding`, and it is never buffered here. Either end hanging up ends the
      // other — a tab that navigates away must not leave a site's stream open — and a
      // response that ran to its end keeps its tunnel for the next request, which is what
      // `readableEnded` says the difference between is.
      res.writeHead(result.statusCode,headers);
      result.res.pipe(res);
      result.res.on('error',() => res.destroy());
      res.on('close',() => { if(!result.res.readableEnded) result.res.destroy(); });
      return;
    }
    res.writeHead(result.statusCode,headers);
    res.end(result.body);
  }
  // The site's own `Cookie` line for one admitted native request: the page's mirror copies
  // folded into the jar first, then the jar asked what it holds for this address. What travels
  // upstream is never the tab's `Cookie` as written, whose names are Lite's sync-cookie keys
  // rather than the site's (`sync-cookie-policy.cjs`, and `native-request.cjs` says why that
  // matters): folding first means a cookie the page wrote travels under the site's own name,
  // and a tombstone removes one. The refusals are the old engine's `_applyClientSyncCookie`
  // checks — this session's copies only, Secure needs a secure address (`wss:` counts as one,
  // as it does inside the jar itself), SameSite=None needs Secure, and a tainted (cross-site)
  // context sends only SameSite=None. A page and a socket share this because a site must not be
  // able to tell a WebSocket's cookie from the same page's `fetch` cookie.
  // The store saves the jar itself: `CookieStore.get` wraps `_set` to do that on a change.
  nativeCookie(req,parsed,view = this.nativeCookies(req,parsed)) {
    const destination = parsed.destUrl;
    const jar = this.registry.isRealm ? this.jar(req.vtRealm) : this.session.cookies;
    let jarHost = ''; try { jarHost = new URL(destination).hostname; } catch {}
    if (jar && jarHost && req.vtRole === 'auth') {
      const Cookie = toughCookieFor(this.engine).Cookie;
      const secureSite = /^(https|wss):/.test(destination);
      const thirdParty = req.vtRealm && cookieContext(req.vtRealm) === 'none';
      for (const copy of clientSyncCopies(req.headers.cookie,{sid:this.session.id})) {
        if (copy.deleted) (req.vtRemovals ||= []).push(copy.syncKey);
        if (copy.secure && !secureSite) continue;
        if (copy.sameSite === 'none' && !copy.secure) continue;
        if (thirdParty && copy.sameSite !== 'none') continue;
        jar._set(destination,new Cookie({key:copy.name,value:copy.value,path:copy.path,
          domain:copy.hostOnly?undefined:copy.domain,
          expires:copy.expires===null?'Infinity':new Date(copy.expires),secure:copy.secure,
          sameSite:copy.sameSite||undefined}),true);
      }
    }
    return jar && jarHost ? view.getHeader({url:destination,hostname:jarHost}) : null;
  }
  // This request's view of the jar: the same `cookieView` the old engine's `dispatch` hook builds,
  // so an embedded frame, a cross-site request and `credentials:'omit'` are sent, may set and may
  // read exactly what a browser would allow them. Without it every frame on a page carried the
  // user's first-party session cookies.
  nativeCookies(req,parsed) {
    return cookieView(this.registry.isRealm ? this.jar(req.vtRealm) : this.session.cookies,{role:req.vtNoCookies?'relay':req.vtRole,
      credentials:parsed.credentials,sourceOrigin:req.vtNavigation?.sourceOrigin||requestOrigin(req.headers,this.registry),
      targetOrigin:webUrl(new URL(parsed.destUrl).origin),method:req.method,sameSiteContext:req.vtCookieContext,
      navigation:this.registry.isRealm ? !!req.vtNavigation : req.headers['sec-fetch-mode'] === 'navigate'});
  }
  // One admitted upgrade, answered without the old engine's pipeline. `gate()` has already
  // proved this socket belongs to a context that may talk to this site — `realm-gate.cjs`'s
  // websocket branch, which requires the browser's own `Origin` and refuses a socket that only
  // possesses a copied proxy URL — so nothing here decides admission again. What is left is the
  // two facts only the door holds about a socket: which site it is for, and what that site's jar
  // says to send with it.
  async serveNativeUpgrade(req,socket,head) {
    const physical = this.registry.protocol+'//'+req.headers.host;
    const parsed = urls.parseProxyUrl(physical+req.url);
    if (!parsed?.destUrl) return deny(socket,400);
    const destination = parsed.destUrl;
    const jar = this.registry.isRealm ? this.jar(req.vtRealm) : this.session.cookies;
    const cookies = this.nativeCookies(req,parsed);
    let jarHost = ''; try { jarHost = new URL(destination).hostname; } catch {}
    return relayUpgrade({
      upstream:this.nativeUpstream,req,socket,head,destination,origin:requestOrigin(req.headers,this.registry),
      cookie:this.nativeCookie(req,parsed,cookies),
      // A handshake may set a cookie, and the jar is the only place it can go: the tab's realm
      // cannot hold the site's raw line (`Domain=.example.com` against a `bl-…` host), so what
      // comes back to the tab is the mirror copy `engine/client/cookie.js` reads.
      mirror:setCookies => jar && jarHost ? realmSyncCookies(
        serverSyncCookies(jar._set(destination,cookies.acceptable(setCookies),false),{sid:this.session.id}),
        this.registry.isRealm?req.vtRealm:null,req.headers.cookie) : [],
      log:(state,detail) => { if(process.env.VT_BROWSER_DIAGNOSTICS==='1')console.error('WS',state,destination,String(detail&&detail.message||'').slice(0,120)); },
    });
  }
  async serveWorker(req,res,id) {
    // The page starts the worker before its upload finishes: wait for it.
    const source=await this.workers.wait(req.vtRealm.physical,id);
    if(!source)return deny(res,404);
    res.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'strict-origin-when-cross-origin','Content-Security-Policy':this.workerPolicy()});
    res.end(source);
  }
  // A blob: or data: module worker runs under the address the page named for
  // it, one no site can serve: this realm's origin plus the upload's own id.
  uploadedModule(source,target,id,realm,base) {
    const parsed=urls.parseProxyUrl(target),kind=urls.getResourceTypeString({isScript:true,isWorkerModule:true});
    if(!parsed || parsed.sessionId!==this.session.id || parsed.resourceType!==kind || new URL(target).origin!==realm.physical
      || uploadedModuleId(parsed.destUrl,realm.origin)!==id)throw new Error('Invalid worker module target');
    const {windowId}=parsed,owner=this.registry.map(realm.context.documentOrigin,{resourceType:kind,windowId});
    // The engine's Blob hook has already rewritten a source made of strings, as
    // a classic script: drop that header, which a module worker cannot run.
    return workerModule().processModule(hammerhead('processing/script/header').remove(source),url=>this.url(new URL(url,base).href,{resourceType:kind,windowId,charset:'utf-8'}),
      workerModule().runtimeUrl(owner.physical,parsed.sessionId,windowId),base);
  }
  workerPolicy() {
    const host='*.'+this.registry.domain+(this.registry.port?':'+this.registry.port:'');
    const source=this.registry.protocol+'//'+host;
    const socket=(this.registry.protocol==='https:'?'wss:':'ws:')+'//'+host;
    // Eval is allowed as it is in pages: ChatGPT draws every answer with code
    // compiled in a worker. Generated code still reaches only these hosts.
    // On the native engine that covers code a worker puts in a `blob:` or `data:` and imports, or starts
    // a worker of its own from: the browser runs both under this same policy.
    // (WebKit holds a worker's static imports to `worker-src`.)
    const made=this.native?' blob: data:':'';
    return 'default-src '+source+'; script-src '+source+made+" 'unsafe-eval' 'wasm-unsafe-eval'; connect-src "+source+' '+socket+' blob: data:'+'; worker-src '+source+made+"; object-src 'none'; base-uri 'none'";
  }
  url(destination,options={}) { return urls.getProxyUrl(destination,{sessionId:this.session.id,...options}); }
  // A page names a new cross-origin iframe on its own host (no synchronous
  // round trip; the child context's token needs the server's secret). The
  // document itself (same-origin, its own signed context) navigates the frame
  // here, and the frame is sent on to its real child realm. Grants nothing
  // /__vt/map?kind=iframe did not.
  bindChildFrame(req,res,physical,parsed) {
    // A form posted into a frame keeps its method and its body across a 307.
    const posted=req.method==='POST' && this.native;
    // An `<object>` or `<embed>` of another site's picture was given a frame's address, and goes to a picture's.
    const picture=!!req.vtFrameElement && req.headers['sec-fetch-mode']==='no-cors';
    if(req.method!=='GET'&&!posted||!picture&&(req.headers['sec-fetch-dest']!=='iframe'||req.headers['sec-fetch-mode']!=='navigate')
      ||req.headers['sec-fetch-site']!=='same-origin'||!urls.parseResourceType(parsed.resourceType).isIframe)return false;
    const owner=this.registry.realm(physical);
    if(!owner||owner.resourceOnly)return false;
    let destination;try{destination=webUrl(parsed.destUrl);if(new URL(destination).origin===owner.origin)return false;}catch{return false;}
    const windowId=String(parsed.windowId||'');
    if(windowId.split('~')[0]!==this.registry.realms.contextToken(owner.context))return false;
    let target;
    try{target=this.registry.scope.run({req},()=>this.url(destination,{resourceType:picture?undefined:parsed.resourceType,windowId,context:owner.context}));}
    catch{deny(res);return true;}
    // Frames created with referrerpolicy=no-referrer reach the child realm
    // with no provable source. This hop already verified it, so admit that
    // exact URL once, briefly, on the same sign-in.
    const now=Date.now();
    for(const [key,grant] of this.frameGrants)if(grant.expires<=now)this.frameGrants.delete(key);
    if(!picture && this.frameGrants.size<1024)this.frameGrants.set(new URL(target).href,{expires:now+60000,lease:req.vtLease,source:owner,
      // A browser writes `Origin: null` on a post a redirect took to another site, and this redirect is ours.
      origin:posted&&req.headers.origin===physical?owner.origin:null});
    res.writeHead(posted?307:302,{'Location':target,'Cache-Control':'no-store','Referrer-Policy':'strict-origin-when-cross-origin'});res.end();
    return true;
  }
  isAd(req,parsed) {
    const url=webUrl(parsed.destUrl);
    if(!adblock.blocks(new URL(url).hostname)||adblock.streams(new URL(url)))return false;
    // Every page is a frame to the browser here, so `Sec-Fetch-Dest` cannot tell the page from a
    // frame in it; the address's own type can.
    if(req.headers['sec-fetch-mode']==='navigate' && !urls.parseResourceType(parsed.resourceType).isIframe)return false;
    const tab=this.tabTokens.get(String(parsed.windowId||'').split('~')[1]);
    return !(tab && site(tab.origin)===site(url));
  }
  applyPrefs(prefs) {
    this.adblock=!!(prefs&&prefs.adblock);
    this.browserLogins=!prefs||prefs.browserLogins!==false;
    // The engine reads this off the session to decide whether to strip YouTube
    // in-stream ads from the player API response.
    if(this.session)this.session.vtAdblock=this.adblock;
  }
  control(command,{authorization,cookies,...body}) {
    if(this.ingressIdentity && !this.validIngress(authorization))throw new Error('Invalid control identity');
    // Only the root manager adds cookies (the full Browser's, for this site).
    // Kept out of the ledger fingerprint: a retried open may carry a newer set.
    if(command==='open' && cookies!==undefined)this.syncLogins(body.url,cookies);
    // A link or redirect to another site: the manager adds that site's logins
    // after approving it, before the UI loads the entry. Not part of any lane.
    if(command==='logins'){if(typeof body.url!=='string')throw new Error('Invalid browser logins');this.syncLogins(body.url,cookies);return {ok:true};}
    const owner=authorization?.lease||null;
    if(command==='revoke-lease' && this.ingressIdentity){this.leases.revoke(owner,Number(authorization.expires));return {revoked:true};}
    if(this.ingressIdentity)this.leases.register(owner,Number(authorization.expires));
    if(command==='tabs') {
      // A restore report carries counts only, never addresses.
      const report=body.report;
      if(report&&typeof report==='object')console.log('Browser tabs restore source='+String(report.source).replace(/[^a-z]/g,'').slice(0,12)
        +' device='+String(report.device).replace(/[^a-z]/g,'').slice(0,12)+' count='+(Number(report.count)|0));
      if(body.save!==undefined)return {saved:!!this.tabStore.save(body.save)};
      return {tabs:this.tabStore.load()};
    }
    if(command==='shortcuts') {
      if(body.save!==undefined)return {saved:!!this.shortcutStore.save(body.save)};
      return {shortcuts:this.shortcutStore.load()};
    }
    if(command==='prefs') {
      if(body.save!==undefined){const prefs=this.prefsStore.save(body.save);if(prefs)this.applyPrefs(prefs);return {saved:!!prefs,prefs:prefs||this.prefsStore.load()};}
      return {prefs:this.prefsStore.load()};
    }
    if(command==='clear') {
      if(body.all!==true && typeof body.url!=='string')throw new Error('Nothing to clear');
      return this.clearData(body.all===true?undefined:body.url);
    }
    if(command==='heartbeat') {
      if(!Array.isArray(body.clients)||body.clients.length>128)throw new Error('Invalid browser heartbeat');
      const expired=[];for(const id of body.clients){try{this.controls.touch(id,owner);}catch{expired.push(id);}}
      return {expired};
    }
    return this.registry.isRealm?this.registry.scope.run({authorization},()=>this.controls.run(command,body,owner)):this.controls.run(command,body);
  }
  /** Cookies and sign-ins of one site, or of all (`url` left out). See `clear-data.cjs` for what is not here. */
  clearData(url) {
    const which=url===undefined?null:siteName(new URL(url).hostname),schemes=['https://'+which,'http://'+which];
    this.cookieStore.clear((jar,domain)=>which===null||schemes.some(top=>jar==='partition:'+top)||siteName(domain)===which);
    for(const key of which===null?[null]:schemes)this.loginSync.forget(key);
    this.clearTimes.set(which,Date.now());
    return {cleared:true};
  }
  /** When what this host of a browser holds for `host` was last cleared: with its site, or with the site it is embedded in. */
  clearedAt(realm,host) {
    const top=realm.context?.topSite;
    return this.clearTimes.at(siteName(host),top && siteName(new URL(top).hostname));
  }
  // The user's browser still holds its copies of what was cleared; the page's own writes among them would
  // go straight back into the jar.
  dropCleared(req) {
    const kept=[];
    for(const pair of String(req.headers.cookie||'').split(/; */)) {
      const copy=parseMirrorPair(pair);
      if(copy && copy.lastAccessed<=this.clearedAt(req.vtRealm,copy.domain))(req.vtRemovals||=[]).push(copy.syncKey);
      else if(pair)kept.push(pair);
    }
    if(req.vtRemovals)req.headers.cookie=kept.join('; ');
  }
  syncLogins(url,cookies) {
    if(!this.browserLogins)return;
    let key;try{key=site(url);}catch{return;}
    const now=Date.now(),changed=importLogins(this.session.cookies,url,cookies,{lastSync:this.loginSync.get(key),now});
    this.loginSync.set(key,now);
    if(changed)this.cookieStore.save();
  }
  validIngress(identity) {
    return !!identity && ['uid','profile','epoch'].every(key=>String(identity[key])===String(this.ingressIdentity[key]))
      && /^[a-f0-9]{32}$/.test(identity.lease||'') && typeof identity.relay==='string' && identity.relay.length<=2048 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(identity.relay);
  }
  jar(record) {
    if(!record || cookieContext(record)==='strict')return this.session.cookies;
    const key=record.context.topSite;
    if(!this.partitionJars.has(key))this.partitionJars.set(key,this.cookieStore.get('partition:'+key));
    return this.partitionJars.get(key);
  }
  open(destination,{sourceOrigin=null,tabId=crypto.randomUUID(),epoch=1,execution=null,crossSiteRedirect=false,redirectCount=0,originTaint='same-origin',opener=undefined,referer=null,revisit=false}={}) {
    const now = Date.now();
    for (const [key,value] of this.tickets) if (value.expires < now) this.tickets.delete(key);
    if ([...this.tickets.values()].filter(entry=>entry.tabId!==tabId).length >= 128) throw new Error('Too many pending pages');
    let options={},prepared;
    // Back, Forward and Reload name the page that led here the first time, as a browser does.
    if(revisit)referer=this.tabs.get(tabId)?.referers.get(pageKey(destination))||null;
    if(this.registry.isRealm) {
      if(!Number.isSafeInteger(epoch)||epoch<1||typeof tabId!=='string'||tabId.length>128)throw new Error('Invalid tab');
      const prior=this.tabs.get(tabId);
      if(prior && epoch<=prior.epoch)throw new Error('Stale tab');
      if(!prior && this.tabs.size>=128)throw new Error('Too many browser tabs');
      const token=crypto.randomBytes(24).toString('base64url'),context=mainContext(destination);
      options={context,windowId:this.registry.realms.contextToken(context)+'~'+token};
      const lease=this.registry.scope.getStore()?.authorization?.lease||null;
      if(this.ingressIdentity && prior && prior.lease!==lease)throw new Error('Browser session mismatch');
      const tab={tabId,epoch,token,lease,referers:prior?.referers||new Map(),origin:new URL(destination).origin,physical:this.registry.register(destination,context)};
      // A popup tab: the UI's frame number of its opener, so the popup's page
      // can find window.opener before its scripts run. A navigation the page
      // itself makes (opener===undefined) keeps the last one.
      if(Number.isInteger(opener) && opener>=0 && opener<4096)tab.opener=opener;
      else if(opener===undefined && prior && prior.opener!==undefined)tab.opener=prior.opener;
      prepared={tab,prior,token};
    }
    const url = this.url(destination,options);
    const target=new URL(url);
    if(prepared) {
      const {tab,prior,token}=prepared;
      if(prior)this.tabTokens.delete(prior.token);
      this.tabs.set(tabId,tab);this.tabTokens.set(token,tab);
      const executing=execution && this.navigations.tickets.get(execution.ticket)?.challenge;
      this.navigations.invalidateTab(tabId,epoch,executing);
      for(const [ticket,entry] of this.tickets)if(entry.tabId===tabId)this.tickets.delete(ticket);
      for(const [key,items] of this.admissions){const live=items.filter(item=>item.tabId!==tabId);if(live.length)this.admissions.set(key,live);else this.admissions.delete(key);}
    }
    const ticket = crypto.randomBytes(32).toString('base64url');
    this.tickets.set(ticket,{url,referer,revisit,sourceOrigin,execution,tabId,epoch,crossSiteRedirect,redirectCount,originTaint,lease:prepared?.tab.lease,host:target.host,expires:now+120000});
    return {entry:target.origin+'/__vt/entry?ticket='+ticket,origin:target.origin,url:destination,tabId,epoch};
  }
  approveNavigation(challenge,{tabId,epoch}) {
    const tab=this.tabs.get(tabId),record=this.navigations.pending.get(challenge);
    if(!tab || tab.epoch!==epoch || !record)throw new Error('Stale navigation');
    const owner={tabId,epoch,sourceOrigin:tab.origin};
    const ticket=this.navigations.approve(challenge,owner);
    return this.open(record.url,{referer:record.referer,sourceOrigin:record.initiatorOrigin,crossSiteRedirect:record.crossSiteRedirect,redirectCount:record.redirectCount,originTaint:record.originTaint,tabId,epoch:epoch+1,execution:{ticket,owner}});
  }
  // A redirect that takes a tab's own document to another origin: the address the browser is sent
  // to instead, or null when it may follow the redirect itself. One within the tab's origin (login
  // POST -> 302 -> /home, locale and trailing-slash redirects) stays an ordinary redirect on the
  // same realm; only a cross-origin one needs the toolbar's approval, a new epoch and cookie
  // provenance — and its method and body carried across, which a 307 promises the site.
  redirectChallenge(req,{windowId,status,location,from,body}) {
    if(!this.registry.isRealm || req.vtRole!=='auth' || req.headers['sec-fetch-mode']!=='navigate'
      || ![301,302,303,307,308].includes(status) || !location)return null;
    const tab=this.tabTokens.get(String(windowId||'').split('~')[1]);
    if(!tab || tab.physical!==req.vtRealm?.physical)return null;
    let destination;
    try {destination=new URL(location,from).href;if(new URL(destination).origin===tab.origin)return null;}catch{}
    try {
      const method=(status===303 && req.method!=='HEAD')||([301,302].includes(status)&&req.method==='POST')?'GET':req.method;
      const bodiless=['GET','HEAD'].includes(method),source=req.vtNavigation?req.vtNavigation.sourceOrigin:tab.origin;
      const challenge=this.navigations.capture({url:destination,method,body:bodiless?Buffer.alloc(0):body,
        contentType:bodiless?'':req.headers['content-type']||'',
        referer:this.redirectReferer(tab.referers.get(pageKey(from)),destination),
        sourceOrigin:tab.origin,tabId:tab.tabId,epoch:tab.epoch,initiatorOrigin:source,
        crossSiteRedirect:!!req.vtNavigation?.crossSiteRedirect||!sameSite(from,destination),
        redirectCount:(req.vtNavigation?.redirectCount||0)+1,
        originTaint:redirectTaint(req.vtNavigation?.originTaint||'same-origin',source,from,destination)});
      return tab.physical+'/__vt/navigation?id='+challenge;
    } catch {return tab.physical+'/__vt/navigation-error';}
  }
  // The referrer survives a redirect, cut to its origin when it goes to another site.
  redirectReferer(referer,destination) {
    try{return !referer||new URL(referer).origin===new URL(destination).origin?referer||null:new URL(referer).origin+'/';}catch{return null;}
  }
  closeTab({tabId,epoch}) {
    const tab=this.tabs.get(tabId);if(!tab || tab.epoch!==epoch)throw new Error('Stale tab');
    this.navigations.invalidateTab(tabId,-1);this.tabs.delete(tabId);this.tabTokens.delete(tab.token);
    for(const [ticket,entry] of this.tickets)if(entry.tabId===tabId)this.tickets.delete(ticket);
    for(const [key,items] of this.admissions){const live=items.filter(item=>item.tabId!==tabId);if(live.length)this.admissions.set(key,live);else this.admissions.delete(key);}
    return {closed:true};
  }
  async captureNavigation(req,res,parsed,tab,more={}) {
    try {
      const body=await this.bodyBudget.read(req,this.navigations.maxBytesPerTab);
      const challenge=this.navigations.capture({url:parsed.destUrl,method:req.method,body,
        contentType:req.headers['content-type']||'',referer:tab.quiet?null:refererSite(req.headers,this.registry,parsed.destUrl),sourceOrigin:tab.origin,tabId:tab.tabId,epoch:tab.epoch,...more});
      // The challenge page is served here, on the destination's realm, rather
      // than after a 303 to the tab's own realm: one round trip less on every
      // cross-site link. The toolbar accepts it from any realm of this user.
      this.challengePage(res,challenge,tab);
    } catch {deny(res,400);}
    return true;
  }
  challengePage(res,challenge,tab) {
    const nonce=crypto.randomBytes(20).toString('base64url'),now=Date.now();
    for(const [id,entry] of this.kept)if(entry.expires<now)this.kept.delete(id);
    this.kept.set(challenge,{lease:tab.lease??undefined,expires:now+300000,done:false,answer:null});
    const message=JSON.stringify({type:'vibetop-browser-navigation',challenge,tabId:tab.tabId,epoch:tab.epoch}).replace(/</g,'\\u003c');
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
      'Content-Security-Policy':`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors ${[this.parentOrigin,...this.trustedAncestors].join(' ')}`});
    res.end(`<meta charset="utf-8"><title>Opening page</title><script nonce="${nonce}">parent.postMessage(${message},${JSON.stringify(this.parentOrigin)});
(async()=>{for(let i=0;i<8;i++){const r=await fetch('/__vt/navigation-kept?id=${challenge}').catch(()=>null);
if(!r){await new Promise(f=>setTimeout(f,400));continue;}if(r.status===204)continue;

if(r.ok)setTimeout(()=>parent.postMessage({type:'vibetop-browser-kept',tabId:${JSON.stringify(tab.tabId)},epoch:${tab.epoch+1}},${JSON.stringify(this.parentOrigin)}),700);return;}})().catch(()=>{})</script>`);
  }
  // A link that turned out to be a file, or an empty answer, leaves the browser where it was: on the
  // challenge page, which stands in for the page the link was on. So that page asks, and the toolbar
  // then brings the real one back. A page that did arrive has replaced the asker, and no one hears.
  // It asks again when the request fails: WebKit drops a page's requests as soon as it starts to leave.
  awaitKept(res,id,lease) {
    const entry=this.kept.get(id);
    if(!entry||entry.lease!==lease)return deny(res);
    const answer=()=>{clearTimeout(timer);if(!res.destroyed){res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store'});res.end('kept');}};
    const timer=setTimeout(()=>{entry.answer=null;if(!res.destroyed){res.writeHead(204,{'Cache-Control':'no-store'});res.end();}},25000);timer.unref();
    res.once('close',()=>{clearTimeout(timer);if(entry.answer===answer)entry.answer=null;});
    if(entry.done)answer();else entry.answer=answer;
    return true;
  }
  keep(id) {const entry=this.kept.get(id);if(entry){entry.done=true;entry.answer?.();}}
  installHooks() {
    const registry = this.registry, gateway = this;
    // The door's proxy-URL policy, installed over the codec's name so that everything which
    // builds a proxy URL — Lite's `url()` and the old engine's own pipeline alike — goes
    // through it. It is a function Lite owns, and it is handed the codec to spell the answer
    // with, which is the one this process chose (`urls`, from the seam).
    urls.getProxyUrl = createRealmUrl({registry, session: this.session, urls});
    // Everything below patches the old engine's request pipeline, so the native path — which
    // answers requests through `serveNative()` instead — installs the policy and nothing else.
    // `nativeDoor` is the process's choice, and the constructor refuses a gateway whose engine
    // differs from it, so this is the same decision `this.native` makes further down.
    if (nativeDoor) return;
    const httpUtils=hammerhead('utils/http'),fetchBody=httpUtils.fetchBody;
    httpUtils.fetchBody=req=>gateway.replayBodies.has(req)?Promise.resolve(gateway.replayBodies.get(req)):fetchBody(req);
    const Context = hammerhead('request-pipeline/context');
    const transforms = hammerhead('request-pipeline/header-transforms/transforms');
    const DomProcessor=hammerhead('processing/dom');
    const processScriptElement=DomProcessor.prototype._processScriptElement;
    DomProcessor.prototype._processScriptElement=function(script,replacer) {
      if(this.adapter.getAttr(script,'type')?.trim().toLowerCase()==='importmap') {
        try {this.adapter.setScriptContent(script,rewriteImportMap(this.adapter.getScriptContent(script),replacer));}catch{}
        return;
      }
      return processScriptElement.call(this,script,replacer);
    };
    const contentInfo=Context.prototype.buildContentInfo;
    Context.prototype.buildContentInfo=function() {
      const result=contentInfo.call(this);
      if(this.contentInfo.isCSS)this.contentInfo.isScript=false;
      const challenge=!this.dest.isIframe && this.destRes.headers.location && gateway.redirectChallenge(this.req,{
        windowId:this.windowId,status:this.destRes.statusCode,location:this.destRes.headers.location,from:this.dest.url,body:this.reqBody});
      if(challenge) {this.vtRedirectChallenge=challenge;this.destRes.statusCode=303;}
      return result;
    };
    Context.prototype.getProxyOrigin = function() {
      if(registry.isRealm)return registry.realm(this.req.headers.origin)?.physical || 'null';
      return registry.byOrigin.get(this.dest.reqOrigin) || 'null';
    };
    const resolveInjectable = Context.prototype.resolveInjectableUrl;
    const toProxyUrl = Context.prototype.toProxyUrl;
    Context.prototype.toProxyUrl = function(url,...args) {
      if (this.isPage || this.isIframe) {
        const key=this.req.headers.host+'\0'+this.dest.url;
        if (!gateway.dependencies.has(key)) {
          if (gateway.dependencies.size >= 512) gateway.dependencies.delete(gateway.dependencies.keys().next().value);
          gateway.dependencies.set(key,new Set([new URL(this.dest.url).origin]));
        }
        try { gateway.dependencies.get(key).add(new URL(webUrl(url)).origin); } catch {}
      }
      return toProxyUrl.call(this,url,...args);
    };
    Context.prototype.resolveInjectableUrl = function(url) {
      // Two tables hold static injectables now: Lite's own bridge lives at the
      // door, the engine's bundles still behind it. Either way a static body is
      // addressed by its own etag; anything else is versioned by the document.
      const asset=gateway.proxy.routes.get('GET '+url);
      const etag=gateway.routes.etagFor(url) ?? (asset?.isStatic ? asset.handler.etag : undefined);
      if (etag) return resolveInjectable.call(this,url)+'?v='+etag;
      return resolveInjectable.call(this,url) + '?document=' + encodeURIComponent(this.dest.url)
        + '&cap=' + encodeURIComponent(registry.isRealm?registry.relay():gateway.relayCapability) + '&nested=' + (this.isIframe ? '1' : '0')
        + (this.isIframe && this.req.vtSource && authorizeChild(this.req.vtSource,this.req.vtRealm)?'&parent='+encodeURIComponent(this.req.vtSource.physical):'')
        + (registry.isRealm?'&windowId='+encodeURIComponent(this.windowId):'');
    };
    // Stock dispatch trusts descriptors and a shared mutable last-page Referer.
    // Only browser-supplied physical origin/referrer is authoritative here.
    const dispatch = Context.prototype.dispatch;
    Context.prototype.dispatch = function(...args) {
      const result = dispatch.apply(this,args);
      if (!result) return false;
      this.dest.reqOrigin = this.req.vtNavigation?.sourceOrigin || requestOrigin(this.req.headers,registry);
      this.dest.referer = undefined;
      const ref = this.req.headers.referer;
      if(this.req.vtNavigation) {
        if(this.req.vtNavigation.sourceOrigin)this.dest.referer=this.req.vtNavigation.sourceOrigin+'/';
      } else if (ref) {
        const parsed = urls.parseProxyUrl(ref);
        try {
          if (parsed && registry.verify(new URL(ref).host,webUrl(parsed.destUrl)))
            this.dest.referer = new URL(parsed.destUrl).origin === this.dest.domain ? parsed.destUrl : new URL(parsed.destUrl).origin + '/';
          else if (registry.original(ref)) this.dest.referer = registry.original(ref) + '/';
        } catch {}
      }
      const session = Object.create(this.session);
      session.cookies = cookieView(registry.isRealm?gateway.jar(this.req.vtRealm):this.session.cookies, {role:this.req.vtRole,credentials:this.dest.credentials,
        sourceOrigin:this.dest.reqOrigin,targetOrigin:this.dest.domain,method:this.req.method,
        sameSiteContext:this.req.vtCookieContext,
        navigation:registry.isRealm ? !!this.req.vtNavigation : !this.dest.isIframe && this.req.headers['sec-fetch-mode'] === 'navigate'});
      this.session = session;
      return true;
    };
    Context.prototype._applyClientSyncCookie = function() {
      if (this.req.vtRole !== 'auth') return;
      for (const value of this.parsedClientSyncCookie?.actual || []) {
        if (value.isClientSync && value.sid === this.session.id && !value.httpOnly) {
          if (value.secure && !this.dest.url.startsWith('https:')) continue;
          if (value.sameSite === 'none' && !value.secure) continue;
          if(this.req.vtRealm && cookieContext(this.req.vtRealm)==='none' && value.sameSite!=='none')continue;
          this.session.cookies._set(this.dest.url,new (toughCookieFor(this.engine)).Cookie({...value,
            domain:value.hostOnly ? undefined : value.domain}),true);
        }
      }
    };
    // Do not let the stock global pending queue copy cookies into another site.
    gateway.session.takePendingSyncCookies = () => [];
  }
  installCors() {
    // Every rule below is a patch of the old engine's transform tables. The native path makes
    // the same decisions in `native-request.cjs` instead, so a native-mode process neither
    // patches those tables nor resolves the old engine to boot.
    if (nativeDoor) return;
    const transforms = hammerhead('request-pipeline/header-transforms/transforms');
    const location=transforms.responseTransforms.location;
    transforms.responseTransforms.location=(value,ctx)=>ctx.vtRedirectChallenge || location(value,ctx);
    transforms.forcedRequestTransforms.cookie = (_value,ctx) => ctx.session.cookies.getHeader(ctx.dest) || undefined;
    transforms.forcedRequestTransforms['sec-fetch-site'] = (_value,ctx) =>
      navigationFetchSite(ctx.req.vtNavigation,ctx.dest.reqOrigin,ctx.dest.domain);
    transforms.requestTransforms['sec-fetch-dest'] = (value,ctx) =>
      ctx.req.vtFrameElement || mainFrameFetchDest(value,ctx.req.headers['sec-fetch-mode'],ctx.dest.isIframe);
    transforms.requestTransforms['proxy-authorization'] = () => undefined;
    // The engine decodes gzip, deflate and br to rewrite a body, and zstd where
    // Node's zlib has it (zstd-patch.cjs), so the browser's own Accept-Encoding
    // goes out unchanged. Without zstd support a site that took it (Cloudflare's
    // challenge page) came back undecodable, a blank tab.
    const zstd=require('./zstd-patch.cjs').zstdSupported();
    transforms.requestTransforms['accept-encoding'] = value =>
      value === undefined || zstd ? value : String(value).split(',').map(part => part.trim()).filter(part => part && !/^zstd(\s*;.*)?$/i.test(part)).join(', ') || 'identity';
    transforms.requestTransforms.range = playlistRange;
    const setCookie=transforms.forcedResponseTransforms['set-cookie'].vtEngine||transforms.forcedResponseTransforms['set-cookie'];
    transforms.forcedResponseTransforms['set-cookie'] = Object.assign((value,ctx) =>
      realmSyncCookies(setCookie(value,ctx),this.registry.isRealm?ctx.req.vtRealm:null,ctx.req.headers.cookie),{vtEngine:setCookie});
    transforms.forcedRequestTransforms.origin = (_value,ctx) =>
      ctx.req.headers.origin || (ctx.req.vtNavigation && ctx.req.method==='POST') ? (ctx.req.vtNavigation?.originTaint && ctx.req.vtNavigation.originTaint!=='same-origin'?'null':ctx.dest.reqOrigin) : undefined;
    transforms.responseTransforms['access-control-allow-origin'] = (value,ctx) => {
      if (value === '*') return '*';
      return value === ctx.dest.reqOrigin ? ctx.getProxyOrigin() : undefined;
    };
    transforms.responseTransforms['x-frame-options'] = () => undefined;
    transforms.responseTransforms['referrer-policy'] = () => 'strict-origin-when-cross-origin';
    // The embed sandbox is enforced even if content discovers an unrewritten URL.
    transforms.forcedResponseTransforms['content-security-policy'] = (_value,ctx) =>
      ctx.req.vtWorkerCsp || framePolicies(ctx.destRes.headers,ctx.dest.url,this.registry,this.parentOrigin,this.trustedAncestors)
        .map(policy=>policy+'; sandbox allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-pointer-lock');
    transforms.forcedResponseTransforms['cache-control'] = (value,ctx) => {
      if(ctx.req.vtRole === 'relay' || ctx.req.vtAnonymous)return 'no-store';
      if(!this.registry.isRealm)return 'private, no-cache';
      return realmCacheControl(value,{document:!!(ctx.isPage || ctx.isIframe || ctx.isWebSocket || ctx.dest.isEventSource)});
    };
  }
  gate(req,res,upgrade = false) {
    // A CORS preflight is the one browser request that arrives with the cookie jar closed:
    // the Fetch spec sends it with credentials mode `same-origin`, so across realm hosts it
    // carries no Lite identity — and a refused preflight kills the credentialed request
    // behind it before that request is ever sent (measured on the deployed door 2026-12-30:
    // Google's `$rpc` POSTs, forced to preflight by their content-type, died at the ingress'
    // 401 while their simple-request cousins on the same page worked). nginx lets exactly
    // this shape through (`auth_request` off for OPTIONS) and the door answers it here,
    // before the identity gate it cannot satisfy. `Access-Control-Request-Headers` is a
    // forbidden header — no page script can write it — so Origin+method together is
    // reliably the browser's own preflight and never a page's own OPTIONS call. The answer
    // decides nothing: it names only what the tab asked about, in the realm currency the
    // tab wrote; the actual request still has to carry full identity, pass the gate, and
    // bring back the site's own CORS answer before the page can read a byte.
    const preflight = req.method === 'OPTIONS' && req.headers.origin && req.headers['access-control-request-method'];
    let ingressRole;
    if(this.ingressIdentity && !preflight) {
      const identity=Object.fromEntries(['uid','profile','epoch','lease','relay','expires'].map(key=>[key,req.headers['x-vt-browser-'+key]]));
      ingressRole=req.headers['x-vt-browser-role'];
      if(!this.validIngress(identity)||!['auth','relay','entry'].includes(ingressRole))return deny(res,401);
      try{this.leases.track(identity.lease,Number(identity.expires),req.socket,res);}catch{return deny(res,401);}
      req.vtRelayCapability=identity.relay;req.vtLease=identity.lease;
    }
    const physical = this.registry.protocol+'//'+req.headers.host;
    let location; try { location = new URL(req.url,physical); } catch { return deny(res,400); }
    const parsed = urls.parseProxyUrl(physical+req.url);
    // Fetch Metadata names the element. To every rule here `<frame>` is an iframe, and so are `<object>`
    // and `<embed>` where the engine marks their addresses as one; the site is told what the browser said.
    const element=req.headers['sec-fetch-dest'];
    const framed=!!parsed && !!urls.parseResourceType(parsed.resourceType).isIframe;
    if(req.headers['sec-fetch-mode']==='navigate' && framed && (element==='frame' || (this.native && ['object','embed'].includes(element)))) {
      req.vtFrameElement=element;req.headers['sec-fetch-dest']='iframe';
    } else if(this.native && req.headers['sec-fetch-mode']==='no-cors' 
      && (['object','embed'].includes(element) || (framed && element==='image'))) {
      // What the browser shows as a picture it does not navigate to. (WebKit calls that `image` itself.)
      req.vtFrameElement=element;req.headers['sec-fetch-dest']='image';
    }
    if(this.registry.isRealm) {
      if(parsed && !upgrade && this.bindChildFrame(req,res,physical,parsed))return true;
      if(parsed) {
        try{this.registry.recover(req.headers.host,webUrl(parsed.destUrl),parsed.windowId);}catch{return deny(res);}
      }
      req.vtRealm=this.registry.realm(physical);
      if(req.vtRealm && this.clearTimes.any)this.dropCleared(req);
      req.vtWindowId=parsed?.windowId || urls.parseProxyUrl(req.headers.referer)?.windowId || location.searchParams.get('windowId');
      if(!req.vtRealm)return deny(res,421);
    }
    if (!this.registry.original(physical)) {
      let referer;try{referer=urls.parseProxyUrl(req.headers.referer);}catch{}
      const candidates=[parsed?.destUrl,location.searchParams.get('document'),referer?.destUrl,
        this.tickets.get(location.searchParams.get('ticket'))?.url];
      for(let candidate of candidates) {
        try {candidate=urls.parseProxyUrl(candidate)?.destUrl || candidate;}catch{}
        if(candidate && this.registry.verify(req.headers.host,webUrl(candidate))) {this.registry.register(webUrl(candidate));break;}
      }
      if (!this.registry.original(physical)) return deny(res,421);
    }
    if (preflight) {
      // The realm host has been read as one of this door's by now; that is all the identity
      // an empty answer needs. `no-store` keeps a shared cache from holding the grant, and
      // the `Vary` names the three headers this reply was built from.
      res.writeHead(204, {'Cache-Control': 'no-store', 'Access-Control-Max-Age': '600',
        'Access-Control-Allow-Origin': req.headers.origin, 'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Methods': req.headers['access-control-request-method'],
        'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '',
        'Vary': 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers'});
      res.end(); return true;
    }
    if (location.pathname === '/__vt/entry' && !upgrade && req.method === 'GET') {
      const ticket = location.searchParams.get('ticket');
      const entry = this.tickets.get(ticket);
      let fromParent = false;
      try { fromParent = new URL(req.headers.referer).origin === this.parentOrigin; } catch {}
      if (!entry || entry.host !== req.headers.host || entry.expires < Date.now()
          || (this.registry.isRealm && this.tabs.get(entry.tabId)?.epoch!==entry.epoch)
          || (this.ingressIdentity && (entry.lease!==req.vtLease || !['auth','entry'].includes(ingressRole)))
          || !fromParent || req.headers['sec-fetch-dest'] !== 'iframe') return deny(res);
      this.tickets.delete(ticket);
      if(this.registry.isRealm) {
        const key=new URL(entry.url).href;
        for(const [url,items] of this.admissions){const live=items.filter(item=>item.expires>Date.now());if(live.length)this.admissions.set(url,live);else this.admissions.delete(url);}
        this.admissions.set(key,[...(this.admissions.get(key)||[]),{referer:entry.referer,revisit:entry.revisit,sourceOrigin:entry.sourceOrigin,execution:entry.execution,tabId:entry.tabId,epoch:entry.epoch,crossSiteRedirect:entry.crossSiteRedirect,redirectCount:entry.redirectCount,originTaint:entry.originTaint,expires:Date.now()+120000}]);
      }
      const headers={'Location':entry.url,'Cache-Control':'no-store','Referrer-Policy':'strict-origin-when-cross-origin'};
      if(!this.ingressIdentity)headers['Set-Cookie']=`${this.cookieName}=${this.authority.sign('auth',86400)}; Domain=${this.registry.domain}; Path=/; HttpOnly; SameSite=Lax; Priority=High; Max-Age=86400${this.registry.protocol === 'https:' ? '; Secure' : ''}`;
      res.writeHead(303,headers);
      res.end();return true;
    }
    const cookie = uniqueCookie(req.headers.cookie,this.cookieName);
    const auth = this.ingressIdentity?ingressRole==='auth':cookie && this.authority.verify(cookie,'auth');
    const cap = (this.registry.isRealm?String(parsed?.windowId||'').split('~')[2]:parsed?.sessionId) || location.searchParams.get('cap');
    const relay = this.ingressIdentity?ingressRole==='relay':this.authority.verify(cap,'relay');
    if (!auth && !relay) return deny(res,401);
    if (String(req.headers.cookie || '').split(';').filter(x=>x.trim().startsWith(this.cookieName+'=')).length > 1) return deny(res);
    req.vtRole = auth ? 'auth' : 'relay';
    if(location.pathname==='/__vt/navigation-error')return deny(res,502);
    if(location.pathname==='/__vt/navigation-kept') {
      if(!auth||req.method!=='GET'||req.headers['sec-fetch-site']!=='same-origin')return deny(res);
      return this.awaitKept(res,location.searchParams.get('id'),req.vtLease);
    }
    if(location.pathname==='/__vt/navigation') {
      const record=this.navigations.pending.get(location.searchParams.get('id')),tab=record&&this.tabs.get(record.tabId);
      if(!auth||req.method!=='GET'||req.headers['sec-fetch-dest']!=='iframe'||req.headers['sec-fetch-mode']!=='navigate'
        ||!tab||tab.physical!==physical||tab.epoch!==record.epoch||record.state!=='CAPTURED'
        ||(this.ingressIdentity && tab.lease!==req.vtLease))return deny(res);
      this.challengePage(res,record.challenge,tab);return true;
    }
    // Headers supplied by the network client never become upstream credentials.
    for (const name of Object.keys(req.headers)) {
      if (/^(?:x-vt-|cf-|x-forwarded-|x-original-)/.test(name)
          || ['is-api-request','forwarded','x-real-ip','true-client-ip','cdn-loop'].includes(name)) delete req.headers[name];
    }
    if (parsed) {
      if (parsed.sessionId !== this.session.id || !this.registry.verify(req.headers.host,webUrl(parsed.destUrl))) return deny(res);
      // Google ties a carried sign-in to the device it was established on and
      // treats the same session served under a phone's mobile UA as a hijack:
      // it forces an interactive sign-in ("this browser or app may not be
      // secure") that a rewriting proxy cannot complete, so Gmail is unusable
      // from the phone even though the desktop works. The full Browser (where
      // the session lives) and the user's Mac both present a desktop UA, which
      // Google accepts. Pin Google-owned hosts to one desktop UA so every
      // device the user reaches Google through looks like the same accepted
      // desktop browser. See docs/design-decisions.md.
      try {
        if (isGoogleHost(new URL(webUrl(parsed.destUrl)).hostname)) {
          req.headers['user-agent'] = GOOGLE_PINNED_UA;
          for (const hint of GOOGLE_CLIENT_HINTS) delete req.headers[hint];
        }
      } catch {}
      // Ad blocker (network): refuse a known ad/tracker host so the subresource
      // never loads. The page the user opened is left alone, with what it loads
      // from its own site (amplitude.com is a site as well as a tracker), and never a Google-owned host (adblock.blocks guards the
      // whole Google family, so the carried session and YouTube video survive).
      if (this.adblock && !upgrade) {
        try {
          if (this.isAd(req,parsed)) {
            // What a page asks for by `fetch` or XHR fails, as with every ad blocker sites know. An empty
            // answer is neither data nor an error: Adobe's visitor library waited 30 s on it, and
            // foxnews.com's player with it. YouTube asks for its ad ID every two minutes and is content
            // with nothing; so are scripts and pictures, where a failure brings up "turn off your blocker".
            if (req.headers['sec-fetch-mode'] === 'cors' && req.headers['sec-fetch-dest'] === 'empty'
              && !new URL(webUrl(parsed.destUrl)).pathname.startsWith('/pagead/id')) return deny(res);
            const headers = {'Cache-Control': 'no-store'};
            if (req.headers.origin) Object.assign(headers, {'Access-Control-Allow-Origin': req.headers.origin,
              'Access-Control-Allow-Credentials': 'true', 'Vary': 'Origin'});
            if (req.method === 'OPTIONS') Object.assign(headers, {'Access-Control-Allow-Methods': req.headers['access-control-request-method'] || 'GET',
              'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '', 'Access-Control-Max-Age': '600'});
            res.writeHead(204, headers); res.end(); return true;
          }
        } catch {}
      }
      if(urls.parseResourceType(parsed.resourceType).isWorkerModule && parsed.resourceType!==urls.getResourceTypeString({isScript:true,isWorkerModule:true}))return deny(res);
      if(upgrade!==!!urls.parseResourceType(parsed.resourceType).isWebSocket)return deny(res);
      if(upgrade && !this.registry.isRealm && !this.registry.original(req.headers.origin))return deny(res);
      req.vtCacheKey=scriptCacheKey({physical,sessionId:this.session.id,windowId:parsed.windowId,
        resourceType:parsed.resourceType,charset:parsed.charset,destination:parsed.destUrl,
        relay:req.vtRelayCapability||this.relayCapability});
      req.vtCacheTab=cacheTab(parsed.windowId);
      // WebKit sends no Fetch Metadata with a synchronous XHR, and the Referer it does send is the
      // browser's own word that this realm's document asked. Not for a navigation, which a browser
      // too old for the headers would also send bare: that one asks for `text/html`.
      // From another site's page (intel.com reading its image host) it is the `Origin` that says who asks.
      if(this.registry.isRealm && !upgrade && urls.parseResourceType(parsed.resourceType).isAjax
        && !Object.keys(req.headers).some(name=>name.startsWith('sec-fetch-')) && !/text\/html/i.test(req.headers.accept||'')) {
        let own=false;try{own=new URL(req.headers.referer).origin===physical;}catch{}
        // Nor does it with a request a second site redirected to a third (the pieces of cbsnews.com's live
        // video). That one's `Origin` is `null`, as the standard has it, and the Referer names the page.
        const asker=req.headers.origin==='null' ? req.headers.referer : req.headers.origin;
        const from=!own && ['GET','HEAD'].includes(req.method) && asker && req.headers.origin && req.headers.origin!==physical && this.registry.original(asker);
        if(own ? auth : from)Object.assign(req.headers,{'sec-fetch-mode':'cors','sec-fetch-dest':'empty','sec-fetch-site':own?'same-origin':'same-site'});
      }
      if(this.registry.isRealm) {
        let parent=false;try{parent=new URL(req.headers.referer).origin===this.parentOrigin;}catch{}
        const key=new URL(physical+req.url).href,items=this.admissions.get(key)||[];
        const candidate=parent && items.find(item=>item.expires>Date.now() && this.tabs.get(item.tabId)?.epoch===item.epoch);
        const tab=this.tabTokens.get(String(parsed.windowId||'').split('~')[1]);
        const source=sourceRecord(req.headers,req.vtRealm,this.registry.realms);
        let tabOwnNavigation=false;
        if(!upgrade && !candidate && req.headers['sec-fetch-mode']==='navigate' && req.headers['sec-fetch-dest']==='iframe'
          && !urls.parseResourceType(parsed.resourceType).isIframe && source?.origin!==new URL(parsed.destUrl).origin) {
          const leaseOk=!this.ingressIdentity || tab?.lease===req.vtLease;
          if(auth && tab?.physical===source?.physical && leaseOk && authorizeResource(source,req.vtRealm))return this.captureNavigation(req,res,parsed,tab);
          // A toolbar-initiated top-level navigation has no content realm as its
          // source: its referer is the trusted parent (toolbar) origin, so
          // sourceRecord returns null. When the opened page server-redirects,
          // the one-shot admission was spent on the first hop, so this follow
          // arrives without a candidate. If the redirect stayed on the tab's
          // own realm it is the tab loading its own site -- allow it. If it
          // crossed origin, capture it for the toolbar's approval, exactly as a
          // content-initiated cross-origin navigation would be. Gmail needs
          // both: "/" -> "/mail/u/0/" (same realm) and the passive
          // accounts.google.com sign-in bounce (cross origin, same site).
          else if(auth && parent && !source && tab && leaseOk) {
            if(tab.physical===physical)tabOwnNavigation=true;
            else return this.captureNavigation(req,res,parsed,tab);
          }
          // A link that names no referrer (`rel="noreferrer"`, `Referrer-Policy: no-referrer`) leaves for
          // another site with nothing to prove its page by. The address holds this tab's own secret and
          // the toolbar still has to approve, so it may go, as a stranger: another site's cookies rules.
          else if(auth && !source && !req.headers.referer && req.method==='GET' && req.headers['sec-fetch-site']==='same-site' && tab && leaseOk && tab.physical!==physical)
            return this.captureNavigation(req,res,parsed,tab,{crossSiteRedirect:true});
          else return deny(res);
        }
        let grant=null;
        if(!upgrade && !candidate && req.headers['sec-fetch-mode']==='navigate' && req.headers['sec-fetch-dest']==='iframe') {
          const found=this.frameGrants.get(key);
          if(found && found.expires>Date.now() && (!this.ingressIdentity || found.lease===req.vtLease)){grant=found;this.frameGrants.delete(key);}
        }
        const decision=authorizeRequest(req.headers,req.vtRealm,this.registry.realms,{approvedMain:!!candidate||!!grant||tabOwnNavigation,websocket:upgrade,workerModule:this.native||!!urls.parseResourceType(parsed.resourceType).isWorkerModule,opaque:this.native});
        if(!decision.allowed) {
          // The four headers the decision read, because a 403 with no source header is the one
          // refusal this door gives that cannot be reproduced from the address bar: the URL is
          // fine, the request that carried it was not.
          if(process.env.VT_BROWSER_DIAGNOSTICS==='1')console.error('Browser gate refused',JSON.stringify({
            origin:req.headers.origin,site:req.headers['sec-fetch-site'],mode:req.headers['sec-fetch-mode'],
            dest:req.headers['sec-fetch-dest'],referer:req.headers.referer,dest_url:parsed.destUrl}));
          return deny(res);
        }
        req.vtSource=decision.source||grant?.source||null;
        if(grant&&grant.origin&&req.headers.origin==='null')req.vtPostedFrom=grant.origin;
        if(candidate && decision.navigation) {
          req.vtNavigation=candidate;items.splice(items.indexOf(candidate),1);
          if(!items.length)this.admissions.delete(key);
          if(candidate.execution) {
            let replay;try{replay=this.navigations.dispatch(candidate.execution.ticket,candidate.execution.owner);}catch{return deny(res);}
            req.method=replay.method;req.vtChallenge=replay.id;
            if(replay.contentType)req.headers['content-type']=replay.contentType;
            req.headers['content-length']=String(replay.body.length);
            this.replayBodies.set(req,replay.body);
            res.once('close',()=>{this.navigations.complete(replay.id);this.replayBodies.delete(req);});
          }
        }
        req.vtCookieContext=cookieContext(req.vtRealm);
        if(decision.sandboxed)req.vtSandboxed=true;
        if(decision.anonymous){req.vtAnonymous=true;req.vtCookieContext='none';req.vtNoCookies=decision.cookies===false;}
        if(req.vtNavigation && (req.vtNavigation.crossSiteRedirect || (req.vtNavigation.sourceOrigin && !sameSite(req.vtNavigation.sourceOrigin,parsed.destUrl))))
          req.vtCookieContext=['GET','HEAD'].includes(req.method)?'lax':'none';
      }
      if(req.headers['sec-fetch-dest']==='worker')req.vtWorkerCsp=this.workerPolicy();
      if(urls.parseResourceType(parsed.resourceType).isWorkerModule) {
       if(!this.registry.isRealm)return deny(res);
       try {
        if(req.headers['sec-fetch-mode']==='navigate')return deny(res);
        req.vtWorkerCsp=this.workerPolicy();
        const uploaded=uploadedModuleId(parsed.destUrl,req.vtRealm.origin);
        if(uploaded) {
          if(req.method!=='GET' || req.headers['sec-fetch-dest']!=='worker')return deny(res);
          this.serveWorker(req,res,uploaded).catch(()=>res.destroy());return true;
        }
        const kind=urls.getResourceTypeString({isScript:true,isWorkerModule:true});
        const owner=this.registry.map(req.vtRealm.context.documentOrigin,{resourceType:kind,windowId:parsed.windowId});
        const runtime=workerModule().runtimeUrl(owner.physical,parsed.sessionId,parsed.windowId);
        req.vtProcessModule=(script,replacer)=>workerModule().processModule(script,url=>replacer(url,kind,'utf-8'),runtime,parsed.destUrl);
        req.vtCacheKey=scriptCacheKey({physical,sessionId:this.session.id,windowId:parsed.windowId,
          resourceType:kind,charset:'utf-8',destination:parsed.destUrl,relay:parsed.windowId.split('~')[2]})+'\0'+workerModule().revision;
        req.vtCacheTab=cacheTab(parsed.windowId);
       } catch {return deny(res);}
      }
      if (!upgrade && (!req.headers['sec-fetch-mode'] || !req.headers['sec-fetch-dest'])) return deny(res);
      if (req.headers['sec-fetch-mode'] === 'navigate') {
        if ((!auth && !req.vtSandboxed) || req.headers['sec-fetch-dest'] !== 'iframe') return deny(res);
      }
      if (!auth && !req.vtSandboxed && ['document','iframe','object','embed','serviceworker'].includes(req.headers['sec-fetch-dest'])) return deny(res);
      return false;
    }
    if(location.pathname==='/__vt/worker') {
      if(upgrade || !auth || !this.registry.isRealm || req.vtRealm.resourceOnly
        || sourceRecord(req.headers,req.vtRealm,this.registry.realms)?.physical!==physical)return deny(res);
      // WebKit omits Fetch Metadata on synchronous XHR. Exact browser-set
      // Origin still proves this POST came from the current document realm.
      if(req.method==='POST' && req.headers.origin===physical
        && (!req.headers['sec-fetch-dest']||req.headers['sec-fetch-dest']==='empty'))return false;
      if(req.method==='GET' && req.headers['sec-fetch-dest']==='worker')return false;
      return deny(res);
    }
    if (upgrade || req.method !== 'GET') return deny(res);
    // Our client bundle joins the static engine scripts rather than the `?document=` list
    // below: it is the same bytes for every tab (cache-busted by content hash) and carries no
    // per-document state, so — like `/__vt/bridge.js` — it needs no document proof to be read.
    // The realm host in front of it was already verified above; the path is the only new fact.
    // `workerModule().runtimePath` is a hash of the old engine's worker bundle, so asking for it
    // resolves the engine: on the native path that bundle has no route to match it (see the
    // constructor), and a native-only host must be able to read its own client bundle without
    // ever naming the engine's.
    const staticPaths = [nativeDoor?null:workerModule().runtimePath,'/__vt/bridge.js','/hammerhead.js','/rammerhead.js','/worker-hammerhead.js','/transport-worker.js',
      // The client bundle and its config travel together: neither is per-document state the
      // caller has to prove, both are read from the realm the request arrived on.
      clientBundlePath,clientConfigPath,rewriterPath];
    if (staticPaths.includes(location.pathname)) return false;
    // A sandboxed frame's own page code: the capability stands for the cookie its browser holds back,
    // the referer still has to name this realm, and `nested` means it is told nothing about the tab.
    const frameConfig=nativeDoor && this.registry.isRealm && location.pathname==='/__vt/client.js' && location.searchParams.get('nested')==='1';
    if (!auth && !frameConfig) return deny(res);
    if(this.registry.isRealm && req.vtRealm.resourceOnly)return deny(res);
    if (['/__vt/map','/__vt/origin','/__vt/message-target'].includes(location.pathname)) {
      if(this.registry.isRealm) {
        if(sourceRecord(req.headers,req.vtRealm,this.registry.realms)?.physical!==physical)return deny(res);
        return false;
      }
      if (requestOrigin(req.headers,this.registry) !== this.registry.original(physical)) return deny(res);
      return false;
    }
    if (['/task.js','/iframe-task.js','/__vt/client.js'].includes(location.pathname)) {
      // Script inclusion is not subject to CORS. A task script contains this
      // document's non-HttpOnly cookies, so another physical origin cannot load it.
      if(this.registry.isRealm) {
        const source=sourceRecord(req.headers,req.vtRealm,this.registry.realms);
        // A frame that cannot say who it is shows the address it was served at: the context in it is signed.
        let shown=false;
        if(frameConfig && !source && !req.headers.origin && !req.headers.referer)
          try{this.registry.recover(req.headers.host,webUrl(location.searchParams.get('document')),location.searchParams.get('windowId'));shown=true;}catch{}
        if(source?.physical!==physical && !shown)return deny(res);
      } else if (requestOrigin(req.headers,this.registry) !== this.registry.original(physical)) return deny(res);
      const document = location.searchParams.get('document');
      if (!document || !this.registry.verify(req.headers.host,document)) return deny(res);
      req.headers.referer = this.url(document);
      return false;
    }
    return deny(res); // Never use Hammerhead's arbitrary-path Referer fallback.
  }
  async listen(socketOrPort = 0) {
    await new Promise((resolve,reject) => {
      this.server.once('error',reject);
      if (typeof socketOrPort === 'object') this.server.listen(socketOrPort,resolve);
      else if (typeof socketOrPort === 'string') this.server.listen(socketOrPort,resolve);
      else this.server.listen(socketOrPort,'127.0.0.1',resolve);
    });
    if (typeof socketOrPort === 'string') fs.chmodSync(socketOrPort,0o600);
    return this.server.address();
  }
  async close() {
    this.leases.close();
    clearInterval(this.collectionTimer);
    // First, because what follows waits on sockets and the unit may be killed meanwhile.
    try { this.cookieStore.close(); } catch (error) { console.error('Cookie profile was not saved: '+error.message); }
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
    // The native path's own sockets are keep-alive tunnels to the egress: nothing else
    // destroys them, and a process that is trying to exit should not wait for an idle one.
    await this.rewriteCache?.close();
    if (this.nativeUpstream) await this.nativeUpstream.close();
  }
}
module.exports = {BrowserGateway, BRIDGE_FILES};
