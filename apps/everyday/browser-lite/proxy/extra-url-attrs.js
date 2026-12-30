(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopExtraUrlAttrs=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // URL attributes the engine's table misses: the browser fetched them straight
  // from the site, bypassing the proxy (video posters, captions, responsive
  // preloads). `ping` sends click beacons directly; it is optional by spec, so
  // it is dropped rather than rewritten. Shared by the server page pass and the
  // client's runtime HTML processing.
  const SINGLE={video:'poster',track:'src'};
  const SKIP=/^\s*(data|blob|about|javascript):/i;
  function processExtraUrlAttrs(adapter,el,{rewrite,rewriteSet,isProxied}) {
    let tag='';try{tag=String(adapter.getTagName(el)||'').toLowerCase();}catch{return;}
    const attr=SINGLE[tag];
    if(attr) {
      const value=adapter.getAttr(el,attr);
      if(value && !SKIP.test(value) && !isProxied(value)) {
        // The client treats poster as a URL attribute (modern-script-patch.cjs):
        // keep the original where its getAttribute looks for it.
        if(attr==='poster')adapter.setAttr(el,'poster-hammerhead-stored-value',value);
        adapter.setAttr(el,attr,rewrite(value.trim()));
      }
    } else if(tag==='link') {
      const value=adapter.getAttr(el,'imagesrcset');
      if(value && !isProxied(value.trim().split(/\s/)[0]))adapter.setAttr(el,'imagesrcset',rewriteSet(value));
    } else if((tag==='a'||tag==='area') && adapter.hasAttr(el,'ping'))adapter.removeAttr(el,'ping');
  }
  return {processExtraUrlAttrs,SINGLE};
});
// `window.__vtEngine` — the engine seam Lite's own page code reads (client-bridge.js,
// the file that follows this one in the bridge bundle). The old engine's client predates
// the seam and already answers everything the page asks through its engine object, so on
// this path the seam *is* that object: same identity, same properties, and a
// `vtChildFrame` written through the seam is still read through `%hammerhead%`
// (blank-frame.cjs, which is inlined into the engine's own build and runs only here).
// The native client bundle defines its own seam (engine/client/engine-api.js) and the
// guard keeps it. Written after the UMD wrapper, so requiring this file in Node — the
// gateway's server page pass — defines nothing.
if(typeof window==='object'&&window['%hammerhead%']&&!window.__vtEngine)window.__vtEngine=window['%hammerhead%'];
