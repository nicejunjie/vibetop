'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {hammerhead}=require('./engine.cjs');
const {URL_ATTR_TAGS}=hammerhead('processing/dom/attributes');
const {URL_ATTRIBUTES}=require('./engine/rewrite-html.cjs');
const {PROTOTYPE_URL_PROPERTIES}=require('./engine/client/dom-urls.js');

// Which URL attributes the old engine treats as URLs, measured rather than remembered,
// against the two tables the native engine has: the server's (which attributes of a tag
// get proxied) and the client's (which properties of an interface get translated). A
// drift between the three is a page that reads back the address it was served — the
// server proxied an attribute the client does not translate, or the client translates a
// property whose attribute the server left as the site wrote it.
//
// The old engine's table is the one that has to be covered, because it is the one with
// years of real pages behind it. Where the native engine knows more (`poster`,
// `imagesrcset`, `xlink:href`), that is recorded as an addition rather than a difference.
const TAG_INTERFACE={
  a:'HTMLAnchorElement', area:'HTMLAreaElement', base:'HTMLBaseElement', link:'HTMLLinkElement',
  image:'HTMLImageElement', img:'HTMLImageElement', source:'HTMLSourceElement', track:'HTMLTrackElement',
  script:'HTMLScriptElement', frame:'HTMLFrameElement', iframe:'HTMLIFrameElement', embed:'HTMLEmbedElement',
  video:'HTMLVideoElement', audio:'HTMLAudioElement', input:'HTMLInputElement', button:'HTMLButtonElement',
  form:'HTMLFormElement', object:'HTMLObjectElement',
};
// A URL attribute with no URL *property* to translate: `<html manifest>` is a download
// hint the browser reads from the attribute and `HTMLHtmlElement` has no matching IDL
// attribute; `<image href>` is the legacy spelling of `<img>` and no current browser
// puts `href` on `HTMLImageElement.prototype`. Both are still proxied — the server's
// table covers them — so what is missing is only the property, which is what a page
// would otherwise read back as a realm host.
const ATTRIBUTE_ONLY=[['html','manifest'],['HTMLImageElement','href']];
// A value that is a list of URLs with descriptors, so the IDL property is a plain
// string and translating it means splitting the list. Deliberately not in the client
// table, which is pinned below rather than left to be noticed.
const CANDIDATE_LISTS=new Set(['srcset','imagesrcset']);

const client=new Map(PROTOTYPE_URL_PROPERTIES.map(([iface,names])=>[iface,new Set(names)]));
const server=new Map(Object.entries(URL_ATTRIBUTES).map(([tag,names])=>[tag,new Set(names)]));

for(const [attribute,tags] of Object.entries(URL_ATTR_TAGS)){
  for(const tag of tags){
    const name=`the old engine treats ${tag}.${attribute} as a URL`;
    test(name,()=>{
      assert.ok(server.has(tag)&&server.get(tag).has(attribute)||CANDIDATE_LISTS.has(attribute),
        `the server must proxy ${tag}.${attribute} or the browser would fetch it directly`);
      if(CANDIDATE_LISTS.has(attribute)){
        for(const [iface,names] of client) assert.ok(!names.has(attribute),
          `${iface}.${attribute}: a candidate list is not a single URL, so the property stays the browser's own`);
        return;
      }
      const iface=TAG_INTERFACE[tag];
      if(!iface){
        assert.ok(ATTRIBUTE_ONLY.some(([t,a])=>t===tag&&a===attribute),
          `${tag}.${attribute} has no interface in the client table, so it needs a reason to be missing`);
        return;
      }
      assert.ok(client.has(iface),`${iface} is not in the client table at all, so ${tag}.${attribute} would read back proxied`);
      if(!client.get(iface).has(attribute)){
        assert.ok(ATTRIBUTE_ONLY.some(([t,a])=>t===iface&&a===attribute),
          `${iface}.${attribute} is missing from the client table: the server would proxy it and the page would read the realm host`);
        return;
      }
      assert.ok(server.has(tag)&&server.get(tag).has(attribute),
        `and ${tag}.${attribute} must be in the server's table too, or the browser would fetch it directly: ${JSON.stringify([...(server.get(tag)||[])])}`);
    });
  }
}

test('the client translates nothing the server does not proxy',()=>{
  // The other direction, and the quieter failure: translating a property whose
  // attribute was left alone means a page reads a resolved address for a value that
  // was never meant to be one — which looks identical to working, until a relative
  // value differs.
  const proxied=new Set([...server.values()].flatMap(names=>[...names]));
  for(const [iface,names] of client){
    for(const name of names) assert.ok(proxied.has(name),`${iface}.${name}: no tag's entry lists "${name}" as a URL attribute`);
  }
});

test('what the native engine knows beyond the old one, recorded rather than assumed',()=>{
  const theirs=new Set(Object.keys(URL_ATTR_TAGS));
  const ours=new Set([...server.values()].flatMap(names=>[...names]));
  for(const addition of ['poster','imagesrcset','xlink:href']){
    assert.ok(ours.has(addition),addition+' is why the native table exists');
    assert.ok(!theirs.has(addition),addition+' is not in the old engine\'s table — this test is the record of that');
  }
  // `ping` is a beacon and the deployed engine drops it; rewriting it would be a
  // behaviour change dressed up as a fix.
  assert.ok(!ours.has('ping'),'so a page that pings still pings the site, or not at all, exactly as it does today');
});

test('a candidate list is not a URL property, in either engine',()=>{
  // `srcset` is in the old engine's table as a URL attribute, and the native server
  // rewrites it, but the IDL property is a plain string holding a list — so the
  // client leaves it alone. Pinned here because it is the one entry that is in one
  // table and deliberately not the other.
  assert.ok(URL_ATTR_TAGS.srcset.includes('img'),'the old engine rewrites it');
  assert.ok(server.get('img').has('srcset'),'so does ours');
  for(const [iface,names] of client) assert.ok(!names.has('srcset'),`${iface} must not translate a candidate list as a URL`);
});
