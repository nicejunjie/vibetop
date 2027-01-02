'use strict';
const { rewriteJs } = require('./rewrite-js.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rewriteHtml, firstBaseHref, splitCandidates, decodeEntities } = require('./rewrite-html.cjs');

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

test('a tag named after something on Object.prototype is still just a tag', () => {
  // Both tables in this pass are keyed by a name the page chose. Asked with `table[tag]`, a
  // document carrying `<constructor>` reached `Object.prototype.constructor` and the pass threw a
  // TypeError instead of serving the page — a 500 out of an HTML scanner, for markup that is legal.
  assert.equal(run('<constructor href="/x">t</constructor>'), '<constructor href="/x">t</constructor>');
  assert.equal(run('<constructor><a href="/y">l</a></constructor>'), '<constructor><a href="/y{href}">l</a></constructor>',
    'the guard is about the table, not about which tags get rewritten');
  assert.equal(run('<script constructor="x">var a = 1;</script>'), '<script constructor="x">var a = 1;</script>');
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

test('an inline <script> body goes to the JS pass, and only a body that is JavaScript', () => {
  const DOC = 'https://site.example/app/index.html';
  const page = html => rewriteHtml(html, {url: mark, baseUrl: DOC});
  assert.equal(page('<script type="module">import {m} from "./m.js";</script>'),
    '<script type="module">import {m} from "./m.js{script}";</script>',
    'the browser fetches a static specifier itself, so the document pass has to have written it');
  assert.equal(page('<script>var here = location;</script>'),
    '<script>var here = __vt$loc(location);</script>',
    'an inline script reading `location` reads the realm host unless the server edits the read');
  assert.equal(page('<script type="module">self.u = import.meta.url;</script>'),
    `<script type="module">self.u = "${DOC}";</script>`,
    'an inline module\'s own address is the document\'s, which is what `baseUrl` is for');
  assert.equal(page('<script>const m = await import("./dyn.js");</script>'),
    '<script>const m = await import("./dyn.js{script}");</script>',
    'top-level await parses: the pass asks for module grammar when the tag says module');
  // A body the browser does not run. Each of these is a *data* block the page reads back as text,
  // and the one that would have bitten silently is JSON: `{"imports": …}` parses as
  // JavaScript — a block with a labeled statement — so a wrong answer here is not a thrown error,
  // it is an edited string the page then compares against something else.
  assert.equal(page('<script type="application/json">{"imports": {"a": "./b.js"}}</script>'),
    '<script type="application/json">{"imports": {"a": "./b.js"}}</script>');
  assert.equal(page('<script type="text/template"><a href="/x"></script>'),
    '<script type="text/template"><a href="/x"></script>',
    'markup in a template body is text here, wherever it would have been rewritten');
  assert.equal(page('<script src="a.js">import x from "./b.js";</script>'),
    '<script src="a.js{src}">import x from "./b.js";</script>',
    'a browser ignores the body of a script with a src, so this pass does too');
  // Which half of the tag carried the decision must not depend on the order the author wrote them
  // in — the same reason `contextAttributes` exists for `link` — nor on their case.
  assert.equal(page('<script defer type=module>import x from "./b.js";</script>'),
    '<script defer type=module>import x from "./b.js{script}";</script>');
  assert.equal(page('<SCRIPT TYPE="MODULE">import x from "./b.js";</SCRIPT>'),
    '<SCRIPT TYPE="MODULE">import x from "./b.js{script}";</SCRIPT>');
  // What the JS pass costs a body it must not touch: nothing. A classic script may open with the
  // HTML-like comment the browser also accepts, and a body the parser cannot place comes back as
  // written rather than as a broken page.
  assert.equal(page('<script><!-- var a = 1;</script>'), '<script><!-- var a = 1;</script>');
  assert.equal(page('<script type="module">function (</script>'), '<script type="module">function (</script>');
});

// An import map is the one data block whose contents the browser *fetches*. Left as the site
// wrote it, every module the map names walks past the door: GitHub's page arrived complete, its
// HTML rewritten, and then asked githubassets.com for seven React chunks directly.
test('an import map\'s addresses are proxied on both sides, its bare names are not', () => {
  const DOC = 'https://site.example/app/index.html';
  const page = html => rewriteHtml(html, {url: mark, baseUrl: DOC});
  assert.equal(page('<script type="importmap">{"imports":{"react":"https://cdn.example/react.js"}}</script>'),
    '<script type="importmap">{"imports":{"react":"https://cdn.example/react.js{src}"}}</script>',
    'the value is what the browser will request, so the door has to be in it');
  assert.equal(page('<script type="importmap">{"imports":{"./local.js":"./vendor/local.js"}}</script>'),
    '<script type="importmap">{"imports":{"./local.js{src}":"./vendor/local.js{src}"}}</script>',
    'the key is what an import in a served module asks for; a relative value is an address too — the browser resolves it, against the document');
  assert.equal(page('<script type="importmap">{"imports":{"react":"preact/compat"}}</script>'),
    '<script type="importmap">{"imports":{"react":"preact/compat"}}</script>',
    'a bare value is a remapping to another specifier, not an address');
  assert.equal(page('<script type="importmap">{"scopes":{"/admin/":{"react":"https://cdn.example/r.js"}}}</script>'),
    '<script type="importmap">{"scopes":{"/admin/{src}":{"react":"https://cdn.example/r.js{src}"}}}</script>',
    'scopes hold the same shape one level deeper');
  assert.equal(page('<script type="importmap">{"imports":{"a":"./a.js"}</script>'),
    '<script type="importmap">{"imports":{"a":"./a.js"}</script>',
    'a broken import map is the page\'s problem; the rewriting pass does not add a second failure');
  assert.equal(page('<script type="importmap" src="map.json">{"imports":{"a":"./b.js"}}</script>'),
    '<script type="importmap" src="map.json{src}">{"imports":{"a":"./b.js"}}</script>',
    'a map with a src is fetched and its body ignored, as with any script');
});

test('a template is rewritten, which is the one thing a scanner gets for free that the parser had to be patched for', () => {
  assert.equal(run('<template><img src="/t.png"><a href="/t">x</a></template>'),
    '<template><img src="/t.png{src}"><a href="/t{href}">x</a></template>',
    'a template\'s children are markup in the bytes, so they are markup here');
  assert.equal(run('<template><div style="background:url(bg.png)"></div></template>'),
    '<template><div style="background:url(bg.png{style/css})"></div></template>',
    'and an inline stylesheet inside one is still an inline stylesheet');
  // parse5 keeps a template's children in `content` rather than `childNodes`, so the old
  // engine's HTML walk skipped them until `template-patch.cjs` taught it to look — and the
  // bug that patch exists for was ad markup cloned in with native DOM methods, every image
  // in it then loading straight from the ad server. A scanner reads the bytes as they come
  // and does not need to know a template exists.
});

test('srcdoc is a document: handed over unescaped, and left alone when nobody takes it', () => {
  const page = '<iframe src="/f.html" srcdoc="&lt;img src=&quot;/s.png&quot;&gt;"></iframe>';
  assert.equal(run(page), '<iframe src="/f.html{src}" srcdoc="&lt;img src=&quot;/s.png&quot;&gt;"></iframe>');
  const asked = [];
  const out = rewriteHtml(page, {url: value => value, srcdoc: value => { asked.push(value); return '<b title="a&amp;b">'; }});
  assert.deepEqual(asked, ['<img src="/s.png">']);
  assert.match(out, / srcdoc="<b title=&quot;a&amp;amp;b&quot;>"| srcdoc="&lt;b title=&quot;a&amp;amp;b&quot;&gt;"/, out);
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

test('integrity is renamed on the two tags whose bytes the door rewrites', () => {
  // SRI hashes the bytes the browser receives, and the JS and CSS passes change them — an
  // `integrity` that survives refuses the script it describes (measured on cloudflare.com and
  // epicgames.com as `Cannot load script due to integrity mismatch`). Renamed rather than
  // deleted, so the page can still read its hash back; the engine being replaced does the same
  // under its own stored name.
  assert.equal(run('<script integrity="sha384-a" src="a.js">'),
    '<script data-vt-integrity="sha384-a" src="a.js{src}">');
  assert.equal(run('<link rel=stylesheet href="a.css" integrity=\'sha256-b\'>'),
    '<link rel=stylesheet href="a.css{href}" data-vt-integrity=\'sha256-b\'>');
  assert.equal(run('<script INTEGRITY="x" src=a.js>'), '<script data-vt-integrity="x" src=a.js{src}>',
    'attribute names are case-insensitive; the stored name is not');
  assert.equal(run('<script integrity=sha384-a>'), '<script data-vt-integrity=sha384-a>',
    'an unquoted value keeps its bytes and just changes name');
  assert.equal(run('<script integrity>'), '<script integrity>', 'a valueless integrity is nobody\'s hash');
  assert.equal(run('<a integrity="x" href="/y">'), '<a integrity="x" href="/y{href}">',
    'only the two enforcing tags move; an `<a>` keeps the attribute the browser ignores anyway');
  assert.equal(run('<script constructor="x" integrity="s">'), '<script constructor="x" data-vt-integrity="s">',
    'the rename table is asked with an own-property question: `script.constructor` is Object');
});

test('firstBaseHref finds the document\'s base, and only a real one', () => {
  assert.equal(firstBaseHref('<head><base href="/app/"><a href="x">'), '/app/');
  assert.equal(firstBaseHref('<base href="/one/"><base href="/two/">'), '/one/', 'the first base wins, as the browser has it');
  assert.equal(firstBaseHref('<base href=/app/>'), '/app/', 'an unquoted value runs to the `>`');
  assert.equal(firstBaseHref('<base target="_top" href="/app/">'), '/app/', 'and the name can sit anywhere in the tag');
  assert.equal(firstBaseHref('<a title="a>b"><base href="/app/">'), '/app/', 'a `>` inside a quoted value does not end the tag');
  assert.equal(firstBaseHref('<!-- <base href="/nope/"> --><base href="/real/">'), '/real/',
    'a base inside a comment is text, not a base');
  assert.equal(firstBaseHref('<textarea><base href="/nope/"></textarea><base href="/real/">'), '/real/',
    'nor is one inside raw text');
  assert.equal(firstBaseHref('<textarea><base href="/nope/"></textarea>'), null, 'and a lone fake base leaves none');
  assert.equal(firstBaseHref('<base href="a&amp;b">'), 'a&b', 'the value is decoded, as the browser reads it');
  assert.equal(firstBaseHref('<base>'), null, 'a base with no href sets no base');
  assert.equal(firstBaseHref('<p>5 < 6</p><img src="x.png">'), null, 'a stray `<` in text is text');
  assert.equal(firstBaseHref(''), null);
});

test('an inline handler and a javascript: address are script', () => {
  const pass = html => rewriteHtml(html, {url: value => value});
  const run = source => rewriteJs(source);
  const inAttribute = source => run(source).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  assert.equal(pass('<button onclick="location.href=\'/next\'">'),
    '<button onclick="' + inAttribute("location.href='/next'").replace(/'/g, '&#39;') + '">');
  assert.equal(pass('<a href=# onclick=location=1>'), '<a href=# onclick="' + inAttribute('location=1') + '">',
    'an unquoted handler is quoted, because the edit holds a `>`');
  assert.equal(pass('<a href="javascript:top.go()">x</a>'), '<a href="javascript:__vt$top(top).go()">x</a>');
  assert.equal(pass('<a href="javascript:void(0)" onclick="return f()">'), '<a href="javascript:void(0)" onclick="return f()">',
    'a handler that names no window keeps its bytes');
  assert.equal(pass('<a href="javascript:location=%27/x%27">'), '<a href="javascript:location=%27/x%27">');
});

test('a script that is its own address is still a script', () => {
  // Reddit ships its boot code this way, and the modules it imports went straight to the CDN.
  const url = value => /^data:/.test(value) ? value : 'P/' + value;
  const load = source => rewriteHtml('<script type="module" src="' + source + '"></script>', {url, keep: true});
  const code = 'import("https://cdn.example/a.js")';
  const running = encodeURIComponent('import("P/https://cdn.example/a.js")');
  const plain = 'data:text/javascript,' + encodeURIComponent(code);
  assert.equal(load(plain), `<script type="module" vt-src="${plain}" src="data:text/javascript,${running}"></script>`);
  const packed = 'data:text/javascript;charset=utf-8;base64,' + btoa(code);
  assert.equal(load(packed), `<script type="module" vt-src="${packed}" src="data:text/javascript;charset=utf-8,${running}"></script>`);
  for (const same of ['data:text/javascript,go()', 'data:application/json,{}', 'data:text/javascript,%E0%A4%A'])
    assert.equal(load(same), `<script type="module" src="${same}"></script>`);
});

test('a refresh is a navigation, whichever order its attributes come in', () => {
  const url = value => 'P(' + value + ')';
  assert.equal(rewriteHtml('<meta http-equiv="Refresh" content="0; url=/a?b=1&amp;c=2">', {url}), '<meta http-equiv="Refresh" content="0; url=P(/a?b=1&amp;c=2)">');
  assert.equal(rewriteHtml("<META content='0;url=/a' HTTP-EQUIV=refresh>", {url}), "<META content='0;url=P(/a)' HTTP-EQUIV=refresh>");
  assert.equal(rewriteHtml('<meta http-equiv=refresh content=0;url=/a>', {url}), '<meta http-equiv=refresh content=0;url=P(/a)>');
  for (const same of ['<meta http-equiv="refresh" content="30">', '<meta name="description" content="0;url=/a">', '<meta http-equiv="Content-Type" content="text/html">'])
    assert.equal(rewriteHtml(same, {url}), same);
  const kept = rewriteHtml('<meta http-equiv="refresh" content="0;url=/a">', {url, keep: true});
  assert.equal(rewriteHtml(kept, {url: value => value, restore: true}), '<meta http-equiv="refresh" content="0;url=/a">');
});

test('a frame without an end tag inside a noscript does not make text of the page behind it', () => {
  const url = value => 'P(' + value + ')';
  assert.equal(rewriteHtml('<noscript><iframe src="/f" /></noscript><img src="/a"><iframe src="/g">x<img src="/b"></iframe>', {url}),
    '<noscript><iframe src="P(/f)" /></noscript><img src="P(/a)"><iframe src="P(/g)">x<img src="/b"></iframe>');
  assert.equal(firstBaseHref('<noscript><iframe src="/f" /><base href="/no/"></noscript><base href="/yes/">'), '/yes/');
});

test('a policy in markup the page writes does not take hold, and comes back as written', () => {
  const url = value => value, written = '<meta http-equiv="Content-Security-Policy" content="default-src x"><meta http-equiv="Content-Type" content="text/html">';
  const kept = rewriteHtml(written, {url, keep: true});
  assert.match(kept, / http-equiv="x-policy" content="default-src x">/);
  assert.ok(kept.endsWith('<meta http-equiv="Content-Type" content="text/html">'));
  assert.equal(rewriteHtml(kept, {url, restore: true}), written);
});

test('the quotes of a style attribute may be entities', () => {
  const url = value => 'P(' + value + ')';
  for (const quote of ['&#x27;', '&quot;', '&#39;'])
    assert.equal(decodeEntities(rewriteHtml(`<div style="color:red;background:url(${quote}/a.jpg?b=1&amp;c=2${quote})">`, {url})).replace(/"/g, "'"),
      "<div style='color:red;background:url('P(/a.jpg?b=1&c=2)')'>");
  for (const same of ['<p style="font-family:&quot;A B&quot;">', '<p style=color:red>']) assert.equal(rewriteHtml(same, {url}), same);
});
