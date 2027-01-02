'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createRealmUrl, webUrl}=require('./realm-url.cjs');
const {RealmOrigins}=require('./realm-origins.cjs');
const {OriginRegistry}=require('./origin-policy.cjs');
const {hammerhead}=require('./engine.cjs');
const parse=value=>hammerhead('utils/url').parseProxyUrl(value);
const urlCodec=require('./engine/url-codec.cjs');

// The door's proxy-URL policy, lifted out of the monkeypatch it lived in. The move itself is
// proved by the rest of the suite (the hammerhead path is unchanged byte for byte, 673 tests),
// so what this file pins is the *policy* — the four rules in the module's header, each of
// which is a scar — and then the thing the move is for: the same policy handed either codec
// answers the same string, which is what lets `gateway.cjs` take its URL vocabulary from the
// seam instead of from the engine being replaced.

const PROFILE='a'.repeat(32);
const SESSION={id:'S'};
const OPTIONS={sessionId:'S'};
const realm=()=>new RealmOrigins({uid:7,profile:PROFILE,secret:'test',domain:'example.test'});
const shared=()=>new OriginRegistry({uid:7,profile:PROFILE,secret:'test',domain:'example.test'});
// The door's codec, in the door's spelling, from either engine.
const CODECS={
  hammerhead:()=>hammerhead('utils/url'),
  native:()=>({getProxyUrl:urlCodec.proxyUrl,parseProxyUrl:urlCodec.parseProxyUrl,
    parseResourceType:urlCodec.parseResourceType,getResourceTypeString:urlCodec.resourceTypeString}),
};
const builder=(kind,registry)=>createRealmUrl({registry,session:SESSION,urls:CODECS[kind]()});

test('one origin, one realm host — and a second origin gets its own',()=>{
  const registry=realm(), url=builder('hammerhead',registry);
  const shop=url('https://shop.example/a',OPTIONS), cdn=url('https://cdn.example/i.png',OPTIONS);
  assert.equal(new URL(shop).host,new URL(registry.map('https://shop.example/a').physical).host,
    'the address is the one the registry derived for that origin');
  assert.notEqual(new URL(shop).host,new URL(cdn).host,
    'a third-party sub-resource is not served from the page\'s realm — that is the fence');
  // Read back with the codec rather than matched as a string: a realm URL's descriptor
  // carries the context the registry derived, and only the door cares what it looks like.
  const parsed=parse(shop);
  assert.equal(parsed.sessionId,'S','the descriptor names this session');
  assert.equal(parsed.destUrl,'https://shop.example/a','and the destination is written plainly after it: '+shop);
  assert.ok(parsed.windowId,'a realm URL carries the window and context the registry derived for it');
  assert.equal(new URL(shop).port,'','the realm answers on the door\'s port, not on the site\'s');
});

test('a shared origin gets its own host too, without the realm machinery',()=>{
  const registry=shared(), url=builder('hammerhead',registry);
  const shop=url('https://shop.example/a',OPTIONS), cdn=url('https://cdn.example/i.png',OPTIONS);
  assert.equal(new URL(shop).host,new URL(registry.register('https://shop.example')).host,'the registered host for that origin');
  assert.notEqual(new URL(shop).host,new URL(cdn).host);
  assert.equal(parse(shop).destUrl,'https://shop.example/a',shop);
  assert.equal(parse(shop).windowId,undefined,'a shared origin has no realm context to carry: '+shop);
});

test('a URL that is already ours is unwrapped, and only when it is ours',()=>{
  const registry=realm(), url=builder('hammerhead',registry);
  const first=url('https://shop.example/a',OPTIONS);
  assert.equal(url(first,OPTIONS),first,
    'a Location header or a link may name the address the tab is on; nesting a proxy URL inside one would fetch a destination whose path is a proxy URL');
  const foreign=first.replace('/S*','/OTHER*'), claimed=url(foreign,OPTIONS);
  // Nested whole, descriptor and all: unwrapping somebody else's session would claim it, and
  // the tab would then be sent to a destination in *this* session's context.
  assert.ok(claimed.includes('/OTHER*'),'the other session\'s descriptor is still in there: '+claimed);
  assert.notEqual(new URL(claimed).host,new URL(foreign).host,
    'and it was mapped like any other destination — this realm for the realm host it points at, not the other session\'s address: '+claimed);
  assert.equal(new URL(claimed).host,new URL(registry.map(new URL(foreign).origin).physical).host,
    '…and mapped to the realm this registry derives for the origin that URL points at');
  assert.ok(claimed.endsWith('/https://shop.example/a'),'…which still names the page it named: '+claimed);
});

test('a scheme that is not a web page is left exactly as written',()=>{
  const url=builder('hammerhead',realm());
  assert.equal(url('itms-appss://apps.itunes.com/x',OPTIONS),'itms-appss://apps.itunes.com/x',
    'a site\'s Location can name an app store, and mapping it used to take the runtime down with it');
  assert.equal(url('mailto:reservations@site.example',OPTIONS),'mailto:reservations@site.example');
  assert.equal(url('javascript:void(0)',OPTIONS),'javascript:void(0)','and a link that is a script is not a request');
});

