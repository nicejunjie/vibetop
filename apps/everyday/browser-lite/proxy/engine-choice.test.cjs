'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const cp=require('node:child_process'),path=require('node:path');
const {engineChoice,codec,CHOICES}=require('./engine-choice.cjs');

// The switch is a five-name door between the gateway and whichever engine is
// installed, so its tests are about two things only: that both sides of it answer
// the same questions the same way (the big URL corpus is `url-codec-parity.test.cjs`'s
// job, not this one's), and that the native side really does not need the old
// engine — which is the milestone's central claim, and is only worth anything if
// the same guard makes the hammerhead side fail.

test('a host that says nothing gets the engine it has always had',()=>{
  assert.equal(engineChoice({}), 'hammerhead');
  assert.equal(engineChoice({VT_BROWSER_ENGINE:''}), 'hammerhead', 'and an empty value is the same as no value');
  assert.deepEqual(CHOICES, ['hammerhead','native']);
});

test('a value that is not an engine is refused by name, not guessed',()=>{
  assert.throws(()=>engineChoice({VT_BROWSER_ENGINE:'Native'}),/VT_BROWSER_ENGINE must be hammerhead or native \(got "Native"\)/,
    'case matters: a typo that silently chose the old engine would be tested for weeks before anyone noticed which engine had served it');
  assert.throws(()=>engineChoice({VT_BROWSER_ENGINE:'rammerhead'}),/got "rammerhead"/);
  assert.throws(()=>codec('hammerhead2'),/VT_BROWSER_ENGINE must be/);
  assert.equal(codec('native').getProxyUrl,require('./engine/url-codec.cjs').proxyUrl);
});

