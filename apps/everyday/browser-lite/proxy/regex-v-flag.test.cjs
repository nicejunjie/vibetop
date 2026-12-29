'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {engineRequire}=require('./engine.cjs');
const {processModule}=require('./worker-module-runtime.cjs');
const resolver=url=>'https://proxy.example/'+url;
const runtime='https://proxy.example/__vt/worker-runtime.mjs';

test('a module worker with a v-flag set-notation regex processes instead of 500',()=>{
  // pdf.js's pdf.worker.mjs uses ES2024 unicodeSets ([A--B], [[A]&&[B]]); the
  // vendored acorn's u-grammar validator rejected them and the worker 500ed.
  for(const source of [
    'const SIMPLE=/^[[ \\p{L}]--[a-z]]+$/v; export {SIMPLE};',
    'const X=/[[\\p{sc=Arabic}&&\\p{L}]--[\\ufb50-\\ufdff]]/v; export default X;',
    'export const P=/\\p{scx=Latin}/v;',
  ]) {
    const out=processModule(source,resolver,runtime);
    assert.match(out,/\/[a-z]*v[;,*\s]/,'the v flag was dropped from the emitted worker: '+out);
  }
});

test('an unknown regex flag is still rejected (the parser was not over-widened)',()=>{
  assert.throws(()=>processModule('const r=/x/q; export {r};',resolver,runtime),/Invalid regular expression flag/);
});

test('build-engine wires the v-flag parser patch',()=>{
  assert.match(fs.readFileSync('build-engine.cjs','utf8'),/require\('\.\/regex-v-flag-patch\.cjs'\)\.patchRegexVFlag\(engineRequire\)/);
});
