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
  const fs=require('node:fs');
  const source=fs.readFileSync(path.join(__dirname,'gateway.cjs'),'utf8');
  const names=[...new Set([...source.matchAll(/\burls\.([a-zA-Z][\w$]*)/g)].map(m=>m[1]))].sort();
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
const GUARD=`
const Module=require('node:module');const resolve=Module._resolveFilename;
Module._resolveFilename=function(request,...rest){
  if(/^(rammerhead|testcafe-hammerhead)(\\/|$)/.test(request))throw new Error('vt-no-old-engine: '+request);
  return resolve.call(this,request,...rest);
};
const here=process.argv[1];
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

test('what the door still needs the old engine for is its cookie jar',()=>{
  // `cookie-store.cjs` *is* hammerhead's jar (`require('tough-cookie')` inside
  // `testcafe-hammerhead/lib/session/cookies`), so a native-mode process cannot own
  // cookies with it until the jar is Lite's own. Pinned so the list of what is left
  // has one home: when the jar moves behind the native engine, delete this test.
  const jar=loadWithoutTheOldEngine('cookie-store.cjs',{VT_BROWSER_ENGINE:'native'});
  assert.equal(jar.ok,false,'cookie-store is the old engine\'s jar: '+jar.why.slice(0,200));
  assert.match(jar.why,/vt-no-old-engine/,'and for the engine, not for some package missing from the store');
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
