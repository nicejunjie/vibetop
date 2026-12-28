'use strict';
// Serialized into the worker bootstrap. A sandbox clears a worker by listing its
// globals and deleting every name it does not know (ChatGPT works out its picture
// groups in one). Our helpers went too, and the site's next line failed. They are
// not the site's to see: leave them out of the lists.
function hideWorkerGlobals(scope,names) {
 const apply=Reflect.apply,reflect=Reflect,object=Object,known=new Set(names),has=Set.prototype.has,test=RegExp.prototype.test;
 const ours=name=>typeof name==='string' && (apply(has,known,[name]) || apply(test,/^(__vt|hammerhead\||%hammerhead%)/,[name]));
 const wrap=(owner,name,clean)=>{
  const descriptor=object.getOwnPropertyDescriptor(owner,name);
  if(!descriptor || typeof descriptor.value!=='function' || !descriptor.configurable)return;
  descriptor.value=new Proxy(descriptor.value,{apply(target,self,args){const result=apply(target,self,args);return args[0]===scope?clean(result):result;}});
  object.defineProperty(owner,name,descriptor);
 };
 const list=all=>{const out=[];for(let i=0;i<all.length;i++)if(!ours(all[i]))out[out.length]=all[i];return out;};
 const ownKeys=reflect.ownKeys;
 wrap(reflect,'ownKeys',list);wrap(object,'getOwnPropertyNames',list);wrap(object,'keys',list);
 wrap(object,'getOwnPropertyDescriptors',all=>{const keys=ownKeys(all);for(let i=0;i<keys.length;i++)if(ours(keys[i]))delete all[keys[i]];return all;});
}
module.exports={hideWorkerGlobals};
