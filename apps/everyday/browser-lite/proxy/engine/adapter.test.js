'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNativeEngine, createResolver, rewrite, isNonRequest } = require('./adapter.cjs');
const codec = require('./url-codec.cjs');

// A stand-in for the gateway's bound proxy-URL builder: the adapter must not care
// what the format is, only when to call it and with what destination.
const url = destination => `P/${destination}`;
const PAGE = 'https://site.test/dir/page.html';
const engine = createNativeEngine({url});

test('the engine presents the four jobs, and says which one it will not do alone', () => {
  assert.equal(engine.name, 'native');
  for (const part of ['codec', 'url', 'kind', 'charsetOf', 'decode', 'rewrite', 'injectables', 'fetch'])
    assert.ok(engine[part], `an engine must offer ${part}`);
  assert.deepEqual(engine.injectables(), ['/__vt/engine/client.js'],
    'one script, concatenated from CLIENT_BUNDLE in order — the way Lite already serves its own bridge');
  assert.deepEqual(createNativeEngine({ url, injectables: () => ['/a.js'] }).injectables(), ['/a.js'],
    'and the gateway decides the prefix, because it owns the routes that serve them');
  assert.throws(() => engine.fetch({url: 'https://site.test/a'}), /cannot fetch https:\/\/site\.test\/a yet/,
    'upstream I/O arrives with the adapter that owns a connection, so it is the one job with no default');
  assert.throws(() => createNativeEngine({}), /proxy-URL builder/, 'a gateway that forgets to bind one fails at once');
});

test('a URL is resolved against the document, not against the realm it is served from', () => {
  const resolve = createResolver({baseUrl: PAGE, url});
  assert.equal(resolve('a.css'), 'P/https://site.test/dir/a.css');
  assert.equal(resolve('../up.png'), 'P/https://site.test/up.png');
  assert.equal(resolve('/absolute.png'), 'P/https://site.test/absolute.png');
  assert.equal(resolve('https://cdn.test/i.png'), 'P/https://cdn.test/i.png');
  assert.equal(resolve('//cdn.test/i.png'), 'P/https://cdn.test/i.png', 'a protocol-relative URL takes the document\'s scheme');
  assert.equal(resolve('i%20already.png'), 'P/https://site.test/dir/i%20already.png', 'an escaped URL stays escaped');
  assert.equal(resolve('nonsense:'), 'nonsense:', 'a URL the parser cannot place is left as written');
});

test('what needs no proxy is left exactly as written', () => {
  for (const value of ['', '#frag', '#', 'data:image/png;base64,AA', 'mailto:a@b.test', 'javascript:void(0)',
    'tel:12345', 'blob:https://site.test/uuid', 'filesystem:https://site.test/temporary/x', 'about:blank'])
    assert.equal(isNonRequest(value), true, value);
  for (const value of ['a.png', '/a.png', 'https://site.test/a', 'http://site.test/a', '//cdn.test/a'])
    assert.equal(isNonRequest(value), false, value);
  const resolve = createResolver({baseUrl: PAGE, url});
  assert.equal(resolve('#frag'), '#frag');
  assert.equal(resolve('data:image/png;base64,AA'), 'data:image/png;base64,AA');
  // A frame's `about:blank` is the browser's own document, not a request. It used to be proxied,
  // which gave the frame a realm URL the door answers with `Browser request unavailable` (403 on
  // both engines, measured 2026-12-30) and put the frame on a host of its own, so reading its
  // `contentWindow` from the document that made it was a SecurityError.
  assert.equal(resolve('about:blank'), 'about:blank', 'a blank frame is not a request');
});

test('a page is rewritten with the resolver, and its inline CSS follows it', () => {
  const html = `<a href="x">l</a><img src="data:image/gif,x"><div style="background:url('bg 1.png')">`;
  assert.equal(engine.rewrite({kind: 'page', text: html, baseUrl: PAGE}),
    '<a vt-href="x" href="P/https://site.test/dir/x">l</a><img src="data:image/gif,x">'
    + '<div style="background:url(\'P/https://site.test/dir/bg%201.png\')">');
});

test('a page with <base href> resolves its relatives against the base, as the browser does', () => {
  // Measured on angular.dev 2026-12-30 (`<base href="/">` served at `/guide/components`):
  // a plain browser and the engine being replaced both land a relative at the root, where a
  // document-based resolver asked the door for the route's directory instead.
  const html = '<base href="/"><img src="x.png"><a href="next.html">n</a>';
  const out = engine.rewrite({kind: 'page', text: html, baseUrl: 'https://site.test/dir/page.html'});
  assert.ok(out.includes('P/https://site.test/x.png'), out);
  assert.ok(out.includes('P/https://site.test/next.html'), out);
  // The base tag's own href is the one value still resolved against the *document*: a relative
  // base says where the base sits relative to the page, and resolving it against the base it
  // produces would double it (`/dir/sub/sub/`).
  const rel = engine.rewrite({kind: 'page', text: '<base href="sub/"><img src="x.png">', baseUrl: PAGE});
  assert.ok(rel.includes('<base vt-href="sub/" href="P/https://site.test/dir/sub/">'), rel);
  assert.ok(rel.includes('P/https://site.test/dir/sub/x.png'), rel);
  // A `<base>` the scanner must not believe: inside a comment, the page has no base at all.
  const commented = engine.rewrite({kind: 'page', text: '<!-- <base href="/x/"> --><img src="x.png">', baseUrl: PAGE});
  assert.ok(commented.includes('P/https://site.test/dir/x.png'), commented);
});

