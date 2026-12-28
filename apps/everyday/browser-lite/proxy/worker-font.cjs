'use strict';
// Serialized into the worker bootstrap (worker-origin-patch.cjs). The engine
// rewrites the address of `new FontFace(name,"url(/x.woff2)")` in pages only;
// games and editors that draw in a worker (play2048.co) load their fonts there.
function installWorkerFontFace(scope,NativeFontFace,getProxyUrl,resolve) {
  if(typeof NativeFontFace!=='function')return;
  const rewrite=source=>source.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)/gi,(match,a,b,c)=>{
    const url=a??b??c;
    if(!url||/^(?:data|blob):/i.test(url))return match;
    try{return 'url("'+getProxyUrl(resolve(url))+'")';}catch{return match;}
  });
  const wrapper=new Proxy(NativeFontFace,{construct(target,args,newTarget){
    if(typeof args[1]==='string')args=[args[0],rewrite(args[1]),...args.slice(2)];
    return Reflect.construct(target,args,newTarget===wrapper?target:newTarget);
  }});
  Object.defineProperty(NativeFontFace.prototype,'constructor',{value:wrapper,writable:true,configurable:true});
  scope.FontFace=wrapper;
}
module.exports={installWorkerFontFace};
