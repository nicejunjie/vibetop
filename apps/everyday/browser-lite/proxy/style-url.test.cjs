'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {engineRequire}=require('./engine.cjs');
const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
const {patchStyleUrls}=require('./style-url-patch.cjs');
const code=fs.readFileSync(file,'utf8');
test('mask addresses set through element.style are rewritten, under every spelling',()=>{
  const dashed=new Function('prop',/StyleSandbox\.convertToDashed = function \(prop\) \{([\s\S]*?)\};/.exec(code)[1]);
  assert.deepEqual(['mask','maskImage','webkitMask','WebkitMask','WebkitMaskImage','borderImageSource'].map(dashed),
    ['mask','mask-image','-webkit-mask','-webkit-mask','-webkit-mask-image','border-image-source']);
  const list=new Function('return '+/_this\.URL_PROPS = (\[[\s\S]*?\]);/.exec(code)[1])();
  for(const name of ['cursor','mask','maskImage','webkitMask','WebkitMask','WebkitMaskImage'])assert.ok(list.includes(name),name);
});
test('the patch can run on an engine that already has it',()=>{patchStyleUrls(engineRequire);assert.equal(fs.readFileSync(file,'utf8'),code);});
