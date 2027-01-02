'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {chooseEngine} = require('./runtime.cjs');

test('the door runs the native engine unless the environment of a test says otherwise', t => {
  const previous = process.env.VT_BROWSER_ENGINE;
  t.after(() => { if (previous === undefined) delete process.env.VT_BROWSER_ENGINE; else process.env.VT_BROWSER_ENGINE = previous; });
  delete process.env.VT_BROWSER_ENGINE;
  assert.equal(chooseEngine(), 'native');
  process.env.VT_BROWSER_ENGINE = 'hammerhead';
  assert.equal(chooseEngine(), 'hammerhead');
});
