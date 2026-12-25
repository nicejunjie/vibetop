// The ⏻ menu closes on a click anywhere, the app frames included. Runs the real block
// from desktop.html against a minimal DOM.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, 'desktop.html'), 'utf8');
const from = HTML.indexOf("  var btn = document.getElementById('tb-logout');");
const SRC = '(function() {' + HTML.slice(from, HTML.indexOf('\n})();', from)) + '\n})();';

function load() {
  const mk = () => { const on = {}; return { hidden: true, on, contains: () => false, setAttribute() {},
    addEventListener(t, f) { (on[t] = on[t] || []).push(f); },
    fire(t, e) { (on[t] || []).forEach((f) => f(Object.assign({ preventDefault() {}, stopPropagation() {} }, e))); } }; };
  const els = {}, doc = Object.assign(mk(), { getElementById: (id) => (els[id] = els[id] || mk()) });
  vm.runInNewContext(SRC, { document: doc, window: {}, fetch: () => new Promise(() => {}) });
  els['tb-logout'].contains = (t) => t === els['tb-logout'];
  els['tb-logout-menu'].contains = (t) => t === 'inside';
  els['tb-logout'].fire('click');
  assert.equal(els['tb-logout-menu'].hidden, false);
  assert.equal(els['lo-scrim'].hidden, false, 'the apps are covered while it is open');
  return { els, doc, closed: () => els['tb-logout-menu'].hidden && els['lo-scrim'].hidden };
}

test('a click over an app closes it, on the click and not on the press', () => {
  const m = load();
  m.doc.fire('pointerdown', { target: m.els['lo-scrim'] });
  assert.equal(m.closed(), false);
  m.els['lo-scrim'].fire('click');
  assert.equal(m.closed(), true);
});

test('a press on the taskbar closes it; one inside the menu or on ⏻ does not', () => {
  const m = load();
  m.doc.fire('pointerdown', { target: 'inside' });
  m.doc.fire('pointerdown', { target: m.els['tb-logout'] });
  assert.equal(m.closed(), false);
  m.els['tb-logout'].fire('click');
  assert.equal(m.closed(), true, 'a second click on ⏻ closes it');
  m.els['tb-logout'].fire('click');
  m.doc.fire('pointerdown', { target: 'taskbar' });
  assert.equal(m.closed(), true);
});