test('a stylesheet is rewritten, a script only where the list reaches, and the rest untouched', () => {
  assert.equal(engine.rewrite({kind: 'css', text: 'a{background:url(i.png)}', baseUrl: 'https://site.test/dir/p.css'}),
    'a{background:url(P/https://site.test/dir/i.png)}');
  for (const kind of ['text', 'manifest', 'raw']) {
    const body = 'nothing to rewrite: url(x.png)';
    assert.equal(engine.rewrite({kind, text: body, baseUrl: PAGE}), body, kind);
  }
  // A script is rewritten, but only where the named list reaches, and the cheap test for
  // those words runs before the parse: a body that mentions none of them comes back as the
  // same bytes, which is why an unrelated script costs nothing.
  assert.equal(engine.rewrite({kind: 'script', text: 'const a = "</a>";', baseUrl: PAGE}), 'const a = "</a>";',
    'a script with nothing on the list is not reparsed into something else');
  assert.equal(engine.rewrite({kind: 'script', text: 'var u = location.href; import("./chunk.js");',
    baseUrl: 'https://site.test/dir/p.js'}),
    'var u = __vt$loc(location).href; import("P/https://site.test/dir/chunk.js");',
    'a bare `location` becomes the helper call, and a literal import is resolved like any other URL');
  assert.equal(engine.rewrite({kind: 'script',
    text: 'import("P/https://site.test/dir/chunk.js");', baseUrl: 'https://site.test/dir/p.js'}),
    'import("P/https://site.test/dir/P/https://site.test/dir/chunk.js");',
    'the guard asks the codec, and this stand-in\'s answer is a prefix rather than a proxy URL');
  // The same body against the real codec: a script that names a proxy URL it read back at
  // runtime must not have it wrapped again, which would be a realm inside a realm.
  const real = createNativeEngine({url: destination => codec.proxyUrl(destination, {
    sessionId: 'sess1', proxyProtocol: 'https:', proxyHostname: 'bl-u1000-3f.vt-proxy.test', proxyPort: 443 })});
  const proxied = codec.proxyUrl('https://site.test/dir/chunk.js', {
    sessionId: 'sess1', proxyProtocol: 'https:', proxyHostname: 'bl-u1000-3f.vt-proxy.test', proxyPort: 443 });
  assert.equal(real.rewrite({kind: 'script', text: 'import(' + JSON.stringify(proxied) + ');',
    baseUrl: 'https://site.test/dir/p.js'}), 'import(' + JSON.stringify(proxied) + ');',
    'a proxy URL already in a body is left alone: ' + proxied);
  assert.ok(real.rewrite({kind: 'script', text: 'var t = top;', baseUrl: 'https://site.test/dir/p.js'})
    .includes('__vt$top(top)'), 'and the real engine rewrites the list too');
  assert.equal(engine.rewrite({kind: 'raw', text: null, baseUrl: PAGE}), null, 'bytes are the caller\'s business');
});

test('a caller may bring its own stylesheet story', () => {
  const style = css => css.replace('url(', 'url(CUSTOM/');
  assert.equal(engine.rewrite({kind: 'page', text: '<div style="background:url(a.png)">', baseUrl: PAGE, style}),
    '<div style="background:url(CUSTOM/a.png)">');
});

test('classification and charset come through from request-path', () => {
  assert.equal(engine.kind({contentType: 'text/html; charset=utf-8'}), 'page');
  assert.equal(engine.kind({contentType: 'application/octet-stream', requested: 'script'}), 'script');
  assert.equal(engine.charsetOf({contentType: 'text/html; charset=UTF-8'}).charset, 'utf-8');
  assert.equal(engine.decode(Buffer.from([0xe9]), 'iso-8859-1'), 'é');
  assert.equal(engine.decode(Buffer.from([0xef, 0xbb, 0xbf, 0x61]), 'utf-8'), 'a',
    'the decoder consumes the BOM, so it does not reach the text as a stray character');
});

test('rewrite does not invent a body', () => {
  for (const text of ['', undefined, null])
    assert.equal(engine.rewrite({kind: 'page', text, baseUrl: PAGE}), text);
});

test('a module has one address, whichever way the page names it', () => {
  const {createNativeEngine} = require('./adapter.cjs');
  const engine = createNativeEngine({url: (destination, {resourceType}) => 'P!' + (resourceType || '') + '/' + destination});
  const baseUrl = 'https://site.example/a/';
  const page = engine.rewrite({kind: 'page', baseUrl, text: '<link rel="modulepreload" href="m.js"><script type="importmap">'
    + '{"imports":{"https://site.example/a/m.js":"https://site.example/a/n.js"}}</script><script type="module" src="m.js"></script>'
    + '<script type="module">import "./m.js"</script>'});
  const script = engine.rewrite({kind: 'script', baseUrl, text: 'import "./m.js";import("./m.js")'});
  const spelled = [...(page + script).matchAll(/P![^"\s>]*m\.js/g)].map(found => found[0]);
  assert.ok(spelled.length >= 5);
  assert.deepEqual([...new Set(spelled)], ['P!s/https://site.example/a/m.js']);
});
