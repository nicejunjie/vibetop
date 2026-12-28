'use strict';
// `element.style.mask = "url(/icons.svg#pen)"`: the engine rewrites addresses
// set through setProperty() and a list of properties, and that list predates
// masks, so every icon tldraw.com paints that way asked the realm itself (403).
// React writes the vendor spelling with a capital: WebkitMask.
const fs=require('node:fs');
const LIST="'borderImageSource', 'listStyle', 'listStyleImage', 'cursor']";
const DASH="return prop.replace(/[A-Z]/g, '-$&').toLowerCase();";
const PROPERTIES=['mask','maskImage','webkitMask','webkitMaskImage','WebkitMask','WebkitMaskImage'];
function patchStyleUrls(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
  let code=fs.readFileSync(file,'utf8');
  if(code.includes("'WebkitMaskImage'"))return;
  if(code.split(LIST).length!==2||code.split(DASH).length!==2)throw new Error('Style address patch anchor changed');
  code=code.replace(LIST,()=>LIST.slice(0,-1)+', '+PROPERTIES.map(name=>"'"+name+"'").join(', ')+']')
    .replace(DASH,()=>"return prop.replace(/^webkit(?=[A-Z])/, 'Webkit').replace(/[A-Z]/g, '-$&').toLowerCase();");
  fs.writeFileSync(file,code);
}
module.exports={patchStyleUrls};
