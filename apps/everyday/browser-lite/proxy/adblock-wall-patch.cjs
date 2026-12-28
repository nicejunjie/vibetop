'use strict';
// Ad-Shield (yahoo.com and many news sites) empties the whole page when it finds
// its ads blocked or its own code changed. Lite does both: it refuses ad hosts,
// and rewriting is a change. Its loader is one inline script, known by the
// address it reports to. Leave that script out; the page needs nothing from it.
const fs=require('node:fs');
const MARKER='/* vt-adblock-wall */';
// Next.js also carries the loader as data, inside a string of another script.
// There the quote before the address is escaped, and that script must run.
function isAdblockWall(code) {
  return typeof code==='string'&&code.includes('report.error-report.com')&&/(?:^|[^\\])["'`]https:\/\/report\.error-report\.com/.test(code);
}
const HEAD=/^([ \t]*)function processScript\(src, withHeader[^\n]*\{\r?$/m;
function patchAdblockWall(engineRequire) {
  for(const name of ['client/hammerhead.js','client/worker-hammerhead.js','processing/script/index.js']) {
    const file=engineRequire.resolve('testcafe-hammerhead/lib/'+name),code=fs.readFileSync(file,'utf8');
    if(code.includes(MARKER))continue;
    const head=HEAD.exec(code);
    if(!head){if(name.includes('worker'))continue;throw new Error('Ad-block wall patch anchor changed: '+name);}
    fs.writeFileSync(file,code.replace(head[0],()=>head[1]+MARKER+' '+isAdblockWall.toString()+'\n'+head[0].trimEnd()+' if (isAdblockWall(src)) return "";'));
  }
}
module.exports={isAdblockWall,patchAdblockWall};
