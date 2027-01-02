'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resourceKind, isTextual, charsetOf, charsetFromContentType, charsetFromMeta,
  charsetFromBom, normalizeLabel, decoderFor, DEFAULT_CHARSET } = require('./request-path.cjs');

test('a response is classified by what it says it is', () => {
  assert.equal(resourceKind({contentType: 'text/html; charset=utf-8'}), 'page');
  assert.equal(resourceKind({contentType: 'application/xhtml+xml'}), 'page');
  assert.equal(resourceKind({contentType: 'text/css'}), 'css');
  assert.equal(resourceKind({contentType: 'text/javascript'}), 'script');
  assert.equal(resourceKind({contentType: 'application/javascript; charset=utf-8'}), 'script');
  assert.equal(resourceKind({contentType: 'text/cache-manifest'}), 'manifest');
  assert.equal(resourceKind({contentType: 'application/vnd.apple.mpegurl'}), 'hls');
  assert.equal(resourceKind({contentType: 'audio/x-mpegurl'}), 'hls');
  assert.equal(resourceKind({contentType: 'text/plain'}), 'raw', 'nothing in it is rewritten, and it may not be text at all');
  assert.equal(resourceKind({}), 'raw', 'an image a server forgot to label is still an image');
  assert.equal(resourceKind({accept: 'text/html,*/*;q=0.8'}), 'text', 'but a navigation is not handed bytes to sniff markup in');
  assert.equal(resourceKind({contentType: 'image/png'}), 'raw');
  assert.equal(resourceKind({contentType: 'font/woff2'}), 'raw');
  assert.equal(resourceKind({contentType: 'application/json'}), 'raw', 'JSON is data the page reads, not a resource to rewrite');
});

test('what the page asked for outranks what the header claimed', () => {
  assert.equal(resourceKind({contentType: 'application/octet-stream', requested: 'script'}), 'script');
  assert.equal(resourceKind({contentType: 'application/octet-stream', requested: 'worker'}), 'script');
  assert.equal(resourceKind({contentType: 'text/html', requested: 'worker-module'}), 'script',
    'a worker module served as HTML is still a worker module');
  assert.equal(resourceKind({contentType: 'text/html', requested: 'style'}), 'page',
    'a stylesheet tag does not turn a document into CSS');
});

test('an accept header can say CSS when the header does not', () => {
  assert.equal(resourceKind({contentType: 'application/octet-stream', accept: 'text/css,*/*;q=0.1'}), 'css');
  assert.equal(resourceKind({contentType: 'application/octet-stream', accept: 'image/avif,image/webp,*/*'}), 'raw',
    'a request asking for */* is not a stylesheet just because it said so');
});

test('an XHR that answers HTML is data, not a document', () => {
  assert.equal(resourceKind({contentType: 'text/html', isAjax: true}), 'raw');
  assert.equal(resourceKind({contentType: 'text/css', isAjax: true}), 'css', 'a stylesheet fetched by script is still a stylesheet');
  assert.equal(resourceKind({contentType: 'application/vnd.apple.mpegurl', isAjax: true}), 'raw',
    'a player asking for its playlist over XHR is not a stream to rewrite');
});

test('one body gets one answer, whatever the flags would have said', () => {
  assert.equal(resourceKind({contentType: 'text/css', requested: 'script'}), 'script',
    'the request wins, and the answer is the same whichever processor asks first');
  assert.equal(isTextual('page') && isTextual('css') && isTextual('text'), true);
  assert.equal(isTextual('raw'), false);
});

test('the charset ladder is BOM, header, URL, meta, default', () => {
  const html = '<html><head><meta charset="shift_jis">';
  assert.deepEqual(charsetOf({bytes: new Uint8Array([0xEF, 0xBB, 0xBF, 60]), contentType: 'text/html; charset=iso-8859-1'}),
    {charset: 'utf-8', priority: 3}, 'a BOM is the bytes themselves speaking');
  assert.equal(charsetOf({contentType: 'text/html; charset=UTF-8', meta: 'shift_jis'}).charset, 'utf-8');
  assert.equal(charsetOf({contentType: 'text/html', url: 'https://site.test/a?charset=gb2312', meta: 'shift_jis'}).charset, 'gbk',
    'the destination URL outranks a meta, and `gb2312` is a label for GBK');
  assert.equal(charsetOf({contentType: 'text/html', meta: 'shift_jis', bytes: new Uint8Array([60])}).charset, 'shift_jis');
  assert.equal(charsetOf({contentType: 'text/html'}).charset, DEFAULT_CHARSET, 'HTTP/1.1 says ISO-8859-1 when nothing says otherwise');
  assert.equal(charsetOf({contentType: 'text/html'}).priority, 0, 'and that answer is a guess, which the caller can see');
});

test('a worker module is UTF-8 because the specification says so', () => {
  assert.equal(charsetOf({contentType: 'text/html; charset=iso-8859-1', requested: 'worker-module'}).charset, 'utf-8');
});

