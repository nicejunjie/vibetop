'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rewriteHtml, splitCandidates, decodeEntities } = require('./rewrite-html.cjs');

// A resolver that shows what it was handed and which attribute it came from, so a
// failure says both what was found and where.
const mark = (value, where) => `${value}{${where.attribute || where.tag}${where.candidate ? '/c' : ''}${where.css ? '/css' : ''}}`;
const run = html => rewriteHtml(html, {url: mark});

test('the URL attributes of a document are rewritten, and only those', () => {
  assert.equal(run('<a href="x">l</a>'), '<a href="x{href}">l</a>');
  assert.equal(run('<base href="/app/">'), '<base href="/app/{href}">');
  assert.equal(run('<link rel=stylesheet href="a.css">'), '<link rel=stylesheet href="a.css{href}">');
  assert.equal(run('<form action="go"><button formaction=g>b</button></form>'),
    '<form action="go{action}"><button formaction=g{formaction}>b</button></form>');
  assert.equal(run('<input type=image src=i.png formaction=go>'),
    '<input type=image src=i.png{src} formaction=go{formaction}>',
    'an image input submits to its own address, which is why the old engine treats it as a URL');
  assert.equal(run('<video poster="p.jpg"><track src="cc.vtt"></video>'),
    '<video poster="p.jpg{poster}"><track src="cc.vtt{src}"></video>',
    'a poster and a caption file are URLs, whatever the old engine thought');
  assert.equal(run('<object data="o.swf"></object><html manifest="m.appcache">'),
    '<object data="o.swf{data}"></object><html manifest="m.appcache{manifest}">');
  assert.equal(run('<a href="/x" ping="https://track.example/p">l</a>'), '<a href="/x{href}" ping="https://track.example/p">l</a>',
    'ping is a beacon, and the deployed engine does not proxy it');
});

test('everything that is not a rewritten value is copied byte for byte', () => {
  const html = '<!doctype html>\n<HTML>\n<body class="a b"   data-x=1\t><img src="i.png" width=10 alt=hi  /></body>\n';
  assert.equal(rewriteHtml(html, {url: value => value}), html, 'a resolver that declines changes nothing');
  assert.equal(run(html), '<!doctype html>\n<HTML>\n<body class="a b"   data-x=1\t><img src="i.png{src}" width=10 alt=hi  /></body>\n',
    'quotes, case, spacing and the unquoted values survive');
});

test('attribute values are read the way a parser reads them', () => {
  assert.equal(run("<a href='sq'>"), "<a href='sq{href}'>");
  assert.equal(run('<a href=unq>'), '<a href=unq{href}>');
  assert.equal(run('<a href>'), '<a href>', 'a valueless href is not a URL');
  assert.equal(run('<A HREF="X">'), '<A HREF="X{href}">', 'HTML names are case-insensitive');
  assert.equal(run('<a href="/a?x=1&amp;y=2&amp;&gt;">'), '<a href="/a?x=1&y=2&>{href}">',
    'the resolver is handed the URL the browser would see, not the entity text');
  assert.equal(run('<a href="/x"target="_blank">'), '<a href="/x{href}"target="_blank">', 'a value may butt against the next name');
});

test('a srcset list is split the way a browser splits it', () => {
  assert.equal(run('<img srcset="s1.png 1x, s2.png 2x">'), '<img srcset="s1.png{srcset/c} 1x, s2.png{srcset/c} 2x">');
  assert.equal(run('<img srcset="a.png">'), '<img srcset="a.png{srcset/c}">');
  assert.equal(run('<link rel=preload as=image imagesrcset="a.jpg 1x, b.jpg 2x">'),
    '<link rel=preload as=image imagesrcset="a.jpg{imagesrcset/c} 1x, b.jpg{imagesrcset/c} 2x">');
  // The case that makes splitting on commas wrong: a CDN URL carrying commas in its
  // own query turned into several broken URLs.
  assert.deepEqual(splitCandidates('https://cdn.test/i?q=h_384,w_256,c_fill/f_webp 1x, b.png 640w'),
    [['https://cdn.test/i?q=h_384,w_256,c_fill/f_webp', '1x'], ['b.png', '640w']]);
  assert.deepEqual(splitCandidates('a.png 1x,, b.png'), [['a.png', '1x'], ['b.png', '']]);
  assert.deepEqual(splitCandidates(''), []);
});

