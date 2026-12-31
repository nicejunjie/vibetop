'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCodeSink } = require('./code-sink.js');

// A DOM of the three prototypes that matter, holding text the way a browser does.
function dom() {
  class Node {
    constructor() { this.held = ''; }
    get textContent() { return this.held; }
    set textContent(value) { this.held = value === null ? '' : String(value); }
    appendChild(node) { this.held += node.data; return node; }
    insertBefore(node) { this.held = node.data + this.held; return node; }
    append(...parts) { for (const part of parts) this.held += typeof part === 'string' ? part : part.data; }
  }
  class Element extends Node {
    get innerHTML() { return this.held; }
    set innerHTML(value) { this.held = 'PARSED:' + value; }
  }
  class HTMLScriptElement extends Element {
    get text() { return this.held; }
    set text(value) { this.held = String(value); }
  }
  const report = createCodeSink({code: text => text.replace(/location/g, 'L(location)')}).patch({HTMLScriptElement});
  return {Element, HTMLScriptElement, report};
}

test('every way a page fills a script element goes through the pass, and reads back as written', () => {
  const {HTMLScriptElement} = dom();
  for (const name of ['text', 'textContent', 'innerHTML']) {
    const script = new HTMLScriptElement();
    script[name] = 'go(location)';
    assert.equal(script.held, 'go(L(location))', name);
    assert.equal(script[name], 'go(location)', 'the page is not shown Lite\'s edit: ' + name);
  }
  for (const name of ['appendChild', 'insertBefore', 'append']) {
    const script = new HTMLScriptElement(), node = {nodeType: 3, data: 'location'};
    script[name](node);
    assert.equal(script.held, 'L(location)', name);
  }
});

test('a script whose type is data keeps its text', () => {
  const {HTMLScriptElement} = dom();
  for (const [type, runs] of [['application/json', false], ['x-shader/x-vertex', false], ['importmap', false],
    ['module', true], ['text/javascript', true], ['', true]]) {
    const script = new HTMLScriptElement();
    script.type = type;
    script.text = 'location';
    assert.equal(script.held, runs ? 'L(location)' : 'location', JSON.stringify(type));
  }
});

test('other elements keep the accessors they had', () => {
  const {Element, report} = dom();
  const div = new Element();
  div.textContent = 'location';
  assert.equal(div.held, 'location');
  assert.ok(report.patched.includes('HTMLScriptElement.text'));
  assert.deepEqual(createCodeSink({code: text => text}).patch({}).patched, [], 'a worker has no script elements');
});

test('an import map the page writes is a map of proxy addresses, as a served one is', () => {
  const made = dom();
  createCodeSink({code: text => text, importMap: text => 'M(' + text + ')'}).patch({HTMLScriptElement: made.HTMLScriptElement});
  const script = new made.HTMLScriptElement();
  script.type = 'importmap';
  script.textContent = '{}';
  assert.equal(script.held, 'M({})');
});
