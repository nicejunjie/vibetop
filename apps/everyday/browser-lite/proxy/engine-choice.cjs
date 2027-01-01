'use strict';
// The switch, and the one place the door asks which engine is installed.
//
// WHAT THIS IS
//
// The gateway and its policy modules speak a very small vocabulary to the engine:
// build a proxy URL, read one back, say what a resource type means, and name the
// three ways a request may carry credentials. Four names and an enum — and until
// now the only way to answer them was to load testcafe-hammerhead, because
// `engine.cjs` resolves the old engine the moment it is required. That is why a
// host with no rammerhead installed could not even *start* the gateway, let alone
// serve a page with a different engine behind it.
//
// This module is where `VT_BROWSER_ENGINE` is read (once, at the door) and what it
// selects. A user's door always sets it (`runtime.cjs`: their choice, else `native`);
// unset means `hammerhead`, the old path unchanged. `native` is
// `engine/url-codec.cjs`, which has no dependency on the old engine at all — a
// claim `engine/independence.test.js` enforces for the whole of `engine/`.
//
// It also answers one question that is not about an engine at all: which
// `tough-cookie` the door's cookie policy uses (`toughCookie` below).
//
// WHY THE HAMMERHEAD ANSWER IS THE MODULE OBJECT ITSELF
//
// `codec('hammerhead')` hands back hammerhead's `utils/url` rather than a copy of
// its five properties, because gateway.cjs *replaces* `urls.getProxyUrl` at run
// time with `realm-url.cjs`'s builder (which unwraps an already-proxied URL and maps
// the destination to its realm host before the codec spells the answer). An
// object built by copying properties would have snapshotted the original function
// and every seam user would quietly keep calling the unpatched one. Reading
// through the module object means a patch applied before the first request is
// seen by everyone — which is what the old `require('./engine.cjs')` lines did, and
// this is meant to be a narrower door, not a different one.

const CHOICES = ['hammerhead', 'native'];

/**
 * Which engine this process was told to use. Unset means the old one, which is what
 * code run outside a door (the unit tests) gets; a door never leaves it unset.
 */
function engineChoice(env = process.env) {
  const value = env.VT_BROWSER_ENGINE || 'hammerhead';
  if (!CHOICES.includes(value)) {
    throw new Error('VT_BROWSER_ENGINE must be ' + CHOICES.join(' or ') + ' (got "' + value + '")');
  }
  return value;
}

// The native codec's names are its own (`proxyUrl`, `resourceTypeString`); the
// door's are the ones the old engine used. One object, the door's spelling.
//
// `handleUrlsSet` is not a codec question at all — it is Lite's srcset parser
// (`engine/srcset.cjs`) — but the door reaches it through the same object, so the seam has
// to answer it for both engines or `gateway.cjs` cannot take its vocabulary from here.
function nativeCodec() {
  const codec = require('./engine/url-codec.cjs');
  const srcset = require('./engine/srcset.cjs');
  return {
    getProxyUrl: codec.proxyUrl,
    parseProxyUrl: codec.parseProxyUrl,
    parseResourceType: codec.parseResourceType,
    getResourceTypeString: codec.resourceTypeString,
    handleUrlsSet: srcset.handleUrlsSet,
    Credentials: codec.Credentials,
  };
}

function hammerheadCodec() {
  return require('./engine.cjs').hammerhead('utils/url');
}

const BUILDERS = {hammerhead: hammerheadCodec, native: nativeCodec};
const built = new Map();

/**
 * The codec the door speaks to: `{getProxyUrl, parseProxyUrl, parseResourceType,
 * getResourceTypeString, Credentials}`. Built once per choice per process — a
 * second call must not hand out a different object, because callers hold on to it.
 */
function codec(choice = engineChoice()) {
  const build = BUILDERS[choice];
  if (!build) throw new Error('VT_BROWSER_ENGINE must be ' + CHOICES.join(' or ') + ' (got "' + choice + '")');
  if (!built.has(choice)) built.set(choice, build());
  return built.get(choice);
}

// WHY THE COOKIE LIBRARY IS ASKED OF THE DOOR
//
// `cookie-policy.cjs`, `realm-policy.cjs` and `login-import.cjs` need a public-suffix
// list and a cookie parser — a dependency, not an engine. Until Lite declared
// `tough-cookie` itself, the only way to get one was through `engine.cjs`, which
// resolves rammerhead's `package.json` the moment it is required: a process that had
// chosen the native engine still could not answer "is this a first-party cookie?"
// without the old engine on disk. So the answer is per choice, like the codec's.
//
// WHY BOTH CHOICES GET THE SAME COPY ANYWAY
//
// pnpm resolves both spellings to `.pnpm/tough-cookie@<version>/node_modules/tough-cookie`
// and Node caches by real path, so the two lookups hand back one module object — which
// is worth knowing rather than assuming, because tough-cookie's `setCookie` rejects a
// `Cookie` built by a *different* copy of itself ("it *might* be a Cookie object from
// another loaded version", in its own error text). Lite therefore pins the version the
// old engine already uses; if a future hammerhead bump moves it, `cookie-library.test.cjs`
// is what says so loudly instead of a jar silently dropping cookies.
function nativeToughCookie() {
  try { return require('tough-cookie'); }
  catch (error) {
    // In practice MODULE_NOT_FOUND on a release built with `--reuse`, whose
    // node_modules was copied from a release that predates the declaration.
    throw new Error('the native engine needs tough-cookie resolved for Lite itself, and it is not (' + error.code
      + '); a release built with --reuse copies the previous release\'s node_modules, so install with INSTALL_DEPS=1');
  }
}

function hammerheadToughCookie() {
  return require('./engine.cjs').toughCookie;
}

const LIBRARY_BUILDERS = {hammerhead: hammerheadToughCookie, native: nativeToughCookie};
const libraries = new Map();

/**
 * The cookie library behind the door's cookie policy: `{getPublicSuffix, Cookie}`.
 * Same rule as `codec` — built once per choice, because callers hold on to it.
 */
function toughCookie(choice = engineChoice()) {
  const build = LIBRARY_BUILDERS[choice];
  if (!build) throw new Error('VT_BROWSER_ENGINE must be ' + CHOICES.join(' or ') + ' (got "' + choice + '")');
  if (!libraries.has(choice)) libraries.set(choice, build());
  return libraries.get(choice);
}

module.exports = {engineChoice, codec, toughCookie, CHOICES};
