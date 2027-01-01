'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {hammerhead,engineRequire}=require('./engine.cjs');
require('./gateway.cjs');
const codec=require('./engine/url-codec.cjs');
const {resourceTypeFor}=require('./engine/resource-type.cjs');
const {createNativeEngine}=require('./engine/adapter.cjs');

// What a rewritten URL's type segment has to say, measured against the engine being
// replaced rather than reasoned about. The old engine's rule is written for a DOM node
// and consults the browser about `target`; the server-side pass answers those questions
// with constants, so the rule that actually runs is shorter than the one in the source.
// So: run the old engine's server pass over each construct and record what it asked for,
// then require the native engine to write the same thing in the same place.
//
// Each case is the HTML the old engine sees and, for every URL it asks about, the `where`
// a native rewriting pass reports for that place. A case that lists no URL is one the old
// engine leaves alone server-side — recorded as a divergence, not a failure, because the
// native engine proxies it and says so below.

const parse5 = engineRequire(engineRequire.resolve('parse5', {paths: [engineRequire.resolve('testcafe-hammerhead/package.json')]}));
const DomProcessor = hammerhead('processing/dom'), Adapter = hammerhead('processing/dom/parse5-dom-adapter');
const {walkElements} = hammerhead('utils/parse5');
const PROXY_SHAPE = codec.proxyUrl('https://site.example/',
  {sessionId: 'S', proxyProtocol: 'https:', proxyHostname: 'bl.example', proxyPort: 443});

