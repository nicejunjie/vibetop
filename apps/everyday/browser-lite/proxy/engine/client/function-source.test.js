'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {written, patch} = require('./function-source.js');
const {rewriteJs} = require('../rewrite-js.cjs');

test('what the rewriter put around an expression comes off again', () => {
  for (const source of [
    'function a(){return location.href+top.x+o.parent.y}',
    'function b(k){return pc3[k]+x[y[z]]+"get(nothing)".length}',
    'function c(u){location=u;window.location=u;eval(u);new Function("a",u)}',
    'function d(w){w.postMessage("a)","*");const {location:l}=w;return l}',
    'function e(a,k,v){a[k]=v;return a[k]}',
    'function f(r){return /[(]/.test(r[0][x])?`${top[r]})`:import(r)}',
  ]) {
    const running = rewriteJs(source, {baseUrl: 'https://site.example/a.js', resolve: value => value});
    assert.notEqual(running, source);
    assert.equal(written(running), source);
  }
  assert.equal(written('a __vt$get(broken'), 'a __vt$get(broken');
});

test('a function shows its source as written, and toString still looks like the browser\'s', () => {
  const context = vm.createContext({});
  patch(vm.runInContext('globalThis', context));
  assert.equal(vm.runInContext('String(function(k){return __vt$get(pc3[k])})', context), 'function(k){return pc3[k]}');
  assert.equal(vm.runInContext('Function.prototype.toString.toString()', context), 'function toString() { [native code] }');
  assert.equal(vm.runInContext('String(Array)', context), 'function Array() { [native code] }');
  assert.equal(vm.runInContext('Function.prototype.toString.name', context), 'toString');
  assert.throws(() => vm.runInContext('Function.prototype.toString.call({})', context), {name: 'TypeError'});
});
