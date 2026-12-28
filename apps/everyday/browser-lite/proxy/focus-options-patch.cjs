'use strict';
// The engine's focus() took no arguments, so focus({preventScroll:true}) — how
// dialogs, menus and focus traps take focus without moving the page — scrolled
// to the element: latimes.com opened at its footer, 15,918 px down. Hand the
// caller's options to the browser's own focus().
const fs=require('node:fs');
const EDITS=[
  ['return focusBlurSandbox.focus(this, null, false, false, true);',
    "/* vt-focus-options */var vtOuter = focusBlurSandbox.vtFocusOptions; focusBlurSandbox.vtFocusOptions = arguments[0]; "+
    'try { return focusBlurSandbox.focus(this, null, false, false, true); } finally { focusBlurSandbox.vtFocusOptions = vtOuter; }'],
  ['FocusBlurSandbox._getNativeMeth(el, type).call(el);',
    "FocusBlurSandbox._getNativeMeth(el, type).call(el, type === 'focus' ? this.vtFocusOptions : undefined);"]];
function patchFocusOptions(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
  let code=fs.readFileSync(file,'utf8');
  if(code.includes('/* vt-focus-options */'))return;
  for(const [from,to] of EDITS) {
    if(code.split(from).length!==2)throw new Error('Focus options patch anchor changed: '+from);
    code=code.replace(from,()=>to);
  }
  fs.writeFileSync(file,code);
}
module.exports={patchFocusOptions};
