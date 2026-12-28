(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopCreateCookieStore=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The browser's own cookieStore writes to the realm host, not to the site's
  // jar. Sites now use it without a check (every browser has it): Airbnb's
  // results threw and lost their map. Same interface over document.cookie,
  // which the engine already keeps in the site's jar.
  return function createCookieStore({document,EventTarget,Event,prototype}) {
    const list=()=>document.cookie.split('; ').filter(Boolean).map(pair=>{const at=pair.indexOf('=');
      return at<0?{name:'',value:pair}:{name:pair.slice(0,at),value:pair.slice(at+1)};});
    const wanted=query=>typeof query==='object' && query!==null?query.name:query===undefined?undefined:String(query);
    const matching=query=>{const name=wanted(query);return name===undefined?list():list().filter(c=>c.name===String(name));};
    const store=new EventTarget();
    if(prototype)Object.setPrototypeOf(store,prototype);
    const own=that=>{if(that!==store)throw new TypeError('Illegal invocation');};
    let handler=null;
    function changed(changedList,deletedList) {
      const event=Object.assign(new Event('change'),{changed:changedList,deleted:deletedList});
      if(typeof handler==='function')handler.call(store,event);
      store.dispatchEvent(event);
    }
    function write(options) {
      const name=String(options.name??''),value=String(options.value??'');
      if(/[;\u0000-\u0008\u000a-\u001f\u007f]/.test(name+value) || name.includes('='))throw new TypeError('Invalid cookie');
      const parts=[name+'='+value,'Path='+(options.path??'/'),'Secure','SameSite='+(options.sameSite??'strict')];
      if(options.domain)parts.push('Domain='+options.domain);
      if(options.expires!=null)parts.push('Expires='+new Date(Number(options.expires)).toUTCString());
      if(options.partitioned)parts.push('Partitioned');
      document.cookie=parts.join('; ');
    }
    const methods={
      async get(query) {
        own(this);
        if(query===undefined || typeof query==='object' && !Object.keys(query||{}).length)throw new TypeError('A cookie name is required');
        return matching(query)[0]??null;
      },
      async getAll(query) {own(this);return matching(query);},
      async set(first,value) {
        own(this);
        const options=typeof first==='object' && first!==null?first:{name:first,value};
        write(options);changed([{name:String(options.name),value:String(options.value)}],[]);
      },
      async delete(query) {
        own(this);
        const options=typeof query==='object' && query!==null?query:{name:query};
        const existed=matching(String(options.name)).length;
        write({...options,value:'',expires:0});
        if(existed)changed([],[{name:String(options.name),value:undefined}]);
      }
    };
    // On the prototype: Notion and YouTube call CookieStore.prototype.getAll.call(cookieStore).
    const holder=prototype||store;
    for(const [name,value] of Object.entries(methods))Object.defineProperty(holder,name,{value,configurable:true,enumerable:true,writable:true});
    Object.defineProperty(holder,'onchange',{enumerable:true,configurable:true,get:()=>handler,set(value){handler=typeof value==='function'?value:null;}});
    return store;
  };
});
