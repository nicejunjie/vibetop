'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { rewriteJs } = require('./rewrite-js.cjs');

// Outside a window every helper answers the value it was handed, so rewritten code has to do exactly
// what the page's own did: same answer, same order of effects, same throw. Each expression shape goes
// into each place the pass writes to, which is where a shape nobody thought of shows itself.
const HELPERS = `
  const same = value => value;
  var __vt$loc = same, __vt$top = same, __vt$parent = same, __vt$win = same, __vt$code = same;
  var __vt$get = value => value, __vt$moduleUrl = (value, base) => value;
  var __vt$ref = (get, set) => ({get v() { return get(); }, set v(x) { set(x); }});`;
const WORLD = `
  const log = [];
  const note = (name, value) => (log.push(name), value);
  const make = name => ({name, location: {href: name + '/href', pathname: '/p'}, parent: {name: 'parent of ' + name},
    top: {name: 'top of ' + name}, call() { return this === undefined ? 'no this' : this.name; }});
  let a = make('a'), b = make('b'), none = null, key = 'location', list = ['x', 'y', 'z'], i = 1, n = 0, target = {}, got;
  class Box { constructor(value) { this.location = value; this.parent = a; } static of(value) { return new Box(value); } }
  const pick = (...all) => all[all.length - 1];
  const f = value => value || b;`;

const OBJECTS = {
  name: 'a', sequence: '(n = 1, a, b)', assignment: '(target = b)', conditional: '(n ? a : b)', or: '(none || b)', nullish: '(none ?? a)',
  call: 'f(a)', spread: 'pick(...[a, b])', member: '({in: b}).in', optional: '({in: b})?.in', construct: 'new Box(a)', bare: 'new Box',
  literal: '({location: {href: 1, pathname: 2}, parent: 3, top: 4})', arrow: '(() => b)()', arrowSequence: '(() => (n++, b))()',
  template: 'f`t`', logged: "note('once', a)", awaited: '(await b)', nested: '(n++, (n++, a), b)', array: '[a, b][1]', typed: '(void 0, Box.of(b))',
  functionCall: '(function () { return a; })()', classed: 'new (class { location = {href: 7}; parent = 8 })()',
};
const PLACES = {
  read: o => `got = ${o}.location`, chain: o => `got = ${o}.location.href`, parent: o => `got = ${o}.parent.name`, top: o => `got = ${o}.top`,
  optional: o => `got = ${o}?.location?.href`, computed: o => `got = ${o}[key]`, computedChain: o => `got = ${o}[key].href`,
  computedSequence: o => `got = ${o}[(n++, key)].href`, computedCall: o => `got = ${o}[note('key', 'call')]()`,
  store: o => `(got = ${o}).location = 'next'`, storeThrough: o => `${o}.location = 'next'; got = [a, b]`,
  storeComputed: o => `${o}[key] = 'next'; got = [a, b]`, compound: o => `${o}.location += '!'; got = [a, b]`,
  destructure: o => `const {location: x, parent: y} = ${o}; got = [x, y]`, destructureAssign: o => `let x; ({location: x} = ${o}); got = x`,
  destructureValue: o => `let x; got = [({location: x} = ${o}), x]`, destructureDefault: o => `const g = ({location: x} = ${o}) => x; got = g()`,
  argument: o => `got = pick(${o}.location, ${o}.parent)`, spread: o => `got = {...${o}.location}`, returned: o => `got = (() => {return${o.startsWith('(') ? '' : ' '}${o}.location})()`,
  compare: o => `got = ${o}.location === ${o}.location`, type: o => `got = typeof ${o}.location`, remove: o => `delete ${o}.location; got = [a, b]`,
  loop: o => `got = []; for (const x of [${o}]) got.push(x.location)`, method: o => `got = ${o}.call()`, construct: o => `got = new Box(${o}.location).location`,
  template: o => '`${' + o + '.location.href}`; got = `${' + o + '.location.href}`', shorthand: o => `const {location} = ${o}; got = {location}`,
  evaluated: o => `got = eval((n++, 'n + 1')); got = [got, ${o}.location]`,
};

let compared = 0;
const run = code => {
  const context = vm.createContext({});
  return vm.runInContext(HELPERS + `(async () => {${WORLD}
    let threw = null; try { ${code} } catch (error) { threw = error.constructor.name; }
    return JSON.stringify([got, threw, log, n, target]); })()`, context);
};

for (const [place, write] of Object.entries(PLACES)) {
  test('rewritten code does what it did: ' + place, async () => {
    for (const [shape, object] of Object.entries(OBJECTS)) {
      const code = write(object);
      let expected;
      try { expected = await run(code); } catch { continue; }   // not JavaScript: `new Box?.location`
      const rewritten = rewriteJs('async()=>{' + code + '}').slice('async()=>{'.length, -1);
      let actual;
      try { actual = await run(rewritten); } catch (error) { assert.fail(`${shape}: ${rewritten}\n${error}`); }
      compared++;
      assert.equal(actual, expected, `${shape}: ${code}\n  became ${rewritten}`);
    }
  });
}

test('and most of the pairs are JavaScript', () => assert.ok(compared > 550, String(compared)));

test('a dynamic import and a built function are handed the last of a sequence', () => {
  assert.equal(rewriteJs('import((a,b))', {baseUrl: 'https://s.example/'}), 'import((__vt$moduleUrl((a,b), "https://s.example/")))');
  assert.equal(rewriteJs('new Function("x",(a,b))'), 'new Function("x",(__vt$code((a,b))))');
});
