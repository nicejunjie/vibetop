'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {engineRequire,hammerhead}=require('./engine.cjs');
const {isAdblockWall,patchAdblockWall}=require('./adblock-wall-patch.cjs');
const wall='!function(){const y="https://report.error-report.com/";document.body.innerHTML="";location.href=y}()';
test('the wall itself is recognised, a script that only carries it as data is not',()=>{
  assert.ok(isAdblockWall(wall));
  assert.equal(isAdblockWall('self.__next_f.push([1,'+JSON.stringify(wall)+'])'),false);
  assert.equal(isAdblockWall('location.href="https://example.com/"'),false);
  assert.equal(isAdblockWall(undefined),false);
});
test('the server leaves the wall out and still rewrites the script that carries it',()=>{
  const {processScript}=hammerhead('processing/script');
  assert.equal(processScript(wall,true),'');
  const data=processScript('self.__next_f.push([1,'+JSON.stringify(wall)+']);a=location.href',false);
  assert.match(data,/error-report/);assert.match(data,/__get\$/);
});
test('the page\'s copy has it too, and patching twice changes nothing',()=>{
  for(const name of ['client/hammerhead.js','processing/script/index.js']) {
    const file=engineRequire.resolve('testcafe-hammerhead/lib/'+name),code=fs.readFileSync(file,'utf8');
    assert.equal(code.split('if (isAdblockWall(src)) return').length,2,name);
    patchAdblockWall(engineRequire);assert.equal(fs.readFileSync(file,'utf8'),code);
  }
});
