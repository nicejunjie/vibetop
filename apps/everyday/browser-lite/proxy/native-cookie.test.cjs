'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {serverSyncCookies,clientSyncCopies,parseMirrorPair,encodeMirrorValue,decodeMirrorValue}
  =require('./native-cookie.cjs');
const {toughCookie}=require('./engine-choice.cjs');
const {createCookieShim,encodeMirrorValue:shimEncode,decodeMirrorValue:shimDecode}
  =require('./engine/client/cookie.js');
const {createRealm}=require('./engine/client/realm.js');

// The door's half of the cookie mirror, tested against the *other* half rather than against a
// description of it. `native-cookie.cjs` formats what the site's `Set-Cookie` lines leave in the
// jar and reads what the page's `document.cookie` leaves in the tab's `Cookie` header, and that
// name is a wire format with two independent implementations: the shim's parser and this
// module's writer. A test that checked this module's output against this module's expectations
// would keep passing while the two drifted apart, and the failure a user sees is exactly that:
// a cookie the site set and the page cannot read.
//
// So the assertions run the bytes through `engine/client/cookie.js` (the shim, over a fake jar
// that behaves like a browser's) and read the mirrored cookies out of the real jar class, so the
// property spellings being mirrored are tough-cookie's and not ones this file hoped for.
const Cookie=toughCookie('native').Cookie;
const HOST='https://bl-u1000-3f.vt-proxy.example:443';
const NOW=1700000000000;
const b36=value=>Number(value).toString(36);
const FLAGS=encodeURIComponent(JSON.stringify({secure:false,sameSite:'',hostOnly:true}));

function harness({seed=[],destination='https://site.example/a/b',sessionId='sess1'}={}) {
  const jar=new Map();
  // One call per cookie, attributes and all: a browser's jar parses `max-age` and `expires`
  // rather than storing them as neighbours, and a past expiry has to delete the name here for
  // "the door expired it" to mean anything.
  const put=line=>{
    const [pair,...attrs]=String(line).split(';');
    const at=pair.indexOf('=');
    const name=(at<0?pair:pair.slice(0,at)).trim();
    if(!name)return;
    const value=at<0?'':pair.slice(at+1);
    const expired=attrs.some(attr=>{
      const text=attr.trim().toLowerCase();
      if(text.startsWith('max-age=')){const n=Number(text.slice(8));return Number.isFinite(n)&&n<=0;}
      if(text.startsWith('expires=')){const d=Date.parse(text.slice(8));return !Number.isNaN(d)&&d<=Date.now();}
      return false;
    });
    if(expired)jar.delete(name);else jar.set(name,value);
  };
  for(const line of seed)put(line);
  const store={jar,put,get:()=>[...jar].map(([name,value])=>name+'='+value).join('; ')};
  // On a prototype, because `cookie` sits on `Document.prototype` and the shim looks it up the
  // way a browser's own property lookup would.
  const proto={};
  Object.defineProperty(proto,'cookie',{
    get(){return store.get();},set(value){store.put(value);},configurable:true,enumerable:true});
  const realm=createRealm({physical:HOST,destination,proxy:d=>d});
  return {store,realm,shim:createCookieShim({realm,document:Object.create(proto),sessionId,now:()=>NOW})};
}

// The nine fields of a mirror name, without its value.
function fieldsOf(line){return line.slice(0,line.indexOf('=')).split('|');}

test('the door and the shim hold two copies of one value codec, so they are asserted equal',()=>{
  // A raw `;` would end the pair in any jar, and escaping `%` first is what makes a site's own
  // `%3B` come back as `%3B` rather than as a `;`. Both halves wrote this rule down separately,
  // so the claim is not that either is right in isolation — it is that they are the same rule.
  for(const value of ['plain','a;b','100%','%3B','a%25b','','several;semi;colon;s',
    'emoji ✅','tab\there']) {
    assert.equal(encodeMirrorValue(value),shimEncode(value),'encode: '+JSON.stringify(value));
    assert.equal(decodeMirrorValue(encodeMirrorValue(value)),value,'round trip: '+JSON.stringify(value));
    assert.equal(shimDecode(shimEncode(value)),value,'the shim round-trips it too: '+JSON.stringify(value));
  }
  assert.equal(encodeMirrorValue('a;b').includes(';'),false,'the encoded form cannot end a pair');
});

