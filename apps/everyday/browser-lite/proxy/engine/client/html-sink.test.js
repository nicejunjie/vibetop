'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../url-codec.cjs');
const { rewriteHtml, splitCandidates, encodeAttributeValue } = require('../rewrite-html.cjs');
const { createRealm } = require('./realm.js');
const { createDomUrls } = require('./dom-urls.js');
const { createHtmlSink } = require('./html-sink.js');

// The wiring `bootstrap.js` builds, built here from the same parts: the document is a proxied
// page, `url` is the attribute builder a rewritten `<img src>` uses, `parse` is the door's own
// reader. A stub of either would be a test of the stub — the point of this module is that the
// page and the door agree about one string of markup.
const REALM_HOST = 'bl-u1000-3f.vt-proxy.example';
const PHYSICAL = codec.proxyUrl('https://site.example/docs/readme', {
  sessionId: 'sess1', windowId: '1~2~3',
  proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
});
const url = (destination, options = {}) =>
  codec.proxyUrl(destination, Object.assign({ sessionId: 'sess1', windowId: '1~2~3',
    proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443 }, options));

function sink({ destination = 'https://site.example/docs/readme', globals = {} } = {}) {
  const realm = createRealm({ physical: PHYSICAL, destination, proxy: d => url(d) });
  const domUrls = createDomUrls({ realm, url: d => url(d), parse: codec.parseProxyUrl });
  return createHtmlSink({ globals, rewriteHtml, encodeAttributeValue,
    url: value => domUrls.attributeFor(value), parse: codec.parseProxyUrl });
}

/** What a sanitiser hands an `innerHTML` sink when the page uses Trusted Types. */
const trusted = html => ({ toString: () => html });

