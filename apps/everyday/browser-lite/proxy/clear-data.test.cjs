'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {ClearTimes,clearScript}=require('./clear-data.cjs');

test('the time of a clearing outlives the door, and clearing everything covers every site',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-clear-')),file=path.join(dir,'cleared.json');
  try {
    const times=new ClearTimes(file);
    assert.equal(times.any,false);assert.equal(times.at('a.example'),0);
    times.set('a.example',50);
    assert.equal(times.at('b.example'),0);assert.equal(times.at('b.example','a.example'),50,'embedded in the cleared site');
    times.set(null,70);times.set('b.example',90);
    const again=new ClearTimes(file);
    assert.deepEqual([again.at('a.example'),again.at('b.example'),again.at(undefined),again.any],[70,90,70,true]);
    assert.equal(fs.statSync(file).mode&0o777,0o600);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

// A host of a browser, as far as the script goes. `cookies:false` is one that keeps none.
function host({cookies=true}={}) {
  const jar=new Map(),log=[];
  class IDBFactory {open(name){log.push('open '+name);return 'request';}deleteDatabase(name){log.push('delete '+name);}databases(){return Promise.resolve([{name:'a'},{name:'b'}]);}}
  const store=name=>({clear(){log.push('clear '+name);}});
  const scope={document:{get cookie(){return [...jar].map(([k,v])=>k+'='+v).join('; ');},set cookie(line){const [pair]=line.split(';'),at=pair.indexOf('=');if(cookies)jar.set(pair.slice(0,at),pair.slice(at+1));}},
    IDBFactory,indexedDB:new IDBFactory(),localStorage:store('local'),sessionStorage:store('session'),caches:{keys:()=>Promise.resolve(['c']),delete:name=>log.push('uncache '+name)}};
  scope.window=scope;vm.createContext(scope);
  return {log,scope,run:time=>vm.runInContext(clearScript(time),scope)};
}
test('the page empties its storage once for each clearing, databases before they are opened',async()=>{
  const {log,scope,run}=host(),native=scope.IDBFactory.prototype.open;
  run(5);
  assert.equal(scope.indexedDB.open('b'),'request');scope.indexedDB.open('b');
  await new Promise(setImmediate);
  assert.deepEqual(log,['clear local','clear session','delete b','open b','open b','uncache c','delete a']);
  assert.equal(scope.IDBFactory.prototype.open,native,'the browser\'s own again');
  log.length=0;run(5);run(4);assert.deepEqual(log,[]);
  run(6);assert.equal(log[0],'clear local');
});
test('a host that keeps no cookies is left alone, as it would be emptied on every load',()=>{
  const {log,run}=host({cookies:false});run(5);assert.deepEqual(log,[]);
});
test('nothing cleared is no script, and a worker is no page',()=>{
  assert.equal(clearScript(0),'');
  assert.doesNotThrow(()=>vm.runInNewContext(clearScript(5),{}));
});
