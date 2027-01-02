'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
require('./gateway.cjs');   // applies Browser Lite's build patches to the engine copy, as every Lite test does
const {hammerhead}=require('./engine.cjs');
const {rewriteHtml}=require('./engine/rewrite-html.cjs');

// engine/rewrite-html.test.js says the scanner does what its own documentation
// says. This asks the question that matters while both engines are deployed: given
// the same document, which values does each one decide is a request? A page whose
// poster one engine proxies and the other does not is a page with a missing poster
// on one realm, so the corpus is the CSS-and-markup that real sites write, and the
// rows where the two disagree are written out as data rather than as prose.
//
// The comparison is the rewritten values, not the output text: the old engine
// parses and re-serialises the document (so quotes, case and whitespace move),
// injects its bootstrap nodes, and gives every proxied attribute a second
// `*-hammerhead-stored-value` twin. None of that is a claim about which resources
// the page will ask for, and all of it is payload this engine is dropping.
const page=hammerhead('processing/resources/page');
const MARK='§';

// The old engine's page pass declines a fragment, a `data:` URI and a scripted or
// mailto href — and does not decline `about:blank`, which it sends to the proxy so
// that a frame gets a realm instead of a bare `about:`. The same policy is given to
// both engines here, because it is the resolver's job in either: this test is about
// what each one asks about, not about what a resolver then decides.
const NOT_A_REQUEST=/^(data|javascript|mailto|blob|tel|filesystem):/i;
const decline=value=>!value||value[0]==='#'||NOT_A_REQUEST.test(value);

function context(){
  const charset={get:()=>'utf-8',fromMeta:()=>'utf-8'};
  return {contentInfo:{isPage:true,isHtml:true,requireProcessing:true,charset:'utf-8'},charset,
    pageUrl:'https://site.test/dir/page.html',destRes:{statusCode:200,headers:{}},destReq:{headers:{}},
    serverInfo:{crossDomainPort:18992,hostname:'realm.test',protocol:'https:',port:18991},
    // No request-event listeners: that is TestCafe's resource-mocking API, which a
    // browser session never uses — and it is what leaves `<img src>` to the client.
    session:{requestHookEventProvider:{hasRequestEventListeners:()=>false},options:{allowMultipleWindows:false}},
    windowId:'w1',referrer:'about:blank',isIframe:false,
    getInjectableStyles:()=>[],getInjectableScripts:()=>[]};
}
function byHammerhead(html){
  const seen=[];
  const processor=value=>decline(value)?value:`${MARK}${seen.push(value)}`;
  const output=page.processResource(html,context(),{get:()=>'utf-8',fromMeta:()=>'utf-8'},processor);
  return [...String(output).matchAll(new RegExp(`${MARK}(\\d+)`,'g'))].map(m=>seen[+m[1]-1]).sort();
}
function byNative(html){
  const seen=[];
  const url=value=>decline(value)?value:`${MARK}${seen.push(value)}`;
  const output=rewriteHtml(html,{url});
  return [...String(output).matchAll(new RegExp(`${MARK}(\\d+)`,'g'))].map(m=>seen[+m[1]-1]).sort();
}

// Rows where the two engines must agree, whatever else they do.
const AGREEMENTS=[
  '<a href="x">l</a>',
  '<a href="/a?x=1&amp;y=2">e</a>',
  '<base href="/app/">',
  '<link rel=stylesheet href="a.css">',
  '<form action="s"></form>',
  '<input type=image src="/i.png">',
  '<script src="a.js"></script>',
  '<area href="/area"><object data="o.swf"></object>',
  '<html manifest="m.appcache"></html>',
  '<video poster="p.jpg"><track src="cc.vtt"></video>',
  '<link rel=preload as=image imagesrcset="a.jpg 1x, b.jpg 2x">',
  '<div style="background:url(bg.png);color:red">s</div>',
  '<style>i{background:url(i.png)}</style>',
  '<a href="about:blank">a</a>',
  '<a href="#frag">f</a>',
  '<a href="data:image/gif;base64,R0lG">d</a>',
  '<a href="javascript:void(0)">j</a>',
  '<a href="mailto:a@b.test">m</a>',
  '<a href="/x" ping="https://track.example/p" target="_blank">l</a>',
  '<a href="/x"><!-- <img src="c.png"> --></a>',
  '<svg><image xlink:href="/i.svg"></image><use href="#i"></use></svg>',
];
for(const html of AGREEMENTS){
  test(`both engines proxy the same values in ${html.slice(0,58)}`,()=>{
    assert.deepEqual(byNative(html),byHammerhead(html));
  });
}

