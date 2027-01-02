'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The engine is Lite's own code and runs in the page as well as at the door: node's builtins and the files
// beside it, nothing from `node_modules`.
const ENGINE = __dirname;

function sources(directory = ENGINE) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? sources(path.join(directory, entry.name))
      : /\.(cjs|js)$/.test(entry.name) ? [path.join(directory, entry.name)] : []);
}

test('the engine directory has sources to guard', () => {
  assert.ok(sources().length >= 2, 'expected modules and tests under engine/');
});

test('nothing in the engine reads node_modules', () => {
  for (const file of sources()) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (/^\s*(\/\/|\*)/.test(line)) continue;
      const bare = line.match(/require\(\s*['"]([a-z@][^'"]*)['"]\s*\)/);
      if (bare && !bare[1].startsWith('node:')) {
        assert.fail(`${path.relative(ENGINE, file)}: ${line.trim()} — depend on node: builtins or a file here`);
      }
    }
  }
});
