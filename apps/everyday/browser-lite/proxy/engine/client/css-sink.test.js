'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../url-codec.cjs');
const { rewriteCss } = require('../rewrite-css.cjs');
const { createRealm } = require('./realm.js');
const { createDomUrls } = require('./dom-urls.js');
const { createCssSink, URL_PROPS } = require('./css-sink.js');

// The wiring `bootstrap.js` builds, built here from the same parts: a document at a proxy
// address, the door's CSS scanner, and the attribute builder a rewritten `<img src>` uses. A
// stub of the scanner would be a test of the stub — the claim here is that a served stylesheet
// and a string the page hands the browser a minute later agree about the same `url()`.
const REALM_HOST = 'bl-u1000-3f.vt-proxy.example';
const PHYSICAL = codec.proxyUrl('https://site.example/docs/readme', {
  sessionId: 'sess1', windowId: '1~2~3',
  proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443,
});
const url = (destination, options = {}) =>
  codec.proxyUrl(destination, Object.assign({ sessionId: 'sess1', windowId: '1~2~3',
    proxyProtocol: 'https:', proxyHostname: REALM_HOST, proxyPort: 443 }, options));
const destinationOf = value => (codec.parseProxyUrl(value) || {}).destUrl;

function sink({ destination = 'https://site.example/docs/readme', globals } = {}) {
  const realm = createRealm({ physical: PHYSICAL, destination, proxy: d => url(d) });
  const domUrls = createDomUrls({ realm, url: (d, where) => url(d, where), parse: codec.parseProxyUrl });
  return createCssSink({ globals, rewriteCss, url: (value, where) => domUrls.attributeFor(value, where),
    parse: codec.parseProxyUrl });
}

/**
 * A window with the CSS surfaces in the shape a browser has them: a constructor, a sheet with
 * the three rule methods, a declaration with a property pair and the two methods, and a node
 * with a text pair. Each stores what the *native* half was handed, which is the only way to see
 * what the page's write turned into.
 */
function cssWindow() {
  const seen = [];
  function FontFace(family, source, descriptors) {
    this.family = family; this.source = source; this.descriptors = descriptors;
    seen.push(['FontFace', source]);
  }
  const box = {};
  const globals = {
    seen, box,
    FontFace,
    CSSStyleSheet: function CSSStyleSheet() {},
    CSSStyleDeclaration: function CSSStyleDeclaration() {},
    Node: function Node() {},
  };
  globals.CSSStyleSheet.prototype = {
    insertRule(rule, index) { seen.push(['insertRule', rule]); return 7; },
    replace(text) { seen.push(['replace', text]); return Promise.resolve('replaced'); },
    replaceSync(text) { seen.push(['replaceSync', text]); },
  };
  const declaration = {
    get cssText() { return box.cssText === undefined ? '' : box.cssText; },
    set cssText(value) { box.cssText = String(value); },
    getPropertyValue(name) { return box[name] === undefined ? '' : box[name]; },
    setProperty(name, value, priority) { box[name] = String(value); seen.push(['setProperty', name, value, priority]); },
  };
  // Every URL-bearing property the sink knows about, because the point of the report is that a
  // browser which *has* the property gets it patched — a fixture that defined one would hide
  // twelve skips.
  for (const name of URL_PROPS) Object.defineProperty(declaration, name, {
    get() { return box[name] === undefined ? '' : box[name]; },
    set(value) { box[name] = String(value); },
    configurable: true, enumerable: true,
  });
  globals.CSSStyleDeclaration.prototype = declaration;
  globals.Node.prototype = {
    get nodeValue() { return this.held; }, set nodeValue(value) { this.held = value; },
    get textContent() { return box.textContent === undefined ? '' : box.textContent; },
    set textContent(value) { box.textContent = String(value); },
    // The child-list calls, in the shape a browser has them: the node comes back from the native
    // half, and what that half was handed is what a test can read.
    appendChild(child, reference) { seen.push(['appendChild', child, reference]); return child; },
    insertBefore(child, reference) { seen.push(['insertBefore', child, reference]); return child; },
  };
  globals.Element = function Element() {};
  globals.Element.prototype = Object.create(globals.Node.prototype);
  // On `Element` itself, as in a browser: there is no `ParentNode` a page can reach.
  for (const name of ['append', 'prepend', 'replaceChildren', 'insertAdjacentText'])
    globals.Element.prototype[name] = (...args) => { seen.push([name, ...args]); };
  Object.assign(globals.Element.prototype, {
    setAttribute(name, value) { box['attr:' + name] = String(value); },
    setAttributeNS(ns, name, value) { box['attr:' + name] = String(value); },
    getAttribute(name) { const value = box['attr:' + name]; return value === undefined ? null : value; },
  });
  globals.CharacterData = { prototype: Object.assign(Object.create(globals.Node.prototype), {
    appendData(text) { seen.push(['appendData', text]); }, insertData(at, text) { seen.push(['insertData', at, text]); },
    replaceData(at, count, text) { seen.push(['replaceData', at, count, text]); } }) };
  Object.defineProperty(globals.CharacterData.prototype, 'data', { configurable: true, enumerable: true,
    get() { return this.held; }, set(value) { this.held = value; } });
  globals.HTMLElement = { prototype: Object.create(globals.Element.prototype, { innerText: { configurable: true,
    enumerable: true, get() { return box.innerText; }, set(value) { box.innerText = value; } } }) };
  return globals;
}