test('CSS inside the document goes to the CSS pass', () => {
  assert.equal(run('<div style="background:url(bg.png);color:red">'),
    '<div style="background:url(bg.png{style/css});color:red">');
  assert.equal(run('<style>i{background:url(i.png)}</style>'), '<style>i{background:url(i.png{style/css})}</style>');
  assert.equal(run('<style>i{content:"a > b"}</style>'), '<style>i{content:"a > b"}</style>',
    'a stylesheet body is not markup, so a `<` or `>` in it is content');
  const seen = [];
  rewriteHtml('<style>b{background:url(x.png)}</style>', {url: (v, w) => { seen.push(w); return v; }});
  assert.deepEqual(seen, [{tag: 'style', attribute: null, css: true}], 'a `<style>` body is a stylesheet of its own');
});

test('raw text is not markup', () => {
  assert.equal(run('<script>var s="</a href=/x>";if(a<b){}</script>'), '<script>var s="</a href=/x>";if(a<b){}</script>');
  assert.equal(run('<script src="a.js">var s="</script>";</script>'), '<script src="a.js{src}">var s="</script>";</script>');
  assert.equal(run('<textarea><a href="/x"></textarea>'), '<textarea><a href="/x"></textarea>');
  assert.equal(run('<title>a &amp; b</title>'), '<title>a &amp; b</title>');
  assert.equal(run('<iframe><a href="/fallback"></a></iframe>'), '<iframe><a href="/fallback"></a></iframe>',
    'the fallback content of an iframe is not a document of its own');
  assert.equal(run('<script>/* </scr' + 'ipt> is a string */</script>'), '<script>/* </scr' + 'ipt> is a string */</script>');
});

test('comments and doctypes are copied, and a `>` inside one does not end a tag', () => {
  assert.equal(run('<!-- <a href="/x"> -->'), '<!-- <a href="/x"> -->');
  assert.equal(run('<a href="/x"><!-- <b> --></a>'), '<a href="/x{href}"><!-- <b> --></a>');
  assert.equal(run('<!doctype html>\n<a href="/x">'), '<!doctype html>\n<a href="/x{href}">');
});

test('a document the scanner cannot finish still comes out whole', () => {
  for (const html of ['<a href=', '<a href', '<a href="unterminated', '<a href="/x"', '<', '<a', '<a ', '</a', '<a href="/x">text'])
    assert.doesNotThrow(() => run(html), html);
  assert.equal(run('<a href="/x">text'), '<a href="/x{href}">text', 'an unclosed tag does not lose its attributes');
  assert.equal(run('<a href="u'), '<a href="u{href}', 'at end of input the value is still the value a browser would read');
  assert.equal(run('5 < 6 and 7 > 5'), '5 < 6 and 7 > 5', 'text that looks like a tag start is text');
  assert.equal(run('<img src="/i.png"alt="x">'), '<img src="/i.png{src}"alt="x">');
});

test('a resolver may decline, and the value stays exactly as written', () => {
  const decline = value => (/^(#|data:|mailto:|javascript:)/.test(value) ? value : mark(value, {attribute: 'href'}));
  assert.equal(rewriteHtml('<a href="#top">t</a><img src="data:image/gif;base64,R0lG"><use href="#i">',
    {url: decline}),
    '<a href="#top">t</a><img src="data:image/gif;base64,R0lG"><use href="#i">',
    'a fragment reference and an inline image never asked the network');
});

test('decoding covers what appears in URLs', () => {
  assert.equal(decodeEntities('a&amp;b&lt;c&gt;d&quot;e&apos;f&#65;&#x42;&unknown;'), 'a&b<c>d"e\'fAB&unknown;');
  assert.equal(decodeEntities('no ampersands'), 'no ampersands');
});
