'use strict';
// A node made from a <template> (Svelte, Lit) belongs to an inert document
// until it is inserted. The engine resolved such a node's relative URL in that
// document, which has no address there, and gave up: "/img/a.png" stayed as it
// was and hit the realm's own root (windy.com lost every picture). A browser
// loads it relative to the page, so resolve it there.
const fs=require('node:fs');
const FROM='resolve: function (url, doc) {';
const TO=FROM+' /* vt-inert-document */if (doc !== document && !doc.defaultView && !this.getBaseUrl(doc)) doc = document;';
function patchInertDocument(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
  const code=fs.readFileSync(file,'utf8');
  if(code.includes('/* vt-inert-document */'))return;
  if(code.split(FROM).length!==2)throw new Error('Inert document patch anchor changed');
  fs.writeFileSync(file,code.replace(FROM,()=>TO));
}
module.exports={patchInertDocument};
