(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopCreateBlobFrames=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // <iframe src="blob:…"> with a page inside (previews, code playgrounds,
  // reports). The browser takes a blob from memory, so nothing rewrote it: its
  // scripts ran without the engine, its addresses went nowhere and its messages
  // were dropped. Give the frame the same page as srcdoc, which the engine
  // knows. A srcdoc wins over src, so src keeps the address the page reads back.
  // The native engine rewrites markup as text: it asks `page` and marks the frame `vt-blob`.
  // `read(url)` gives {type,text} or null; `remove(el)` drops a srcdoc of ours.
  return function createBlobFrames({read,remove}) {
    const ours=new WeakSet(),isFrame=el=>/^iframe$/i.test(el&&el.tagName||'');
    const page=value=>{
      if(!/^\s*blob:/i.test(value))return null;
      let blob;try{blob=read(String(value).trim());}catch{return null;}
      return blob && /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(blob.type||'')?blob.text:null;
    };
    return {
      page,
      // Before the engine sets an attribute.
      attribute(el,name,value) {
        if(!isFrame(el))return;
        if(name==='srcdoc'){ours.delete(el);return;}
        if(name!=='src')return;
        const html=page(value);
        if(html!==null){el.srcdoc=html;ours.add(el);}
        else if(ours.delete(el)||el.hasAttribute&&el.hasAttribute('vt-blob'))remove(el);
      },
      // Before the engine rewrites an element that came in as markup.
      element(adapter,el) {
        if(!isFrame(el) || adapter.hasAttr(el,'srcdoc'))return;
        const html=page(adapter.getAttr(el,'src')||'');
        if(html!==null){adapter.setAttr(el,'srcdoc',html);ours.add(el);}
      }
    };
  };
});