const last = (globals, name) => globals.seen.filter(row => row[0] === name).pop();

test('a font the page constructs asks the door, in both currencies', () => {
  // The measured case: Excalidraw builds 230 of these, every one naming a font on its own CDN.
  // The browser fetches the source string of a `FontFace` itself, and nothing the door did to a
  // stylesheet is in front of it.
  const globals = cssWindow();
  const page = sink({ globals });
  page.patch();
  const source = "url(https://cdn.example/f.woff2) format('woff2'), url(https://cdn.example/f.woff) format('woff')";
  const face = new globals.FontFace('Excalifont', source);
  const written = last(globals, 'FontFace')[1];
  assert.notEqual(written, source, 'the string the native constructor saw is not the one the page wrote');
  assert.equal(destinationOf(written.match(/url\(([^)]+)\)/)[1]), 'https://cdn.example/f.woff2', written);
  assert.equal((written.match(/bl-u1000-3f/g) || []).length, 2, 'both sources, not just the first: ' + written);
  assert.match(written, /format\('woff2'\)/, 'and the descriptors around them are text, not URLs');
  assert.ok(face instanceof globals.FontFace, 'the page still has a FontFace, which is what document.fonts.add wants');
  assert.equal(face.family, 'Excalifont');
});

test('a font handed as bytes is not a CSS string', () => {
  // `new FontFace(name, arrayBuffer)` is the other half of the API and the reason the argument
  // is tested rather than scanned: scanning one would stringify 400 KB of font.
  const globals = cssWindow();
  sink({ globals }).patch();
  const bytes = new Uint8Array([1, 2, 3]);
  new globals.FontFace('X', bytes, {format: 'woff2'});
  assert.equal(last(globals, 'FontFace')[1], bytes, 'the same object, not a string');
  new globals.FontFace('X');
  assert.equal(last(globals, 'FontFace')[1], undefined, 'and a missing source stays missing');
});

test('a constructed stylesheet gets the pass its served cousin already had', () => {
  const globals = cssWindow();
  const page = sink({ globals });
  page.patch();
  const sheet = Object.create(globals.CSSStyleSheet.prototype);
  assert.equal(sheet.insertRule('.a{background:url(/x.png)}', 0), 7, 'the rule index comes back from the native method');
  assert.equal(destinationOf(last(globals, 'insertRule')[1].match(/url\(([^)]+)\)/)[1]), 'https://site.example/x.png');
  sheet.replaceSync('.b{background:url(/y.png)}');
  assert.equal(destinationOf(last(globals, 'replaceSync')[1].match(/url\(([^)]+)\)/)[1]), 'https://site.example/y.png');
  sheet.replace('.c{background:url(/z.png)}').then(answer => assert.equal(answer, 'replaced'));
  assert.equal(destinationOf(last(globals, 'replace')[1].match(/url\(([^)]+)\)/)[1]), 'https://site.example/z.png');
  const empty = Object.create(globals.CSSStyleSheet.prototype);
  empty.replaceSync();
  assert.equal(last(globals, 'replaceSync')[1], undefined,
    'a call with no argument is the native method\'s TypeError to raise, not ours to invent');
});

test('a relative url() is resolved against the document, not the realm', () => {
  // The worse of the two failures: the browser would resolve `/x.png` against the realm's
  // address and ask for a path with no session in it, which is not a proxy URL at all.
  const out = sink().rewrite('.a{background:url(/x.png)}');
  assert.equal(destinationOf(out.match(/url\(([^)]+)\)/)[1]), 'https://site.example/x.png', out);
  const page = sink().rewrite('.a{background:url(../up.png)}');
  assert.equal(destinationOf(page.match(/url\(([^)]+)\)/)[1]), 'https://site.example/up.png', page);
});

