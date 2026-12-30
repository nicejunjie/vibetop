'use strict';
// The native door's session and its cookie jar — plus the two objects the old engine's boot
// built that this path never reads, standing in for them by name.
//
// WHY THIS EXISTS RATHER THAN BUILDING HAMMERHEAD'S SESSION ANYWAY
//
// `gateway.cjs`'s constructor built three old-engine objects — hammerhead's `Session`, `Proxy`
// and `JSMemCache` — before the first request could arrive, and on the native path almost
// nothing built there is ever read. `serveNative()` asks the session for its **id** (the one
// every proxy URL carries) and its cookie **jar**, `serveNativeUpgrade()` asks the same jar for
// a socket's `Cookie` line, `CookieStore` asks that jar to serialise, and `login-import.cjs`
// finds and puts cookies in it. Nothing asks `this.proxy` anything at all. That is the whole
// surface, and it is Lite's to own. Building the old engine's objects anyway is what made a host without rammerhead
// *unable to start* a native door: `require('rammerhead/package.json')` threw in the
// constructor, before the milestone's first page (docs/plans/browser-lite-engine.md, "First
// milestone (deliberately tiny)").
//
// THE JAR SPEAKS TOUGH-COOKIE BECAUSE THAT IS THE FORMAT ALREADY ON DISK
//
// hammerhead's `Cookies` class is a wrapper around a `tough-cookie` `CookieJar`, and what
// `CookieStore` has always written to the profile is that jar's own JSON —
// `{"version":"tough-cookie@4.1.3","storeType":"MemoryCookieStore",…}`. A jar built on the same
// `tough-cookie` the old engine already uses (the seam's `toughCookie('native')`, pinned to the
// version hammerhead resolves) is byte-compatible with whatever the other engine left behind:
// no data migration, in either direction, which `native-session.test.cjs` proves by loading a
// jar saved by hammerhead's class and handing one back to it. The methods the door calls keep
// hammerhead's answers, including the two quirks a site can hit — a `Domain=localhost` cookie
// on localhost loses its domain (hammerhead GH-1491), and a `Set-Cookie` line over 4096 bytes
// is dropped rather than truncated — and the store-level synchrony `CookieStore` and
// `login-import.cjs` were written against: tough-cookie's *jar* has no
// `getAllCookiesSync`/`putCookieSync`/`removeCookieSync` (4.1.3 answers those on the store),
// so these calls go to the `MemoryCookieStore` exactly as hammerhead's `_syncWrap` did.
//
// WHAT THE DOOR DOES WITH AN UPGRADE, NAMED
//
// `NativeProxy` is the native path's `this.proxy`, and it proxies nothing: an admitted upgrade
// is answered by `gateway.serveNativeUpgrade()` over `native-websocket.cjs`, which dials the
// site through the guarded egress and pipes the socket, so neither of the two methods the old
// engine's `Proxy` is called by is ever called here. They remain, and they throw by name,
// because that is the difference between a mis-wiring and a silent second answer: had
// `receive()` gone on routing upgrades to `this.proxy` after growing its own answer, the door
// would have replied `501` to every socket on a path that can carry one, and only a test that
// opens a real WebSocket would notice.
//
// WHAT IS DELIBERATELY NOT HERE
//
// No request pipeline — the door answers requests itself (`serveNative()`). No rewrite or
// js-cache state (`JSMemCache` exists for the old engine's script processing). No hammerhead
// `Session` vocabulary the native path never reads: `prependScripts`, `getTaskScript`,
// `requestHookEventProvider`, `handleServiceMessage`, `disableHttp2`,
// `setExternalProxySettings`, `handlePageError` and `pageLoadCount` stay the old engine's
// business, and `gateway.cjs` asks for them on the hammerhead path only. No per-context cookie
// views: `cookieView()` wraps a jar for the old engine's task script and request pipeline, and
// the native path has no use for one yet.

const {toughCookie: toughCookieFor} = require('./engine-choice.cjs');

// hammerhead's own limits and quirks, reproduced rather than re-decided:
// `session/cookie-limit.js` is RFC 6265's per-cookie budget, and `_isLocalHostDomain` is the
// pair of names for which `Domain=` may equal the host itself.
const COOKIE_BYTES_LIMIT = 4096;
const isLocalHostDomain = domain => domain === 'localhost' || domain === '127.0.0.1';

// hammerhead's `parseUrl(url).hostname`, for the one place `_set` consults it. The native path
// passes a destination string; the `{hostname,pathname}` shape its `setByClient` used stays
// accepted, so a caller written against the old class keeps working.
function hostnameOf(url) {
  if (url && typeof url === 'object') return url.hostname;
  try { return new URL(url).hostname; } catch { return undefined; }
}

