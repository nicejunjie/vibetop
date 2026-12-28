'use strict';
// The engine of a page is addressed with ?v=<hash> and kept for a year; the
// worker's had the same year and no version. Phones and the CDN kept the old one
// through every release. Give it a version of its own, from what is in it.
const fs=require('node:fs'),crypto=require('node:crypto');
function patchWorkerEngineVersion(engineRequire) {
  const lib=name=>engineRequire.resolve('testcafe-hammerhead/lib/'+name);
  const version=crypto.createHash('sha256').update(fs.readFileSync(lib('client/worker-hammerhead.js'))).digest('hex').slice(0,16);
  const url='/worker-hammerhead.js?v='+version;
  for(const [file,anchor,to] of [
    [lib('processing/script/header.js'),/\+ "(?:\$\{service_routes_1\.default\.workerHammerhead\}|\/worker-hammerhead\.js\?v=\w+)"\)/g,'+ "'+url+'")'],
    [lib('client/hammerhead.js'),/workerHammerhead: '\/worker-hammerhead\.js(?:\?v=\w+)?'/g,"workerHammerhead: '"+url+"'"]]) {
    const code=fs.readFileSync(file,'utf8');
    if(code.match(anchor)?.length!==1)throw new Error('Worker engine version anchor changed: '+file);
    fs.writeFileSync(file,code.replace(anchor,()=>to));
  }
}
module.exports={patchWorkerEngineVersion};
