'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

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

test('every engine test runs where the old engine cannot be resolved', () => {
  // The two greps above can only see a dependency a file *names*. A test that requires a
  // door module reaches the old engine through that module's own require chain, and the
  // host that catches it is the one with no `node_modules` at all — which is what CI is.
  // Measured 2026-12-30: `client/realm-map.test.js` needed `realm-policy.cjs`, which asks
  // the seam for its vocabulary at load, and the file died at require time on
  // `Cannot find module 'rammerhead/package.json'` while passing on every developer's
  // machine. Run each test as its own process, as `node --test` does, with the preload that
  // refuses the old engine by name and the choice that says native — the state a native-only
  // host is actually in, and the only state in which this directory may promise anything.
  // Not the guard itself: it requires nothing but `node:` builtins, and running it as a
  // child of itself would recurse — each level spawning eleven more.
  const files = sources().filter(file => /\.test\.js$/.test(file) && !/independence\.test\.js$/.test(file));
  assert.ok(files.length >= 5, 'expected an engine tier worth guarding, found ' + files.length);
  for (const file of files) {
    const run = spawnSync(process.execPath,
      ['--require', path.join(ENGINE, 'no-old-engine.cjs'), file],
      {encoding: 'utf8', env: {...process.env, VT_BROWSER_ENGINE: 'native'}});
    const complaint = (run.stderr || run.stdout || '').split('\n').filter(Boolean).slice(0, 6).join('\n');
    assert.equal(run.status, 0, `${path.relative(ENGINE, file)}: ${complaint}`);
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
