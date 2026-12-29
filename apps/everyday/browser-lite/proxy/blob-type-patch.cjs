'use strict';
// Hammerhead assumes a Blob/File with no type is a script (its own comment
// cites GH-231: a proxy cannot tell a script blob from a download before the
// blob is used, and a Blob is created synchronously). For TestCafe the guess
// is harmless; for a browsing proxy it is not: every untyped text Blob is
// stored wrapped in the script-processing header, so `new Blob(['hi']).size`
// answers 2930 instead of 2 — p5.js's preview polyfill reads that as "no Blob
// support", reaches for the BlobBuilder WebKit never had, and dies with
// `undefined is not a constructor` — and an untyped Blob/File download ships
// the wrapper inside the file. Vibetop rewrites every uploaded worker source
// in the gateway (design-decisions: rewriting the worker on the page was
// rejected), so the page never needed this guess: process a Blob only when
// the page actually said JavaScript.
const fs = require('node:fs');
function patchBlobTypeAssumption(engineRequire) {
  const file = engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
  let source = fs.readFileSync(file, 'utf8');
  const from = 'return (!type || JAVASCRIPT_MIME_TYPES.indexOf(type) !== -1) && WindowSandbox.isProcessableBlobParts(array);';
  const to = 'return !!type && JAVASCRIPT_MIME_TYPES.indexOf(type) !== -1 && WindowSandbox.isProcessableBlobParts(array); /* vt-blob-type */';
  if (source.includes(to)) return; // reuse build: already patched
  if (source.split(from).length !== 2) throw new Error('Blob type patch anchor changed');
  fs.writeFileSync(file, source.replace(from, () => to));
}
module.exports = { patchBlobTypeAssumption };
