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
// selects. `hammerhead` is the default and is the old path unchanged; `native` is
// `engine/url-codec.cjs`, which has no dependency on the old engine at all — a
// claim `engine/independence.test.js` enforces for the whole of `engine/`.
//
// WHY THE HAMMERHEAD ANSWER IS THE MODULE OBJECT ITSELF
//
// `codec('hammerhead')` hands back hammerhead's `utils/url` rather than a copy of
// its five properties, because gateway.cjs *replaces* `urls.getProxyUrl` at run
// time (the patch that gives a proxy URL back for an already-proxied one). An
// object built by copying properties would have snapshotted the original function
// and every seam user would quietly keep calling the unpatched one. Reading
// through the module object means a patch applied before the first request is
// seen by everyone — which is what the old `require('./engine.cjs')` lines did, and
// this is meant to be a narrower door, not a different one.

const CHOICES = ['hammerhead', 'native'];

/**
 * Which engine this process was told to use. Unset means the old one: a host that
 * says nothing browses exactly as it did before the switch existed.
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
function nativeCodec() {
  const codec = require('./engine/url-codec.cjs');
  return {
    getProxyUrl: codec.proxyUrl,
    parseProxyUrl: codec.parseProxyUrl,
    parseResourceType: codec.parseResourceType,
    getResourceTypeString: codec.resourceTypeString,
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

module.exports = {engineChoice, codec, CHOICES};
