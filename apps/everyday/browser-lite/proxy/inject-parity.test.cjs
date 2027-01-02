'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
require('./gateway.cjs');   // applying Lite's patches to the engine copy is what this does
const {hammerhead}=require('./engine.cjs');
const {injectScripts,childTags}=require('./engine/inject.cjs');
const page=hammerhead('processing/resources/page');

// Where the client bundle lands in a document, measured against the engine being
// replaced rather than asserted from a guess. The old engine parses with parse5 and
// calls `insertBeforeFirstScript(node, head)`; the native one splices over the
// author's bytes with `engine/inject.cjs`. Those cannot agree on bytes — parse5
// rewrites `<!doctype html>`, wraps a bare `<div>` in a whole document and drops the
// whitespace between tags — so what this corpus requires is the *rule*: the bundle is
// in the head, and ahead of every script the page wrote.
const MARKER='/__vt/inject-parity.js';
const CONTEXT={
  serverInfo:{domain:'vt-proxy.example.com',crossDomainPort:1337,hostname:'127.0.0.1'},
  session:{pageLoadMode:'dom',requestHookEventProvider:{hasRequestEventListeners:()=>false},
    getIframePayloadScript:()=>Promise.resolve(''),getPayloadScript:()=>Promise.resolve(''),
    options:{allowMultipleWindows:true},externalProxySettings:null,
    cookies:{getHeader:()=>undefined}},
  req:{headers:{}},
  dest:{protocol:'https:',hostname:'site.example',host:'site.example',port:443,url:'https://site.example/a/b'},
  isIframe:false,isAjax:false,isPage:true,
  getInjectableStyles:()=>[],getInjectableScripts:()=>[MARKER],
  resolveInjectableUrl:url=>url,
};
const charset={get:()=>'utf-8',fromMeta:()=>false};
const byHammerhead=html=>page.processResource(html,CONTEXT,charset,url=>url);
const byNative=html=>injectScripts(html,[MARKER]);

// The rule, read off an output: the bundle is ahead of every script the page wrote,
// and ahead of its body — which is what "in the head" means to a scanner, since a
// document need not contain a `<head>` tag for a browser to synthesise one. The old
// engine's own nodes are marked `*-hammerhead-shadow-ui` and are not the page's.
function placement(html){
  const markerAt=html.indexOf(MARKER);
  // One shared definition of "a script the page wrote", from the same scanner that
  // decides where to splice: a `<script` inside a comment, a style body or a noscript
  // block is text, and a naive regex would count it. Both outputs are judged with it,
  // so the comparison is about position and not about who parses what.
  let firstAuthorAt=-1;
  for(const tag of childTags(html,0,html.length)){
    if(tag.name!=='script')continue;
    const text=html.slice(tag.start,tag.end);
    if(/shadow-ui/.test(text)||text.includes(MARKER))continue;
    firstAuthorAt=tag.start;break;
  }
  const bodyAt=html.search(/<body\b/i);
  return{markerAt,firstAuthorAt,bodyAt,aheadOfScripts:markerAt>=0&&(firstAuthorAt<0||markerAt<firstAuthorAt),
    beforeBody:markerAt>=0&&(bodyAt<0||markerAt<bodyAt)};
}

const DOCUMENTS=[
  ['a head with a title and no script','<html><head><meta charset="utf-8"><title>T</title></head><body><p>hi</p></body></html>'],
  ['a head with a page script','<html><head><script src="app.js"></script></head><body>x</body></html>'],
  ['a head with a link, then a script','<html><head><link rel=stylesheet href=a.css><script src=app.js></script></head><body>x</body></html>'],
  ['no head at all','<html><body><script src=app.js></script></body></html>'],
  ['a script ahead of the head','<!DOCTYPE html><script>var first=location</script><!DOCTYPE html><html><head><script src=app.js></script></head><body>x</body></html>'],
  ['a fragment','<div>a</div>'],
  ['uppercase','<HTML><HEAD><SCRIPT src=app.js></SCRIPT></HEAD><BODY>y</BODY></HTML>'],
  ['a commented-out script','<html><head><!-- <script src=old.js></script> --><script src=app.js></script></head><body>z</body></html>'],
  ['a style naming a script','<html><head><style>a[href="<script"]{color:red}</style><script src=app.js></script></head><body>x</body></html>'],
  ['a noscript fallback','<html><head><noscript><script src=fallback.js></script></noscript><script src=app.js></script></head><body>x</body></html>'],
  ['a base and a preloaded script','<!doctype html><html><head><base href="/deep/"><link rel=preload as=script href=p.js><script src=app.js></script></head><body></body></html>'],
  ['a head whose script is last of many','<html><head><meta charset=utf-8><title>T</title><link rel=icon href=i.ico><script>window.x=1</script></head><body>w</body></html>'],
];

for(const [name,html] of DOCUMENTS){
  test(`both engines put the bundle in the head, ahead of the page's scripts: ${name}`,()=>{
    const mine=placement(byNative(html));
    assert.ok(mine.aheadOfScripts,'the native engine: '+JSON.stringify(mine));
    assert.ok(mine.beforeBody,'the native engine: '+JSON.stringify(mine));
    const theirs=placement(byHammerhead(html));
    assert.ok(theirs.aheadOfScripts,'the old engine: '+JSON.stringify(theirs));
    assert.ok(theirs.beforeBody,'the old engine: '+JSON.stringify(theirs));
  });
}

test('the native engine adds the bundle and changes nothing else',()=>{
  for(const [,html] of DOCUMENTS){
    const out=injectScripts(html,[MARKER]);
    assert.equal(out.replace('<script src="'+MARKER+'"></script>',''),html,JSON.stringify(html));
  }
});

test('the old engine rewrites the document while adding it, which is the difference on purpose',()=>{
  // Recorded so that nobody reads the parity above as byte agreement: parse5 re-serialises.
  assert.equal(byHammerhead('<!doctype html><html><head></head><body></body></html>').startsWith('<!DOCTYPE html>'),true);
  assert.ok(byHammerhead('<div>a</div>').includes('<head>'),'it synthesises a head; the native engine injects into the fragment instead');
  assert.equal(injectScripts('<div>a</div>',[MARKER]),'<script src="'+MARKER+'"></script><div>a</div>');
});
