'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const runtime = require('./frame-runtime.js');
const { rewrite, createNativeEngine } = require('../adapter.cjs');
const { injectScripts } = require('../inject.cjs');

test('a runtime is taken back to the browser\'s own functions, and the page\'s additions stay', () => {
  const win = vm.createContext({});
  vm.runInContext('var window=this;window.document={};function Node(){};Node.prototype={append(){return "native"}};window.fetch=function(){return "native"}', win);
  const real = vm.runInContext('this', win), fetch = real.fetch;
  runtime.installed(real, () => {
    real.fetch = () => 'ours';
    real.__vtClient = {};
    Object.defineProperty(real.Node.prototype, 'append', { configurable: true, value: () => 'ours' });
    Object.defineProperty(real.Node.prototype, 'text', { configurable: true, get: () => 'ours' });
  });
  assert.equal(runtime.marked(real), true);
  real.pageSet = 1;
  runtime.reset(real);
  assert.equal(real.fetch, fetch);
  assert.equal(real.Node.prototype.append(), 'native');
  assert.equal('text' in real.Node.prototype, false);
  assert.equal('__vtClient' in real, false);
  assert.equal(real.pageSet, 1);
  assert.equal(runtime.marked(real), false);
  runtime.reset(real);   // nothing held, nothing done
});

test('what goes first keeps the document in the mode its doctype asks for', () => {
  const put = html => runtime.spliceFirst(html, '[X]');
  assert.equal(put('<!doctype html><title>t</title>'), '<!doctype html>[X]<title>t</title>');
  assert.equal(put(' <!-- a > b -->\n<!DOCTYPE html>\n<html lang="a>b"><head data-x><meta>'), ' <!-- a > b -->\n<!DOCTYPE html>\n<html lang="a>b"><head data-x>[X]<meta>');
  assert.equal(put('<header>x</header>'), '[X]<header>x</header>', 'a <header> is not a <head>');
  assert.equal(put('text'), '[X]text');
  assert.match(injectScripts('<!doctype html><meta charset=utf-8>', ['/b.js']), /^<!doctype html><script src="\/b\.js">/);
});

test('a served srcdoc is rewritten as a document that starts its own runtime', () => {
  const starter = runtime.starter(['https://bl.example/__vt/a.js?cap=x&y="']);
  const url = destination => 'https://bl.example/s*w/' + destination;
  const inner = '<!doctype html><base href="/deep/"><a href="p">x</a><script>go(location.href)</script><iframe srcdoc="<b>&quot;</b>"></iframe>';
  const page = '<iframe srcdoc="' + inner.replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '"></iframe>';
  const out = rewrite({ kind: 'page', text: page, baseUrl: 'https://site.example/dir/', url, frameStarter: starter });
  const held = / srcdoc="([^"]*)"/.exec(out.replace(/ vt-srcdoc="[^"]*"/g, ''))[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  assert.ok(held.startsWith('<!doctype html><script data-vt-frame>'), held.slice(0, 80));
  assert.ok(held.includes('https://bl.example/s*w/https://site.example/deep/p'), 'the frame\'s own base decides');
  assert.ok(held.includes('go(__vt$loc(location).href)') || held.includes('go(__vt$loc(location).href'), held);
  assert.equal(held.split(/data-vt-frame(?:>|&gt;)\(/).length, 3, 'and the frame inside it too');
  const plain = runtime.withoutStarter(held);
  assert.ok(!plain.includes('data-vt-frame>('), plain);
  assert.equal(rewrite({ kind: 'page', text: '<iframe srcdoc="<b>">', baseUrl: 'https://site.example/', url }), '<iframe srcdoc="<b>">', 'without a starter it is left alone');
  assert.equal(typeof createNativeEngine, 'function');
});

test('the starter asks the parent, and loads the files itself when it may not', () => {
  const code = (starter, scope) => {
    const wrote = [];
    vm.runInNewContext(/^<script data-vt-frame>([^]*)<\/script>$/.exec(starter)[1],
      Object.defineProperties({ document: { currentScript: { remove() { wrote.push('removed'); } }, write: text => wrote.push(text) } }, Object.getOwnPropertyDescriptors(scope)));
    return wrote;
  };
  const starter = runtime.starter(['/a.js', '/b.js']);
  assert.ok(!/<\/script>[^]*<\/script>/.test(starter), 'nothing in it ends the script early');
  assert.deepEqual(code(starter, { self: {}, parent: { __vtClient: { adoptFrame: () => true } } }), ['removed']);
  assert.deepEqual(code(starter, { self: { __vtClient: {} }, parent: {} }), ['removed']);
  const alone = code(starter, { self: {}, get parent() { throw new Error('SecurityError'); } });
  assert.deepEqual(alone, ['removed', '<script data-vt-frame src="/a.js"></script><script data-vt-frame src="/b.js"></script>']);
});
