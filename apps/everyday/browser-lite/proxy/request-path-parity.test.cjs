'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {hammerhead}=require('./engine.cjs');
const kinds=require('./engine/request-path.cjs');
const types=hammerhead('utils/content-type');
const Charset=hammerhead('processing/encoding/charset');   // the module *is* the class

// Classification and charset are the two places where the native engine and the old
// one must agree before a page can be served by both: one engine's `text/css` is the
// other's pass-through body, and one engine's UTF-8 is the other's mojibake. So this
// runs a corpus through the old engine's own predicates and its own `Charset`, and
// compares the native answers to what those imply — which tests the MIME lists and
// the header grammar rather than the prose about them.
//
// The old engine keeps independent booleans (`isCSS`, `isScript`, `isManifest`,
// `isPage`, `isTextPage`) rather than one answer, so the comparison states the
// precedence once, here, in the order `engine/request-path.cjs` documents. Any
// disagreement is then a list the two engines do not share.
function impliedKind({contentType='', accept='', requested=null, isAjax=false}){
  const isScript=(requested==='script'||requested==='worker'||requested==='worker-module')
    || types.isScriptResource(contentType,accept);
  if(isScript)return 'script';
  if(types.isCSSResource(contentType,accept))return 'css';
  if(types.isManifest(contentType))return 'manifest';
  if(!isAjax&&types.isPage(contentType))return 'page';
  if(types.isTextPage(contentType))return 'text';
  return 'raw';
}

const CONTENT_TYPES=[
  'text/html; charset=utf-8','text/html','TEXT/HTML','application/xhtml+xml','application/xml','text/xml',
  'application/x-ms-application','application/json','application/json;charset=UTF-8','application/manifest+json',
  'text/cache-manifest','text/css','text/css; charset=utf-8','TEXT/CSS','text/javascript','text/JavaScript',
  'application/javascript; charset=utf-8','application/ecmascript','application/x-javascript','text/javascript1.4',
  'text/jscript','text/livescript','text/plain','text/plain; charset=iso-8859-8','text/markdown',
  'image/png','image/svg+xml','video/mp4','font/woff2','application/octet-stream','application/pdf',
  'application/x-protobuf','application/problem+json','application/rss+xml',
];
const CASES=[];
for(const contentType of CONTENT_TYPES){
  CASES.push({contentType});
  CASES.push({contentType,isAjax:true});
}
for(const accept of ['*/*','text/css,*/*;q=0.1','text/css','text/javascript','image/avif,image/webp,*/*','application/json','*/*;q=0.8, text/html'])
  CASES.push({contentType:'application/octet-stream',accept});
for(const requested of ['script','worker','worker-module','style'])
  for(const contentType of ['application/octet-stream','text/html','text/css'])
    CASES.push({contentType,requested});

for(const options of CASES){
  test(`both engines classify ${options.contentType} | ${options.accept??''} | ${options.requested??'-'}${options.isAjax?' | xhr':''}`,()=>{
    // `text/plain` is decoded and encoded again there, which breaks a binary body served under it.
    const expected=impliedKind(options);
    assert.equal(kinds.resourceKind(options),expected==='text'?'raw':expected);
  });
}

test('a playlist is a stream, and only when the page is streaming it',()=>{
  // The old engine decides HLS with a regex of its own rather than a predicate, so
  // there is nothing to compare against — but the answer must still not contradict
  // the flags, which is what `impliedKind` says.
  for(const contentType of ['application/vnd.apple.mpegurl','audio/x-mpegurl','application/x-mpegURL']){
    assert.equal(kinds.resourceKind({contentType}),'hls');
    assert.equal(kinds.resourceKind({contentType,isAjax:true}),'raw',
      'a player fetching its own playlist by XHR is not a stream to rewrite');
  }
});

test('a worker or worker module is a script whatever the header claims',()=>{
  for(const requested of ['script','worker','worker-module'])
    assert.equal(kinds.resourceKind({contentType:'application/octet-stream',requested}),impliedKind({contentType:'application/octet-stream',requested}));
});

// The charset ladder, against the old engine's `Charset`. Two rows are allowed to
// differ, and both are the header grammar rather than a list:
const CHARSET_DIFFERENCES={
  // The old engine's `(.+)(?:;|$)` is greedy, so a charset followed by another
  // parameter swallows it, and its label table then rejects the whole thing: that
  // site is decoded as ISO-8859-1 there and as UTF-8 here.
  'text/html; charset=UTF-8; foo=bar':'utf-8',
  // A quoted parameter is a label here and an unknown label there.
  'text/html; charset="UTF-8"':'utf-8',
};
const CHARSET_HEADERS=[
  'text/html; charset=utf-8','text/html;charset=UTF-8','text/html; charset="UTF-8"','text/html; charset=UTF-8; foo=bar',
  'text/html; foo=bar; charset=iso-8859-1','text/html; charset=','text/html; charset= ',
  'text/plain; charset=windows-1252','application/json; charset=UTF-8','text/html;charset=utf8','text/html',
  '','text/html; charset=SHIFT_JIS',
];
for(const contentType of CHARSET_HEADERS){
  test(`both engines read the charset of ${JSON.stringify(contentType)}`,()=>{
    const reference=new Charset();
    const declared=reference.fromContentType(contentType);
    const mine=kinds.charsetFromContentType(contentType);
    const expected=declared?reference.get():null;
    assert.equal(mine,CHARSET_DIFFERENCES[contentType]??expected,
      CHARSET_DIFFERENCES[contentType]===undefined?'the two engines must read the same declaration':'a pinned difference');
  });
}

test('the default is the HTTP default, in both',()=>{
  assert.equal(new Charset().get(),kinds.DEFAULT_CHARSET);
  assert.equal(kinds.charsetOf({contentType:'text/html'}).charset,kinds.DEFAULT_CHARSET);
});

test('a BOM outranks the header, in both',()=>{
  const bytes=Buffer.from([0xEF,0xBB,0xBF,0x3c]);
  const reference=new Charset();
  assert.ok(reference.fromBOM(bytes),'the old engine recognises a UTF-8 BOM');
  reference.fromContentType('text/html; charset=iso-8859-1');
  assert.equal(reference.get(),'utf-8','and the header does not move it');
  assert.equal(kinds.charsetOf({bytes,contentType:'text/html; charset=iso-8859-1'}).charset,'utf-8');
});

test('a worker module is UTF-8 by specification, in both',()=>{
  // The old engine sets it above every other authority; so does this one.
  const reference=new Charset();
  reference.set('utf-8',4);
  reference.fromContentType('text/html; charset=iso-8859-1');
  assert.equal(reference.get(),'utf-8');
  assert.equal(kinds.charsetOf({contentType:'text/html; charset=iso-8859-1',requested:'worker-module'}).charset,'utf-8');
});
