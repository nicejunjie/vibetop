(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopCreateRealm=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The realm, seen from inside the page: the first piece of the native engine's
  // client bundle (`engine/client/`), which is what replaces the old engine's 590 KB
  // in-page sandbox.
  //
  // WHAT IT IS FOR
  //
  // A realm host is one site's address for the duration of a session: the browser's
  // physical origin is `bl-u1000-<32hex>.vt-proxy…`, and the document it carries
  // *is* `https://site.example/a/b?x=1#frag` as far as that document is concerned.
  // Everything the page reads or writes about where it is has to be answered in the
  // site's terms and translated into the proxy's — and the translation runs one way
  // only: a page must never see a realm host, because a SPA router that finds
  // `bl-…` in `location.hostname` writes it into links, auth callbacks and next-turn
  // URLs, and the site then redirects to an address that does not exist.
  //
  // WHY IT IS A FACTORY AND NOT A MODULE
  //
  // There is no build step. The bundle is assembled by concatenating these files, so
  // each is a factory that also exports itself to `module.exports` when Node is
  // holding it — the shape `extra-url-attrs.js` set, and the reason the same code can
  // be tested with `node --test` and shipped to a browser unmodified.
  //
  // WHAT IS DELIBERATELY NOT HERE YET
  //
  // `history.pushState` (a same-document address change has to be *recorded* as one,
  // in the tab's history, and not merely applied — `record` is the half it will call),
  // DOM URL properties (`a.href`, `img.src`, and `getAttribute`, which the native
  // engine leaves holding the proxy URL), `fetch`/`XMLHttpRequest`, and
  // `document.cookie`. `resolve` is exposed because those all need it and none of them
  // is written yet.

  // The surface a `location` object has, so a test can assert the realm answers all
  // of it rather than the handful that was convenient to write.
  const LOCATION_PROPERTIES=['href','origin','protocol','host','hostname','port','pathname','search','hash'];

  function createRealm({physical=null,destination,proxy=null,navigate=null}={}) {
    if(typeof destination!=='string'||!destination)throw new Error('a realm needs the destination URL it stands for');
    let state;
    try{state=new URL(destination);}
    catch{throw new Error('the realm destination is not a URL: '+JSON.stringify(destination));}
    // The gateway owns the session, the realm host and the window, so it hands down
    // the builder rather than having this one derive them from a URL it cannot read
    // back. Without one, a read-only realm is still useful (the page sees the right
    // address) and a write says so instead of silently doing nothing.
    const proxied=typeof proxy==='function'?proxy:()=>{throw new Error('the realm has no proxy-URL builder yet');};
    let go=typeof navigate==='function'?navigate:null;

    const location={};
    const define=(name,read,write)=>Object.defineProperty(location,name,{enumerable:true,configurable:true,get:read,set:write||(value=>{
      throw new Error('location.'+name+' is read-only on a realm');
    })});

    define('href',()=>state.href,value=>assign(value));
    define('origin',()=>state.origin);
    define('ancestorOrigins',()=>({length:0}));
    for(const name of['protocol','host','hostname','port','pathname','search','hash']){
      define(name,()=>state[name],value=>{
        const next=new URL(state.href);
        // `location.search='?a=1'`, `'?a=1'` and `'a=1'` all mean the same thing in a
        // browser, and a framework that writes one of them is not wrong.
        if(name==='search'&&value&&!/^[?#]/.test(String(value)))value='?'+value;
        try{next[name]=value;}
        catch{throw new Error('location.'+name+' rejected '+JSON.stringify(String(value)));}
        move(next);
      });
    }
    // A `location` is a string as far as a page is concerned: `'' + location`,
    // `String(location)` and `location + ''` all have to be the site's address.
    Object.defineProperty(location,'toString',{enumerable:false,configurable:true,value:()=>state.href});

    // One address change, decided in the site's terms first.
    //
    // A hash change is the case that looks like a navigation and must not become one:
    // a browser keeps the document, its scroll position and its state, and a proxy
    // that re-fetched would reload the page on every `#/route` write — which for a
    // hash-routing SPA is on every link click.
    function move(next,info={}) {
      const before=state;
      const sameDocument=next.href.split('#')[0]===before.href.split('#')[0]&&!!(next.hash||before.hash);
      state=next;
      if(sameDocument)return{navigated:false,sameDocument:true,from:before.href,to:next.href,physical};
      if(!go){state=before;throw new Error('the realm has no navigator to move to '+next.href);}
      go(proxied(next.href),Object.assign({destination:next.href,sameDocument:false},info));
      return{navigated:true,sameDocument:false,from:before.href,to:next.href,physical};
    }

    // The one resolver the rest of the bundle will share: a URL as the page wrote it,
    // answered against the document's *destination*. An empty value is the document
    // itself (`href=""`, `history.pushState(null,'')`), and a value a browser could
    // not place leaves the page where it is rather than throwing at the caller.
    function resolve(value,base=state.href){
      if(value===null||value===undefined||value==='')return base;
      try{return new URL(String(value),base).href;}
      catch{return base;}
    }

    function assign(value,info={}) {
      return move(new URL(resolve(value)),info);
    }

    return {
      get destination(){return state.href;},
      physical,
      location,
      resolve,
      assign:value=>assign(value),
      replace:value=>assign(value,{replace:true}),
      reload(){
        if(!go)throw new Error('the realm has no navigator to reload '+state.href);
        // Deliberately not `move`: a reload of a page whose address has a fragment is
        // still a navigation, where `move` would call it a same-document change.
        go(proxied(state.href),{destination:state.href,sameDocument:false,reload:true});
      },
      // A same-document address change, applied without leaving the document. This is
      // the half `history.pushState` needs; recording it in the tab's history is the
      // half that belongs to the bridge, and is not written yet.
      //
      // Its rule is not `move`'s. `move` asks what a browser would do with a
      // *navigation* (stay only if the document is the same), while `record` answers
      // what a browser does with `pushState` (stay, always — the address may move to
      // another path or query, and only another origin is refused, with a
      // SecurityError it is the bridge's job to raise).
      record(value){
        const next=new URL(resolve(value));
        const sameDocument=next.origin===state.origin;
        state=next;
        return{navigated:false,sameDocument,physical};
      },
      // The bridge needs the realm before it can wire a navigation to it, so the
      // navigator is settable. Returns the previous one, as a hook should.
      navigator(handler){
        const previous=go;
        go=typeof handler==='function'?handler:null;
        return previous;
      },
    };
  }

  return {createRealm,LOCATION_PROPERTIES};
});