test('a style property stores the proxy URL and answers the site address', () => {
  const globals = cssWindow();
  const page = sink({ globals });
  page.patch();
  const style = Object.create(globals.CSSStyleDeclaration.prototype);
  style.background = 'url(/x.png) no-repeat';
  assert.match(globals.box.background, /^url\(https:\/\/bl-u1000-3f/, 'what the CSSOM holds: ' + globals.box.background);
  assert.equal(style.background, 'url(https://site.example/x.png) no-repeat', 'what the page reads back');
  const stored = globals.box.background;
  style.background = style.background;
  assert.equal(globals.box.background, stored, 'a read-modify-write wraps nothing twice: ' + globals.box.background);
});

test('setProperty and getPropertyValue are one conversation', () => {
  const globals = cssWindow();
  sink({ globals }).patch();
  const style = Object.create(globals.CSSStyleDeclaration.prototype);
  style.setProperty('background', 'url(/x.png)', 'important');
  const stored = last(globals, 'setProperty')[2];
  assert.match(stored, /^url\(https:\/\/bl-u1000-3f/, 'what the CSSOM holds: ' + stored);
  assert.equal(last(globals, 'setProperty')[3], 'important', 'and the priority still travels');
  assert.equal(style.getPropertyValue('background'), 'url(https://site.example/x.png)', 'what the page reads back');
  style.setProperty('color', 'rgb(1, 2, 3)');
  assert.equal(globals.box.color, 'rgb(1, 2, 3)', 'a value with no URL is not worth a scan');
});

test('cssText is translated in both directions', () => {
  const globals = cssWindow();
  sink({ globals }).patch();
  const style = Object.create(globals.CSSStyleDeclaration.prototype);
  style.cssText = 'background:url(/x.png)';
  assert.match(globals.box.cssText, /url\(https:\/\/bl-u1000-3f/);
  assert.equal(style.cssText, 'background:url(https://site.example/x.png)');
});

test('a read that is not ours is the browser\'s answer, unchanged', () => {
  const globals = cssWindow();
  sink({ globals }).patch();
  const style = Object.create(globals.CSSStyleDeclaration.prototype);
  globals.box.background = 'url("https://somewhere-else.example/x.png")';
  assert.equal(style.getPropertyValue('background'), 'url("https://somewhere-else.example/x.png")');
  globals.box.background = 'none';
  assert.equal(style.getPropertyValue('background'), 'none', 'and a value with no scheme is not even scanned');
});

test('a quoted proxy URL keeps its quotes coming back', () => {
  // A computed value is the browser's own serialisation, which quotes: a restore that dropped
  // the quotes would hand the page a URL string it did not write and a CSS token it did not say.
  const proxied = url('https://site.example/x.png');
  assert.equal(sink().restore('url("' + proxied + '")'), 'url("https://site.example/x.png")');
  assert.equal(sink().restore('url(' + proxied + ')'), 'url(https://site.example/x.png)');
});

test('what is not a request stays as the author wrote it', () => {
  const page = sink();
  const css = '.a{mask:url(#clip);background:url(data:image/svg+xml,<svg/>);src:local(Superalbert)}';
  assert.equal(page.rewrite(css), css, css);
});

test('an @import in a runtime string resolves like any other URL', () => {
  const out = sink().rewrite('@import "/theme/rtl.css" layer(rtl);');
  assert.equal(destinationOf(out.match(/@import\s+"([^"]+)"/)[1]), 'https://site.example/theme/rtl.css', out);
});

test('rewriting a sheet twice changes it once', () => {
  const page = sink();
  const once = page.rewrite('.a{background:url(/x.png)}');
  assert.equal(page.rewrite(once), once, 'a page that reads a sheet back and writes it again');
});

test('a style element\'s text is CSS and everything else is text', () => {
  const globals = cssWindow();
  sink({ globals }).patch();
  const style = Object.create(globals.Node.prototype);
  style.tagName = 'STYLE';
  style.textContent = '.a{background:url(/x.png)}';
  assert.match(globals.box.textContent, /url\(https:\/\/bl-u1000-3f/, globals.box.textContent);
  const paragraph = Object.create(globals.Node.prototype);
  paragraph.tagName = 'P';
  paragraph.textContent = 'url(/x.png) in prose';
  assert.equal(globals.box.textContent, 'url(/x.png) in prose', 'a paragraph is not a stylesheet');
  const document_ = Object.create(globals.Node.prototype);
  document_.textContent = 'url(/x.png) at the root';
  assert.equal(globals.box.textContent, 'url(/x.png) at the root', 'and a node with no tagName is not one either');
});

test('a style attribute set by hand is CSS too', () => {
  // `el.setAttribute('style', …)` is the same conversation as `el.style.background = …`, one
  // level below the CSSOM, and the engine being replaced runs its style processor over the
  // attribute for the same reason: the browser resolves the URL either way.
  const globals = cssWindow();
  sink({ globals }).patch();
  const el = Object.create(globals.Element.prototype);
  el.setAttribute('style', 'background:url(/x.png)');
  assert.match(globals.box['attr:style'], /^background:url\(https:\/\/bl-u1000-3f/, globals.box['attr:style']);
  assert.equal(el.getAttribute('style'), 'background:url(https://site.example/x.png)', 'and it reads back as the site\'s');
  el.setAttribute('style', el.getAttribute('style') + ';color:red');
  assert.equal(destinationOf(globals.box['attr:style'].match(/url\(([^)]+)\)/)[1]), 'https://site.example/x.png',
    'a read-modify-write wraps nothing twice: ' + globals.box['attr:style']);
  el.setAttribute('title', 'url(/not-css.png)');
  assert.equal(globals.box['attr:title'], 'url(/not-css.png)', 'another attribute is the page\'s own text');
  assert.equal(el.getAttribute('title'), 'url(/not-css.png)', 'and reads back the same way');
  el.setAttributeNS(null, 'style', 'background:url(/y.png)');
  assert.match(globals.box['attr:style'], /url\(https:\/\/bl-u1000-3f/, 'the namespaced spelling too');
});

test('a stylesheet filled by appending a text node is CSS too', () => {
  // The MathJax case. It builds its `@font-face` rules as a string and hands them to the browser
  // with `style.appendChild(document.createTextNode(css))` — not `textContent`, not `innerHTML`,
  // not `insertRule` — so the rules reached the parser holding the site's own font URLs and the
  // browser fetched eight of them past the door: `403` from the CDN, formulas in a fallback font,
  // measured on math.stackexchange 2026-12-30 while the engine being replaced asked for them
  // through itself.
  const globals = cssWindow();
  sink({ globals }).patch();
  const style = Object.create(globals.Element.prototype);
  style.tagName = 'STYLE';
  const node = {nodeType: 3, data: '@font-face{src:url(/fonts/f.woff)}'};
  assert.equal(style.appendChild(node), node, 'the node comes back from the native call, as a browser returns it');
  assert.equal(destinationOf(last(globals, 'appendChild')[1].data.match(/url\(([^)]+)\)/)[1]),
    'https://site.example/fonts/f.woff', 'the text the browser will parse names the door: ' + node.data);
  assert.equal(last(globals, 'appendChild')[1], node, 'and it is the same node, not a replacement under the page');
});

test('the same call on anything else is the page\'s own text', () => {
  // `appendChild` is the hottest call in a page that builds its DOM, so the guard has to fail for
  // everything that is not a stylesheet's text — and say nothing while doing it.
  const globals = cssWindow();
  sink({ globals }).patch();
  const div = Object.create(globals.Element.prototype);
  div.tagName = 'DIV';
  div.appendChild({nodeType: 3, data: 'url(/not-css.png)'});
  assert.equal(last(globals, 'appendChild')[1].data, 'url(/not-css.png)', 'a text node in a div is not CSS');
  const parent = Object.create(globals.Element.prototype);      // a document or a fragment: no tagName
  parent.appendChild({nodeType: 1, data: 'url(/x.png)'});
  assert.equal(last(globals, 'appendChild')[1].data, 'url(/x.png)', 'and an element is not a text node');
  const style = Object.create(globals.Element.prototype);
  style.tagName = 'STYLE';
  style.appendChild({nodeType: 8, data: 'url(/x.png)'});
  assert.equal(last(globals, 'appendChild')[1].data, 'url(/x.png)', 'nor is a comment');
});

test('insertBefore, append and prepend answer a stylesheet the same way', () => {
  const globals = cssWindow();
  sink({ globals }).patch();
  const style = Object.create(globals.Element.prototype);
  style.tagName = 'STYLE';
  const node = {nodeType: 3, data: 'a{background:url(/x.png)}'};
  const reference = {nodeType: 3, data: 'unchanged'};
  style.insertBefore(node, reference);
  assert.equal(destinationOf(last(globals, 'insertBefore')[1].data.match(/url\(([^)]+)\)/)[1]),
    'https://site.example/x.png');
  assert.equal(last(globals, 'insertBefore')[2], reference, 'the reference node is the native call\'s business, not ours');
  style.append('b{background:url(/y.png)}', node);
  const appended = last(globals, 'append');
  assert.equal(destinationOf(appended[1].match(/url\(([^)]+)\)/)[1]), 'https://site.example/y.png',
    'a string becomes a text node, so the string is what gets rewritten');
  assert.equal(appended[2], node, 'and a node in the same call is left as it is');
  style.prepend('c{background:url(/z.png)}');
  assert.equal(destinationOf(last(globals, 'prepend')[1].match(/url\(([^)]+)\)/)[1]), 'https://site.example/z.png');
});

test('every surface is reported, patched or skipped', () => {
  const globals = cssWindow();
  const report = sink({ globals }).patch();
  assert.deepEqual(report.skipped, [], 'a window with the CSS interfaces patches all of them: ' + report.skipped.join(', '));
  for (const label of ['FontFace', 'CSSStyleSheet.insertRule', 'CSSStyleSheet.replace', 'CSSStyleSheet.replaceSync',
    'CSSStyleDeclaration.cssText', 'CSSStyleDeclaration.getPropertyValue', 'CSSStyleDeclaration.setProperty',
    'Element.setAttribute(style)', 'Element.setAttributeNS(style)', 'Element.getAttribute(style)',
    'Node.textContent', 'Node.appendChild(<style> text)', 'Node.insertBefore(<style> text)',
    'Element.append(<style> text)', 'Element.prepend(<style> text)', 'CharacterData.data(<style> text)',
    'Node.nodeValue(<style> text)', 'HTMLElement.innerText(<style>)'])
    assert.ok(report.patched.includes(label), label + ' should be patched: ' + report.patched.join(', '));
  for (const name of URL_PROPS)
    assert.ok(report.patched.includes('CSSStyleDeclaration.' + name) || report.skipped.includes('CSSStyleDeclaration.' + name),
      name + ' is accounted for either way');
});

test('a window with no CSS in it is a worker, and says so', () => {
  // The bundle runs in a worker-ish global too; "this context has no CSSStyleSheet" is a line
  // in the report, not an exception on the page's first statement.
  const report = sink({ globals: {} }).patch({});
  assert.deepEqual(report.patched, []);
  assert.ok(report.skipped.includes('FontFace') && report.skipped.includes('CSSStyleSheet.insertRule')
    && report.skipped.includes('CSSStyleDeclaration.cssText') && report.skipped.includes('Node.textContent')
    && report.skipped.includes('Element.setAttribute(style)') && report.skipped.includes('Element.getAttribute(style)'),
    'every surface named: ' + report.skipped.join(', '));
  assert.equal(sink({ globals: {} }).patch(undefined).skipped.length, report.skipped.length,
    'and no target is the same answer, not a throw');
});

test('patching twice still answers once', () => {
  // A frame the bundle installs in twice (a re-run, a document the seam adopts late) must not
  // end up with a getter wrapped around our own getter that changes the answer.
  const globals = cssWindow();
  const page = sink({ globals });
  page.patch();
  page.patch();
  const style = Object.create(globals.CSSStyleDeclaration.prototype);
  style.background = 'url(/x.png)';
  assert.equal(style.background, 'url(https://site.example/x.png)');
});

/**
 * The same surfaces in the shape WebKit has them (measured 2026-12-30): the named URL properties are
 * on neither `CSSStyleDeclaration.prototype` nor the declaration, and `style` is an accessor on each
 * element prototype that hands out one declaration object per element.
 */
function webkitStyleWindow() {
  const seen = [];
  const globals = { seen, declarations: [] };
  function CSSStyleDeclaration() { this.box = {}; globals.declarations.push(this); }
  CSSStyleDeclaration.prototype = {
    getPropertyValue(name) { return this.box[name] === undefined ? '' : this.box[name]; },
    setProperty(name, value) { this.box[name] = String(value); seen.push(['setProperty', name, String(value)]); },
    get cssText() { return this.box.cssText || ''; },
    set cssText(value) { this.box.cssText = String(value); },
  };
  globals.CSSStyleDeclaration = CSSStyleDeclaration;
  globals.Element = function Element() { this.attributes = {}; };
  globals.Element.prototype = {
    setAttribute(name, value) { this.attributes[name] = String(value); },
    setAttributeNS(ns, name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] === undefined ? null : this.attributes[name]; },
  };
  const styleOn = (constructor) => {
    constructor.prototype = Object.create(globals.Element.prototype);
    Object.defineProperty(constructor.prototype, 'style', {
      configurable: true, enumerable: true,
      get() { return this.declaration || (this.declaration = new CSSStyleDeclaration()); },
    });
    globals[constructor.name] = constructor;
  };
  styleOn(function HTMLElement() { globals.Element.call(this); });
  styleOn(function SVGElement() { globals.Element.call(this); });
  return globals;
}

test('a named style property the browser resolves dynamically still reaches the door', () => {
  // The measured YouTube case: the player sets the thumbnail background with
  // `element.style.backgroundImage = url("https://i.ytimg.com/…")`. Nothing in the prototype chain
  // holds that name, so a prototype patch is installed and never called — and the browser dialled the
  // site's own host, which the door answered 403.
  const globals = webkitStyleWindow();
  const report = sink({ globals }).patch();
  const element = new globals.HTMLElement();
  element.style.backgroundImage = 'url(https://cdn.example/tile.png)';
  const written = last(globals, 'setProperty');
  assert.equal(written[1], 'background-image', 'the named write arrives as the property it names');
  assert.equal(destinationOf(written[2].match(/url\(([^)]+)\)/)[1]), 'https://cdn.example/tile.png', written[2]);
  assert.ok(report.patched.includes('HTMLElement.style (named URL properties)'), report.patched.join(', '));
});

