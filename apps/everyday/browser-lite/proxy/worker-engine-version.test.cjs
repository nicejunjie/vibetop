'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
const {engineRequire,hammerhead}=require('./engine.cjs');
const {patchWorkerEngineVersion}=require('./worker-engine-version-patch.cjs');
const lib=name=>engineRequire.resolve('testcafe-hammerhead/lib/'+name);
test('a worker loads the engine by the hash of what is in it, from the server and from the page',()=>{
  const version=crypto.createHash('sha256').update(fs.readFileSync(lib('client/worker-hammerhead.js'))).digest('hex').slice(0,16);
  const {processScript}=hammerhead('processing/script');
  const script=processScript('postMessage(location.href)',true,false,url=>url,undefined,false,{sessionId:'s'});
  assert.ok(script.includes('"/worker-hammerhead.js?v='+version+'")'));
  const client=fs.readFileSync(lib('client/hammerhead.js'),'utf8');
  assert.ok(client.includes("workerHammerhead: '/worker-hammerhead.js?v="+version+"'"));
  // An engine already patched by the last release gets the new version.
  const header=fs.readFileSync(lib('processing/script/header.js'),'utf8');
  patchWorkerEngineVersion(engineRequire);
  assert.equal(fs.readFileSync(lib('processing/script/header.js'),'utf8'),header);
  assert.equal(fs.readFileSync(lib('client/hammerhead.js'),'utf8'),client);
});
