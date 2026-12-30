'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The promise this whole directory exists for, stated as a test: this engine is
// written for Browser Lite's needs and may not reach into the third-party
// engine it is replacing — not for a helper function, not for a cookie jar, not
// for a parser. That is what makes it possible to run one host without the other
// installed at all, which is the only real proof the dependency is gone.
// (The old engine's own units live in ../ and are free to use it.)
const ENGINE = __dirname;
const THIRD_PARTY = /require\(\s*['"][^'"]*(?:rammerhead|testcafe-hammerhead|acorn-hammerhead|esotope-hammerhead)/;

function sources(directory = ENGINE) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? sources(path.join(directory, entry.name))
      : /\.(cjs|js)$/.test(entry.name) ? [path.join(directory, entry.name)] : []);
}

test('the engine directory has sources to guard', () => {
  assert.ok(sources().length >= 2, 'expected modules and tests under engine/');
});

test('nothing in the engine requires the engine it replaces', () => {
  for (const file of sources()) {
    const offender = fs.readFileSync(file, 'utf8').split('\n')
      .find(line => THIRD_PARTY.test(line) && !/^\s*(\/\/|\*)/.test(line));
    assert.equal(offender, undefined, `${path.relative(ENGINE, file)}: ${offender}`);
  }
});

test('nothing in the engine reads node_modules', () => {
  // A bare require (no ./) resolves through node_modules, which is where the old
  // engine and its dependencies live — so a bare require here needs a reason.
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
