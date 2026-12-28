'use strict';
// A frame with both srcdoc and src shows the srcdoc (lazy video embeds, and
// our own blob pages, blob-frame.js). The engine went by src: the page inside
// got the location and origin "about:".
const fs=require('node:fs');
const FROM='function isIframeWithoutSrc(iframe) {';
function showsSrcdoc(iframe,nativeMethods) {
  if(!nativeMethods.hasAttribute.call(iframe,'srcdoc'))return false;
  // Null for a sandboxed frame of another origin; elsewhere after a link in it.
  try{const page=nativeMethods.contentDocumentGetter.call(iframe);return !!page && /^about:/.test(page.location.href);}catch(e){return false;}
}
const TO=FROM+' /* vt-srcdoc */ if (('+showsSrcdoc.toString().replace(/\s*\/\/.*$/gm,'').replace(/\s*\n\s*/g,' ')+')(iframe, nativeMethods)) return true;';
function patchSrcdoc(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),code=fs.readFileSync(file,'utf8');
  if(code.includes('/* vt-srcdoc */'))return;
  if(code.split(FROM).length!==2)throw new Error('Srcdoc patch anchor changed');
  fs.writeFileSync(file,code.replace(FROM,()=>TO));
}
module.exports={patchSrcdoc};
