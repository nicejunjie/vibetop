'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(__dirname + '/table.html', 'utf8');
const T = vm.runInThisContext(html.slice(html.indexOf('// core'), html.indexOf('// /core')) + '\n;Table');

// The rows of `text` as the page reads them, the bytes coming in pieces of `step`.
function read(text, d = ',', step = Infinity) {
  const b = new TextEncoder().encode(text), ix = new T.Index(d), dec = new TextDecoder();
  for (let n = 0; n < b.length;) { n = Math.min(b.length, n + step); ix.scan(b, n, n === b.length); }
  return Array.from({ length: ix.n }, (_, r) => T.cells(dec.decode(b.subarray(ix.from[r], ix.to[r])), d));
}

test('quotes, separators and line ends inside a cell; CRLF; empty lines; no last line end', () => {
  const text = 'a,b,c\r\n1,"x, y",3\r\n\r\n"two\nlines","say ""hi""",\n中文,,last';
  const want = [['a', 'b', 'c'], ['1', 'x, y', '3'], ['two\nlines', 'say "hi"', ''], ['中文', '', 'last']];
  for (const step of [1, 2, 3, 7, Infinity]) assert.deepEqual(read(text, ',', step), want, 'in pieces of ' + step);
});

test('a quote inside a cell, or one never closed, does not eat the rest of the file', () => {
  assert.deepEqual(read('size,n\n5" pipe,1\n6" pipe,2'), [['size', 'n'], ['5" pipe', '1'], ['6" pipe', '2']]);
  for (const step of [1, 5, Infinity])
    assert.deepEqual(read('a,b\n"open,1\nx,2\n', ',', step), [['a', 'b'], ['"open', '1'], ['x', '2']]);
  const long = T.Index.LONG; T.Index.LONG = 50;
  try { assert.equal(read('"open,1\n' + 'x,2\n'.repeat(100), ',', 9).length, 101); } finally { T.Index.LONG = long; }
});

test('many rows', () => { assert.equal(read('1,2\n'.repeat(20000), ',', 1000).length, 20000); });

test('the separator is found', () => {
  assert.equal(T.delimiterOf('a,b\n1,2\n'), ',');
  assert.equal(T.delimiterOf('a;b\n1,5;2,5\n3,25;4\n'), ';');
  assert.equal(T.delimiterOf('a\tb c, d\n1\t2\n'), '\t');
  assert.equal(T.delimiterOf('a|b|c\n1|2|3'), '|');
  assert.equal(T.delimiterOf('"x;y;z",b\n"1;2;3",4\n'), ',');
  assert.equal(T.delimiterOf('one column\nonly\n'), ',');
  assert.equal(T.delimiterOf('one, column\nonly, x\n1,2', true), ',');
  assert.equal(T.delimiterOf('one column', true), '\t');
});

test('numbers', () => {
  for (const [s, n] of [['12', 12], ['-1,234.5', -1234.5], ['$12.50', 12.5], ['85%', 85], ['1e-3', 0.001], ['.5', 0.5], [' 7 ', 7]])
    assert.equal(T.number(s), n, s);
  for (const s of ['', '.', '-', '1,2', '2026-12-27', '10.0.0.1', '3 apples', '%', 'e5']) assert.ok(Number.isNaN(T.number(s)), s);
});

test('sorting: numbers as numbers, empty last both ways, equal ones stay in order', () => {
  const by = (keys, down) => [...T.order(keys.map((_, i) => i), keys, down)].map(i => keys[i]);
  assert.deepEqual(by(['10', '9', '', '1,000', 'NaN', '-3']), ['-3', '9', '10', '1,000', '', 'NaN']);
  assert.deepEqual(by(['10', '9', '', '1,000'], true), ['1,000', '10', '9', '']);
  assert.deepEqual(by(['run10', 'run9', 'a']), ['a', 'run9', 'run10']);
  assert.deepEqual([...T.order([5, 6, 7, 8], ['1', '0', '1', '0'], true)], [5, 7, 6, 8]);
});

test('the header, and names for columns without one', () => {
  assert.equal(T.hasHeader(['name', 'n'], true), true);
  assert.equal(T.hasHeader(['x', '3'], true), false);
  assert.equal(T.hasHeader(['only row'], false), false);
  assert.deepEqual([0, 25, 26, 701, 702].map(T.letter), ['A', 'Z', 'AA', 'ZZ', 'AAA']);
});

test('the encoding: UTF-8, a Chinese Excel, a Western one', () => {
  assert.equal(T.encodingOf(new TextEncoder().encode('中文,é')), 'utf-8');
  assert.equal(T.encodingOf(new TextEncoder().encode('中文').subarray(0, 5)), 'utf-8', 'cut inside a character');
  assert.equal(T.encodingOf(Uint8Array.from([0xD6, 0xD0, 0xCE, 0xC4, 0x2C, 0x31])), 'gb18030');
  assert.equal(T.encodingOf(Uint8Array.from([0x63, 0x61, 0x66, 0xE9, 0x2C, 0x31])), 'windows-1252');
});

test('Files shows tables here, both ways, and other office files as before', () => {
  const files = fs.readFileSync(__dirname + '/files.html', 'utf8'), fx = fs.readFileSync(__dirname + '/filesx.html', 'utf8');
  assert.match(files, /\(csv\|tsv\)\$\/i\.test\(d\.path\)\s*\? '\/table\.html\?path='/);
  assert.match(fx, /TABLE_RE\.test\(name\)[\s\S]{0,200}'\/table\.html\?ql=1&path='/);
  assert.ok(fx.indexOf('TABLE_RE.test(name)') < fx.indexOf("'/api/office/preview?path='"));
});
