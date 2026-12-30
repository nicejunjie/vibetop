'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {hammerhead}=require('./engine.cjs');
const codec=require('./engine/url-codec.cjs');
const {rewriteCss}=require('./engine/rewrite-css.cjs');

// engine/rewrite-css.test.js says the scanner does what its own documentation
// says. This says what the two engines must agree about while both are deployed:
// given the same stylesheet, which URLs does each of them decide is a resource?
// A sheet whose images one engine rewrites and the other does not is a sheet that
// works on one realm and 404s on the other, so the corpus is the interesting
// CSS, not the common CSS.
//
// The comparison is the URL list rather than the output text, because the old
// engine's stylesheet pass does three more things than proxy a URL — and the
// second half of this file pins those three as choices, so that adopting or
// losing one is a deliberate edit here rather than a silent behaviour change.
const stylesheet=hammerhead('processing/resources/stylesheet');
const CONTEXT={contentInfo:{isCSS:true},destRes:{statusCode:200}};

// Which URLs does an engine actually write a different value over? Not "which
// did it look at": the old engine evaluates its processor on `url()`'s empty
// token and then throws the answer away, and it declines a special page
// (`about:blank`) before the processor is reached — so counting calls would report
// work that never reached the sheet. The native engine's resolver declines the
// same pages, using the same list its URL codec parses with.
const marker='§';
function rewritten(css,run){
  const seen=[];
  const processor=url=>(url&&!codec.isSpecialPage(url)?`${marker}${seen.push(url)}`:url);
  const out=run(processor);
  return [...out.matchAll(new RegExp(`${marker}(\\d+)`,'g'))].map(m=>seen[+m[1]-1]);
}
const byHammerhead=css=>rewritten(css,p=>stylesheet.processResource(css,CONTEXT,'utf-8',p));
const byNative=css=>rewritten(css,p=>rewriteCss(css,p));

// `[hh, native]` — equal rows are agreement; a row where they differ is written
// out twice on purpose, so the difference is visible as data and not as a comment.
const CORPUS=[
  ['a{background:url(a.png)}',               ['a.png'],['a.png']],
  ['a{background:url("a.png")}',             ['a.png'],['a.png']],
  ["a{background:url('a.png')}",             ['a.png'],['a.png']],
  ['a{background:url(  a.png  )}',           ['a.png'],['a.png']],
  ['a{background:url(a.png),url("b.png")}',  ['a.png','b.png'],['a.png','b.png']],
  ['a{mask-image:image-set(url(a.png) 1x,url(b.png) 2x)}',['a.png','b.png'],['a.png','b.png']],
  // A candidate in `image-set()` may be a bare quoted string instead of `url()`, and
  // neither engine proxies it: the old one matches `url(` and so does ours. Measured
  // 2026-12-30 rather than assumed, because `-webkit-image-set("x.png" 1x)` is
  // idiomatic on the iPhone Lite serves. It is not broken either — the candidate
  // resolves against the stylesheet's proxy URL, which carries the site URL as a
  // path prefix (`/s1*w1!css/https://site.test/dir/page.css`), so a sibling path
  // still parses as a site URL and routes through the door — it is simply a form
  // neither door reads.
  ['a{mask-image:image-set("a.png" 1x,"b2x.png" 2x)}',[],[]],
  ['a{mask-image:-webkit-image-set("a.png" 1x)}',[],[]],
  ['a{mask-image:image-set(url(a.png) 1x,"b.png" 2x)}',['a.png'],['a.png']],
  ['@import "o.css";',                       ['o.css'],['o.css']],
  ['@import url(o.css) screen and (min-width:600px);',['o.css'],['o.css']],
  ['a{background:url(/absolute.png)}',       ['/absolute.png'],['/absolute.png']],
  ['a{background:url(//cdn.test/i.png)}',    ['//cdn.test/i.png'],['//cdn.test/i.png']],
  ['a{background:url(../up.png)}',           ['../up.png'],['../up.png']],
  ['a{background:url(#blur)}',               ['#blur'],['#blur']],
  ['a{background:url(about:blank)}',         [],[]],   // a special page is not a resource
  ['a{background:url(data:image/png;base64,AAA)}',['data:image/png;base64,AAA'],['data:image/png;base64,AAA']],
  ['@media (min-width:40em){a{background:url(m.png)}}',['m.png'],['m.png']],
  ['a{background:url()}',                    [],[]],
  ['a{background:url(My Font.woff2)}',       [],[]],   // unquoted, this is not one url token
  // A quoted URL with a space: `[^\s]*?` gives up, so the sheet asked the realm
  // for `My Font.woff2` relative to the proxy URL of the stylesheet.
  ['a{background:url("My Font.woff2")}',     [],['My Font.woff2']],
  ['a{background:url(a\\ b.png)}',           [],['a\\ b.png']],
  ['@import"n.css";',                        [],['n.css']],   // the space is not required by CSS
  ['a{background:URL(U.PNG)}',               [],['U.PNG']],   // function names are case-insensitive
  // And the reverse direction: a regex that cannot tell CSS from text that looks
  // like CSS rewrites URLs the browser never asks for. Each one is a request the
  // native engine does not make.
  ['/* url(c.png) */',                       ['c.png'],[]],
  ['a{content:"url(s.png)"}',                ['s.png'],[]],
];

for(const [css,hh,native] of CORPUS){
  test(`both engines find the same resources in ${JSON.stringify(css)}`,()=>{
    assert.deepEqual(byHammerhead(css),hh,'the engine being replaced');
    assert.deepEqual(byNative(css),native,'the native engine');
  });
}

test('a sheet the scanner cannot read still reaches the browser as written',()=>{
  const broken='a{background:url(},url(b.png)}';
  assert.deepEqual(byNative(broken),['},url(b.png'],'one unterminated url( swallows to the next )');
  assert.deepEqual(byHammerhead(broken),['},url(b.png'],'and so does the old one, the same way');
});

test('the old engine rewrites three things a proxy does not need to, and this engine does not',()=>{
  // Pinned against the reference rather than described, because each of these is
  // a behaviour a reader of this file could reasonably expect to be preserved.
  const processed=stylesheet.processResource('a:hover{color:red}',CONTEXT,'utf-8',u=>u);
  assert.match(processed,/data-hammerhead-hovered/,'`:hover` becomes an attribute selector');
  assert.equal(rewriteCss('a:hover{color:red}',u=>u),'a:hover{color:red}','the native engine leaves the rule alone');
  // The attribute selector exists because that engine rewrites the *attribute* to
  // a proxy URL and keeps the author\'s value in a stored attribute; whether the
  // native engine needs the equivalent is its HTML rewriter\'s decision, not the
  // stylesheet pass\' — see docs/plans/browser-lite-engine.md.
  assert.match(stylesheet.processResource('a[href="x"]{color:red}',CONTEXT,'utf-8',u=>u),/href-hammerhead-stored-value/);
  assert.match(stylesheet.processResource('/*# sourceMappingURL=a.css.map */',CONTEXT,'utf-8',u=>u),/^\s*$/,'source map comments are dropped');
});
