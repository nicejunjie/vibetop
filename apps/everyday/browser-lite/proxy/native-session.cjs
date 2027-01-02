'use strict';
// The door's session and its cookie jar. The door needs two things from a session: the id (every
// proxy URL carries it) and the jar. Nothing else is built here: no request pipeline, no js cache,
// no rewrite state.
//
// THE JAR SPEAKS TOUGH-COOKIE
//
// The jar is tough-cookie's own JSON (`{"version":"tough-cookie@4.1.3","storeType":"MemoryCookieStore",…}`),
// the format `CookieStore` has always written to the profile, so no data migration is needed.
// `native-session.test.cjs` checks that a jar saved in this format loads back. Two quirks are kept on
// purpose: a `Domain=localhost` cookie on localhost loses its domain, and a `Set-Cookie` line over
// 4096 bytes is dropped rather than truncated. tough-cookie's jar has no sync variants of
// getAll/put/remove (4.1.3 answers those on the store), so these calls go to the `MemoryCookieStore`
// synchronously, which `CookieStore` and `login-import.cjs` rely on.

const {toughCookie: toughCookieFor} = require('./door-codec.cjs');

// RFC 6265's per-cookie budget, and the two names for which `Domain=` may equal the host itself.
const COOKIE_BYTES_LIMIT = 4096;
const isLocalHostDomain = domain => domain === 'localhost' || domain === '127.0.0.1';

// The hostname of a destination, for the one place `_set` needs it. It takes a URL string, or a
// `{hostname}` object.
function hostnameOf(url) {
  if (url && typeof url === 'object') return url.hostname;
  try { return new URL(url).hostname; } catch { return undefined; }
}

class NativeCookieJar {
  constructor({toughCookie} = {}) {
    this.tough = toughCookie || toughCookieFor();
    // Named `_cookieJar` because cookie-policy.cjs's `cookieView()` reaches through that name.
    this._cookieJar = new this.tough.CookieJar();
  }
  // MemoryCookieStore answers synchronously, and the jar has no sync variants of these four.
  _storeSync(method,...args) {
    let error,result;
    this._cookieJar.store[method](...args,(err,resolved) => { error=err; result=resolved; });
    if(error) throw error;
    return result;
  }
  // `_set` feeds the jar a site's answer and hands back the cookies it stored. native-cookie.cjs
  // mirrors exactly those, so a line the jar refused (too long,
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
  // What the jar holds for an address, as cookies rather than a header line: the same set the site
  // would be sent (HttpOnly included, because the *site* reads those; native-cookie.cjs filters them
  // out for the page). The page's view and the site's header come from the same jar. A document's
  // browser-side copy is a cache of this store, and a document response is the one moment the door
  // can refill it (gateway.cjs's mirror calls this).
  //
  // Answering marks the cookies accessed. That is not a call cookie-store.cjs saves on (it wraps
  // `_set`), so a persisted jar can lag on *access times*, never on a value. The options are
  // `getHeader`'s, hostname included, so both answers match: on `http://localhost` a `Secure` cookie
  // travels, and a mirror that withheld it would refill the page's copy of a cookie the site just read.
  getCookiesSync(url,{hostname}={}) {
    return this._cookieJar.getCookiesSync(url,isLocalHostDomain(hostname)?{http:true,secure:true}:{http:true});
  }
  // The site's own `Cookie` line for a destination, or null when the jar holds nothing — the
  // difference `native-request.cjs` turns into "send no header at all". On localhost a `Secure`
  // cookie travels over http, because localhost is where an https origin is served without TLS.
  getHeader({url,hostname}) {
    return this._cookieJar.getCookieStringSync(url,isLocalHostDomain(hostname)?{http:true,secure:true}:{http:true})||null;
  }
  // tough-cookie's own serialisation, as a string: the exact shape `CookieStore` has persisted since
  // the first deploy.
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

// What the door reads off a session: the id, and the jar. `gateway.cjs` also hangs
// `vtAdblock` on whatever object this is, which is a property it writes, never one it reads.
class NativeSession {
  constructor({id,cookies} = {}) {
    this.id=id;
    this.cookies=cookies||new NativeCookieJar();
  }
  // A jar of this session's own class, for a *partition* jar (`gateway.jar(record)` for a
  // partitioned context). The `toughCookie` is passed through, because tough-cookie refuses a
  // `Cookie` built by another copy of itself (cookie-library.test.cjs). So a partition jar must use
  // the same module object as the session's jar. A jar handed in from outside may carry no `tough`;
  // then the seam's default is used.
  newJar() {
    return new NativeCookieJar({toughCookie: this.cookies && this.cookies.tough});
  }
}

module.exports = {NativeSession,NativeCookieJar};
