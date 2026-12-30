'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const cp=require('node:child_process');
const {toughCookie}=require('./engine-choice.cjs');

// The door's cookie policy parses with a library, not an engine, and both sides of the
// switch now get that library from Lite's own `package.json`. Two things are worth
// pinning about a dependency both engines share: that the answers agree (the policy
// compares suffixes, so a different public-suffix list is a different security
// boundary), and that a process ends up with *one* copy of it — tough-cookie refuses a
// `Cookie` built by another copy of itself, so two copies is a correctness hazard, not
// a memory one.

// The hosts the policy actually asks about: ordinary domains, a multi-part suffix, an
// IP (which `realm-policy` special-cases *because* of this library) and a bare hostname.
const HOSTS=['example.com','a.b.example.com','sub.example.co.uk','deep.sub.example.org','x.github.io','192.168.68.43','localhost','no-tld'];

test('both sides answer with the library the policy needs',()=>{
  for(const choice of ['hammerhead','native']){
    const library=toughCookie(choice);
    assert.equal(typeof library.getPublicSuffix,'function',choice+': realm-policy splits sites with this');
    assert.equal(typeof library.Cookie,'function',choice+': cookie-policy parses Set-Cookie with this');
    assert.equal(typeof library.Cookie.parse,'function',choice);
  }
});

test('the two sides are one library, so a Cookie is never foreign to its own jar',()=>{
  // Both spellings resolve to `.pnpm/tough-cookie@<version>/node_modules/tough-cookie`
  // and Node caches by real path, so there is one module object today. If this starts
  // failing, hammerhead has moved to another major than Lite pins: either pin the same
  // one or make one jar own every Cookie in the process — do not discover this as a jar
  // that silently drops cookies, which is what `setCookie`'s `instanceof` gate does.
  assert.equal(toughCookie('native'),toughCookie('hammerhead'));
  const library=toughCookie('native');
  const cookie=new library.Cookie({key:'sid',value:'v',domain:'example.com',path:'/'});
  assert.ok(cookie instanceof toughCookie('hammerhead').Cookie,'the instanceof gate is in setCookie, and Lite hands Cookies to hammerhead\'s jar');
});

// `getPublicSuffix` *throws* for a special-use domain (`localhost`) rather than
// answering undefined, which is why both policy modules wrap the call in a try/catch —
// so parity has to include throwing on the same hosts, not just answering the same.
const suffix=(library,host)=>{ try { return library.getPublicSuffix(host); } catch { return 'throws'; } };

test('the public-suffix answer is the same on both sides, on the hosts the policy asks about',()=>{
  const mine=toughCookie('native'),theirs=toughCookie('hammerhead');
  for(const host of HOSTS)
    assert.equal(suffix(mine,host),suffix(theirs,host),host);
});

test('and the answer is the site the policy means, not the suffix its name suggests',()=>{
  // Worth pinning as a table, because both policy modules compare this value as "same
  // site?" and its quirks are the reason two of Lite's special cases exist.
  const SITES={
    'example.com':'example.com',
    'a.b.example.com':'example.com',
    'sub.example.co.uk':'example.co.uk',   // a multi-part suffix: why this is a library and not a split on dots
    'x.github.io':'x.github.io',           // `github.io` is itself a suffix, so each pages.dev site is its own
    '192.168.68.43':'68.43',               // nonsense, which is exactly why `realm-policy` special-cases IPs
    'no-tld':null,
    localhost:'throws',                    // and an uncaught throw here fails the request, hence the try/catch in both
  };
  for(const [host,answer] of Object.entries(SITES)){
    assert.equal(suffix(toughCookie('native'),host),answer,host+' (native)');
    assert.equal(suffix(toughCookie('hammerhead'),host),answer,host+' (hammerhead)');
  }
});

test('a cookie the policy reads is read the same way by both sides',()=>{
  // `cookie-policy.cjs` parses the header and then compares `key`, `domain`, `path` and
  // `sameSite`; `login-import.cjs` builds a Cookie from the Browser's JSON. Both are
  // plain property reads, so pinning them pins what the two engines see.
  const parse=choice=>toughCookie(choice).Cookie.parse('sid=v; Domain=example.com; Path=/app; Secure; SameSite=Lax');
  const mine=parse('native'),theirs=parse('hammerhead');
  for(const name of ['key','value','domain','path','secure','sameSite','httpOnly'])
    assert.deepEqual(mine[name],theirs[name],name);
  assert.equal(mine.sameSite,'lax','and the spelling the policy compares against');
});

test('a native process whose node_modules predates the declaration says what to do',()=>{
  // A release built with `--reuse` copies the previous release's node_modules, so one
  // built before `tough-cookie` was declared has no copy at the top level. The failure
  // has to name the fix, because on a real host the stack would otherwise end in
  // `Cannot find module 'tough-cookie'` and a reader would look for a broken install.
  const script=`
const M=require('node:module');const r=M._resolveFilename;
M._resolveFilename=function(q,...a){
  if(q==='tough-cookie')throw Object.assign(new Error('vt-no-top-level: '+q),{code:'MODULE_NOT_FOUND'});
  return r.call(this,q,...a);
};
const seam=require(process.argv[1]+'/engine-choice.cjs');
try{seam.toughCookie('native');console.log('resolved anyway');}catch(error){console.log(error.message);process.exit(0);}
`;
  const out=cp.execFileSync(process.execPath,['-e',script,__dirname],{encoding:'utf8'}).trim();
  assert.match(out,/needs tough-cookie resolved for Lite itself, and it is not \(MODULE_NOT_FOUND\)/,'got: '+out);
  assert.match(out,/INSTALL_DEPS=1/,'the message names the flag that fixes it: '+out);
});
