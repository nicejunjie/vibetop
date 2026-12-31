'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {NativeSession,NativeCookieJar,NativeProxy}=require('./native-session.cjs');
const {CookieStore}=require('./cookie-store.cjs');
const {engineRequire,hammerhead}=require('./engine.cjs');
const {toughCookie}=require('./engine-choice.cjs');
const {RealmOrigins}=require('./realm-origins.cjs');
// Said before `gateway.cjs` is required: this file's last test boots a hammerhead door, and the
// engine is a process choice — the file must not inherit whatever the host it runs on set.
process.env.VT_BROWSER_ENGINE='hammerhead';
const {BrowserGateway}=require('./gateway.cjs');

// The native door's session and jar, tested the way the rest of the native engine is tested:
// against the thing it replaces, not against a description of it. The jar's whole claim is that
// the door can stop building hammerhead's `Cookies` class without the profile on disk, the
// store's eviction, or `login-import.cjs` noticing — so the assertions drive this jar and
// hammerhead's own class with the same corpus and require the same answer, and hand each
// direction's `serializeJar()` to the other class. The claim that a *native door boots* with the
// old engine unresolvable lives where it can be made true — a child process with the resolver
// guard, in `gateway-native.test.cjs` — because in this process the old engine is installed and
// "nothing asked for it" would be unfalsifiable.

const Cookie=toughCookie('native').Cookie;
const DEST='https://shop.example/app.js';
// The shapes `serveNative()` actually feeds: a site's `Set-Cookie` lines (server, `isClient`
// false) and a page-folded `Cookie` (client). The unparseable, oversized and localhost entries
// are the three places hammerhead's class does something other than store-and-forget.
const CASES=[
  {line:'sid=1; Path=/',url:DEST},
  {line:'theme=dark',url:DEST},                                        // no Path: the request's directory becomes it
  {line:'priv=1; Path=/private',url:'https://shop.example/private'},
  {line:'sec=1; Path=/; Secure',url:DEST},
  {line:'only=1; Path=/; HttpOnly',url:DEST},
  {line:'inf=1; Path=/; Expires=Wed, 09 Jun 2100 10:18:14 GMT',url:DEST},
  {line:'gone=1; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT',url:DEST},
  {line:'dom=1; Domain=shop.example; Path=/',url:DEST},                  // a domain cookie, not host-only
  {line:'weird',url:DEST},                                             // not a pair at all
  {line:'eq=a=b; Path=/',url:DEST},
  {line:'pct=a%3Bb; Path=/',url:DEST},
  {line:'big='+('x'.repeat(4096))+'; Path=/',url:DEST},                // over the 4096-byte budget
  {line:'loc=1; Domain=localhost; Path=/',url:'http://localhost/x'},    // GH-1491: domain stripped
  {line:'loc2=1; Domain=localhost; Path=/',url:'http://other.example/'},// and rejected off-host
];
// Where the stored corpus is read back: the paths and hosts the door asks about, the http origin
// that must not see a Secure cookie, and the deeper host a Domain=shop.example cookie must reach.
const CHECKS=[
  {url:'https://shop.example/app.js',hostname:'shop.example'},
  {url:'https://shop.example/private',hostname:'shop.example'},
  {url:'https://shop.example/private/deep',hostname:'shop.example'},
  {url:'https://shop.example/',hostname:'shop.example'},
  {url:'http://shop.example/',hostname:'shop.example'},
  {url:'https://deep.shop.example/',hostname:'deep.shop.example'},
  {url:'https://example.com/',hostname:'example.com'},
  {url:'http://localhost/x',hostname:'localhost'},
];
// `creation` and `lastAccessed` are "now" in whichever jar stored the cookie; every other field
// of tough-cookie's serialisation is a fact about the cookie, and byte equality on the rest is
// what "no data migration" means.
const stripClocks=value => value.replace(/"(creation|lastAccessed)":"[^"]*"/g,'"$1":"-"');

