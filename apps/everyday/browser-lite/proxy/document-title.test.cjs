'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {engineRequire}=require('./engine.cjs');
const {patchDocumentTitle}=require('./document-title-patch.cjs');
const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),code=fs.readFileSync(file,'utf8');
test('document.title has its white space collapsed, the way browsers give it',()=>{
  const get=new Function(/DocumentTitleStorage\.prototype\.getTitle = function \(\) \{([^\n]*\n[^\n]*)\n/.exec(code)[1]);
  for(const [text,title] of [['\n\tWorld  Health\n Organization\n','World Health Organization'],['plain','plain'],['',''],['\u00a0x','\u00a0x']])
    assert.equal(get.call({_getValueFromFirstTitleElement:()=>text}),title);
});
test('patching twice changes nothing',()=>{patchDocumentTitle(engineRequire);assert.equal(fs.readFileSync(file,'utf8'),code);});