test('a copy the door writes is a copy the shim reads, in the site\'s own name',()=>{
  // A value with a `%` in it is the interesting one: a jar holds a cookie value verbatim, so
  // `50%25off` is what the site set. Encoding it is what lets the shim hand back the same
  // characters — skip the escaping and the page reads `50%off`, a cookie the site never set.
  const stored=new Cookie({key:'sid',value:'50%25off',domain:'site.example',path:'/',
    hostOnly:false,secure:false,lastAccessed:new Date(NOW)});
  const [line]=serverSyncCookies([stored],{sid:'sess1',now:()=>NOW});
  assert.match(line,/^__Host-s\|sess1\|sid\|site\.example\|%2F\|/,'the name `sync-cookie-policy.cjs` filters on: '+line);
  assert.equal(fieldsOf(line).length,9,'nine `|`-separated fields, which is the format: '+line);
  assert.match(line,/=50%2525off;/,'the value field, before the attributes, is the encoded form: '+line);
  // The browser stores what the door sent, and the page reads what the browser stored: the whole
  // contract in one line, and the only one that proves the two halves agree.
  const {shim}=harness({seed:['vt-session-cookie=keep',line]});
  assert.equal(shim.read(),'sid=50%25off','the page reads the site\'s own value, not a decoded guess: '+shim.read());
  assert.ok(!shim.read().includes('__Host-'),'the mirror\'s name encoding never reaches a page');
});

test('a live server copy is ten-minute transport, and its key is the shim\'s own',()=>{
  const stored=new Cookie({key:'sid',value:'1',domain:'site.example',path:'/',hostOnly:false,
    secure:false,lastAccessed:new Date(NOW)});
  const [line]=serverSyncCookies([stored],{sid:'sess1',now:()=>NOW});
  assert.ok(line.endsWith(';path=/;Secure;max-age=600'),'bounded on the realm, whatever the site asked for: '+line);
  // The strongest form of the anti-drift assertion: the door's key and the shim's own builder,
  // for the same cookie, are the same string — so a copy the door writes is a copy the shim
  // recognises as its own, dedupes against its writes, and can retire.
  const {shim}=harness({seed:[line]});
  assert.equal(line.slice(0,line.indexOf('=')),shim.keyFor('sid',{type:'s',sid:'sess1',
    domain:'site.example',path:'/',hostOnly:false,expires:Infinity,maxAge:null,lastAccessed:NOW,
    secure:false,sameSite:''}),'the door did not invent a spelling of the key');
  // And the jar does keep the attributes the door sent, because a stale copy must expire:
  const {store}=harness({seed:[line.replace('max-age=600','max-age=0')]});
  assert.equal(store.get(),'','a copy whose transport lifetime has gone is gone from the jar');
});

test('HttpOnly is not mirrored, and nothing is invented when the jar stored nothing',()=>{
  const [line]=serverSyncCookies([
    new Cookie({key:'session_token',value:'t',domain:'site.example',path:'/',httpOnly:true}),
    new Cookie({key:'ui',value:'dark',domain:'site.example',path:'/'}),
  ],{sid:'sess1',now:()=>NOW});
  assert.ok(line,'the readable cookie still got a copy');
  assert.ok(!line.includes('session_token'),'a page that cannot read a cookie must not be told it exists');
  assert.equal(serverSyncCookies([new Cookie({key:'session_token',value:'t',domain:'site.example',
    path:'/',httpOnly:true})],{sid:'sess1',now:()=>NOW}).length,0);
  // The gateway calls this with whatever `jar._set` returned, which is nothing at all when the
  // site sent no `Set-Cookie` — a throw there would be a 500 on every plain response.
  for(const stored of [undefined,null,[],''])
    assert.deepEqual(serverSyncCookies(stored,{sid:'sess1',now:()=>NOW}),[],JSON.stringify(stored));
});

