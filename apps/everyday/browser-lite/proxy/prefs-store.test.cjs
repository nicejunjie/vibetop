'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {PrefsStore,clean,DEFAULTS}=require('./prefs-store.cjs');

test('prefs round-trip through the per-user file',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-prefs-')),store=new PrefsStore(path.join(dir,'prefs.json'));
  try {
    // Default before anything is saved is ad-block ON and the engine nobody chose.
    assert.deepEqual(store.load(),{adblock:true,engine:'native'});
    store.save({prefs:{adblock:false}});
    assert.deepEqual(store.load(),{adblock:false,engine:'native'});
    assert.equal((fs.statSync(path.join(dir,'prefs.json')).mode&0o777),0o600);
    store.save({prefs:{adblock:true}});
    assert.deepEqual(store.load(),{adblock:true,engine:'native'});
    // A save may name one key and keep the other: the UI toggles one switch at a time.
    store.save({prefs:{adblock:false}});
    store.save({engine:'native'});
    assert.deepEqual(store.load(),{adblock:false,engine:'native'},
      'flipping the engine must not silently re-enable ad blocking');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('a bare settings object is accepted and coerced to booleans',()=>{
  assert.deepEqual(clean({adblock:0}).prefs,{adblock:false,engine:DEFAULTS.engine});
  assert.deepEqual(clean({adblock:'yes'}).prefs,{adblock:true,engine:DEFAULTS.engine});
  // Missing keys fall back to the defaults this file has never been told otherwise.
  assert.deepEqual(clean({}).prefs,{adblock:DEFAULTS.adblock,engine:DEFAULTS.engine});
  assert.throws(()=>clean('nope'),/Invalid/);
  assert.throws(()=>clean([1,2]),/Invalid/);
});

test('the engine is one of the switch\'s own names, and only that',()=>{
  // The names come from `engine-choice.cjs`, so a value this accepts is a value the
  // door can act on — and one it refuses cannot hide in the file until a restart.
  for(const engine of ['hammerhead','native']) assert.equal(clean({engine}).prefs.engine,engine);
  assert.throws(()=>clean({engine:'chromium'}),/Unknown browser engine "chromium"/);
  assert.throws(()=>clean({engine:''}),/Unknown browser engine/);
  // An empty string is what a cleared `<select>` sends; it must not boot anything.
  assert.throws(()=>clean({engine:null}),/Unknown browser engine "null"/);
  // A saved value is re-checked on the way back out, so a hand-edited file cannot
  // smuggle a name the door would then throw on at boot.
  assert.throws(()=>clean({adblock:true},{engine:'quantum'}),/Unknown browser engine "quantum"/);
});

test('a file from before the change of default names an engine nobody chose',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-prefs-')),file=path.join(dir,'prefs.json'),store=new PrefsStore(file);
  try {
    fs.writeFileSync(file,'{"prefs":{"adblock":false,"engine":"hammerhead"},"saved":1}');
    assert.deepEqual(store.load(),{adblock:false,engine:'native'});

    fs.writeFileSync(file,'{"prefs":{"adblock":false,"engine":"native"},"saved":1}');
    assert.deepEqual(store.load(),{adblock:false,engine:'native'});

    store.save({engine:'hammerhead'});
    assert.deepEqual(store.load(),{adblock:false,engine:'hammerhead'});
    store.save({adblock:true});
    assert.deepEqual(store.load(),{adblock:true,engine:'hammerhead'});
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('a store with no file returns defaults and never throws',()=>{
  const store=new PrefsStore(null);
  assert.deepEqual(store.load(),{adblock:true,engine:'native'});
  assert.equal(store.save({prefs:{adblock:false}}),null);
});
