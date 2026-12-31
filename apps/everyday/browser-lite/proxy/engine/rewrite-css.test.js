'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rewriteCss, rewriteSelector } = require('./rewrite-css.cjs');

// The scanner is given a resolver that marks what it was asked about, so a test
// says two things at once: which token was found, and how it was written back.
const mark = url => `P<${url}>`;
const run = css => rewriteCss(css, mark);

test('url() is rewritten whatever way it is quoted', () => {
  assert.equal(run('a{background:url(a.png)}'), 'a{background:url(P<a.png>)}');
  assert.equal(run('a{background:url("a.png")}'), 'a{background:url("P<a.png>")}');
  assert.equal(run("a{background:url('a.png')}"), 'a{background:url(\'P<a.png>\')}');
  assert.equal(run('a{background:url(  a.png  )}'), 'a{background:url(  P<a.png>  )}',
    'the whitespace a browser ignores is whitespace the output keeps');
  assert.equal(run('a{background:URL(A.PNG)}'), 'a{background:URL(P<A.PNG>)}',
    'CSS function names are case-insensitive');
});

test('a quoted URL may contain a space, which is the point', () => {
  // The whole reason this is a scanner: `[^\s]*?` gives up on a quoted URL the
  // moment it contains a space, so `url("My Font.woff2")` shipped untouched.
  assert.equal(run('a{background:url("My Font.woff2")}'), 'a{background:url("P<My Font.woff2>")}');
  assert.equal(run('a{background:url(a\\ b.png)}'), 'a{background:url(P<a\\ b.png>)}',
    'an escaped space reaches the resolver as written — unescaping is the resolver\'s job');
  assert.equal(run('a{background:url(My Font.woff2)}'), 'a{background:url(My Font.woff2)}',
    'unquoted, a space ends the url token: this is not a URL the browser would fetch either');
});

test('every URL in a value is found, in order', () => {
  assert.equal(run('a{background:url(a.png) no-repeat,url("b.png")}'),
    'a{background:url(P<a.png>) no-repeat,url("P<b.png>")}');
  assert.equal(run('a{mask-image:image-set(url(a.png) 1x,url(b.png) 2x)}'),
    'a{mask-image:image-set(url(P<a.png>) 1x,url(P<b.png>) 2x)}');
});

test('text that merely looks like a URL is left alone', () => {
  assert.equal(run('/* url(comment.png) */'), '/* url(comment.png) */',
    'a stylesheet may document a URL without asking for it');
  assert.equal(run('a{content:"url(in-a-string.png)"}'), 'a{content:"url(in-a-string.png)"}',
    'a string in `content` is text the browser renders');
  assert.equal(run('a{background:url()}'), 'a{background:url()}', 'nothing to resolve');
  assert.equal(run('--brand-url:url(x.png)'), '--brand-url:url(P<x.png>)',
    'a custom property called *-url is a name, not the function');
  assert.equal(run('a{background:urlset(x.png)}'), 'a{background:urlset(x.png)}');
});

test('@import is rewritten with or without its parentheses', () => {
  assert.equal(run('@import "other.css";'), '@import "P<other.css>";');
  assert.equal(run('@import"x.css";'), '@import"P<x.css>";', 'the space is not required by CSS');
  assert.equal(run('@import url(other.css) screen and (min-width:600px);'),
    '@import url(P<other.css>) screen and (min-width:600px);', 'the media query is not a URL');
  assert.equal(run('@IMPORT URL("case.css");'), '@IMPORT URL("P<case.css>");');
  assert.equal(run('@import layer(base) url(x.css);'), '@import layer(base) url(P<x.css>);',
    'a layer before the URL does not hide it');
  assert.equal(run('@import url();'), '@import url();');
});