class NativeCookieJar {
  constructor({toughCookie} = {}) {
    this.tough = toughCookie || toughCookieFor('native');
    // Named for the property hammerhead's class exposes, because `cookie-policy.cjs`'s
    // `cookieView()` reaches through it — on the hammerhead path today, and free here tomorrow.
    this._cookieJar = new this.tough.CookieJar();
  }
  // hammerhead's `_syncWrap`, over the store: `MemoryCookieStore` answers synchronously, and
  // the jar has no sync variants of these four, so the store is the door both classes share.
  _storeSync(method,...args) {
    let error,result;
    this._cookieJar.store[method](...args,(err,resolved) => { error=err; result=resolved; });
    if(error) throw error;
    return result;
  }
  // `jar._set(destUrl, lines, false)` feeds the jar a site's answer and hands back the cookies
  // it stored — `native-cookie.cjs` mirrors exactly those, so a line the jar refused (too long,
  // unparseable) is mirrored with what the jar kept, or not at all. `isClient` is the page's
  // fold: the value is already a `Cookie`, and may be a tombstone (empty value, past expiry),
  // which tough-cookie applies as a removal while still returning it.
  _set(url,cookies,isClient) {
    const stored=[];
    for(const line of Array.isArray(cookies)?cookies:[cookies]) {
      let cookie=line;
      if(!isClient) {
        if(String(line).length>COOKIE_BYTES_LIMIT) continue;
        cookie=this.tough.Cookie.parse(line,{loose:true});
        if(!cookie) continue;
      }
      if(isLocalHostDomain(cookie.domain)&&(isClient||hostnameOf(url)===cookie.domain)) cookie.domain='';
      const storedCookie=this._cookieJar.setCookieSync(cookie,url,{http:!isClient,ignoreError:true,loose:true});
      if(storedCookie) stored.push(storedCookie);
    }
    return stored;
  }
  // What the jar holds for an address, as cookies rather than as a header line: the same set the
  // site would be sent (domain, path and expiry matched by tough-cookie itself, HttpOnly included
  // because the *site* reads those — `native-cookie.cjs` filters them out for the page). The page's
  // view and the site's header are asked of the same jar, which is the point: a document's own
  // browser-side copy is a cache of this store, and a document response is the one moment the door
  // can refill it (`gateway.cjs`'s mirror, where this is called).
  //
  // Answering marks the cookies accessed, and this is not the call `cookie-store.cjs` saves on (it wraps
  // `_set`), so a persisted jar can lag on *access times* — never on a value, which only `_set` changes.
  // The options are `getHeader`'s, hostname and all, because "what the jar holds for this address" and
  // "what the site is being sent" must be one answer: on `http://localhost` a `Secure` cookie travels,
  // and a mirror that withheld it would refill the page's copy of a cookie the site just read.
  getCookiesSync(url,{hostname}={}) {
    return this._cookieJar.getCookiesSync(url,isLocalHostDomain(hostname)?{http:true,secure:true}:{http:true});
  }
  // The site's own `Cookie` line for a destination, or null when the jar holds nothing — the
  // difference `native-request.cjs` turns into "send no header at all". The localhost note is
  // hammerhead's (its issues/2715): the jar lets a `Secure` cookie travel to localhost over
  // http because localhost is where an https origin is served without TLS.
  getHeader({url,hostname}) {
    return this._cookieJar.getCookieStringSync(url,isLocalHostDomain(hostname)?{http:true,secure:true}:{http:true})||null;
  }
  // tough-cookie's own serialisation, as a string, because that is the exact shape
  // `CookieStore` has persisted since the first deploy — hammerhead's `serializeJar` is this
  // same `JSON.stringify(jar.serializeSync())` under its own `json.stringify` alias.
  serializeJar() { return JSON.stringify(this._cookieJar.serializeSync()); }
  setJar(serialized) {
    this._cookieJar = serialized ? this.tough.CookieJar.deserializeSync(JSON.parse(serialized)) : new this.tough.CookieJar();
  }
  // The four `CookieStore` and `login-import.cjs` call by name.
  _findCookieSync(domain,path,key) { return this._storeSync('findCookie',domain,path,key); }
  _getAllCookiesSync() { return this._storeSync('getAllCookies'); }
  _putCookieSync(cookie) { return this._storeSync('putCookie',cookie); }
  _removeCookieSync(domain,path,key) { return this._storeSync('removeCookie',domain,path,key); }
}

// What the native door reads off a session: the id, and the jar. `gateway.cjs` also hangs
// `vtAdblock` on whatever object this is, which is a property it writes, never one it reads.
class NativeSession {
  constructor({id,cookies} = {}) {
    this.id=id;
    this.cookies=cookies||new NativeCookieJar();
  }
  // A jar of this session's own class, for the one place the door asks the cookie store for a
  // jar without handing it one to adopt: a *partition* jar (`gateway.jar(record)` for a
  // partitioned context). Without this the store's fallback builds hammerhead's class, which is
  // the last thing a native-only host resolved on first use — measured, not assumed: in a
  // process with the old engine unresolvable the main jar is adopted fine and
  // `get('partition:…')` throws `vt-no-old-engine`.
  //
  // The `toughCookie` is passed through rather than re-asked, because tough-cookie refuses a
  // `Cookie` built by another copy of itself (`cookie-library.test.cjs`): a partition jar has to
  // speak the same module object as the session's jar, and a jar handed in from outside may
  // carry no `tough` at all, in which case the seam's default is the right answer.
  newJar() {
    return new NativeCookieJar({toughCookie: this.cookies && this.cookies.tough});
  }
}

// The native path's `this.proxy`. Neither method is ever called: the door answers a request in
// `serveNative()` and an upgrade in `serveNativeUpgrade()`. They are here so a mis-wiring says
// so by name instead of as "this.proxy._onRequest is not a function" — and so that a door which
// still routed upgrades here fails loudly rather than answering every `WebSocket` with a
// refusal it no longer needs.
class NativeProxy {
  _onUpgradeRequest() {
    throw new Error('the native door answers its own upgrades (serveNativeUpgrade); _onUpgradeRequest is the old engine\'s');
  }
  _onRequest() {
    throw new Error('the native door answers its own requests (serveNative); _onRequest is the old engine\'s');
  }
}

module.exports = {NativeSession,NativeCookieJar,NativeProxy};