test('a TrustedHTML is read as markup, not skipped as an object', () => {
  // Measured on GitHub: every README assignment arrived as `object/TrustedHTML`, and the first
  // version of the sink tested `typeof html === 'string'` — so it scanned nothing and four
  // images escaped. The browser coerces the value; so does the sink.
  const page = sink();
  const out = page.rewrite(trusted('<img src="https://cdn.example/a.png">'));
  assert.equal(destinationOf(String(out).match(/ src="([^"]+)"/)[1]), 'https://cdn.example/a.png', String(out));
  const untouched = trusted('<p>no urls here</p>');
  assert.equal(page.rewrite(untouched), untouched, 'markup with nothing to change is handed back as it came');
});

test('a rewritten TrustedHTML goes back through the site\'s own policy', () => {
  // A page that enforces Trusted Types throws a TypeError at a plain string assignment, so
  // wrapping is what keeps Lite from being the thing that broke the page.
  const calls = [];
  const policy = name => ({ createHTML: text => { calls.push(name); return { toString: () => text }; } });
  const page = sink({ globals: { trustedTypes: { defaultPolicy: policy('default'), emptyPolicy: policy('empty') } } });
  const out = String(page.rewrite(trusted('<img src="https://cdn.example/a.png">')));
  assert.deepEqual(calls, ['default'], 'the default policy is what the browser would have applied');
  assert.match(out, / src="https:\/\/bl-u1000-3f/);

  calls.length = 0;
  const empty = sink({ globals: { trustedTypes: { emptyPolicy: policy('empty') } } });
  String(empty.rewrite(trusted('<img src="https://cdn.example/a.png">')));
  assert.deepEqual(calls, ['empty'], 'and with no default policy, the one that transforms nothing');

  calls.length = 0;
  const declining = sink({ globals: { trustedTypes: { emptyPolicy: { createHTML: () => { throw new Error('declined'); } } } } });
  assert.match(String(declining.rewrite(trusted('<img src="https://cdn.example/a.png">'))), / src="https:\/\/bl-u1000-3f/,
    'a policy that refuses our string costs the wrapper, not the rewrite');
});

const destinationOf = value => (codec.parseProxyUrl(value) || {}).destUrl;

test('markup the page assigns at runtime has its URLs asked of the door', () => {
  const html = sink().rewrite('<img src="https://cdn.example/a.png"><a href="/docs">x</a>');
  assert.equal(destinationOf(html.match(/ src="([^"]+)"/)[1]), 'https://cdn.example/a.png', html);
  assert.equal(destinationOf(html.match(/ href="([^"]+)"/)[1]), 'https://site.example/docs',
    'a relative reference resolves against the document, as the parser would have: ' + html);
});

test('what is not a request stays as the author wrote it', () => {
  const html = sink().rewrite('<a href="#top">t</a><a href="mailto:a@b">m</a><a href="javascript:void(0)">j</a>');
  assert.equal(html, '<a href="#top">t</a><a href="mailto:a@b">m</a><a href="javascript:void(0)">j</a>');
});

test('a srcset inside a fragment keeps its descriptors, commas and all', () => {
  // The candidate-list rule is the door's (`engine/srcset.cjs`), which is why it ships in the
  // client bundle: a CDN URL carrying commas in its own query is one URL, here as there. And a
  // rewritten list has to re-parse as two candidates, because the browser reads it again.
  const html = sink().rewrite('<img srcset="https://cdn.example/a.png?q=w_1,w_2 2x, b.png 1x">');
  const value = html.match(/ srcset="([^"]+)"/)[1];
  assert.deepEqual(splitCandidates(value).map(([candidate, descriptors]) =>
      [destinationOf(candidate) || candidate, descriptors]),
    [['https://cdn.example/a.png?q=w_1,w_2', '2x'], ['https://site.example/docs/b.png', '1x']], value);
});

test('a style attribute inside a fragment has its url() asked of the door too', () => {
  const html = sink().rewrite('<div style="background:url(https://cdn.example/bg.png)">x</div>'
    + '<style>.a{background:url(/bg2.png)}</style>');
  assert.ok(destinationOf(html.match(/background:url\(([^)]+)\)/)[1]) === 'https://cdn.example/bg.png', html);
  assert.ok(html.includes('url(' + url('https://site.example/bg2.png')), 'and a `<style>` body is CSS: ' + html);
});

test('an inline script body inside a fragment is left as written', () => {
  // The declined half of the deal: the JS pass keeps its parser on the door, and a fragment's
  // inline scripts never execute anyway. Pinned so the gap is a fact rather than a surprise.
  const html = sink().rewrite('<script>import("https://cdn.example/m.js")</script><script src="/a.js"></script>');
  assert.ok(html.includes('import("https://cdn.example/m.js")'), html);
  assert.equal(destinationOf(html.match(/ src="([^"]+)"/)[1]), 'https://site.example/a.js');
});

test('the getter answers the site address, so read-modify-write wraps nothing twice', () => {
  const page = sink();
  const author = '<img src="https://cdn.example/a.png">';
  const stored = page.rewrite(author);
  assert.ok(stored.includes(REALM_HOST), 'the attribute holds what the browser must request: ' + stored);
  assert.equal(page.restore(stored), '<img src="https://cdn.example/a.png">',
    'and what the page reads back is the site address, absolute as `getAttribute` answers it');
  assert.equal(page.rewrite(page.restore(stored)), stored, 'assigning that back is the same store');
  assert.equal(page.rewrite(stored), stored, 'and assigning the stored form is too');
});

test('a fragment with no tag in it is not scanned, and an empty one is not invented', () => {
  const page = sink();
  assert.equal(page.rewrite('just words'), 'just words');
  assert.equal(page.restore(''), '');
  assert.equal(page.rewrite(undefined), undefined, 'a page assigning `null` gets the browser\'s answer, not ours');
});

/** A window with the interfaces the sink wraps, each backed by a plain property. */
function fakeWindow() {
  const store = {};
  const calls = [];
  const globals = {
    store, calls,
    Element: function FakeElement() {},
    ShadowRoot: function FakeShadow() {},
    HTMLIFrameElement: function FakeFrame() {},
    Document: function FakeDocument() {},
  };
  const markup = proto => Object.defineProperty(proto, 'innerHTML', {
    get() { return store.html === undefined ? '' : store.html; },
    set(value) { store.html = String(value); },
    configurable: true, enumerable: true,
  });
  markup(globals.Element.prototype);
  markup(globals.ShadowRoot.prototype);
  Object.defineProperty(globals.HTMLIFrameElement.prototype, 'srcdoc', {
    get() { return store.srcdoc === undefined ? '' : store.srcdoc; },
    set(value) { store.srcdoc = String(value); },
    configurable: true, enumerable: true,
  });
  globals.Element.prototype.insertAdjacentHTML = function (position, text) {
    calls.push({ via: 'insertAdjacentHTML', position, text });
  };
  globals.Document.prototype.write = function (...args) { calls.push({ via: 'write', args }); };
  globals.Document.prototype.writeln = function (...args) { calls.push({ via: 'writeln', args }); };
  return globals;
}

test('the patched window stores the proxy address and answers the site one', () => {
  const globals = fakeWindow();
  const report = sink().patch(globals);
  assert.ok(report.patched.includes('Element.innerHTML'), JSON.stringify(report.patched));
  const host = Object.create(globals.Element.prototype);
  host.innerHTML = '<p><img src="https://cdn.example/a.png"></p>';
  assert.ok(globals.store.html.includes(REALM_HOST), 'what the parser was handed: ' + globals.store.html);
  assert.match(host.innerHTML, /^<p><img src="https:\/\/cdn\.example\/a\.png"><\/p>$/,
    'what the page reads: ' + host.innerHTML);
});

test('a page assigning a TrustedHTML gets it proxied at the setter too', () => {
  // The GitHub case end to end: the value arrives as an object, the parser must be handed the
  // proxy address, and the page must read back the site's markup.
  const globals = fakeWindow();
  sink({ globals: { trustedTypes: { emptyPolicy: { createHTML: text => ({ toString: () => text }) } } } })
    .patch(globals);
  const host = Object.create(globals.Element.prototype);
  host.innerHTML = trusted('<img src="https://cdn.example/a.png">');
  assert.ok(globals.store.html.includes(REALM_HOST), 'the parser was handed a proxy URL: ' + globals.store.html);
  assert.match(host.innerHTML, /^<img src="https:\/\/cdn\.example\/a\.png">$/, 'and the page reads its own: ' + host.innerHTML);
});

test('every sink rewrites markup and nothing else about the call', () => {
  const globals = fakeWindow();
  sink().patch(globals);
  const host = Object.create(globals.Element.prototype);
  host.insertAdjacentHTML('beforeend', '<img src="/a.png">');
  assert.equal(destinationOf(globals.calls[0].text.match(/ src="([^"]+)"/)[1]), 'https://site.example/a.png');
  assert.equal(globals.calls[0].position, 'beforeend');
  globals.document = Object.create(globals.Document.prototype);
  globals.document.write('<img src="/a.png">', '<img src="/b.png">');
  assert.deepEqual(globals.calls[1].args.map(text => destinationOf(text.match(/ src="([^"]+)"/)[1])),
    ['https://site.example/a.png', 'https://site.example/b.png'], 'every string argument, in order');
  const frame = Object.create(globals.HTMLIFrameElement.prototype);
  frame.srcdoc = '<img src="/a.png">';
  assert.equal(destinationOf(globals.store.srcdoc.match(/ src="([^"]+)"/)[1]), 'https://site.example/a.png');
});

test('an interface this browser does not have is reported rather than faked', () => {
  const report = sink().patch({});
  assert.deepEqual(report.patched, []);
  assert.deepEqual(report.skipped, ['Element.innerHTML', 'Element.outerHTML', 'Element.insertAdjacentHTML',
    'DOMParser.parseFromString', 'Range.createContextualFragment', 'XMLSerializer.serializeToString', 'ShadowRoot.innerHTML', 'HTMLIFrameElement.srcdoc', 'Document.write', 'Document.writeln']);
});

test('a destination written back into markup is markup again', () => {
  // The badge on a GitHub README: `…badge.svg?branch=main&event=push`. The scanner decodes
  // entities before handing a value over, so the way back has to encode them — which is also
  // what the browser's own serialisation and the engine being replaced answer (measured: both
  // show `&amp;event=push`).
  const page = sink();
  const stored = page.rewrite('<img src="https://gh.example/badge.svg?branch=main&amp;event=push">');
  assert.equal(destinationOf(stored.match(/ src="([^"]+)"/)[1]), 'https://gh.example/badge.svg?branch=main&event=push',
    'in: the entity is decoded before the URL is built: ' + stored);
  assert.match(page.restore(stored), / src="https:\/\/gh\.example\/badge\.svg\?branch=main&amp;event=push"/,
    'out: it is encoded again: ' + page.restore(stored));
  assert.equal(page.rewrite(page.restore(stored)), stored, 'and the pair round-trips');
});

test('the sink needs the door\'s pass and the attribute builder', () => {
  assert.throws(() => createHtmlSink({}), /needs the door's HTML pass/);
  assert.throws(() => createHtmlSink({ rewriteHtml }), /entity encoder/);
  assert.throws(() => createHtmlSink({ rewriteHtml, encodeAttributeValue }), /needs the attribute builder/);
  // Without `parse` the getter still answers, with what the attribute holds — a page that
  // reads its own markup sees realm hosts, and nothing throws.
  const withoutParse = createHtmlSink({ rewriteHtml, encodeAttributeValue, url: value => 'P|' + value });
  assert.equal(withoutParse.restore('<img src="P|https://cdn.example/a.png">'), '<img src="P|https://cdn.example/a.png">');
});

test('what the author wrote comes back out, relative or not', () => {
  const page = sink();
  for (const written of ['<a class="x" href="/docs?a=1&amp;b=2" rel="y">d</a>', '<img src="i.png" srcset="i.png 1x, /j.png 2x">',
    '<a href="#top">t</a>', '<p title="a vt-b">no url</p>']) {
    const stored = page.rewrite(written);
    assert.equal(page.restore(stored), written, stored);
    assert.equal(page.rewrite(stored), stored, 'and markup that is already ours is not wrapped again');
  }
});
