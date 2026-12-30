'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {chooseEngine} = require('./runtime.cjs');

// Which engine a door runs is decided once, at boot, from two places: the unit's
// environment and the preference the toolbar switch writes next to the cookie jar. The
// order matters and is not obvious from either file — an operator's `VT_BROWSER_ENGINE`
// drop-in has to outrank a user's saved choice, and a user's choice has to be read before
// `gateway.cjs` is loaded at all (that module reads the choice at require time). So the
// rule lives in one function, `chooseEngine`, and is tested here rather than inferred
// from a door that happened to boot.

function withConfig(t, prefs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-engine-boot-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({cookieFile: path.join(dir, 'cookies.json')}));
  if (prefs !== undefined) fs.writeFileSync(path.join(dir, 'prefs.json'), JSON.stringify(prefs));
  return config;
}

function choosing(t, {env, prefs}) {
  const previous = process.env.VT_BROWSER_ENGINE;
  if (env === undefined) delete process.env.VT_BROWSER_ENGINE; else process.env.VT_BROWSER_ENGINE = env;
  t.after(() => { if (previous === undefined) delete process.env.VT_BROWSER_ENGINE; else process.env.VT_BROWSER_ENGINE = previous; });
  return chooseEngine(withConfig(t, prefs));
}

test('a door that was told nothing runs the engine everyone has always got', t => {
  assert.equal(choosing(t, {env: undefined, prefs: undefined}), 'hammerhead');
});

test('what the user saved decides, and is read from beside the cookie jar', t => {
  assert.equal(choosing(t, {env: undefined, prefs: {prefs: {adblock: true, engine: 'native'}}}), 'native');
});

test('the environment outranks the saved preference', t => {
  // A host pinned to one engine by a unit drop-in, or a test harness booting one column,
  // must not be redirected by whatever a user last tapped.
  assert.equal(choosing(t, {env: 'hammerhead', prefs: {prefs: {engine: 'native'}}}), 'hammerhead');
  assert.equal(choosing(t, {env: 'native', prefs: {prefs: {engine: 'hammerhead'}}}), 'native');
});

test('a preference this door cannot honour still boots the default engine', t => {
  // `PrefsStore.load()` refuses a file it cannot make sense of rather than throwing at
  // boot: a browser that will not start is worse than one on the old engine.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-engine-boot-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({cookieFile: path.join(dir, 'cookies.json')}));
  fs.writeFileSync(path.join(dir, 'prefs.json'), '{not json');
  const previous = process.env.VT_BROWSER_ENGINE; delete process.env.VT_BROWSER_ENGINE;
  t.after(() => { if (previous === undefined) delete process.env.VT_BROWSER_ENGINE; else process.env.VT_BROWSER_ENGINE = previous; });
  assert.equal(chooseEngine(config), 'hammerhead');
});

test('a missing or unreadable config file does not stop the choice', t => {
  // `chooseEngine` runs before `main` has read the config, so it must survive not having it.
  assert.equal(choosing(t, {env: undefined, prefs: undefined}), 'hammerhead');
  const previous = process.env.VT_BROWSER_ENGINE; delete process.env.VT_BROWSER_ENGINE;
  t.after(() => { if (previous === undefined) delete process.env.VT_BROWSER_ENGINE; else process.env.VT_BROWSER_ENGINE = previous; });
  assert.equal(chooseEngine(path.join(os.tmpdir(), 'vt-no-such-config-' + process.pid + '.json')), 'hammerhead');
});