test('the mirror says what the jar kept, not what the site\'s line said',()=>{
  // The point of mirroring the jar's answer rather than re-parsing the site's header: a cookie
  // the jar normalised or refused must be described as the jar holds it, or the page and the jar
  // disagree about the same cookie.
  const at=new Date(NOW+60000);
  const stored=new Cookie({key:'theme',value:'dark',domain:'.shop.example',path:'/docs',expires:at,
    secure:true,sameSite:'no_restriction',hostOnly:false});
  const [line]=serverSyncCookies([stored],{sid:'s1',now:()=>NOW});
  const fields=fieldsOf(line);
  assert.deepEqual(fields.slice(0,2),['__Host-s','s1'],'the server\'s one-shot copy, for this session: '+fields[0]);
  assert.equal(decodeURIComponent(fields[2]),'theme');
  assert.equal(decodeURIComponent(fields[3]),stored.domain,'the domain the jar kept: '+fields[3]);
  assert.equal(decodeURIComponent(fields[4]),'/docs','and the path it kept');
  assert.equal(fields[5],b36(+at),'an expiry is the instant the jar holds, in base 36');
  // tough-cookie spells SameSite=None as `no_restriction`; the wire — and the shim's own
  // `['lax','strict','none']` check — spell it `none`. Leaking the library's spelling here would
  // make every None cookie read as no SameSite at all.
  assert.deepEqual(JSON.parse(decodeURIComponent(fields[8])),{secure:true,sameSite:'none',hostOnly:false},
    'the flags JSON, in the shim\'s vocabulary: '+fields[8]);
  const [session]=serverSyncCookies([new Cookie({key:'a',value:'1',domain:'site.example',path:'/'})],
    {sid:'s1',now:()=>NOW});
  assert.equal(fieldsOf(session)[5],'','no expiry is an empty field, not a zero — 0 would mean 0');
});

test('the tab\'s copies: only this session\'s page writes, and a tombstone is a delete',()=>{
  const copy=(type,name,value,{sid='sess1',expires='',at=NOW,flags=FLAGS}={})=>
    `__Host-${type}|${sid}|${encodeURIComponent(name)}|site.example|%2F|${expires}|${b36(at)}||${flags}=${value}`;
  const header=['vt-session-cookie=keep',copy('cw','theme','dark'),copy('c','pair','a%3Bb%25c'),
    copy('s','sid','abc'),copy('w','own','1'),copy('cw','other','x',{sid:'sess2'}),
    copy('cw','gone','',{expires:b36(NOW-1)}),copy('cw','old','v',{expires:b36(NOW-1)})].join('; ');
  const copies=clientSyncCopies(header,{sid:'sess1',now:()=>NOW});
  assert.deepEqual(copies.map(entry=>entry.name),['theme','pair','gone','old'],
    'Lite\'s own cookie, another session\'s copy, a server copy and the page\'s own window transport are not writes: '
    +copies.map(entry=>entry.name).join(','));
  const byName=Object.fromEntries(copies.map(entry=>[entry.name,entry]));
  assert.equal(byName.pair.value,'a;b%c','the value comes back decoded: '+byName.pair.value);
  assert.equal(byName.theme.expires,null,'a session cookie has no expiry, which a jar reads differently from "never"');
  assert.equal(byName.theme.hostOnly,true,'and the flags the page wrote travel with it: '+JSON.stringify(byName.theme));
  assert.equal(byName.gone.deleted,true,'an empty value past its expiry is the shim\'s spelling of a delete');
  // An expired copy with a value is not a tombstone, and does not need to be: the gateway hands
  // it to the jar with its own past date, and the jar is what refuses to send it.
  assert.equal(byName.old.deleted,false,'a past expiry with a value is an expiry, not a delete');
  assert.equal(byName.old.expires,NOW-1);
  assert.deepEqual(clientSyncCopies('',{sid:'sess1'}),[]);
  assert.deepEqual(clientSyncCopies(undefined,{sid:'sess1'}),[],'a request with no Cookie header is not an error');
});

