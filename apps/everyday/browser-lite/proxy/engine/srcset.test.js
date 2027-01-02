'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {splitCandidates,handleUrlsSet,inlineSource}=require('./srcset.cjs');

// One parser, read by three callers: the native HTML pass, the text inlined into the old
// engine, and the door's codec. What this file pins is therefore two things — that the rule
// is the browser's, and that the three spellings are literally one implementation.

const CNN='https://media.cnn.com/a.jpg?c=2x3&q=h_384,w_256,c_fill/f_webp 1x, https://media.cnn.com/b.jpg?c=2x3&q=h_768,w_512,c_fill/f_webp 2x';

test('a comma inside a candidate URL is part of the URL',()=>{
  assert.deepEqual(splitCandidates(CNN),[
    ['https://media.cnn.com/a.jpg?c=2x3&q=h_384,w_256,c_fill/f_webp','1x'],
    ['https://media.cnn.com/b.jpg?c=2x3&q=h_768,w_512,c_fill/f_webp','2x']],
    'the case that makes splitting on commas wrong: one image became several broken URLs');
});

test('every ordinary srcset spelling still parses',()=>{
  assert.deepEqual(splitCandidates('a.png'),[['a.png','']]);
  assert.deepEqual(splitCandidates('a.png, b.png 2x'),[['a.png',''],['b.png','2x']]);
  assert.deepEqual(splitCandidates('a.png,b.png 2x'),[['a.png,b.png','2x']],
    'as in browsers, a comma with no whitespace after a bare URL belongs to it');
  assert.deepEqual(splitCandidates(' a.png 100w ,\n\t b.png   200w '),[['a.png','100w'],['b.png','200w']],
    'a list may be pretty-printed, and descriptors are normalised so they survive a rewrite');
  assert.deepEqual(splitCandidates('data:image/png;base64,AAAA 1x'),[['data:image/png;base64,AAAA','1x']]);
  assert.deepEqual(splitCandidates('a.png 1x,,'),[['a.png','1x']],'an empty candidate is not an image');
  assert.deepEqual(splitCandidates(''),[],'and an empty attribute asks for nothing');
});

test('a URL that ends in a comma is a candidate with no descriptors',()=>{
  // The distinction the deployed engine got wrong: `a.png,` terminates a candidate, while
  // `a.png?x=1,2` is one URL that happens to contain a comma.
  assert.deepEqual(splitCandidates('a.png?x=1,2'),[['a.png?x=1,2','']]);
  assert.deepEqual(splitCandidates('a.png,,'),[['a.png','']],'and the trailing commas are the terminator, not part of it');
  assert.deepEqual(splitCandidates('a.png,,b.png 2x'),[['a.png,,b.png','2x']],
    'a URL runs to whitespace, so a list separated by commas alone is one URL — as in the spec, and why a srcset with no space after a comma is a broken authoring habit, not a two-image list');
});

test('a descriptor may hold parentheses',()=>{
  assert.deepEqual(splitCandidates('a.png (min-width: 100px) 2x, b.png 1x'),
    [['a.png','(min-width: 100px) 2x'],['b.png','1x']],
    'the scan for the terminating comma has to know a comma inside brackets is not a separator');
});

test('handleUrlsSet rewrites each candidate and keeps its descriptors',()=>{
  assert.equal(handleUrlsSet(url=>'https://realm/x/'+url,'a.png 100w, b.png 200w'),
    'https://realm/x/a.png 100w, https://realm/x/b.png 200w');
  assert.equal(handleUrlsSet((url,type,charset)=>url+'?t='+type+';c='+charset,'a.png, b.png','script','utf-8'),
    'a.png?t=script;c=utf-8, b.png?t=script;c=utf-8',
    'the old engine passes its replacer trailing arguments, and this must not eat them');
  assert.equal(handleUrlsSet(url=>url,''),'','an empty list rewrites to nothing, not to a URL');
});

test('a rewritten list is re-parseable, because a proxy URL has commas in it',()=>{
  const once=handleUrlsSet(url=>'https://realm/x/'+encodeURIComponent(url),CNN);
  assert.deepEqual(splitCandidates(once).map(entry=>entry[0]),splitCandidates(CNN).map(entry=>'https://realm/x/'+encodeURIComponent(entry[0])),
    'rewriting twice must not chop the list apart: '+once);
  assert.deepEqual(splitCandidates(once).map(entry=>entry[1]),['1x','2x'],'and the descriptors survive the round trip');
});

test('the text inlined into the old engine is the same rule, and needs nothing around it',()=>{
  const text=inlineSource();
  assert.match(text,/^function handleUrlsSet\(handler, value\)/,'it takes the name the engine\'s call sites use');
  assert.ok(!/\bSPLIT\b/.test(text),'and no reference to this module\'s scope survives');
  const inlined=new Function('"use strict";return ('+text+')')();
  const lists=[CNN,'a.png','a.png, b.png 2x','a.png,b.png 2x',' a.png 100w ,\n b.png 200w ','a.png?x=1,2','a.png (min-width: 100px) 2x, b.png 1x',''];
  for(const list of lists) {
    assert.equal(inlined(url=>'P/'+url,list),handleUrlsSet(url=>'P/'+url,list),'same output for: '+JSON.stringify(list));
    assert.equal(inlined((u,t,c)=>u+'|'+t+'|'+c,list,'script','utf-8'),
      handleUrlsSet((u,t,c)=>u+'|'+t+'|'+c,list,'script','utf-8'),'including its trailing arguments: '+JSON.stringify(list));
  }
});

test('the HTML pass splits candidates with this parser, not with its own copy',()=>{
  const html=require('./rewrite-html.cjs');
  assert.equal(html.splitCandidates,splitCandidates,
    'two implementations of one browser rule is how two engines start serving one page differently');
});

test('handleRefresh reads the address out of a refresh, as a browser does', () => {
  const {handleRefresh} = require('./srcset.cjs');
  const mark = value => handleRefresh(address => '<' + address + '>', value);
  for (const [value, wanted] of [
    ['1;url=https://a.test', '1;url=<https://a.test>'], ['0; URL = /next?a=1;b=2 ', '0; URL = </next?a=1;b=2>'],
    ["0;url='/a b'x", '0;url=</a b>'], ['0;/plain', '0;</plain>'], ['0 /spaced', '0 </spaced>'], ['0,url="/comma"', '0,url=</comma>'],
    ['5', '5'], ['5;', '5;'], ['5; url=', '5; url='], ['never; url=/x', 'never; url=/x'],
  ]) assert.equal(mark(value), wanted, value);
});