test('credentials in a destination are dropped, and an address nobody can parse is about:blank',()=>{
  const url=builder('hammerhead',realm());
  const stripped=url('https://user:pass@site.example/a',OPTIONS);
  assert.ok(!stripped.includes('user:pass'),'a password would travel as part of the site\'s own address: '+stripped);
  assert.ok(stripped.includes('site.example/a'),'the destination survives, only its credentials do not');
  assert.equal(url('nonsense',OPTIONS),url('about:blank',OPTIONS),
    'the fallback is the answer the crash-guard gave: something a tab can show, not a throw');
});

test('a websocket destination keeps a websocket scheme, because a browser treats it as a different request',()=>{
  const url=builder('hammerhead',realm());
  const wss=url('wss://chat.example/ws',OPTIONS);
  assert.ok(wss.startsWith('wss://'),'not https:// with a ws:// destination: '+wss);
  // `parseProxyUrl` reads an http(s) proxy URL and answers null for a websocket one, so
  // this one is checked by shape — which is itself worth knowing before anyone hands the door
  // a codec and expects one parser for every scheme.
  assert.ok(wss.endsWith('/wss://chat.example/ws'),wss);
  assert.equal(new URL(wss.replace(/^wss:/,'https:')).host,new URL(url('https://chat.example/x',OPTIONS)).host,
    'and it is the same realm as the http origin it came from');
});

test('a site on its own port is served from the realm\'s port, with the site\'s port kept in the destination',()=>{
  const url=builder('hammerhead',realm());
  const withPort=url('https://site.example:8443/a',OPTIONS);
  assert.equal(new URL(withPort).port,'','the realm answers on 443 whatever the site listens on: '+withPort);
  assert.equal(parse(withPort).destUrl,'https://site.example:8443/a',
    'the port is part of the origin, so it stays in the destination: '+withPort);
});

test('a registry that cannot map a destination answers about:blank rather than throwing',()=>{
  // The realm registry throws when its record limit is hit; the door has always turned that
  // into a page the tab can show, because a throw here once closed every tab.
  const registry=realm();
  registry.map=()=>{throw new Error('Browser context storage limit');};
  assert.equal(builder('hammerhead',registry)('https://shop.example/a',OPTIONS),
    builder('hammerhead',realm())('about:blank',OPTIONS));
});

test('the policy is the same whichever codec the door was given',()=>{
  // The point of lifting the patch out: `gateway.cjs` can take `getProxyUrl` from the seam,
  // and a native-mode process stops reading and writing every URL with the engine it replaced.
  // Separate registries, so a difference below cannot be two registries in different states.
  const CASES=['https://shop.example/a','https://shop.example/','https://cdn.example/i.png','https://site.example:8443/a',
    'http://plain.example/dir/x?q=1&p=2#frag','wss://chat.example/ws','about:blank','https://user:pass@site.example/a',
    'https://xn--bcher-kva.example/café','https://shop.example/a%20b','https://shop.example/ünïcode'];
  for(const destination of CASES) {
    const answers={};
    for(const kind of Object.keys(CODECS)) answers[kind]=builder(kind,realm())(destination,OPTIONS);
    // The old engine writes the colon of a port that is not there; the address is the same.
    const plain=url=>url.replace(/^(https?:\/\/[^/:]+):(?:undefined)?\//,'$1/');
    assert.equal(answers.native,plain(answers.hammerhead),'both codecs, same destination: '+destination);
    // The one case where the door writes something other than what it was given is the
    // credentials case above, where that is the point.
    assert.ok(answers.native.endsWith('/'+(destination.includes('@')?destination.replace('user:pass@',''):destination)),
      '…and it is the destination the door wrote: '+answers.native);
  }
  // The two rules that never reach the codec, pinned for both spellings too.
  for(const kind of Object.keys(CODECS)) {
    const url=builder(kind,realm());
    assert.equal(url('itms-appss://apps.itunes.com/x',OPTIONS),'itms-appss://apps.itunes.com/x');
    assert.equal(url('nonsense',OPTIONS),builder(kind,realm())('about:blank',OPTIONS));
  }
});

test('the registry\'s spelling of a websocket is the http address it is looked up as',()=>{
  assert.equal(webUrl('wss://chat.example/ws'),'https://chat.example/ws');
  assert.equal(webUrl('ws://chat.example/ws'),'http://chat.example/ws');
  assert.equal(webUrl('https://shop.example/a'),'https://shop.example/a','and nothing else is touched');
});

test('the builder refuses to be built without the three things it needs',()=>{
  assert.throws(()=>createRealmUrl({registry:realm(),session:SESSION}),/registry, a session and a codec/);
  assert.throws(()=>createRealmUrl(),/registry, a session and a codec/);
});