// What the old engine's server pass asked for, per construct. `type` is the second
// argument its `urlReplacer` received (`''` = the document's own type, `(none)` = the
// replacer was called without one, which means the same thing on the wire).
const CASES = [
  {html: '<a href="/plain">x</a>', asks: [{url: '/plain', type: '', where: {tag: 'a', attribute: 'href'}}]},
  {html: '<a href="/named" target="frame1">x</a>', asks: [{url: '/named', type: '', where: {tag: 'a', attribute: 'href'}}]},
  {html: '<a href="/top" target="_top">x</a>', asks: [{url: '/top', type: '', where: {tag: 'a', attribute: 'href'}}]},
  {html: '<iframe src="/frame.html"></iframe>', asks: [{url: '/frame.html', type: 'i', where: {tag: 'iframe', attribute: 'src'}}]},
  {html: '<iframe src="/named" target="frame1"></iframe>', asks: [{url: '/named', type: 'i', where: {tag: 'iframe', attribute: 'src'}}]},
  {html: '<!doctype html><html><frameset><frame src="/old.html"></frameset>', asks: [{url: '/old.html', type: 'i', where: {tag: 'frame', attribute: 'src'}}]},
  {html: '<form action="/post"></form>', asks: [{url: '/post', type: 'f', where: {tag: 'form', attribute: 'action'}}]},
  {html: '<input formaction="/go">', asks: [{url: '/go', type: 'f', where: {tag: 'input', attribute: 'formaction'}}]},
  {html: '<button formaction="/go"></button>', asks: [{url: '/go', type: 'f', where: {tag: 'button', attribute: 'formaction'}}]},
  {html: '<input type="image" src="/go.png" formaction="/go2">', asks: [
    {url: '/go.png', type: 'f', where: {tag: 'input', attribute: 'src'}},
    {url: '/go2', type: 'f', where: {tag: 'input', attribute: 'formaction'}}]},
  {html: '<script src="/app.js"></script>', asks: [{url: '/app.js', type: 's', where: {tag: 'script', attribute: 'src'}}]},
  {html: '<script type="module" src="/mod.js"></script>', asks: [{url: '/mod.js', type: 's', where: {tag: 'script', attribute: 'src'}}]},
  {html: '<link rel="stylesheet" href="/a.css">', asks: [{url: '/a.css', type: '', where: {tag: 'link', attribute: 'href', rel: 'stylesheet'}}]},
  {html: '<link rel="import" href="/cmp.html">', asks: [{url: '/cmp.html', type: 'h', where: {tag: 'link', attribute: 'href', rel: 'import'}}]},
  {html: '<link rel="modulepreload" href="/mod.js">', asks: [{url: '/mod.js', type: 's', where: {tag: 'link', attribute: 'href', rel: 'modulepreload'}}]},
  {html: '<link rel="preload" as="script" href="/p.js">', asks: [{url: '/p.js', type: 's', where: {tag: 'link', attribute: 'href', rel: 'preload', as: 'script'}}]},
  {html: '<link rel="preload" as="image" href="/p.jpg">', asks: [{url: '/p.jpg', type: '', where: {tag: 'link', attribute: 'href', rel: 'preload', as: 'image'}}]},
  {html: '<link rel="icon" href="/f.ico">', asks: [{url: '/f.ico', type: '', where: {tag: 'link', attribute: 'href', rel: 'icon'}}]},
  {html: '<object data="/o.swf"></object>', asks: [{url: '/o.swf', type: 'o', where: {tag: 'object', attribute: 'data'}}]},
  {html: '<embed src="/e.swf">', asks: [{url: '/e.swf', type: '', where: {tag: 'embed', attribute: 'src'}}]},
  {html: '<img src="/i.png">', asks: [{url: '/i.png', type: '', where: {tag: 'img', attribute: 'src'}}]},
  {html: '<img srcset="/a.png 1x, /b.png 2x">', asks: [{url: '/a.png 1x, /b.png 2x', type: '', where: {tag: 'img', attribute: 'srcset'}}]},
  {html: '<video poster="/p.jpg"></video>', asks: [{url: '/p.jpg', type: '', where: {tag: 'video', attribute: 'poster'}}]},
  {html: '<track src="/cc.vtt">', asks: [{url: '/cc.vtt', type: '', where: {tag: 'track', attribute: 'src'}}]},
  {html: '<source src="/s.mp4">', asks: [{url: '/s.mp4', type: '', where: {tag: 'source', attribute: 'src'}}]},
  {html: '<area href="/a">', asks: [{url: '/a', type: '', where: {tag: 'area', attribute: 'href'}}]},
  {html: '<base href="/b">', asks: [{url: '/b', type: '', where: {tag: 'base', attribute: 'href'}}]},
  {html: '<div style="background:url(/bg.png)"></div>', asks: [{url: '/bg.png', type: '', where: {tag: 'div', attribute: 'style', css: true}}]},
  // The old engine skips these on the server, so there is nothing to match: an anchor
  // whose target is `_parent` (it cannot know whether the parent is a frame) and an
  // iframe with `srcdoc` and no `src`. The native engine proxies both as documents.
  {html: '<a href="/parent" target="_parent">x</a>', asks: []},
  {html: '<iframe src="/parent" target="_parent"></iframe>', asks: [{url: '/parent', type: 'i', where: {tag: 'iframe', attribute: 'src'}}]},
];

function asked(html) {
  // A `frame` is only a frame inside a frameset, so a case may bring its own document.
  const root = parse5.parse(/^<!doctype/i.test(html) ? html : '<!doctype html><body>' + html + '</body>');
  const processor = new DomProcessor(new Adapter(false, {}, () => {}, () => {}));
  const calls = [];
  // The old engine calls the replacer once with `/` to learn the proxy's shape; that is
  // not a resource, so it is not recorded.
  const replacer = (url, resourceType) => {
    if (url === '/') return PROXY_SHAPE;
    calls.push({url, type: resourceType === undefined ? '' : resourceType});
    return 'PROXIED';
  };
  walkElements(root, el => processor.processElement(el, replacer));
  return calls;
}

test('the old engine\'s server pass types these constructs this way (measured, not read)',()=>{
  for(const {html,asks} of CASES)
    assert.deepEqual(asked(html).map(call=>[call.url,call.type]),asks.map(ask=>[ask.url,ask.type]),
      html+' — if this changed, the engine moved its rule and the native table has to be re-measured');
});

