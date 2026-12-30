'use strict';
// A `--require` preload: make the engine this directory replaces impossible to resolve.
//
// Used by `independence.test.js` to run every engine test as if the old engine were not
// installed, which is the state a native-only host is in and the state CI runs in (its
// workflow installs no `node_modules`). A checkout on a developer's machine has the old
// engine present, so without this the engine tier can quietly depend on it again and only
// the far-away host notices.
//
// The names are the same four `independence.test.js` greps for; blocking them at
// resolution rather than reading for them is the point — a test that reaches for the old
// engine through a door module (`realm-policy.cjs` → `origin-policy.cjs` → the seam) never
// names it in its own source, so a grep cannot see the dependency at all.
const Module = require('node:module');

const OLD_ENGINE = /^(?:rammerhead|testcafe-hammerhead|acorn-hammerhead|esotope-hammerhead)(?:\/|$)/;
const resolveFilename = Module._resolveFilename;

Module._resolveFilename = function (request, ...rest) {
  if (OLD_ENGINE.test(request)) {
    throw Object.assign(new Error('vt-no-old-engine: ' + request), {code: 'MODULE_NOT_FOUND'});
  }
  return resolveFilename.call(this, request, ...rest);
};
