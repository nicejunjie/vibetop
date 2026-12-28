'use strict';
// The engine cancels a click on a link with target=_blank and opens a window
// itself, which the sandbox refuses. link-target.js decides these clicks.
const fs=require('node:fs');
const MARKER='/* vt-link-target */';
const ANCHOR='ChildWindowSandbox.prototype.handleClickOnLinkOrArea = function (el) {';
function patchLinkTargets(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
  const code=fs.readFileSync(file,'utf8');
  if(code.includes(MARKER))return;
  if(code.split(ANCHOR).length!==2)throw new Error('Link target patch anchor changed');
  fs.writeFileSync(file,code.replace(ANCHOR,()=>ANCHOR+' return; '+MARKER));
}
module.exports={patchLinkTargets};
