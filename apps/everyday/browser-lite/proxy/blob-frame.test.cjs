'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const createBlobFrames=require('./blob-frame.js');
function setup() {
  const removed=[],blobs={'blob:x/page':{type:'text/html;charset=utf-8',text:'<p>hi'},'blob:x/pdf':{type:'application/pdf',text:'%PDF'}};
  const frames=createBlobFrames({read:url=>{if(!blobs[url])throw new Error('gone');return blobs[url];},remove:el=>{removed.push(el);delete el.srcdoc;}});
  return {frames,removed,frame:()=>({tagName:'IFRAME'})};
}
test('a page in a blob becomes the frame\'s srcdoc; other blobs and addresses are left alone',()=>{
  const {frames,frame}=setup(),el=frame();
  frames.attribute(el,'src','blob:x/page');assert.equal(el.srcdoc,'<p>hi');
  for(const src of ['blob:x/pdf','blob:x/revoked','https://site.example/']){const other=frame();frames.attribute(other,'src',src);assert.equal('srcdoc' in other,false,src);}
  const image={tagName:'IMG'};frames.attribute(image,'src','blob:x/page');assert.equal('srcdoc' in image,false);
});
test('the next address takes our srcdoc away again, but never one the page set',()=>{
  const {frames,frame,removed}=setup(),el=frame();
  frames.attribute(el,'src','blob:x/page');frames.attribute(el,'src','https://site.example/');
  assert.deepEqual(removed,[el]);
  frames.attribute(el,'src','https://site.example/2');assert.equal(removed.length,1);
  frames.attribute(el,'src','blob:x/page');frames.attribute(el,'srcdoc','<b>');frames.attribute(el,'src','https://site.example/3');
  assert.equal(removed.length,1);
});
test('a frame that comes in as markup is given it before the engine reads the element',()=>{
  const {frames}=setup(),adapter={hasAttr:(el,n)=>n in el.attrs,getAttr:(el,n)=>el.attrs[n],setAttr:(el,n,v)=>{el.attrs[n]=v;}};
  const el={tagName:'iframe',attrs:{src:'blob:x/page'}},own={tagName:'iframe',attrs:{src:'blob:x/page',srcdoc:'own'}};
  frames.element(adapter,el);frames.element(adapter,own);
  assert.equal(el.attrs.srcdoc,'<p>hi');assert.equal(own.attrs.srcdoc,'own');
});
