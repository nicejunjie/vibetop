const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { covered, scrollBy } = require('./kbd-room.js');

test('a page keeps exactly the part above the keyboard', () => {
  assert.equal(covered(806, 479, 894), 327);          // Notes, iPhone 17 Pro Max
  assert.equal(covered(806, 894, 894), 0);            // no keyboard
  assert.equal(covered(806, 840, 894), 0);            // Safari's own bar is no keyboard
  assert.equal(covered(400, 479, 894), 0);            // ends above it anyway
});

test('a low tap scrolls its line above the keyboard, a high one moves nothing', () => {
  assert.equal(scrollBy(700, 480, 28), 248);
  assert.equal(scrollBy(200, 480, 28), 0);
});

test('Notes and the Files editor end where it says; the terminal never loads it', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const notes = read('apps/everyday/notes/notes.html'), files = read('apps/everyday/files/filesx.html');
  for (const src of [notes, files]) assert.match(src, /<script src="\/kbd-room\.js"><\/script>/);
  assert.match(notes, /body \{ height: calc\(100% - var\(--kb, 0px\)\); \}/);
  assert.match(files, /\.ed \{ position: fixed; inset: 0; box-sizing: border-box; padding-bottom: var\(--kb, 0px\);/);
  assert.equal((files.match(/var\(--kb-end, 0px\)/g) || []).length, 2, 'text and line numbers alike');
  assert.match(notes, /textarea \{ padding-bottom: calc\(16px \+ var\(--kb-end, 0px\)\); \}/);
  assert.doesNotMatch(read('apps/everyday/terminal/terminals.html') + read('apps/everyday/terminal/terminal-kbd.js'), /kbd-room/);
  assert.match(read('shell/sw.js'), /'\/kbd-room\.js'/);
});
