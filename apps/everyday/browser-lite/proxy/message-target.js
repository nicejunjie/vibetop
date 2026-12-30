(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopMessageTarget=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  const discard='https://vibetop-discard.invalid';
  // Resolve only relationships the sender already knows. A wrong/stale hint
  // safely misses the native targetOrigin check; never interrogate a recipient.
  return function targetOrigin({expected,documentOrigin,physicalOrigin,samePhysical,known,parent,child,sibling,top}){
    if(expected==='*')return '*';
    let origin;
    // Parse with the document's origin as base, as the browser does: a relative
    // `targetOrigin` ("foo", or even just a path) resolves against the document URL,
    // and its origin is the document's. Without the base the bridge threw
    // `Invalid target origin` for values a real browser accepts — linkedin and
    // netflix, each throwing inside vibetopPostMessage (top-500 sweep, 2026-12-30).
    try{origin=new URL(expected==='/'?documentOrigin:expected,documentOrigin).origin;}
    catch{throw new DOMException('Invalid target origin','SyntaxError');}
    if(origin==='null')return discard;
    if(samePhysical)return origin===documentOrigin?physicalOrigin:discard;
    try {
      const prior=known?.();
      if(prior?.original===origin)return prior.physical;
      const owner=parent?.();
      if(owner?.original===origin)return owner.physical;
      return child?.(origin) || sibling?.(origin) || top?.(origin) || discard;
    }catch{return discard;}
  };
});