test('both sides answer every URL name the door actually calls',()=>{
  // The list is read out of `gateway.cjs` instead of typed here, so the day someone reaches
  // for a sixth name the seam has to grow with it: that is the precondition for the door
  // taking its whole URL vocabulary from the choice rather than from the engine being
  // replaced (docs/plans/browser-lite-engine.md, the URL-vocabulary bullet).
  //
  // A *call* is what counts, paren included: the door's comments cite file names, and
  // `engine/client/dom-urls.js` is a module being pointed at, not a sixth question asked of
  // the seam. (A bare reference — `const f = urls.foo` — is therefore not read. Every name
  // this door asks about is asked in a call, and the one assignment, `urls.getProxyUrl =`, is
  // the door writing into the seam rather than asking it.)
  const fs=require('node:fs');
  const source=fs.readFileSync(path.join(__dirname,'gateway.cjs'),'utf8');
  const names=[...new Set([...source.matchAll(/\burls\.([a-zA-Z][\w$]*)\s*\(/g)].map(m=>m[1]))].sort();
  assert.deepEqual(names,['getProxyUrl','getResourceTypeString','handleUrlsSet','parseProxyUrl','parseResourceType'],
    'what the door asks the engine about a URL — if this changed, the seam has to answer the new name');
  for(const choice of CHOICES){
    const urls=codec(choice);
    for(const name of names)
      assert.equal(typeof urls[name],'function',choice+'.'+name+' is called in gateway.cjs and the seam does not answer it');
    assert.deepEqual(urls.Credentials,{0:'include',1:'sameOrigin',2:'omit',3:'unknown',include:0,sameOrigin:1,omit:2,unknown:3},
      choice+': origin-policy compares these numbers, so they are wire values, not labels');
  }
});

test('the two sides agree on the resource types the door itself asks about',()=>{
  // Not a corpus of everything a page can request — the three the gateway compares
  // by name in `gate()`: an iframe, a module worker, and a plain script.
  const TYPES=[{},{isScript:true},{isIframe:true},{isScript:true,isWorkerModule:true},{isXhr:true},{isScript:true,isXhr:true}];
  for(const type of TYPES){
    const mine=codec('native'),theirs=codec('hammerhead');
    const mineKind=mine.getResourceTypeString(type),theirKind=theirs.getResourceTypeString(type);
    assert.equal(mineKind,theirKind,JSON.stringify(type));
    assert.deepEqual(mine.parseResourceType(mineKind),theirs.parseResourceType(theirKind),JSON.stringify(type));
  }
  const mine=codec('native');
  assert.equal(mine.getResourceTypeString({isScript:true,isWorkerModule:true}),'sm','the module-worker kind the worker routes compare against');
});

test('the old engine\'s answer is the live module, so a patch on it is seen through the seam',()=>{
  const urls=require('./engine.cjs').hammerhead('utils/url');
  const seam=codec('hammerhead');
  assert.equal(seam,urls,'handing back a copy would have snapshotted the functions');
  const original=urls.getProxyUrl;
  try {
    urls.getProxyUrl=function marker(){return 'patched';};
    assert.equal(seam.getProxyUrl(),'patched','gateway.cjs replaces this function; a seam that had copied it would keep calling the unpatched one');
  } finally { urls.getProxyUrl=original; }
});

test('the codec is built once, because callers hold on to it',()=>{
  assert.equal(codec('native'),codec('native'));
  assert.equal(codec('hammerhead'),codec('hammerhead'));
});

// The claim the first milestone is built on: with the native engine chosen, part of
// the door loads in a process where the old engine cannot be resolved.
// `Module._resolveFilename` is patched in the child before anything is required, so
// this is a real resolution failure rather than a mocked one — and the negative
// control below is what proves the guard bites.
const GUARD_HEAD=`
const Module=require('node:module');const resolve=Module._resolveFilename;
Module._resolveFilename=function(request,...rest){
  if(/^(rammerhead|testcafe-hammerhead)(\\/|$)/.test(request))throw new Error('vt-no-old-engine: '+request);
  return resolve.call(this,request,...rest);
};
const here=process.argv[1];
`;
const GUARD=GUARD_HEAD+`
const seam=require(here+'/engine-choice.cjs');
const choice=seam.engineChoice();
if(typeof seam.codec(choice).getResourceTypeString!=='function')process.exit(3);
const wanted=process.argv[2].split(',');
for(const name of wanted)require(here+'/'+name);
console.log('loaded '+choice+': '+wanted.join(' + '));
`;
function loadWithoutTheOldEngine(modules,env={}){
  try {
    return {ok:true,out:cp.execFileSync(process.execPath,['-e',GUARD,__dirname,modules],
      {env:{...process.env,...env},encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()};
  } catch (error) { return {ok:false,why:String(error.stderr||'')+String(error.message||'')}; }
}
// The same guard around any code, for the claims that are not about *requiring* something:
// a module may load perfectly well and still reach for the old engine the first time it is
// used, which is a different gap and worth naming separately (`cookie-store.cjs`'s jar).
function runWithoutTheOldEngine(code,env={}){
  try {
    return cp.execFileSync(process.execPath,['-e',GUARD_HEAD+code,__dirname,''],
      {env:{...process.env,...env},encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  } catch (error) { return String(error.stderr||'')+String(error.message||''); }
}

test('the door loads its origin policy with the old engine absent, once the native engine is chosen',()=>{
  const result=loadWithoutTheOldEngine('origin-policy.cjs',{VT_BROWSER_ENGINE:'native'});
  assert.equal(result.ok,true,'it failed for: '+result.why);
  assert.equal(result.out,'loaded native: origin-policy.cjs');
});

test('and the same load fails without the switch, which is what makes the test above mean anything',()=>{
  const result=loadWithoutTheOldEngine('origin-policy.cjs',{});
  assert.equal(result.ok,false,'the same process, same guard, no switch: the old engine is still required');
  assert.match(result.why,/vt-no-old-engine/,'and it fails for the reason the guard gives, not some other');
});

test('the cookie policy loads with the old engine absent, once the native engine is chosen',()=>{
  // These three asked the old engine for exactly one thing: the cookie library behind
  // `getPublicSuffix` and `Cookie.parse` — a dependency, not an engine. `tough-cookie`
  // is now declared in `proxy/package.json`, so answering "is this a first-party
  // cookie?" no longer drags testcafe-hammerhead into a process that chose the native
  // engine, and `realm-origins.cjs` stops inheriting it through `realm-policy.cjs`.
  const wanted='cookie-policy.cjs,realm-policy.cjs,login-import.cjs';
  const result=loadWithoutTheOldEngine(wanted,{VT_BROWSER_ENGINE:'native'});
  assert.equal(result.ok,true,'it failed for: '+result.why);
  assert.equal(result.out,'loaded native: cookie-policy.cjs + realm-policy.cjs + login-import.cjs');
});

test('and those three are what the switch bought, because without it they still load the old engine',()=>{
  // The default answer is the old engine, resolved through `engine.cjs` — so the
  // test above means nothing unless the same load fails with the switch absent.
  const result=loadWithoutTheOldEngine('cookie-policy.cjs',{});
  assert.equal(result.ok,false,'a host that says nothing still gets hammerhead, cookie library included');
  assert.match(result.why,/vt-no-old-engine/,'and it fails for the reason the guard gives: '+result.why.slice(0,200));
});

test('the door loads its cookie bookkeeping without the old engine, and still builds its jar from it',()=>{
  // Two halves of one gap, which moved at different times. Requiring `cookie-store.cjs` no
  // longer resolves the old engine, so a native-mode process can load the door's jar
  // bookkeeping at all. The jar it *builds* is still hammerhead's
  // (`testcafe-hammerhead/lib/session/cookies`, which is where tough-cookie comes in), so
  // cookies are not Lite's own yet: that is the half to delete when the jar moves behind the
  // native engine, and the reason a native-mode host still needs the old engine installed.
  const loaded=loadWithoutTheOldEngine('cookie-store.cjs',{VT_BROWSER_ENGINE:'native'});
  assert.equal(loaded.ok,true,'requiring the store must not need the old engine: '+loaded.why);
  const jar=runWithoutTheOldEngine(`
const {CookieStore}=require(here+'/cookie-store.cjs');
try{new CookieStore().get('main');console.log('jar built with no old engine')}
catch(e){console.log('jar needs it: '+(e.message||e))}`,{'VT_BROWSER_ENGINE':'native'});
  assert.match(jar,/vt-no-old-engine/,'the jar itself is still the old engine\'s: '+jar.slice(0,200));
});

test('the whole door loads with the old engine absent, once the native engine is chosen',()=>{
  // The require graph, measured rather than reasoned about: `gateway.cjs` used to resolve
  // rammerhead the moment it was required — as did its entry point `runtime.cjs` — which is
  // why a native-mode host could not even load the door without the old engine installed.
  // Loading is free of it now. *Booting* still reaches for the old engine in two named
  // places, hammerhead's Session/Proxy and the cookie jar above, and those are the remaining
  // bullets in docs/plans/browser-lite-engine.md rather than a surprise in a deploy.
  const wanted='gateway.cjs,runtime.cjs,viewer.cjs,cookie-store.cjs,worker-module-runtime.cjs,engine.cjs';
  const native=loadWithoutTheOldEngine(wanted,{VT_BROWSER_ENGINE:'native'});
  assert.equal(native.ok,true,'it failed for: '+native.why);
  const hammer=loadWithoutTheOldEngine(wanted,{VT_BROWSER_ENGINE:'hammerhead'});
  assert.equal(hammer.ok,false,'a host that chose the old engine still cannot load the door without it');
  assert.match(String(hammer.why),/vt-no-old-engine/,'and it fails for the engine, not for a missing package');
});

test('the whole native request path loads with the old engine absent',()=>{
  // The seam is only worth having if this is true of the *path* and not just of the
  // modules nearest to it: the codec, the upstream call, the pipeline, the door's policy
  // for one request, and the engine object that ties them together. `gateway.cjs` is the
  // one file still on the old engine's name at module scope, which is why a request can be
  // served natively in a process that could not resolve hammerhead while the *door* still
  // loads it (docs/plans/browser-lite-engine.md, the remaining gap). `realm-url.cjs` belongs
  // in the list because it is the policy the door now installs over the old engine's builder:
  // a native-mode process must be able to answer URLs with it and without hammerhead.
  const wanted='engine/url-codec.cjs,native-upstream.cjs,native-serve.cjs,native-request.cjs,realm-url.cjs,engine/adapter.cjs';
  const result=loadWithoutTheOldEngine(wanted,{VT_BROWSER_ENGINE:'native'});
  assert.equal(result.ok,true,'it failed for: '+result.why);
  assert.equal(result.out,'loaded native: '+wanted.split(',').join(' + '));
});

test('the guard refuses both spellings, so a bare require cannot slip past it',()=>{
  // The milestone's assertion is only as good as the thing that enforces it: a
  // guard that caught `rammerhead/package.json` but not `rammerhead` would let the
  // old engine into a process declared free of it.
  const script=`const M=require('node:module');const r=M._resolveFilename;
    M._resolveFilename=function(q,...a){if(/^(rammerhead|testcafe-hammerhead)(\\/|$)/.test(q))throw new Error('vt-no-old-engine: '+q);return r.call(this,q,...a);};
    for(const name of ['rammerhead','rammerhead/package.json','testcafe-hammerhead/lib/utils/url'])
      {try{require.resolve(name);throw new Error(name+' resolved, so the guard missed it')}catch(e){if(!/vt-no-old-engine/.test(e.message))throw e}}
    if(!require.resolve('ipaddr.js'))throw new Error('unreachable');
    console.log('both refused');`;
  assert.equal(cp.execFileSync(process.execPath,['-e',script],{encoding:'utf8'}).trim(),'both refused',
    'and an ordinary dependency still resolves — the guard refuses two packages, not node_modules');
});

test('the door reports the engine it is running, which is not always the one saved',()=>{
  // The toolbar switch has two states to show: what is running now, and whether a
  // restart is owed because the saved choice differs. Both come from the one control
  // answer, so the screen cannot show two different truths about the same door.
  const fs=require('node:fs'),os=require('node:os');
  const {BrowserGateway}=require('./gateway.cjs');
  const {RealmOrigins}=require('./realm-origins.cjs');
  const running=engineChoice(),other=CHOICES.find(name=>name!==running);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'vt-engine-prefs-'));
  const gateway=new BrowserGateway({
    registry:new RealmOrigins({uid:1000,profile:'a'.repeat(32),secret:'test',domain:'realms.proxy.example.com'}),
    externalProxy:'http://127.0.0.1:1',parentOrigin:'https://ui.example.com',
    relayCapability:'relay',engineSessionId:'enginePrefs',cookieFile:path.join(directory,'cookies.json')});
  try {
    assert.equal(gateway.control('prefs',{}).engine,running,'the answer is the process, not the file');
    const saved=gateway.control('prefs',{save:{engine:other}});
    assert.equal(saved.prefs.engine,other,'the choice is saved at once');
    assert.equal(saved.engine,running,'and the running engine is still what it booted as — the switch shows this as pending');
    assert.equal(gateway.control('prefs',{save:{adblock:false}}).prefs.engine,other,
      'saving the ad-block switch must not quietly undo the engine choice');
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});