// The undeclared default is where a *script* and a *document* part company, and the pipeline
// decodes with whatever it answers before re-encoding as UTF-8. Guessing ISO-8859-1 for a script is
// therefore not a garbled comment: GitHub's `96683-*.js` keys a Mac keymap with bare non-ASCII
// identifiers including the ligature `ﬂ`, the double-encode wrote that one as `ï¬‚`, and `¬` is not
// an identifier character — the browser answered `Invalid character '¬'`, costing a 467 KB chunk on
// a page whose HTML was fine.
test('a script or stylesheet that declares nothing is UTF-8; a document still is not', () => {
  assert.equal(charsetOf({contentType: 'application/javascript', kind: 'script'}).charset, 'utf-8');
  assert.equal(charsetOf({contentType: 'text/css', kind: 'css'}).charset, 'utf-8');
  assert.equal(charsetOf({contentType: 'application/x-mpegURL', kind: 'hls'}).charset, 'utf-8',
    'a playlist is UTF-8 by its own specification');
  assert.equal(charsetOf({contentType: 'text/html', kind: 'page'}).charset, DEFAULT_CHARSET,
    'the HTTP default is a markup rule, and it stays the fallback for markup');
  assert.equal(charsetOf({contentType: 'application/javascript', kind: 'script'}).priority, 0,
    'still a guess, and still visible as one');
  // A declared encoding is what the site asked for, and a browser obeys it whatever the body is.
  assert.equal(charsetOf({contentType: 'text/javascript; charset=iso-8859-1', kind: 'script'}).charset, 'windows-1252',
    'honoured, and normalised the way the platform names that label');
  // The failure, stated as bytes: read the way the ladder now answers, the file comes back as it
  // went in — which is the round trip that used to cost the script.
  const source = 'var keymap = {ˆ: "I", ﬂ: "^"}; // é is a letter, ﬂ is a ligature';
  const bytes = Buffer.from(source, 'utf8');
  const {charset} = charsetOf({contentType: 'application/javascript', kind: 'script', bytes});
  assert.equal(decoderFor(charset).decode(bytes), source);
  assert.notEqual(decoderFor(DEFAULT_CHARSET).decode(bytes).normalize(), source.normalize(),
    'and ISO-8859-1 really is what broke it, not something else in the pipeline');
});

test('a charset is read out of a header in the spellings sites use', () => {
  assert.equal(charsetFromContentType('text/html; charset=utf-8'), 'utf-8');
  assert.equal(charsetFromContentType('text/html;charset=UTF-8'), 'utf-8');
  assert.equal(charsetFromContentType('text/html; charset="UTF-8"'), 'utf-8', 'a quoted parameter is still a label');
  assert.equal(charsetFromContentType('text/html; charset=UTF-8; foo=bar'), 'utf-8', 'the parameter ends at the next `;`');
  assert.equal(charsetFromContentType('text/html; foo=bar; charset=iso-8859-1'), 'windows-1252',
    'the platform names that encoding windows-1252; they are the same bytes');
  assert.equal(charsetFromContentType('text/html'), null);
  assert.equal(charsetFromContentType(''), null);
  assert.equal(charsetFromContentType('text/html; charset=nonsense-9'), null,
    'a label no decoder answers to declares nothing, and does not hijack the ladder');
});

test('a meta declaration is read in both spellings, and only in the head', () => {
  assert.equal(charsetFromMeta('<meta charset="utf-8">'), 'utf-8');
  assert.equal(charsetFromMeta('<meta name=viewport content="width=device-width"><meta http-equiv="Content-Type" content="text/html; charset=windows-1252">'),
    'windows-1252');
  assert.equal(charsetFromMeta('<meta name=description content="no charset here">'), null);
  for (const tag of ['<meta charset=utf-8>', '<meta charset=utf-8/>', "<meta charset = ' utf-8 ' />"])
    assert.equal(charsetFromMeta('<html lang=en><head>' + tag + '<title>x</title>'), 'utf-8', tag);
  assert.equal(charsetFromMeta('<p>charset=iso-8859-1 in prose</p>'), null, 'a charset outside a tag is text');
  const long = '<!doctype html><html><head><script>var a="<body>";' + 'x'.repeat(5000) + '</script>';
  assert.equal(charsetFromMeta(long + '<title>t</title><meta charset="UTF-8"></head>'), 'utf-8', 'a head that opens with a long script (v.qq.com)');
  assert.equal(charsetFromMeta(long + '</head><body><meta charset="gbk">'), null, 'past the head nobody looks');
  assert.equal(charsetFromMeta(long + '<!-- <meta charset=gbk> --><script>"<meta charset=gbk>"</script><p>'), null);
});

test('a byte-order mark is recognised, and its absence is not an error', () => {
  assert.equal(charsetFromBom(new Uint8Array([0xEF, 0xBB, 0xBF, 0x3c])), 'utf-8');
  assert.equal(charsetFromBom(new Uint8Array([0xFF, 0xFE])), 'utf-16le');
  assert.equal(charsetFromBom(new Uint8Array([0xFE, 0xFF])), 'utf-16be');
  assert.equal(charsetFromBom(new Uint8Array([0x3c, 0x68])), null);
  assert.equal(charsetFromBom(new Uint8Array([])), null);
});

test('a label is named the way the platform names it', () => {
  assert.equal(normalizeLabel('UTF-8'), 'utf-8');
  assert.equal(normalizeLabel('utf8'), 'utf-8');
  assert.equal(normalizeLabel('SHIFT_JIS'), 'shift_jis');
  assert.equal(normalizeLabel(' windows-1252 '), 'windows-1252');
  assert.equal(normalizeLabel(''), null);
  assert.equal(normalizeLabel(null), null);
  assert.equal(normalizeLabel('nonsense-9'), null);
});

test('a decoder is returned for what a site writes, and a fallback for what it invents', () => {
  assert.equal(decoderFor('UTF-8').encoding, 'utf-8');
  assert.equal(decoderFor('utf8').encoding, 'utf-8');
  assert.equal(decoderFor('x-sjis').encoding, 'shift_jis');
  assert.equal(decoderFor('not-a-real-charset').encoding, 'utf-8');
  assert.equal(decoderFor(null).encoding, 'utf-8');
  assert.equal(decoderFor('iso-8859-1').decode(new Uint8Array([0xe9])), 'é');
});