// The one place the two differ: the door refused both as the old engine types them, and they are frames.
const FRAMED=new Set(['object','embed']);
test('and the native table says the same thing for the same place',()=>{
  for(const {html,asks} of CASES)
    for(const ask of asks)
      assert.equal(resourceTypeFor(ask.where),FRAMED.has(ask.where.tag)?'i':ask.type||null,`${html} at ${ask.where.tag}[${ask.where.attribute}]`);
});

test('a named target makes nothing an iframe on the server, whatever the source says',()=>{
  // The old engine's rule has an `isIframe` term for a named `target`, but it needs the
  // browser's answer about whether that name exists, so server-side it is always false.
  // Pinning this is what keeps the native table from growing a term it cannot evaluate.
  assert.equal(resourceTypeFor({tag:'a',attribute:'href',target:'frame1'}),null);
  assert.equal(resourceTypeFor({tag:'form',attribute:'action',target:'frame1'}),'f');
  assert.deepEqual(asked('<a href="/x" target="frame1">x</a>'),[{url:'/x',type:''}]);
});

test('the divergence, named: an anchor with target=_parent',()=>{
  // The old engine leaves the attribute alone server-side, so the tab gets the site's
  // relative URL inside the realm and resolves it against the *realm* address — which is
  // how a `bl-…` host can leak into a navigation. The native engine proxies it, typed as
  // the document it is.
  assert.deepEqual(asked('<a href="/x" target="_parent">x</a>'),[]);
  assert.equal(resourceTypeFor({tag:'a',attribute:'href',target:'_parent'}),null);
});

test('the native page pass writes the type into the URL it produces',()=>{
  // Not the table but the wiring: a rewrite pass that computed the right type and then
  // failed to hand it to the codec would pass the two tests above and still send every
  // sub-resource of a page to the door as a document.
  const engine = createNativeEngine({url: (destination, options = {}) => codec.proxyUrl(destination, {
    sessionId: 'S', proxyProtocol: 'https:', proxyHostname: 'bl.example', proxyPort: 443,
    ...(options.resourceType ? {resourceType: options.resourceType} : {}),
  })});
  const html = engine.rewrite({kind: 'page', baseUrl: 'https://site.example/dir/page.html',
    text: '<iframe src="/f"></iframe><script src="/a.js"></script><form action="/p"></form>'
      + '<link rel="modulepreload" href="/m.js"><link rel="stylesheet" href="/a.css"><img src="/i.png">'
      + '<div style="background:url(/bg.png)"></div>'});
  assert.ok(html.includes('/S!i/https://site.example/f'), 'a frame is a frame: '+html);
  assert.ok(html.includes('/S!s/https://site.example/a.js'), 'a script is a script');
  assert.ok(html.includes('/S!f/https://site.example/p'), 'a form is a form');
  assert.ok(html.includes('/S!s/https://site.example/m.js'), 'a modulepreload is a script');
  assert.ok(html.includes('/S/https://site.example/a.css'), 'a stylesheet is the document\'s own kind of thing');
  assert.ok(html.includes('/S/https://site.example/i.png'), 'and so is an image');
  assert.ok(html.includes('/S/https://site.example/bg.png'), 'a URL inside a style keeps the document\'s type');
});

test('a stylesheet fetched as its own document still types its url() as a document',()=>{
  // `where.css` is the pass saying "I am inside a style", and the measured answer for a
  // style's URLs is the document's own type — so the type of the *request* must not leak
  // into the URLs it carries.
  const engine = createNativeEngine({url: (destination, options = {}) => codec.proxyUrl(destination, {
    sessionId: 'S', proxyProtocol: 'https:', proxyHostname: 'bl.example', proxyPort: 443,
    ...(options.resourceType ? {resourceType: options.resourceType} : {}),
  })});
  const css = engine.rewrite({kind: 'css', baseUrl: 'https://site.example/dir/a.css', text: 'a{background:url(i.png)}'});
  assert.ok(css.includes('/S/https://site.example/dir/i.png'), css);
});
