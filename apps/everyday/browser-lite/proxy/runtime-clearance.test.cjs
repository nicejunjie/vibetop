'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {dropStaleClearances}=require('./runtime.cjs');
// Cloudflare binds cf_clearance to the TLS fingerprint that earned it, so the
// Node->Chrome egress change invalidates every stored clearance. The runtime
// drops them once when the splice is on; other cookies must survive.
function jar(dir){
  const file=path.join(dir,'cookies.json');
  fs.writeFileSync(file,JSON.stringify({jars:[
    ['main',JSON.stringify({cookies:[
      {key:'cf_clearance',value:'stale',domain:'chatgpt.com'},
      {key:'__Secure-next-auth.session-token.0',value:'login',domain:'chatgpt.com'}]})],
    ['partition:https://chatgpt.com',JSON.stringify({cookies:[
      {key:'cf_clearance',value:'stale too',domain:'cloudflare.com'}]})]]}));
  return file;
}
const keys=file=>JSON.parse(fs.readFileSync(file,'utf8')).jars.map(e=>JSON.parse(e[1]).cookies.map(c=>c.key).join('+'));
test('the Chrome-TLS era drops stored cf_clearance once',{timeout:10000},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-clear-'));
  try {
    const file=jar(dir),config={egressMitm:true,cookieFile:file};
    assert.equal(dropStaleClearances(config),1,'chatgpt.com still goes through the helper that earned its own');
    assert.deepEqual(keys(file),['cf_clearance+__Secure-next-auth.session-token.0','']); // the login cookie survives
    assert.equal(dropStaleClearances(config),0,'the marker makes it one-time');
    fs.writeFileSync(file,JSON.stringify({jars:[['main',JSON.stringify({cookies:[{key:'cf_clearance',value:'earned after the upgrade'}]})]]}));
    assert.equal(dropStaleClearances(config),0,'a later clearance is left alone');
    assert.equal(fs.readFileSync(path.join(dir,'chrometls-clearance-v3'),'utf8').trim(),'1');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('without the splice the jar is not touched',{timeout:10000},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-clear-'));
  try {
    const file=jar(dir);
    assert.equal(dropStaleClearances({cookieFile:file}),0);
    assert.ok(fs.readFileSync(file,'utf8').includes('cf_clearance'));
    assert.ok(!fs.existsSync(path.join(dir,'chrometls-clearance-v3')));
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
