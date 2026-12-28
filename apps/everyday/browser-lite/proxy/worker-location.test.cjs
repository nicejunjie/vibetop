'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const {installWorkerLocation}=require('./worker-location.cjs');
function worker(originalUrl,siteOrigin) {
  const context=vm.createContext({URLClass:URL});
  vm.runInContext(`class WorkerLocation{};const names=['href','origin','protocol','host','hostname','port','pathname','search','hash'];
    for(const name of names)Object.defineProperty(WorkerLocation.prototype,name,{configurable:true,enumerable:true,get(){return 'physical '+name}});
    Object.defineProperty(WorkerLocation.prototype,'toString',{configurable:true,value(){return 'physical'}});var self={location:new WorkerLocation()};`,context);
  vm.runInContext('('+installWorkerLocation+')',context)(originalUrl,URL,siteOrigin);
  return vm.runInContext('self.location',context);
}
test('a blob worker has the site\'s origin and keeps its own address',()=>{
  const blob='blob:https://realm.example/11111111-1111-4111-8111-111111111111';
  const location=worker(blob,'https://www.windy.com');
  assert.equal(location.origin,'https://www.windy.com');
  assert.equal(location.href,blob);assert.equal(String(location),blob);assert.equal(location.protocol,'blob:');
});
test('a worker from an address reports that address',()=>{
  const location=worker('https://site.example/w.js?a=1','https://other.example');
  assert.deepEqual([location.origin,location.pathname,location.search],['https://site.example','/w.js','?a=1']);
});