test('a resolver may decline, and the token stays exactly as written', () => {
  const decline = url => (url.startsWith('#') || url.startsWith('about:') ? url : mark(url));
  assert.equal(rewriteCss('a{filter:url(#blur);background:url(about:blank),url(tiles.png)}', decline),
    'a{filter:url(#blur);background:url(about:blank),url(P<tiles.png>)}',
    'a fragment reference points into the document, not at the network');
});

test('malformed CSS is copied, not rewritten and not thrown', () => {
  for (const css of ['a{background:url(', 'a{background:url(a.png', 'a{content:"abc}',
    '@import', '@import ', '@import url(', '@import url(x', 'url', 'u', ''])
    assert.doesNotThrow(() => run(css), css);
  assert.equal(run('a{background:url('), 'a{background:url(');
  assert.equal(run('a{background:url(a.png'), 'a{background:url(a.png', 'no `)`, so no URL');
  assert.equal(run('@import'), '@import');
  assert.equal(run('a{background:url(},url(b.png)}'), 'a{background:url(P<},url(b.png>)}',
    'an unterminated url( swallows to the next `)` — as the engine being replaced does');
});

test('a sheet keeps everything that is not a URL, byte for byte', () => {
  const css = [
    '/* reset */',
    '@import "base.css" screen;',
    ':root { --icon: url("icon set.svg") }',
    '.btn:hover::after { content: ""; background: url(icon.svg) no-repeat 0 0 }',
    '@media (min-width: 40em) { .hero { background-image: url(./hero.png), linear-gradient(#fff, #000) } }',
    '/*# sourceMappingURL=app.css.map */',
  ].join('\n');
  const unmark = text => text.replace(/P<([^>]*)>/g, '$1');
  const once = run(css);
  assert.equal(unmark(once), css, 'the resolver only inserted, never rearranged');
  assert.equal(run(unmark(once)), once, 'rewriting a sheet twice is not a different sheet');
});

test('an empty or non-string body is returned as given', () => {
  assert.equal(rewriteCss('', mark), '');
  assert.equal(rewriteCss(undefined, mark), undefined);
  assert.equal(rewriteCss(null, mark), null);
});

test('a selector on a URL attribute asks what the author wrote, and weighs what it did', () => {
  const pass = css => rewriteCss(css, value => 'P/' + value);
  const link = pass('a[href^="http"]::after{content:url(x.svg)}');
  assert.equal(link, 'a[href]:where([vt-href^="http"],[href^="http"]:not([vt-href]))::after{content:url(P/x.svg)}');
  assert.equal(pass(link.replace('P/', '')), link, 'a sheet read back and written again is not wrapped twice');
  assert.equal(rewriteCss(link, value => value.slice(2), {restore: true}), 'a[href^="http"]::after{content:url(x.svg)}');
  assert.equal(pass('a[href]{} [data-href="x"]{} /* [href="x"] */ .g{grid-area:a} [src$=".png" i]{}'),
    'a[href]{} [data-href="x"]{} /* [href="x"] */ .g{grid-area:a} [src]:where([vt-src$=".png" i],[src$=".png" i]:not([vt-src])){}');
  assert.equal(rewriteSelector('a[href="/x"], [title="[href=y]"]'),
    'a[href]:where([vt-href="/x"],[href="/x"]:not([vt-href])), [title="[href=y]"]', 'a quoted value is not a selector');
});

test('an escaped quote is part of a name, and hides no address after it', () => {
  const sheet = String.raw`.\[mask\:url\(\"data\:x\"\)\]{a:b}.it\'s{b:url(/a.png)}@font-face{src:url(https://c.example/f.woff2)}`;
  assert.equal(rewriteCss(sheet, value => 'P/' + value), sheet.replace('url(/a', 'url(P//a').replace('url(https', 'url(P/https'));
  assert.equal(rewriteSelector(String.raw`.it\'s a[href="/x"]`),
    String.raw`.it\'s a[href]:where([vt-href="/x"],[href="/x"]:not([vt-href]))`);
});
