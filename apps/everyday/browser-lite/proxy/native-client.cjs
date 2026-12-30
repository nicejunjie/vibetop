'use strict';
// The native engine's client bundle, as one script: the files named by
// `engine/adapter.cjs`'s `CLIENT_BUNDLE`, concatenated in that order.
//
// WHY ONE FILE
//
// It is what Lite already does with `/__vt/bridge.js`, and for the same reasons: one request
// instead of one-per-file on a phone behind a tunnel (the count has been wrong three times
// since this file existed, so it is stated as a rule rather than a number), and one etag for
// the whole bundle addressed by `?v=<etag>`. Concatenation also makes the order a *contract
// implemented*
// rather than a list kept in step with it — each file publishes a namespace global and
// `bootstrap.js` looks for the ones before it, so the join order is the load order.
//
// WHY THE SHAPE IS CHECKED
//
// Concatenating files that are not UMD factories would leak their top-level variables
// into the page and into each other. A future `engine/client/*.js` written as a plain
// CommonJS module would concatenate without complaint and then fail in a browser, so
// the shape is required here, at boot, where the message names the file.
//
// WHY IT IS READ AT STARTUP
//
// A missing file is a broken deploy, and a broken deploy should say so once when the
// unit starts rather than answer 404 inside every page the user opens.

const fs = require('node:fs');
const path = require('node:path');
const { CLIENT_BUNDLE, clientBundle } = require('./engine/adapter.cjs');

const CLIENT_DIR = path.join(__dirname, 'engine', 'client');
const UMD = '(function(root,factory){';

function clientBundleSource({ dir = CLIENT_DIR, files = CLIENT_BUNDLE } = {}) {
  const sources = files.map(name => {
    let text;
    try { text = fs.readFileSync(path.join(dir, name), 'utf8'); }
    catch { throw new Error(`the client bundle cannot read ${name} from ${dir}`); }
    if (!text.startsWith(UMD))
      throw new Error(`the client bundle concatenates UMD factories, and ${name} is not one`);
    return text;
  });
  return sources.join('\n');
}

// The URL the gateway serves the bundle at, taken from the engine so the route and the
// `<script>` list cannot drift apart.
const clientBundlePath = clientBundle()[0];

module.exports = { clientBundleSource, clientBundlePath, CLIENT_BUNDLE, CLIENT_DIR, UMD };
