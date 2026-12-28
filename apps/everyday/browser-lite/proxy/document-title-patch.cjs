'use strict';
// document.title is the title with its white space collapsed; the engine gave
// the <title> element's text as it stands, so tabs and page scripts saw
// "\n\tWorld Health Organization (WHO)\n".
const fs=require('node:fs');
const FROM='return this._getValueFromFirstTitleElement();\r\n';
const TO="return String(this._getValueFromFirstTitleElement()).replace(/[\\t\\n\\f\\r ]+/g, ' ').replace(/^ | $/g, ''); /* vt-title */\r\n";
function patchDocumentTitle(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),code=fs.readFileSync(file,'utf8');
  if(code.includes('/* vt-title */'))return;
  if(code.split(FROM).length!==2)throw new Error('Document title patch anchor changed');
  fs.writeFileSync(file,code.replace(FROM,()=>TO));
}
module.exports={patchDocumentTitle};