test('a native session is the two facts the native door reads: the id in every proxy URL, and a jar it can feed',()=>{
  const session=new NativeSession({id:'stableBootTest'});
  assert.equal(session.id,'stableBootTest','gate() compares this against every proxy URL it parses');
  assert.ok(session.cookies instanceof NativeCookieJar,'and the jar is Lite-owned, not asked of the old engine: '+session.cookies.constructor.name);
});

test('the native jar and the old engine\'s store the same cookies and send the same Cookie line, from one corpus',()=>{
  const Cookies=hammerhead('session/cookies');
  const mine=new NativeCookieJar(),theirs=new Cookies();
  for(const {line,url} of CASES) {
    const storedMine=mine._set(url,line,false),storedTheirs=theirs._set(url,line,false);
    assert.equal(storedMine.length,storedTheirs.length,
      'stored count for '+JSON.stringify(line.slice(0,40))+': native '+storedMine.length+', engine '+storedTheirs.length);
  }
  for(const check of CHECKS)
    assert.equal(mine.getHeader(check),theirs.getHeader(check),
      'the Cookie line for '+check.url+': '+JSON.stringify(mine.getHeader(check)));
  assert.equal(stripClocks(mine.serializeJar()),stripClocks(theirs.serializeJar()),
    'and the bytes CookieStore would write are the same bytes, clocks aside');
});

test('what a document is mirrored from is the set the site is sent — one jar, one answer',()=>{
  // `gateway.cjs`'s mirror refills a document's copy of the jar from `getCookiesSync`, and the only thing
  // that makes that honest is the two reads agreeing: a cookie the site is being sent must not be missing
  // from the page's copy of it, and one the site is *not* sent (Secure over http, a Path that does not
  // match) must not appear in the page's copy either. The one place they could part is localhost, where
  // hammerhead's own quirk lets a Secure cookie travel over http — which is why the hostname travels with
  // the address, as it does for `getHeader`.
  const jar=new NativeCookieJar();
  for(const {line,url} of CASES) jar._set(url,line,false);
  for(const check of CHECKS) {
    const held=jar.getCookiesSync(check.url,{hostname:check.hostname});
    const pairs=(jar.getHeader(check)||'').split(';').map(pair=>pair.trim()).filter(Boolean);
    // The corpus's `weird` line is the one cookie the two reads can spell differently: with no `=` it is
    // a cookie with no *name* (tough-cookie stores `weird` as the value of the empty key), the header
    // renders it as a bare value, and `native-cookie.cjs`'s `serverSyncCookies` drops it because the
    // mirror's key format needs a name and `document.cookie` cannot express a pair without one. So: the
    // named cookies must match name for name, and the nameless ones in count.
    const bare=value => value.indexOf('=')<0;
    const mirrored=held.filter(cookie => cookie.key).map(cookie => cookie.key).sort().join(',');
    const sent=pairs.filter(pair => !bare(pair)).map(pair => pair.split('=')[0]).sort().join(',');
    assert.equal(mirrored,sent,'the mirror set and the header must be one answer for '+check.url+': '+
      JSON.stringify(mirrored)+' vs '+JSON.stringify(sent));
    assert.equal(held.filter(cookie => !cookie.key).length,pairs.filter(bare).length,
      'and the nameless half agrees too for '+check.url);
  }
  // The localhost half, said outright rather than left to the loop above to imply.
  const local=new NativeCookieJar();
  local._set('http://localhost/x','sec=1; Path=/; Secure',false);
  assert.equal(local.getHeader({url:'http://localhost/x',hostname:'localhost'}),'sec=1','the site is sent it');
  assert.deepEqual(local.getCookiesSync('http://localhost/x',{hostname:'localhost'}).map(cookie=>cookie.key),['sec'],
    'and a document is refilled with it');
  assert.deepEqual(local.getCookiesSync('http://localhost/x'),[],
    'without the hostname the jar answers its plain http self — which is why the door passes it');
});

