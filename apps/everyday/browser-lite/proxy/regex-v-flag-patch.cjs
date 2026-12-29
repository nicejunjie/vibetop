'use strict';
// The vendored parser (acorn-hammerhead 0.6.2, acorn 8.7.0) predates the ES2024
// `v` (unicodeSets) regex flag. It rejects the flag outright ("Invalid regular
// expression flag"), and its pattern validator implements only the `u` grammar,
// so it also rejects the `v` set-notation (`[a--b]`, `[[a]&&[b]]`). A module
// worker whose source carries such a regex — pdf.js's pdf.worker.mjs does —
// failed to process, and its request answered 500.
//
// The proxy does not execute or validate a regex; it only needs the literal as
// an opaque token so it can rewrite the URLs around it (a genuinely bad regex
// throws at compile time in the browser, as it would natively). So: accept the
// `v` flag, and skip the `u`-only pattern validation for `v` regexes. Tokenizing
// the literal is unaffected — it reads to the closing slash either way.
const fs=require('node:fs');
const {createRequire}=require('node:module');
function patchRegexVFlag(engineRequire) {
  const hhRequire=createRequire(engineRequire.resolve('testcafe-hammerhead/package.json'));
  const file=hhRequire.resolve('acorn-hammerhead/lib/regexp.js');
  let source=fs.readFileSync(file,'utf8');
  function edit(from,to,label) {
    if(source.includes(to))return; // already patched (also the reuse-build case)
    if(source.split(from).length!==2)throw new Error('Regex v-flag patch anchor changed: '+label);
    source=source.replace(from,()=>to);
  }
  // Accept `v` wherever `d` (ES2022) is accepted; the proxy parses modern site
  // source at a fixed ecmaVersion regardless of when a flag reached the spec.
  edit('>= 13 ? "d" : ""','>= 13 ? "dv" : ""','validFlags');
  // The validator below parses the `u` grammar; a `v` pattern may use set
  // notation it cannot represent, so leave `v` patterns to the browser.
  edit('pp.validateRegExpPattern = function (state) {\n  this.regexp_pattern(state);',
    'pp.validateRegExpPattern = function (state) {\n  if (state.flags.indexOf("v") >= 0) return; // /* vt-regex-v-flag */ acorn-hammerhead has no unicodeSets grammar\n  this.regexp_pattern(state);',
    'validateRegExpPattern');
  fs.writeFileSync(file,source);
}
module.exports={patchRegexVFlag};
