'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {viewerKind,textPage,mediaPage,readable}=require('./viewer.cjs');
const kind=(type,status=200,more={})=>viewerKind({'content-type':type,...more},status);
test('what a browser shows itself gets a page; web pages, PDF and attachments do not',()=>{
  for(const type of ['text/plain; charset=utf-8','application/json','application/ld+json','text/xml','application/rss+xml','text/javascript','text/x-python'])assert.equal(kind(type),'text',type);
  assert.equal(kind('image/svg+xml'),'image');assert.equal(kind('video/mp4'),'video');assert.equal(kind('audio/mpeg'),'audio');
  for(const type of ['text/html','application/xhtml+xml','application/pdf','application/zip','text/csv','audio/x-mpegurl',''])assert.equal(kind(type),null,type);
  assert.equal(kind('application/json',404),'text');assert.equal(kind('image/png',404),null);
  assert.equal(kind('text/plain',302),null);assert.equal(kind('text/plain',304),null);
  assert.equal(kind('text/plain',200,{'content-disposition':'attachment; filename=a.txt'}),null);
  // x.com refuses with an empty untyped answer; it is not HTML.
  assert.equal(kind('',403,{'x-content-type-options':'nosniff'}),'text');
});
test('text keeps its lines and cannot become markup',()=>{
  const html=textPage('\n a\n<script>x</script>&amp;','https://a.example/x/notes%20.txt','text/plain');
  assert.match(html,/<title>notes .txt<\/title>/);
  assert.ok(html.includes('<pre>\n\n a\n&lt;script&gt;x&lt;/script&gt;&amp;amp;</pre>'));
});
test('one-line JSON is indented without changing a value',()=>{
  const json='{"id":12345678901234567890,"a":[],"b":{"c":"x, {y}: \\"z\\"","d":[1,null]},"e":{}}';
  const out=readable(json,true);
  assert.ok(out.includes('12345678901234567890'));assert.deepEqual(JSON.parse(out),JSON.parse(json));
  assert.equal(out.split('\n')[1],'  "id": 12345678901234567890,');
  assert.ok(out.includes('"a": [],'));
  for(const other of ['not json {','{"a":\n1}'])assert.equal(readable(other,true),other);
});
test('a picture or film is loaded by an element from the same address',()=>{
  assert.match(mediaPage('image','https://a.example/p.png?a=1&b="'),/<img src="https:\/\/a\.example\/p\.png\?a=1&amp;b=&quot;"/);
  assert.match(mediaPage('video','https://a.example/m.mp4'),/<video src="https:\/\/a\.example\/m\.mp4" controls autoplay playsinline><\/video>/);
});