test('a jar saved by the old engine\'s class loads into the native one, and back, with nothing lost',()=>{
  const Cookies=hammerhead('session/cookies');
  const theirs=new Cookies();
  for(const {line,url} of CASES) theirs._set(url,line,false);
  const mine=new NativeCookieJar();
  mine.setJar(theirs.serializeJar());
  const carried=mine.getHeader(CHECKS[0]);
  assert.equal(carried,theirs.getHeader(CHECKS[0]),
    'reading the engine\'s own bytes back gives the engine\'s own answer: '+JSON.stringify(carried));
  assert.ok(carried&&carried.includes('sid=1'),'and it is not an empty agreement: '+JSON.stringify(carried));
  const back=new Cookies();
  back.setJar(mine.serializeJar());
  assert.equal(back.getHeader(CHECKS[0]),mine.getHeader(CHECKS[0]),
    'and the old engine can read what the native jar saved: '+JSON.stringify(back.getHeader(CHECKS[0])));
});

test('getHeader says null, not empty, when the jar holds nothing for a destination',()=>{
  const answer=new NativeCookieJar().getHeader({url:'https://shop.example/',hostname:'shop.example'});
  assert.equal(answer,null,'serveNative hands this answer straight to native-request.cjs: '+JSON.stringify(answer));
});

test('the jar keeps a Path=/private cookie off a request to /app.js — the matching is the jar\'s, not the door\'s',()=>{
  const jar=new NativeCookieJar();
  jar._set('https://shop.example/private',['priv=1; Path=/private','sid=1; Path=/'],false);
  assert.equal(jar.getHeader({url:'https://shop.example/app.js',hostname:'shop.example'}),'sid=1',
    'the scoped cookie stays out: '+jar.getHeader({url:'https://shop.example/app.js',hostname:'shop.example'}));
  assert.equal(jar.getHeader({url:'https://shop.example/private/deep',hostname:'shop.example'}),'priv=1; sid=1',
    'and is back on its own path, longest path first: '+jar.getHeader({url:'https://shop.example/private/deep',hostname:'shop.example'}));
});

test('a tombstone the shim writes removes the cookie from the jar and leaves nothing behind',()=>{
  const jar=new NativeCookieJar();
  jar._set(DEST,['sid=1; Path=/'],false);
  // The shape `serveNative()` folds from an expired `__Host-cw|…` copy: the name and scope, an
  // empty value, an expiry already past — and `isClient` true, so it enters as a `Cookie`.
  const tombstone=jar._set(DEST,new Cookie({key:'sid',value:'',path:'/',expires:new Date(Date.now()-1000)}),true);
  assert.equal(tombstone.length,1,'tough-cookie hands the tombstone back having removed what it names: '+tombstone.length);
  assert.equal(jar.getHeader({url:DEST,hostname:'shop.example'}),null,
    'and the next request to the same site carries nothing: '+JSON.stringify(jar.getHeader({url:DEST,hostname:'shop.example'})));
});

test('CookieStore saves the native jar on the change serveNative makes, and either engine can load the profile',()=>{
  const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'vt-native-jar-')),'cookies.json');
  const store=new CookieStore({file});
  const jar=new NativeCookieJar();
  store.get('main',jar);
  jar._set('https://shop.example/',['sid=1; Path=/'],false); // the store wraps `_set` to save on change
  store.close();
  const profile=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(profile.jars.length,1,'one partition, written because the jar changed: '+JSON.stringify(profile.jars.map(entry=>entry[0])));
  assert.match(profile.jars[0][1],/^\{"version":"tough-cookie@/,'the profile names the cookie format the old engine wrote: '+profile.jars[0][1].slice(0,48));
  const fromEngine=new CookieStore({file}).get('main',new (hammerhead('session/cookies'))());
  assert.equal(fromEngine.getHeader({url:'https://shop.example/app.js',hostname:'shop.example'}),'sid=1',
    'the old engine\'s class can load what the native jar saved: '+fromEngine.getHeader({url:'https://shop.example/app.js',hostname:'shop.example'}));
  const fromNative=new CookieStore({file}).get('main',new NativeCookieJar());
  assert.equal(fromNative.getHeader({url:'https://shop.example/app.js',hostname:'shop.example'}),'sid=1',
    'and so can the native one, which is the no-migration claim in both directions');
});

