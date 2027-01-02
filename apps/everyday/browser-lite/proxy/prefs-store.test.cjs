'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {PrefsStore,clean}=require('./prefs-store.cjs');

test('prefs round-trip through the per-user file, one switch at a time',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-prefs-')),file=path.join(dir,'prefs.json'),store=new PrefsStore(file);
  try {
    assert.deepEqual(store.load(),{adblock:true,browserLogins:true});
    store.save({prefs:{adblock:false}});
    assert.deepEqual(store.load(),{adblock:false,browserLogins:true});
    assert.equal((fs.statSync(file).mode&0o777),0o600);
    store.save({browserLogins:false});
    assert.deepEqual(store.load(),{adblock:false,browserLogins:false},'one switch must not reset the other');
    store.save({adblock:true});
    assert.deepEqual(store.load(),{adblock:true,browserLogins:false});
    fs.writeFileSync(file,'{"format":2,"prefs":{"adblock":false,"engine":"hammerhead"},"saved":1}');
    assert.deepEqual(store.load(),{adblock:false,browserLogins:true},'a file of before the engine switch went');
    fs.writeFileSync(file,'{not json');
    assert.deepEqual(store.load(),{adblock:true,browserLogins:true});
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('a bare settings object is coerced to booleans, and nothing else is one',()=>{
  assert.deepEqual(clean({adblock:0}).prefs,{adblock:false,browserLogins:true});
  assert.deepEqual(clean({browserLogins:'yes',other:1}).prefs,{adblock:true,browserLogins:true});
  assert.throws(()=>clean('nope'),/Invalid/);
  assert.throws(()=>clean([1,2]),/Invalid/);
});

test('a store with no file returns defaults and never throws',()=>{
  const store=new PrefsStore(null);
  assert.deepEqual(store.load(),{adblock:true,browserLogins:true});
  assert.equal(store.save({prefs:{adblock:false}}),null);
});
