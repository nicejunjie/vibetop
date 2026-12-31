'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {hammerhead}=require('./engine.cjs');
const {URL_ATTR_TAGS}=hammerhead('processing/dom/attributes');
const {URL_ATTRIBUTES}=require('./engine/rewrite-html.cjs');
const {PROTOTYPE_URL_PROPERTIES,URL_ATTRIBUTE_NAMES,URL_LIST_ATTRIBUTE_NAMES}=require('./engine/client/dom-urls.js');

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
// A value that is a list of URLs with descriptors, so the IDL property is a plain string and
// translating it means splitting the list. In the client table they are, since 2026-12-30 —
// a page that renders in JavaScript assigns `img.srcset` at runtime and a list left alone
// leaves every candidate a raw site URL the door never admitted (Figma's Community
// thumbnails, 403 by the dozen) — but they are in it as *lists*, which `dom-urls.js` says
// with `URL_LIST_ATTRIBUTE_NAMES` and the assertions below pin.
const CANDIDATE_LISTS=new Set(['srcset','imagesrcset']);

// Merged rather than mapped: an interface can appear twice in the table, once for its URL
// properties and once for its candidate lists, because the marker that tells the two apart
// covers a whole entry. A `new Map(…)` would let the second entry overwrite the first and
// report `img.src` as missing from a table that has it.
const client=new Map();
for(const [iface,names] of PROTOTYPE_URL_PROPERTIES){
  if(!client.has(iface)) client.set(iface,new Set());
  for(const name of names) client.get(iface).add(name.toLowerCase());
}
// `src` is the media interface's in a browser, and both media elements inherit it.
for(const iface of ['HTMLVideoElement','HTMLAudioElement'])
  client.set(iface,new Set([...(client.get(iface)||[]),...client.get('HTMLMediaElement')]));
const server=new Map(Object.entries(URL_ATTRIBUTES).map(([tag,names])=>[tag,new Set(names)]));

for(const [attribute,tags] of Object.entries(URL_ATTR_TAGS)){
  for(const tag of tags){
    const name=`the old engine treats ${tag}.${attribute} as a URL`;
    test(name,()=>{
      assert.ok(server.has(tag)&&server.get(tag).has(attribute)||CANDIDATE_LISTS.has(attribute),
        `the server must proxy ${tag}.${attribute} or the browser would fetch it directly`);
      if(CANDIDATE_LISTS.has(attribute)){
        const iface=TAG_INTERFACE[tag];
        assert.ok(iface&&client.has(iface)&&client.get(iface).has(attribute),
          `${tag}.${attribute} is a list the old engine rewrites, so the client translates it too — as a list`);
        assert.ok(URL_LIST_ATTRIBUTE_NAMES.has(attribute)&&!URL_ATTRIBUTE_NAMES.has(attribute),
          `${iface}.${attribute} is marked a candidate list, so no path wraps "a.png 1x, b.png 2x" as one destination`);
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

test('a candidate list is translated as a list, by the one module that knows how',()=>{
  // `srcset` is in the old engine's table as a URL attribute, the native server rewrites it,
  // and the native client translates the property too — but through the door's own splitter
  // rather than the single-URL path. Pinned here because it is the one entry the client table
  // holds under a different meaning than its neighbours, and the wrong reading would turn a
  // thumbnail list into one enormous destination the door cannot serve.
  assert.ok(URL_ATTR_TAGS.srcset.includes('img'),'the old engine rewrites it');
  assert.ok(server.get('img').has('srcset'),'so does ours');
  assert.ok(URL_LIST_ATTRIBUTE_NAMES.has('srcset'),'the client translates it, as a list');
  assert.ok(!URL_ATTRIBUTE_NAMES.has('srcset'),
    'and not as a URL: the splitter is `engine/srcset.cjs`, which `adapter.cjs` loads ahead of the file that calls it');
});