test('the native door refuses to answer either request shape the old engine\'s way',()=>{
  // Both of the two calls `this.proxy` ever received. Neither is one any more — the door answers
  // a request in `serveNative()` and an upgrade in `serveNativeUpgrade()` — and a stand-in that
  // stayed quiet about an upgrade would have let a mis-wiring answer every page `WebSocket` with
  // the refusal this file used to assert, on a path that can now carry one.
  assert.throws(()=>new NativeProxy()._onRequest(),/native door answers its own requests/,
    'a mis-wiring says so by name instead of as "not a function"');
  assert.throws(()=>new NativeProxy()._onUpgradeRequest(),/native door answers its own upgrades/,
    'and so does the socket one, whose answer lives in `native-websocket.cjs`');
});

test('the hammerhead door still constructs the same objects it did before the native session existed',async()=>{
  // The other half of the claim: this change is a fork, not a rename. A hammerhead-mode gateway
  // must hold hammerhead's `Session`, its `Cookies` jar and its `Proxy` — the objects every
  // hammerhead-path test and every production host depends on. (One gateway per process, so
  // this file boots exactly one, and it is this one.)
  const registry=new RealmOrigins({uid:1000,profile:'a'.repeat(32),secret:'test',domain:'realms.proxy.example.com'});
  const identity={uid:1000,profile:'a'.repeat(32),epoch:1};
  const gateway=new BrowserGateway({registry,ingressIdentity:identity,engineSessionId:'stableBootTest',
    externalProxy:'http://127.0.0.1:1',parentOrigin:'https://ui.proxy.example.com'});
  try {
    assert.ok(gateway.session instanceof engineRequire('./src/classes/RammerheadSession'),
      'the hammerhead door still builds the old engine\'s Session: '+gateway.session.constructor.name);
    assert.ok(gateway.session.cookies instanceof hammerhead('session/cookies'),
      'and its jar: '+gateway.session.cookies.constructor.name);
    assert.ok(gateway.proxy instanceof engineRequire('./src/classes/RammerheadProxy'),
      'and its Proxy: '+gateway.proxy.constructor.name);
    assert.equal(gateway.proxy.openSessions.get('stableBootTest'),gateway.session,
      'and registers the session in it, where the engine\'s routes look an id up');
  } finally { await gateway.close(); }
});

test('a session mints a jar of its own class, because the store is not handed one for a partition',()=>{
  // `CookieStore.get(key)` builds a jar itself whenever nobody hands it one, and the only jar the
  // door does not hand it today is a partition jar. Without `newJar` that fallback is hammerhead's
  // class, which is why `gateway-native.test.cjs` proves the claim in a process where the old
  // engine cannot be resolved at all; what this process can prove is the three things that claim
  // needs and the guard cannot see: same class, jars that do not share state, and one
  // `tough-cookie` module object — tough-cookie refuses a `Cookie` built by another copy of
  // itself, so a partition jar that asked its own copy would silently store nothing.
  const session=new NativeSession({id:'sess1'});
  const partition=session.newJar();
  assert.ok(partition instanceof NativeCookieJar,'a partition jar is the door\'s own class: '+partition.constructor.name);
  assert.equal(partition.tough,session.cookies.tough,'and it speaks the session jar\'s tough-cookie module');
  partition._set(DEST,['probe=1; Path=/']);
  assert.match(partition.getHeader({url:DEST,hostname:'shop.example'}),/probe=1/,'and it stores');
  assert.equal(session.cookies.getHeader({url:DEST,hostname:'shop.example'}),null,
    'while the session jar stays empty: two contexts, two jars');
  // A jar handed in from outside names no `tough`, and the seam's default is then the answer.
  assert.ok(new NativeSession({id:'s',cookies:{}}).newJar() instanceof NativeCookieJar,
    'a foreign jar still mints native replacements');
});
