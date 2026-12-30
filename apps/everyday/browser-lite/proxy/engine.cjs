'use strict';
// The door's one doorbell to the old engine — and it is lazy on purpose.
//
// This module used to resolve `rammerhead/package.json` the moment it was required. That is
// one line of code with a wide shadow: nearly every module in this directory requires
// `engine.cjs` for *something*, so a process that had chosen the native engine could not so
// much as load the door's origin policy without the old engine installed on disk — the
// dependency was in the require graph, not in the behaviour. Resolving on first use moves the
// requirement to where it belongs: a native-mode process may load everything and never touch
// it, and the first real hammerhead call still fails loudly if the engine is missing.
//
// WHY `toughCookie` IS A GETTER
//
// `const {toughCookie} = require('./engine.cjs')` evaluates the property at require time, so
// a plain value would put the resolution back where it was. A getter keeps it lazy for
// `engine.toughCookie`, and it is worth knowing that destructuring it does not. New code that
// needs a cookie library should ask the engine *choice* instead — `engine-choice.cjs`'s
// `toughCookie(choice)` — which is the seam and answers without the old engine at all.

const {createRequire} = require('node:module');

let real = null;
function resolveEngine() {
  if (!real) real = createRequire(require.resolve('rammerhead/package.json'));
  return real;
}

/** `engineRequire(request)` and `engineRequire.resolve(request)` — like `require`, deferred. */
const engineRequire = Object.assign((...request) => resolveEngine()(...request), {
  resolve: request => resolveEngine().resolve(request),
});

const hammerhead = name => engineRequire('testcafe-hammerhead/lib/' + name);

let cookie = null;
function resolveCookie() {
  // Memoised, because tough-cookie's `setCookie` refuses a `Cookie` built by a *different*
  // copy of itself — one copy per process is the rule (`cookie-library.test.cjs`).
  if (!cookie) cookie = createRequire(engineRequire.resolve('testcafe-hammerhead/package.json'))('tough-cookie');
  return cookie;
}

module.exports = {
  engineRequire,
  hammerhead,
  get toughCookie() { return resolveCookie(); },
};
