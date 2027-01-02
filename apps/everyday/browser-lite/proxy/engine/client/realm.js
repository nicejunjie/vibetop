(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopRealm=factory();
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
  // The methods, listed apart because they are the other half of what a page does with a
  // `location`: read an address, then navigate. Both halves have to be answered by the same
  // object, which is what makes `window.location` a problem at all (`rewrite-js.cjs`).
  const LOCATION_METHODS=['assign','replace','reload'];

  function createRealm({physical=null,destination,proxy=null,navigate=null,fragment=null,base=null,live=null,site=null}={}) {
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
    // A frame the page made: `about:srcdoc` today, its parent's address after `document.open()`. The
    // browser moves it, so its address is asked for (`live`), and its cookies, its origin and the
    // requests it makes are those of the page that made it (`site`).
    const here=()=>{
      if(typeof live==='function')try{const now=live();if(now&&now!==state.href)state=new URL(now);}catch{/* the last one known */}
      return state;
    };
    const siteHref=()=>/^https?:$/.test(here().protocol)||typeof site!=='function'?state.href:site();

    const location={};
    const define=(name,read,write)=>Object.defineProperty(location,name,{enumerable:true,configurable:true,get:read,set:write||(value=>{
      throw new Error('location.'+name+' is read-only on a realm');
    })});

    define('href',()=>here().href,value=>assign(value));
    define('origin',()=>here().origin);
    // Chrome's list of the ancestors' origins, which WebKit does not have at all. Answering
    // the *shape* rather than leaving it undefined is the design: a page that feature-detects
    // with `!!location.ancestorOrigins` then goes on to spread it — and a `{length:0}` object
    // is truthy but not iterable, which threw inside Figma's boot (`Spread syntax requires
    // ...iterable[Symbol.iterator] to be a function`, measured 2026-12-30). An array answers
    // both reads, and `length === 0` is the same answer the object gave.
    define('ancestorOrigins',()=>[]);
    for(const name of['protocol','host','hostname','port','pathname','search','hash']){
      define(name,()=>here()[name],value=>{
        const next=new URL(here().href);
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
    Object.defineProperty(location,'toString',{enumerable:false,configurable:true,value:()=>here().href});
    // The type a page can ask about (`x instanceof Location`), when the browser has it.
    if(typeof Location==='function')try{Object.setPrototypeOf(location,Location.prototype);}catch{/* a plain object, as before */}

    // A navigation, which is why it asks the navigator rather than `move`: a reload of a page
    // whose address has a fragment is still a navigation, where `move` would call it a
    // same-document change.
    function reload(){
      if(!go)throw new Error('the realm has no navigator to reload '+state.href);
      go(proxied(state.href),{destination:state.href,sameDocument:false,reload:true});
    }

    // The three methods a `Location` has that are not address parts. They exist because of
    // `window.location`: that property is unforgeable, so the only way a page can be handed the
    // realm's address there is for the server to edit the read (`rewrite-js.cjs`), and an object
    // that answers `href` but not `assign` would break the page that only wanted to navigate.
    // `assign` and `replace` are the realm's own address change, keeping the browser's
    // distinction between them; `reload` refuses rather than silently doing nothing, because a
    // realm with no navigator cannot navigate.
    location.assign=value=>{assign(value);};
    location.replace=value=>{assign(value,{replace:true});};
    location.reload=()=>reload();

    // One address change, decided in the site's terms first.
    //
    // A hash change is the case that looks like a navigation and must not become one:
    // a browser keeps the document, its scroll position and its state, and a proxy
    // that re-fetched would reload the page on every `#/route` write — which for a
    // hash-routing SPA is on every link click.
    function move(next,info={}) {
      const before=here();
      // `mailto:`, `blob:`, `javascript:`: the browser's to handle, and the page may well stay where it is.
      if(go&&!/^(https?|about):$/.test(next.protocol)) {
        go(next.href,Object.assign({destination:next.href,sameDocument:false},info));
        return{navigated:true,sameDocument:false,from:before.href,to:next.href,physical};
      }
      const sameDocument=next.href.split('#')[0]===before.href.split('#')[0]&&!!(next.hash||before.hash);
      state=next;
      // The browser has to move too: it is what scrolls to the element, matches `:target`, adds the
      // history entry and fires `hashchange` — which is all a hash router listens to.
      if(sameDocument&&typeof fragment==='function')fragment(next.hash,info);
      if(sameDocument)return{navigated:false,sameDocument:true,from:before.href,to:next.href,physical};
      if(!go){state=before;throw new Error('the realm has no navigator to move to '+next.href);}
      go(proxied(next.href),Object.assign({destination:next.href,sameDocument:false},info));
      return{navigated:true,sameDocument:false,from:before.href,to:next.href,physical};
    }

    // The document's base URL in site currency, when the page has one. A `<base href>` moves
    // where every relative reference lands — measured on angular.dev (which ships
    // `<base href="/">`) at `/guide/components`: a plain browser resolves `probe.png` to
    // `/probe.png`, the engine being replaced resolves it the same way (its client keeps a
    // `urlResolver` that tracks the base element), and a resolver answering the document
    // alone built `/guide/probe.png`. `base` is a getter the bundle
    // injects (it reads the live document, so a base written after load moves this with it),
    // because this module stands DOM-free; without one, or with a document that has no base,
    // the answer is null and the document's own address resolves as before.
    function baseHref() {
      if(typeof base!=='function')return null;
      let value=null;
      try{value=base();}
      catch{return null;}
      return value?String(value):null;
    }

    // The one resolver the rest of the bundle will share: a URL as the page wrote it,
    // answered against the document's *base* when it has one and its own destination
    // otherwise. An empty value is the document
    // itself (`href=""`, `history.pushState(null,'')`), and a value a browser could
    // not place leaves the page where it is rather than throwing at the caller.
    function resolve(value,at=baseHref()||siteHref()){
      if(value===null||value===undefined||value==='')return at;
      try{return new URL(String(value),at).href;}
      catch{return at;}
    }

    /** Whether a browser could place `value` at all; `resolve` answers where the page is when not. */
    function placeable(value){
      if(value===null||value===undefined||value==='')return true;
      try{new URL(String(value),baseHref()||siteHref());return true;}catch{return false;}
    }

    // The realm's own origin, for the one question `resolve` cannot answer: is this value written *in
    // realm currency*? `physical` is the full proxy address, and a page composes out of the host alone.
    let realmOrigin=null;
    try{realmOrigin=physical?new URL(String(physical)).origin:null;}catch{realmOrigin=null;}

    // A URL written on this realm's own host is realm currency: the page read an address the rewrite
    // could not reach and wrote the door's host where the site's belongs. `window.location` is the read
    // that cannot be virtualised at runtime — the property is unforgeable, and WebKit's `Location`
    // instance keeps its `origin` non-configurable — so code the door never parsed (a script injected
    // after the document was served, an `eval`'d module) still holds `https://bl-u1000-…` as its origin.
    // Measured on YouTube 2026-12-30: the attribution transport POSTed to
    // `https://bl-u1000-…/youtubei/v1/att/log?prettyPrint=false` and the door answered 400, where the
    // engine being replaced sent `https://www.youtube.com/youtubei/v1/att/log?prettyPrint=false` and
    // heard 200. Answer the site address it stands for — this realm's origin, the value's path, query
    // and fragment. A value whose path already carries a URL is a proxy URL rather than a composed
    // address, and everything else is left exactly as written.
    function siteAddress(value){
      let next=null;
      try{next=new URL(String(value));}catch{return String(value);}
      if(realmOrigin===null||next.origin!==realmOrigin)return next.href;
      if(/:\//.test(next.pathname))return next.href;
      return new URL(siteHref()).origin+next.pathname+next.search+next.hash;
    }

    function assign(value,info={}) {
      if(!placeable(value)&&typeof DOMException==='function')throw new DOMException("'"+value+"' is not a valid URL.",'SyntaxError');
      return move(new URL(resolve(value)),info);
    }

    return {
      get destination(){return here().href;},
      /** The address whose origin this document has: its own, or for a frame without one its parent's. */
      get site(){return siteHref();},
      physical,
      location,
      resolve,
      placeable,
      baseHref,
      siteAddress,
      assign:value=>assign(value),
      replace:value=>assign(value,{replace:true}),
      reload,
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

  return {createRealm,LOCATION_PROPERTIES,LOCATION_METHODS};
});
