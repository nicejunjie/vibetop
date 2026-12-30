'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSriShim } = require('./sri-shim.js');

// A window with the shapes the shim wraps: an `Element.prototype` whose attribute methods read and
// write a plain map (the browser's own storage), and the two interfaces that carry the `integrity`
// accessor. The accessor pair is the browser's shape — it reads and writes the `integrity`
// attribute, which is exactly the enforcement hook the shim has to step around.
function fakeWindow({script = true, link = true} = {}) {
  const Element = function () {};
  Element.prototype = {
    setAttribute(name, value) { this._attrs[String(name).toLowerCase()] = String(value); },
    getAttribute(name) {
      const value = this._attrs[String(name).toLowerCase()];
      return value === undefined ? null : value;
    },
    removeAttribute(name) { delete this._attrs[String(name).toLowerCase()]; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this._attrs, String(name).toLowerCase()); },
  };
  const withIntegrity = klass => {
    klass.prototype = Object.create(Element.prototype);
    Object.defineProperty(klass.prototype, 'integrity', {
      get() { return this._attrs.integrity === undefined ? '' : this._attrs.integrity; },
      set(value) { this._attrs.integrity = String(value); },
      configurable: true, enumerable: true,
    });
    return klass;
  };
  const globals = {Element};
  if (script) globals.HTMLScriptElement = withIntegrity(function () {});
  if (link) globals.HTMLLinkElement = withIntegrity(function () {});
  globals.HTMLDivElement = function () {};
  globals.HTMLDivElement.prototype = Object.create(Element.prototype);
  const el = (klass, tagName) => Object.assign(Object.create(klass.prototype), {_attrs: {}, tagName});
  globals.script = el(globals.HTMLScriptElement || Element, 'script');
  globals.link = el(globals.HTMLLinkElement || Element, 'link');
  globals.div = el(globals.HTMLDivElement, 'div');
  return globals;
}

const patched = globals => createSriShim({globals}).patch(globals);

test('a runtime `setAttribute("integrity")` lands on the stored attribute, not the enforced one', () => {
  const globals = fakeWindow();
  const report = patched(globals);
  assert.ok(report.patched.includes('Element.setAttribute:integrity'), report.patched.join(', '));
  globals.script.setAttribute('integrity', 'sha384-abc');
  assert.equal(globals.script._attrs['data-vt-integrity'], 'sha384-abc',
    'the hash is remembered…');
  assert.equal(globals.script._attrs.integrity, undefined,
    '…without arming the browser, which would enforce it against rewritten bytes');
});

test('the reads answer the site\'s own value, under either name', () => {
  const globals = fakeWindow();
  patched(globals);
  globals.script.setAttribute('integrity', 'sha384-abc');
  assert.equal(globals.script.getAttribute('integrity'), 'sha384-abc', 'the name the page speaks');
  assert.equal(globals.script.getAttribute('INTEGRITY'), 'sha384-abc', 'HTML attribute names are case-insensitive');
  assert.equal(globals.script.integrity, 'sha384-abc', 'and the property reads the stored attribute');
  assert.equal(globals.script.hasAttribute('integrity'), true);
  globals.script.removeAttribute('integrity');
  assert.equal(globals.script.hasAttribute('integrity'), false);
  assert.equal(globals.script.getAttribute('data-vt-integrity'), null, 'remove takes the stored one too, not half the pair');
});

test('the property setter writes the stored attribute and leaves the browser un-armed', () => {
  const globals = fakeWindow();
  patched(globals);
  globals.link.integrity = 'sha256-x';
  assert.equal(globals.link._attrs['data-vt-integrity'], 'sha256-x');
  assert.equal(globals.link._attrs.integrity, undefined, 'the enforced attribute stays absent');
  assert.equal(globals.link.integrity, 'sha256-x', 'and the page reads back what it wrote');
});

test('a served document already carries the stored attribute (the door renamed it), and reads work', () => {
  const globals = fakeWindow();
  patched(globals);
  globals.script._attrs['data-vt-integrity'] = 'sha384-served';
  assert.equal(globals.script.integrity, 'sha384-served');
  assert.equal(globals.script.getAttribute('integrity'), 'sha384-served');
});

test('an element with neither answers the browser\'s own nothing, not null', () => {
  const globals = fakeWindow();
  patched(globals);
  assert.equal(globals.script.integrity, '', 'the property answers the empty string, as the native getter does');
  assert.equal(globals.script.getAttribute('integrity'), null, 'the attribute answers null, as the native one does');
});

test('a div\'s integrity is an ordinary attribute — the redirect is only where SRI is enforced', () => {
  const globals = fakeWindow();
  patched(globals);
  globals.div.setAttribute('integrity', 'x');
  assert.equal(globals.div._attrs.integrity, 'x', 'no rename on a tag the browser does not check');
  assert.equal(globals.div.getAttribute('integrity'), 'x');
});

test('every other attribute travels through the wrappers untouched', () => {
  const globals = fakeWindow();
  patched(globals);
  globals.script.setAttribute('src', '/a.js');
  assert.equal(globals.script._attrs.src, '/a.js');
  assert.equal(globals.script.getAttribute('src'), '/a.js');
});

test('a window without the surfaces reports them instead of throwing (a worker has no Element)', () => {
  const report = createSriShim({globals: {}}).patch({});
  assert.deepEqual(report.patched, []);
  assert.deepEqual(report.skipped, ['Element.setAttribute:integrity', 'Element.getAttribute:integrity',
    'Element.removeAttribute:integrity', 'Element.hasAttribute:integrity',
    'HTMLScriptElement.integrity', 'HTMLLinkElement.integrity']);
  assert.throws(() => createSriShim({}), /needs a window/);
});