// And the rows where they do not, each with the reason it is allowed.
test('a refresh whose address comes before `http-equiv` leaves the old engine\'s page, and not ours',()=>{
  const html='<meta content="5; url=/next" http-equiv="refresh">';
  assert.deepEqual(byHammerhead(html),[]);
  assert.deepEqual(byNative(html),['/next'],'linkedin.com and pages.github.com forward this way');
});

test('`<img src>` is the client\'s in the old engine, and the scanner\'s here',()=>{
  // The old engine proxies an image's src only when the session has request-event
  // listeners — TestCafe's mocking API, which a browser never uses — so a served
  // page keeps `src="p.png"` and the client rewrites it after load. That works
  // because a proxy URL is path-prefixed with its destination's directory, so a
  // relative URL resolves to a valid proxy URL on its own; the native engine does
  // not get to assume that (an absolute-path `/x.png` does not), so its adapter
  // will proxy images on the wire and this row will move to the list above.
  assert.deepEqual(byHammerhead('<img src="p.png">'),[]);
  assert.deepEqual(byNative('<img src="p.png">'),['p.png']);
});

test('a srcset list is proxied candidate by candidate',()=>{
  // The old engine's page pass hands the whole attribute over as one value; the
  // native engine splits it the way a browser does, which is what Browser Lite's
  // own srcset patch asks for (a CDN URL with commas in its query — CNN's
  // `?q=h_384,w_256,c_fill` — is one image, not three broken ones).
  assert.deepEqual(byHammerhead('<img srcset="a.png 1x, b.png 2x">'),['a.png 1x, b.png 2x']);
  assert.deepEqual(byNative('<img srcset="a.png 1x, b.png 2x">'),['a.png','b.png']);
  assert.deepEqual(byNative('<img srcset="https://cdn.test/i?q=h_384,w_256,f_webp 1x, b.png 640w">'),
    ['b.png','https://cdn.test/i?q=h_384,w_256,f_webp'],   // one image with a query, not three broken ones
    'a comma inside a URL does not end a candidate');
});

test('`srcdoc` is a document, and this pass does not go inside one yet',()=>{
  assert.deepEqual(byHammerhead('<iframe srcdoc="&lt;a href=&#39;/y&#39;&gt;z&lt;/a&gt;"></iframe>'),['/y']);
  assert.deepEqual(byNative('<iframe srcdoc="&lt;a href=&#39;/y&#39;&gt;z&lt;/a&gt;"></iframe>'),[],
    'named in rewrite-html.cjs as deferred: a nested document needs a nested pass');
});

test('an empty href reaches the resolver on both sides, and the resolver declines it',()=>{
  // Both engines hand the empty value over; nothing is rewritten, because
  // `href=""` means this document — which in a realm is already a proxy URL.
  const raw=v=>`P/${v}`;
  assert.match(String(page.processResource('<a href="">e</a>',context(),{get:()=>'utf-8'},raw)),/href="P\/"/);
  assert.equal(rewriteHtml('<a href="">e</a>',{url:raw}),'<a href="P/">e</a>');
});

test('what the old engine adds to the document is not a rewrite',()=>{
  const html='<a href="/x">l</a>';
  const output=page.processResource(html,context(),{get:()=>'utf-8',fromMeta:()=>'utf-8'},value=>`P/${value}`);
  assert.match(output,/href-hammerhead-stored-value="\/x"/,'the author\'s value is kept in a second attribute');
  assert.match(output,/charset-hammerhead-shadow-ui/,'and bootstrap nodes are injected into <head> and <body>');
  assert.equal(rewriteHtml(html,{url:value=>`P/${value}`}),'<a href="P//x">l</a>',
    'the native pass changes the value and nothing else — which is the payload this engine exists to remove');
});