test('a write beside the site\'s own news of that cookie is the older one, and is not folded',()=>{
  const copy=(type,name,value,path='%2F')=>`__Host-${type}|sess1|${name}|site.example|${path}||${b36(NOW)}||${FLAGS}=${value}`;
  const copies=clientSyncCopies([copy('cw','sid','old'),copy('s','sid','new'),copy('cw','sid','folder','%2Fa'),copy('cw','x','1'),copy('ss','x','0')].join('; '),{sid:'sess1',now:()=>NOW});
  assert.deepEqual(copies.map(entry=>entry.value),['folder','1']);
});

test('a malformed sibling is ignored rather than folded',()=>{
  // A realm can hold anything: Lite's own session cookie, a probe leftover, a copy written by a
  // shim from a release with a different field count. None of them may throw on the way to the
  // jar — the old engine's parser ignores what it cannot parse (`cookie-wire.test.cjs`), and a
  // page must not lose its request to one bad pair sitting beside a good one.
  const good='__Host-cw|sess1|theme|site.example|%2F||'+b36(NOW)+'||'+FLAGS+'=dark';
  assert.equal(clientSyncCopies(good+'; vt-session-cookie=keep',{sid:'sess1',now:()=>NOW}).length,1);
  for(const bad of ['vt-session-cookie=keep','no-equals-sign',
    '__Host-cw|sess1|theme|site.example|%2F||'+b36(NOW)+'=dark',
    '__Host-cw|sess1|theme|site.example|%2F|||'+FLAGS+'=dark',
    '__Host-cw|sess1|theme|site.example|%2F||'+b36(NOW)+'|||'+FLAGS+'=dark',
    '__Host-cw|sess1||site.example|%2F||'+b36(NOW)+'||'+FLAGS+'=dark',
    '__Host-cw|sess1|theme|%zz|%2F||'+b36(NOW)+'||'+FLAGS+'=dark',
    '__Host-cw|sess1|theme|site.example|%2F||'+b36(NOW)+'||not-json=dark'])
    assert.deepEqual(clientSyncCopies(bad,{sid:'sess1',now:()=>NOW}),[],bad);
  assert.equal(parseMirrorPair('  '+good+'  ').name,'theme','and a pair is still parseable with the jar\'s padding');
  assert.equal(parseMirrorPair(good).type,'cw','the type is kept, because which copies are writes is a format question');
});

test('a page on another address of the site is told what it may read, and nothing else', () => {
  const { cookiesForAsker, scriptWithCookies } = require('./native-cookie.cjs');
  const made = over => ({ key: 'token', value: 'a;b', domain: 'shop.example', path: '/', secure: true, sameSite: 'none', hostOnly: false, ...over });
  const names = (cookies, asker) => cookiesForAsker(cookies, asker, { sid: 's1' }).map(line => parseMirrorPair(line)).map(c => c.name + '=' + c.value);
  assert.deepEqual(names([made()], 'https://www.shop.example'), ['token=a;b']);
  assert.deepEqual(names([made()], 'https://other.example'), [], 'another site');
  assert.deepEqual(names([made()], 'https://notshop.example'), [], 'a name that only ends the same');
  assert.deepEqual(names([made({ httpOnly: true }), made({ hostOnly: true }), made({ path: '/h5' })], 'https://www.shop.example'), []);
  assert.deepEqual(names([made()], null), [], 'nobody known to have asked');
  const text = (body, copies = ['x=1']) => scriptWithCookies(Buffer.from(body), copies).toString();
  assert.equal(text('go()'), 'self.__vt$cookies&&self.__vt$cookies(["x=1"]);go()');
  assert.match(text('/* c */\n"use strict";go()'), /^"use strict";self/);
  assert.doesNotMatch(text('go("use strict")'), /^"use strict"/);
});