test('and the named read answers the site, not the door', () => {
  const globals = webkitStyleWindow();
  sink({ globals }).patch();
  const element = new globals.HTMLElement();
  element.style.backgroundImage = 'url(https://cdn.example/tile.png)';
  assert.equal(element.style.backgroundImage.replace(/"/g, ''), 'url(https://cdn.example/tile.png)',
    'a page that reads back what it wrote sees its own address: ' + element.style.backgroundImage);
});

test('the dashed spelling of the same property is installed too', () => {
  const globals = webkitStyleWindow();
  sink({ globals }).patch();
  const element = new globals.HTMLElement();
  element.style['background-image'] = 'url(/tile.png)';
  const written = last(globals, 'setProperty');
  assert.equal(destinationOf(written[2].match(/url\(([^)]+)\)/)[1]), 'https://site.example/tile.png',
    'a relative url() in a named write is resolved against the document: ' + written[2]);
});

test('the declaration the page holds is the one that was prepared, and only once', () => {
  const globals = webkitStyleWindow();
  sink({ globals }).patch();
  const element = new globals.HTMLElement();
  const style = element.style;
  assert.equal(element.style, style, 'identity survives the wrap');
  assert.equal(Object.keys(style).includes('backgroundImage'), false,
    'the installed name is not enumerable, because the browser’s dynamic one is not either');
  assert.equal(globals.declarations.length, 1, 'reading `style` twice does not build a second declaration');
});

test('an SVG element writes the same way', () => {
  const globals = webkitStyleWindow();
  const report = sink({ globals }).patch();
  const svg = new globals.SVGElement();
  svg.style.maskImage = 'url(https://cdn.example/mask.png)';
  assert.equal(last(globals, 'setProperty')[1], 'mask-image');
  assert.ok(report.patched.includes('SVGElement.style (named URL properties)'));
});

test('an engine that keeps the properties as pairs needs neither wrapper', () => {
  const globals = cssWindow();
  const report = sink({ globals }).patch();
  assert.equal(report.patched.filter(line => /named URL properties/.test(line)).length, 0,
    'no `style` getter is touched when the prototype already answered: ' + report.patched.join(', '));
  assert.equal(report.skipped.filter(line => /CSSStyleDeclaration\./.test(line)).length, 0,
    'and every property is patched where it lives');
});

test('a context with the properties missing and no element prototypes says so', () => {
  const globals = webkitStyleWindow();
  delete globals.HTMLElement;
  delete globals.SVGElement;
  const report = sink({ globals }).patch();
  for (const label of ['HTMLElement.style (named URL properties)', 'SVGElement.style (named URL properties)'])
    assert.ok(report.skipped.includes(label), report.skipped.join(', '));
});
