'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {NativeSession,NativeCookieJar}=require('./native-session.cjs');
const {CookieStore}=require('./cookie-store.cjs');
const {toughCookie}=require('./door-codec.cjs');

const Cookie=toughCookie().Cookie;
const DEST='https://shop.example/app.js';
// The shapes `serveNative()` actually feeds: a site's `Set-Cookie` lines (server, `isClient`
// false) and a page-folded `Cookie` (client). The unparseable, oversized and localhost entries
// are the three places the jar does something other than store-and-forget.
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
const ALL='sid=1; theme=dark; sec=1; only=1; inf=1; dom=1; weird; eq=a=b; pct=a%3Bb';
const LINES=[ALL,'priv=1; '+ALL,'priv=1; '+ALL,ALL,ALL.replace('sec=1; ',''),'dom=1',null,'loc=1'];

test('a native session is the two facts the native door reads: the id in every proxy URL, and a jar it can feed',()=>{
  const session=new NativeSession({id:'stableBootTest'});
  assert.equal(session.id,'stableBootTest','gate() compares this against every proxy URL it parses');
  assert.ok(session.cookies instanceof NativeCookieJar,'and the jar is Lite-owned: '+session.cookies.constructor.name);
});

test('a saved jar is tough-cookie\'s own JSON, and sends the same Cookie lines once read back',()=>{
  // The lines are the ones the jar before this one gave for the same corpus.
  const jar=new NativeCookieJar(),back=new NativeCookieJar();
  for(const {line,url} of CASES) jar._set(url,line,false);
  back.setJar(jar.serializeJar());
  const lines=from=>CHECKS.map(check=>from.getHeader(check));
  assert.deepEqual(lines(jar),LINES);
  assert.deepEqual(lines(back),LINES);
  assert.match(jar.serializeJar(),/^\{"version":"tough-cookie@/);
});

test('what a document is mirrored from is the set the site is sent — one jar, one answer',()=>{
  // `gateway.cjs`'s mirror refills a document's copy of the jar from `getCookiesSync`, and the only thing
  // that makes that honest is the two reads agreeing: a cookie the site is being sent must not be missing
  // from the page's copy of it, and one the site is *not* sent (Secure over http, a Path that does not
  // match) must not appear in the page's copy either. The one place they could part is localhost, where
  // the jar lets a Secure cookie travel over http — which is why the hostname travels with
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

test('CookieStore saves the native jar on the change serveNative makes, and the profile loads again',()=>{
  const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'vt-native-jar-')),'cookies.json');
  const store=new CookieStore({file});
  const jar=new NativeCookieJar();
  store.get('main',jar);
  jar._set('https://shop.example/',['sid=1; Path=/'],false); // the store wraps `_set` to save on change
  store.close();
  const profile=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(profile.jars.length,1,'one partition, written because the jar changed: '+JSON.stringify(profile.jars.map(entry=>entry[0])));
  assert.match(profile.jars[0][1],/^\{"version":"tough-cookie@/,'the profile names its cookie format: '+profile.jars[0][1].slice(0,48));
  const fromNative=new CookieStore({file}).get('main',new NativeCookieJar());
  assert.equal(fromNative.getHeader({url:'https://shop.example/app.js',hostname:'shop.example'}),'sid=1',
    'and it loads again');
});

test('a session mints a jar of its own class, because the store is not handed one for a partition',()=>{
  // One `tough-cookie` module object: it refuses a `Cookie` built by another copy of itself, so a
  // partition jar that asked its own copy would silently store nothing.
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
