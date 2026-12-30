'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { injectScripts, dropMetaPolicy, endOfTag, childTags } = require('./inject.cjs');

const BUNDLE = ['/__vt/realm.js', '/__vt/bridge.js'];
const MARK = '<script src="/__vt/realm.js"></script>';

test('the bundle goes before the page\'s own scripts, which is the whole point', () => {
  const html = '<html><head><script src="app.js"></script></head><body><p>hi</p></body></html>';
  const out = injectScripts(html, BUNDLE);
  assert.ok(out.indexOf(MARK) < out.indexOf('app.js'), 'a page script in <head> would otherwise beat the realm shim to location');
  assert.ok(out.includes('<script src="/__vt/realm.js"></script><script src="/__vt/bridge.js"></script>'), 'and in the order given');
  assert.equal(out.replace(/<script src="\/__vt\/[^"]*"><\/script>/g, ''), html, 'the author\'s bytes are untouched');
});

test('a head with no script of its own takes the bundle at its end', () => {
  const out = injectScripts('<html><head><meta charset="utf-8"><title>T</title></head><body>x</body></html>', BUNDLE);
  assert.ok(out.indexOf(MARK) > out.indexOf('<title>T</title>'), 'a title is not a script');
  assert.ok(out.indexOf(MARK) < out.indexOf('</head>'), 'and it is still in the head, ahead of everything in the body');
});

test('a document with no head still gets the bundle ahead of its body scripts', () => {
  assert.equal(injectScripts('<html><body><script src=app.js></script></body></html>', ['/a.js']),
    '<html><script src="/a.js"></script><body><script src=app.js></script></body></html>',
    'a browser moves that script into the head it synthesises, which is where it belongs');
  assert.equal(injectScripts('<div>a</div>', ['/a.js']), '<script src="/a.js"></script><div>a</div>',
    'a fragment gets it at the very front, because there is nothing to be ahead of');
});

test('nothing is injected when there is nothing to inject', () => {
  const html = '<html><head><script src=app.js></script></head><body>x</body></html>';
  assert.equal(injectScripts(html, []), html, 'not even a byte of whitespace');
  assert.equal(injectScripts(html), html);
  assert.equal(injectScripts('', ['/a.js']), '<script src="/a.js"></script>');
});

test('a script-looking thing that is not a script does not move the splice', () => {
  const commented = '<html><head><!-- <script src=old.js></script> --><script src=app.js></script></head><body>x</body></html>';
  assert.ok(injectScripts(commented, ['/a.js']).indexOf('/a.js') < injectScripts(commented, ['/a.js']).indexOf('app.js'),
    'a commented-out script is not the first script');
  const styled = '<html><head><style>a[href="<script"]{color:red}</style><script src=app.js></script></head><body>x</body></html>';
  assert.ok(injectScripts(styled, ['/a.js']).indexOf('/a.js') < injectScripts(styled, ['/a.js']).indexOf('app.js'),
    'and neither is a selector that mentions one, because a style body is not markup');
  const titled = '<html><head><title>Use &lt;script&gt; wisely</title><script src=app.js></script></head><body>x</body></html>';
  assert.ok(injectScripts(titled, ['/a.js']).indexOf('/a.js') < injectScripts(titled, ['/a.js']).indexOf('app.js'));
  const noscript = '<html><head><noscript><script src=fallback.js></script></noscript><script src=app.js></script></head><body>x</body></html>';
  const out = injectScripts(noscript, ['/a.js']);
  assert.ok(out.indexOf('/a.js') < out.indexOf('app.js') && out.indexOf('/a.js') > out.indexOf('fallback.js'),
    'a script inside <noscript> is text to a browser with scripting on, so the splice goes past it and in front of the real first script');
});

test('the tag scanner honours quotes and case, the way a browser does', () => {
  assert.equal(endOfTag('<img alt=">">', 0), 13);
  assert.equal(endOfTag("<img alt='a>b'>", 0), 15);
  assert.equal(endOfTag('<img', 0), -1, 'a tag that never closes is reported as one');
  const names = [...childTags('<HTML><HEAD><BODY>x</BODY></HTML>', 0, 33)].map(tag => tag.name);
  assert.deepEqual(names, ['html', 'head', 'body'], 'and element names are matched whatever case they were written in');
  const out = injectScripts('<HTML><HEAD><script src=app.js></script></HEAD><BODY>y</BODY></HTML>', ['/a.js']);
  assert.ok(out.indexOf('/a.js') < out.indexOf('app.js'), 'an uppercase head is still a head');
});

test('a url with a quote in it cannot escape its attribute', () => {
  const out = injectScripts('<html><head></head></html>', ['/" onload="alert(1)']);
  assert.equal(out, '<html><head><script src="/&quot; onload=&quot;alert(1)"></script></head></html>');
});

test('a rewritten document and its bundle compose without either knowing about the other', () => {
  // The milestone in miniature: the rewrite pass proxies the asset, this pass loads
  // the bundle, and neither had to know the other ran — which is what the two-module
  // split is for.
  const { rewrite, createResolver } = require('./adapter.cjs');
  const html = '<html><head><script src="app.js"></script></head><body><img src="p.png"></body></html>';
  const resolve = createResolver({ baseUrl: 'https://site.example/a/b', url: destination => 'PROXY/' + destination });
  const out = injectScripts(rewrite({ kind: 'page', text: html, baseUrl: 'https://site.example/a/b', url: resolve }), ['/__vt/realm.js']);
  assert.ok(out.includes('src="PROXY/https://site.example/a/p.png"'), 'the asset was proxied: ' + out);
  assert.ok(out.indexOf('/__vt/realm.js') < out.indexOf('app.js'), 'the bundle runs first: ' + out);
});

test('a malformed head tag does not hang the scanner', () => {
  assert.equal(injectScripts('<html><head', ['/a.js']), '<html><script src="/a.js"></script><head');
});

test('a site\'s own policy in a meta is taken out of the document Lite serves', () => {
  // Cloudflare's managed challenge, measured on codepen.io 2026-12-30: this meta refused every one of
  // Lite's injected scripts (`script-src 'nonce-…'`), so no realm shim installed and the challenge's own
  // script threw on a helper name the rewrite had just put in its body.
  const html = '<html><head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8">'
    + '<meta http-equiv="content-security-policy" content="default-src \'none\'; script-src \'nonce-8uCBRk\' '
    + '\'unsafe-eval\' https://challenges.cloudflare.com"><title>Just a moment...</title></head><body>x</body></html>';
  const out = dropMetaPolicy(html);
  assert.ok(!out.includes('nonce-8uCBRk'), 'the policy is gone: ' + out);
  assert.ok(out.includes('Content-Type'), 'the metas that gate nothing stay');
  assert.ok(out.includes('<title>'), 'and nothing else moved');
});

test('the meta is recognised the way HTML is written, and a report-only policy is left alone', () => {
  assert.equal(dropMetaPolicy('<META HTTP-EQUIV=CONTENT-SECURITY-POLICY content="x">'), '',
    'case and quotes are the author\'s');
  assert.equal(dropMetaPolicy('<meta http-equiv = "Content-Security-Policy" content="x">'), '',
    'spaces around the `=` are legal');
  assert.equal(dropMetaPolicy('<meta http-equiv="Content-Security-Policy-Report-Only" content="x">'),
    '<meta http-equiv="Content-Security-Policy-Report-Only" content="x">',
    'a reporting policy blocks nothing, so it cannot refuse the bundle');
  assert.equal(dropMetaPolicy('<p>hi</p>'), '<p>hi</p>', 'a document with none comes back as the same string');
});

test('a policy inside a script body is a string, not the document\'s policy', () => {
  // The scanner walks markup and skips raw-text elements, so a page holding this text in a JS string —
  // which is exactly what a framework writing a CSP meta at runtime does — keeps its string.
  const html = '<html><head><script>var tag = \'<meta http-equiv="content-security-policy" content="x">\';</script></head></html>';
  assert.equal(dropMetaPolicy(html), html);
});

test('two policies are two metas, and both go', () => {
  const out = dropMetaPolicy('<meta http-equiv="content-security-policy" content="a"><p>x</p>'
    + '<meta http-equiv="Content-Security-Policy" content="b">');
  assert.equal(out, '<p>x</p>');
});
