(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopJsHelpers=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The globals a rewritten script body names.
  //
  // WHY THEY EXIST AT ALL
  //
  // `engine/rewrite-js.cjs` turns a bare `location`, `top` or `parent` read into a call of
  // its helper, passing the read's own value in (`__vt$top(top)`). Passing the value is what
  // lets a shadowed binding survive without scope analysis: inside `function f(location)` the
  // argument is the parameter, and the helper can see that it is not the native location and
  // hand it back untouched. So the helper is where the realm's answer lives, and the rewrite
  // is only a pointer to it — and a served script is a ReferenceError until this file has run.
  //
  // WHY THE VALUE IS CHECKED IDENTITY, NOT SHAPE
  //
  // `loc(v)` swaps the realm's location in only when `v` *is* the window's own location
  // object. A shape test would rewrite a page's own `{href: …}` object handed to an eval'd
  // sink, and a page is allowed to keep a plain object it happens to call `location`.
  //
  // `top` AND `parent`: THE TAB ROOT, NOT THE SITE'S
  //
  // A realm page sits inside Lite's own frame tree, so the native `top` is the Lite shell at
  // `service.example.com` and the native `parent` is a Lite frame — neither of which the site
  // should be able to see or read. The answer is the *tab root*: the outermost window of this
  // tab's own frame tree, which the page can also reach by walking `.parent` upward. That is
  // what makes the loop that OOM'd weather.com terminate:
  // `for (o = window; o !== top; o = o.parent)`. `parent` is mapped only when this window *is*
  // the tab root, because from anywhere below the root the native parent is already a window
  // of the same tree and telling a lie about it would break frame lookups.
  //
  // HOW THE TAB ROOT IS FOUND, AND WHERE IT DEGRADES
  //
  // `location.ancestorOrigins` is a Chrome-only list of the ancestors' origins, in order, so
  // counting the leading ones that are themselves realm hosts counts the frames Lite put
  // above this one. Safari and Firefox have no such list, and there the answer is `null` and
  // every helper hands back the value it was given — a *conservative* failure: the site sees
  // Lite's real frame rather than a wrong window, which is what it saw before any of this
  // existed. Cross-origin ancestors are opaque rather than absent, so this never guesses from
  // a document the page may not read.
  //
  // The realm-host test is a prefix match on the same shape the door builds
  // (`bl-u<uid>-<hash>.<domain>`). `top-level-patch.cjs` carries the twin of this rule for the
  // engine being replaced; the two are deliberately separate implementations, because they run
  // in different clients, and each is pinned by its own tests rather than by a shared module.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // The parser. `code` runs the door's own pass over a string the page is about to execute, and
  // that pass carries acorn — so it is fetched the first time a page needs it (`loadRewriter`,
  // `bootstrap.js`) rather than shipped to every document. Without one, `code` hands the string
  // back. `moduleUrl` does no specifier normalisation beyond `new URL`: bare specifiers
  // (`import('lodash')`) have no meaning without a package map, and a wrong answer there looks
  // like a working page.

  const REALM_HOST=/^(bl-u\d+-)[^.]+(\..+)$/;
  // A realm host is `bl-u<uid>-<hash>.<domain>`; the prefix and suffix are what an ancestor
  // origin has to agree with. Module scope, because a default parameter is evaluated outside
  // the function body's scope and would not see a declaration made in there.
  function realmHostPattern(host) {
    const m=REALM_HOST.exec(String(host||''));
    return m?{prefix:m[1],suffix:m[2]}:null;
  }

  /**
   * `createJsHelpers({realm, url, globals, realmHost})`
   *
   * - `realm`    — the realm from `realm.js`; its `location` is the answer `loc` gives.
   * - `url`      — `(destination, options) => proxy URL`, the bundle's one builder, so a
   *                rewritten `import()` asks for the site through the same door as a fetch.
   * - `globals`  — the window, whose *native* `location` is what `loc` recognises. Captured
   *                here, so a later patch that replaces `window.location` cannot stop the
   *                helpers answering.
   * - `realmHost`— optional override of the realm-host shape, for a test or a deploy whose
   *                realm domain is not the default one.
   */
  function createJsHelpers({realm,url,globals,realmHost=realmHostPattern,loadRewriter=null,parse=null,frameType=null,scriptType=null,moduleText=null}={}) {
    if(!realm||!realm.location)throw new Error('the JS helpers need a realm');
    if(!globals)throw new Error('the JS helpers need a window');
    if(typeof url!=='function')throw new Error('the JS helpers need the bundle URL builder');
    // Bracket access, as in the twin patch: an engine that rewrites `window.top` must not
    // rewrite the read that is trying to find out what the native `window.top` was.
    const nativeLocation=globals['location'];
    const nativeTop=globals['top'],nativeParent=globals['parent'],nativeDocument=globals['document'];

    function isRealmOrigin(origin,realm) {
      // A realm origin is `https://<prefix><hash><suffix>` with no path.
      const text=String(origin);
      return text.indexOf('https://'+realm.prefix)===0&&text.slice(-realm.suffix.length)===realm.suffix
        &&text.slice(8).indexOf('/')===-1;
    }

    // The browser's own window behind what stands in for it: here, or in an ancestor of this origin,
    // whose `parent` is a stand-in of its making.
    function bare(window) {
      const own=unwrap(window);
      if(own!==window)return own;
      for(const made of makers) { const real=made(window);if(real!==window)return real; }
      return window;
    }
    const makers=new Set();
    function windowAbove(window) {
      const up=window===globals?nativeParent:window['parent'];
      try { if(window!==globals&&window.vibetopUnwrapWindow)makers.add(window.vibetopUnwrapWindow); } catch { /* another origin */ }
      return bare(up);
    }

    let aboveRoot;   // Lite's own window, which no page is to meet
    let tabRoot;   // memoised: `null` is an answer, not a missing cache entry
    /** The outermost window of this tab's own frame tree, or null when it cannot be known. */
    function findTabRoot() {
      if(tabRoot!==undefined)return tabRoot;
      let root=null;
      try {
        const here=nativeLocation,ancestors=here&&here.ancestorOrigins;
        let realm=realmHost(here&&here.host);
        // An empty frame (about:blank, srcdoc) has no host; the pages above it have.
        if(!realm&&ancestors&&!(here&&here.host))for(let i=0;i<ancestors.length&&!realm;i++)realm=realmHost(String(ancestors[i]).replace(/^https?:\/\//,''));
        if(ancestors&&realm) {
          // `ancestorOrigins` starts at the parent. Up to the outermost page of ours: a sandboxed
          // frame on the way says `null`, and is the tab's all the same.
          let above=0;
          for(let i=0;i<ancestors.length;i++) if(isRealmOrigin(ancestors[i],realm))above=i+1;
          let w=globals;
          for(let i=0;i<above&&w;i++)w=windowAbove(w);
          root=w||globals;
        }
      } catch { root=null; }
      tabRoot=root;
      return root;
    }

    // Where a store or a destructuring goes when its object turns out to be this window (or its
    // document): the three names are answered, everything else is the window's own. The target is a
    // plain object because a proxy may not contradict a non-configurable property of its target,
    // and `location` is exactly that.
    function standInFor(real) {
      return new Proxy({},{
        get:(_target,name)=>helpers.get(Reflect.get(real,name)),
        has:(_target,name)=>name in real,
        set(_target,name,value) {
          if(name==='location')realm.location.href=String(value);
          else Reflect.set(real,name,value);
          return true;
        },
      });
    }
    let windowStandIn=null,documentStandIn=null;

    // ANOTHER WINDOW'S LOCATION
    //
    // `frame.contentWindow.location.pathname` and `parent.location.href = '/next'` are the same
    // unforgeable property on a window that is not this one. A frame the door served has its own
    // realm, and that realm answers. One it did not (`about:blank`, a frame of another site, one
    // still on its way) has the browser's location: reads go to it, and a navigation is given the
    // proxy address, which the browser would otherwise resolve against the realm's bare host —
    // measured as `/child?3`, refused by the door with a 403.
    const unwrap=window=>typeof globals.vibetopUnwrapWindow==='function'?globals.vibetopUnwrapWindow(window):window;
    function otherWindow(object) {
      if(!object||typeof object!=='object')return null;
      const real=unwrap(object);
      try { return real!==globals&&real.window===real&&real.self===real?real:null; } catch { return null; }
    }
    const servedRealm=window=>{
      try { const client=window.__vtClient;return client&&client.realm&&client.realm.location?client.realm:null; } catch { return null; }
    };
    function navigateOther(window,value,how) {
      const written=String(value),address=realm.resolve(written);
      let framed=true;
      try { framed=window.parent!==window; } catch { /* a window that will not say is somebody's frame */ }
      const physical=/^https?:/.test(address)&&!(parse&&parse(address))?url(realm.siteAddress?realm.siteAddress(address):address,framed&&frameType?{resourceType:frameType}:undefined):written;
      if(how==='replace')window.location.replace(physical);
      else window.location.href=physical;
    }
    const standIns=new WeakMap();   // a foreign Location → what the page is handed for it
    function foreignLocation(window,native) {
      const made=new Proxy({},{
        get(_target,name) {
          if(name==='assign'||name==='replace')return value=>navigateOther(window,value,name);
          // The whole address first: one of ours stands for a site's, whichever part is asked for.
          let destination=null;
          if(typeof name==='string'&&name in ADDRESS_PARTS||name==='toString'||name===Symbol.toPrimitive) {
            const href=native.href,ours=parse&&parse(String(href));
            destination=ours&&ours.destUrl?new URL(ours.destUrl):null;
            if(name==='toString'||name===Symbol.toPrimitive)return()=>destination?destination.href:href;
            if(destination)return destination[name];
          }
          const value=Reflect.get(native,name);
          return typeof value==='function'?value.bind(native):value;
        },
        set(_target,name,value) {
          if(name==='href')navigateOther(window,value);
          else Reflect.set(native,name,value);
          return true;
        },
        has:(_target,name)=>Reflect.has(native,name),
        getPrototypeOf:()=>Object.getPrototypeOf(realm.location),
      });
      standIns.set(native,made);
      return made;
    }
    // A `Location` does not say whose it is, so the windows this one can reach are asked. Page
    // objects called `location` (a router's) leave on the prototype test.
    const notALocation=new WeakSet();
    function frameLocation(value) {
      const known=standIns.get(value);
      if(known===undefined&&(notALocation.has(value)||Object.getPrototypeOf(value)===Object.prototype))return value;
      const seen=new Set();
      const find=(window,depth)=>{
        if(!window||seen.has(window)||seen.size>200)return null;
        seen.add(window);
        try { if(window.location===value)return window; } catch { /* asked, and refused */ }
        if(depth<6)try {
          for(let i=0;i<window.length;i++){const found=find(window[i],depth+1);if(found)return found;}
        } catch { /* a window whose frames are not ours to count */ }
        return null;
      };
      let owner=null;
      try { owner=find(unwrap(nativeTop),0)||find(unwrap(globals.opener),0); } catch { /* no other window */ }
      if(!owner){if(known===undefined)notALocation.add(value);return known||value;}
      if(owner===globals)return realm.location;
      const served=servedRealm(owner);
      return served?served.location:known||foreignLocation(owner,value);
    }
    /** The object of `frame.contentWindow.location = v`, or of a destructuring from that window. */
    function frameStandIn(window,object) {
      return new Proxy({},{
        get:(_target,name)=>helpers.get(name==='location'?helpers.loc(window.location):Reflect.get(object,name)),
        has:(_target,name)=>name in object,
        set(_target,name,value) {
          if(name!=='location')return Reflect.set(object,name,value);
          const served=servedRealm(window);
          if(served)served.location.href=realm.resolve(String(value));
          else navigateOther(window,value);
          return true;
        },
      });
    }

    let rewriter;   // undefined until the first string that needs it; null when there is none
    // What makes a string worth the parser. Narrower than the door's own test on purpose: a
    // template compiler hands `new Function` bodies full of `obj[key]`, and none of them name
    // a window.
    const NAMES_A_WINDOW=/\b(?:location|top|parent|eval|import|postMessage)\b|\b(?:window|self|globalThis|document|this)\s*\[/;

    // A module the page built itself, whose own imports nobody has rewritten. The same address gives
    // the same module every time, so a rewritten copy is kept.
    const inlineModules=new Map();
    function inlineModule(address) {
      if(inlineModules.has(address))return inlineModules.get(address);
      let made=address;
      try {
        const text=moduleText?moduleText(address):null;
        if(text!==null&&/\b(?:import|export)\b/.test(text)) {
          const running=helpers.code(text,{module:true});
          if(running!==text)made=globals.URL.createObjectURL(new globals.Blob([running],{type:'text/javascript'}));
        }
      } catch { /* as written */ }
      if(made!==address)inlineModules.set(address,made);
      return made;
    }

    const helpers={
      /** A bare `location` read: the realm's, when the value is the window's own. */
      loc(value) {
        if(value===realm.location)return value;
        return value===nativeLocation?realm.location:typeof value==='object'&&value?frameLocation(value):value;
      },
      /** A bare `top` read: this tab's root, because the native one is Lite's shell. */
      top(value) {
        if(typeof value!=='object'||!value)return value;   // most are a number: `rect.top`
        const root=findTabRoot();
        return root&&bare(value)===bare(nativeTop)?ancestor(root):value;
      },
      /** A `parent` read: the root's own, whoever asks. Below the root the native parent is honest. */
      parent(value) {
        if(typeof value!=='object'||!value)return value;
        const root=findTabRoot();
        if(!root)return value;
        if(aboveRoot===undefined)aboveRoot=windowAbove(root);
        return bare(value)===aboveRoot?ancestor(root):value;
      },
      /**
       * A read whose name is only known at run time (`w[k]`): whichever of the three it was, the
       * value says so. This is in every loop a page runs over objects, so anything that is not an
       * object leaves on the first test.
       */
      get(value) {
        if(typeof value!=='object'||value===null)return value;
        if(value===nativeLocation)return realm.location;
        if(value===nativeTop)return helpers.top(value);
        if(value===nativeParent)return helpers.parent(value);
        // `frames[name]` hands out a frame's window without `contentWindow` being asked. Plain
        // objects and arrays leave first; `window` is a name any window answers with itself.
        const proto=Object.getPrototypeOf(value);
        if(proto===Object.prototype||proto===Array.prototype)return value;
        let isWindow=false;
        try { isWindow=value.window===value; } catch { /* a location or a document of another site */ }
        if(!isWindow)return value;
        const up=helpers.parent(value);   // a frame asked the tab root for its parent
        if(up!==value)return up;
        adopt(value);
        return handOut(value);
      },
      /** The object of a store or of a destructuring: this window's stand-in, or the object itself. */
      win(object) {
        if(object===globals)return windowStandIn||(windowStandIn=standInFor(globals));
        if(object&&object===nativeDocument)return documentStandIn||(documentStandIn=standInFor(nativeDocument));
        const other=otherWindow(object);
        if(other&&managed(object))return object;   // its stand-in answers for its own `location`
        return other?frameStandIn(other,object):object;
      },
      /** `location = v`: a navigation when the name is the window's. A page's own variable of a function never
       *  comes here (`rewrite-js.cjs`'s `declaredWithin`); one at the top of a script is told by what it holds. */
      ref(read,write) {
        return {
          get v() { return helpers.loc(read()); },
          set v(value) {
            let held;
            // A `let` still in its dead zone throws here and must throw on the store instead.
            try { held=read(); } catch { write(value);return; }
            if(held===nativeLocation||held===realm.location)realm.location.href=String(value);
            else write(value);
          },
        };
      },
      /** The object of `w.postMessage(…)`: a window of this origin is written to in this window's name. */
      to(object) {
        if(object===null||typeof object!=='object'||object===globals)return object;
        return postTo(object)||object;
      },
      /** A dynamic `import(specifier)`: the specifier becomes a proxy URL, or stays as it was. */
      moduleUrl(specifier,baseUrl) {
        if(typeof specifier==='function') {   // `import.meta.resolve`
          return name=>{
            const found=specifier(helpers.moduleUrl(String(name),baseUrl)),ours=parse&&parse(String(found));
            return ours&&ours.destUrl?ours.destUrl:found;
          };
        }
        // `import(new URL('./chunk.js',import.meta.url))`: converted here as the browser would, which is
        // also who reports a conversion that throws, as the rejection it is.
        if(specifier!==null&&typeof specifier==='object')try { specifier=String(specifier); } catch { return specifier; }
        if(typeof specifier!=='string'||!specifier)return specifier;
        // A bare name is a key of the import map, which only the browser can look up.
        // Anything else is an address on its own, in every spelling the URL parser forgives.
        if(!/^(?:\/|\.\.?\/)/.test(specifier))try { new URL(specifier); } catch { return specifier; }
        try {
          const absolute=new URL(specifier,String(baseUrl||realm.site||realm.destination));
          // Already a proxy address — a chunk loader that resolved once and cached the answer.
          // Handing it back untouched is what makes a second pass harmless; the rewriter has
          // its own guard against wrapping the call twice, so this is the runtime half.
          if(realmHost(absolute.host))return specifier;
          // Any other scheme is not an address the door serves. `web-mobile:entry` is a key in
          // ChatGPT's import map and only the browser can look it up. `blob:` and `data:` are modules
          // the browser already has, but what *they* import is an address like any other.
          if(/^(?:blob|data):$/.test(absolute.protocol))return inlineModule(specifier);
          if(!/^https?:$/.test(absolute.protocol))return specifier;
          return url(absolute.href,scriptType?{resourceType:scriptType}:undefined);   // spelled as the door spells an import
        } catch { return specifier; }
      },
      /** Script text the page is about to run: `eval`, `new Function`, an inline script it built. */
      code(value,{module=false}={}) {
        if(typeof value!=='string'||!(NAMES_A_WINDOW.test(value)||module&&/\bexport\b/.test(value)))return value;
        if(rewriter===undefined) {
          rewriter=null;
          try { rewriter=loadRewriter?loadRewriter():null; } catch { /* the string runs as written */ }
        }
        return rewriter?rewriter(value,Object.assign({baseUrl:realm.site||realm.destination||realm.location.href},
          module?{sourceType:'module',resolve:specifier=>helpers.moduleUrl(specifier)}:null)):value;
      },
    };

    // The same functions under the names the rewritten text uses. Two spellings because
    // the short ones are what a test or a bridge calls, and the long ones are a wire contract
    // with `rewrite-js.cjs` — so the mapping is written once, here, rather than by stripping a
    // prefix at runtime, which would silently agree with a name nobody chose.
    const named={'__vt$loc':helpers.loc,'__vt$top':helpers.top,'__vt$parent':helpers.parent,
      '__vt$get':helpers.get,'__vt$win':helpers.win,'__vt$ref':helpers.ref,
      '__vt$moduleUrl':helpers.moduleUrl,'__vt$code':helpers.code,'__vt$to':helpers.to};

    /**
     * Define the globals on `target` (the window), share them one level up, and hand them
     * to every frame the page creates from now on.
     *
     * WHY A DEFINITION ON THE WINDOW IS NOT ENOUGH
     *
     * These names are a wire contract with the server pass, so they appear in *served bytes* —
     * and bytes the door served can run in a document the door never served. GeoGebra is the
     * measured case: `web3d.nocache.js` fetches its 7.9 MB permutation as text (so the door
     * rewrites it as a script), then appends it as an inline script into a frame the page made
     * for itself — an `about:blank` iframe that then had no runtime in it, where the file died at top
     * level with `Can't find variable: __vt$loc` while the engine being replaced reported
     * nothing at all. That frame needs the names *before* the page's next statement, so the
     * bundle cannot fetch and install itself there: it has to hand them over synchronously.
     *
     * A frame that shares this window's realm finds the names on `Window.prototype` (`share`);
     * the measured one does not — WebKit gave the page-made blank document its own realm, with
     * its own prototype chain — which is why `adoptFrames` also exists. Both are conservative
     * by construction: a foreign frame gets *this* window's answers, and since neither identity
     * test in `loc`/`top`/`parent` matches a foreign window's location, it gets the value it was
     * handed. That is the same failure mode as the Safari path above — the site's script runs
     * and sees Lite's real frame — rather than Lite's absence being a ReferenceError inside the
     * site's own program.
     */
    function patch(target=globals,onAdopt) {
      if(!target)return{patched:[],skipped:JS_HELPERS.slice(),shared:[],frames:0};
      const patched=[],skipped=[];
      for(const name of JS_HELPERS) {
        try {
          Object.defineProperty(target,name,{configurable:true,enumerable:false,value:named[name]});
          patched.push(name);
        } catch { skipped.push(name); }
      }
      hideNames(target);
      return{patched,skipped,shared:share(target),frames:adoptFrames(target,onAdopt)};
    }

    /**
     * Keep Lite's names out of a page's lists of a window's properties, its own or a frame's. Salesforce's sandbox
     * (help.disneyplus.com and many other help centres) lists the window of a frame it made and puts a stand-in of
     * the page's in place of each: its own code, rewritten too, then called a helper whose stand-in calls the helper.
     */
    function hideNames(target) {
      const owners=[[target.Reflect,'ownKeys'],[target.Object,'getOwnPropertyNames']];
      for(const [owner,name] of owners)try {
        const native=owner[name];
        Object.defineProperty(owner,name,{configurable:true,writable:true,enumerable:false,value:{[name](object) {
          const found=native.apply(this,arguments);
          // Only a window has this many, so an ordinary object costs one comparison.
          return found.length>500&&found.includes('__vt$loc')?found.filter(key=>typeof key!=='string'||!key.startsWith('__vt')):found;
        }}[name]});
      } catch { /* no such thing here, as in a test's stand-in for a window */ }
    }

    /** The same names on the window's prototype, for a frame that shares this realm. */
    function share(target) {
      let proto;
      try { proto=Object.getPrototypeOf(target); } catch { return []; }
      if(!proto)return[];
      const shared=[];
      for(const name of JS_HELPERS) {
        if(Object.prototype.hasOwnProperty.call(proto,name))continue;
        // `writable`, unlike the instance: a frame that assigns to what it inherited gets its own
        // copy, rather than a strict-mode TypeError for touching a read-only inherited property.
        try {
          Object.defineProperty(proto,name,{configurable:true,enumerable:false,writable:true,value:named[name]});
          shared.push(name);
        } catch { /* a frozen or exotic global: the instance definitions still stand, as before */ }
      }
      return shared;
    }

    // Windows that refused, so WebKit does not write "Blocked a frame" once per read. One that was
    // handed over says so itself (`ADOPTED`): a frame's window object stays the same across
    // its documents while everything in it is replaced, and a list kept here called the new
    // document done — BBC's ad script then found a native `fetch` in it (2026-12-31).
    const refused=typeof WeakSet==='function'?new WeakSet():null;

    // What else a frame the page made for itself needs, once per window. `js-helpers` does not
    // know what the hook installs (`bootstrap.js` passes the network sinks, and knows nothing
    // about them here) — it only knows that the read below is the one moment before the page can
    // run anything inside that frame, so it is the moment to hand anything over.
    let frameHook=null;

    /** Give a window the names, leaving any it already has — including its own realm's. */
    // `message-shim.js`'s: the window as this document is to hold it, and whether Lite drives it.
    let handOut=value=>value,managed=()=>false,postTo=()=>null,ancestor=value=>value;
    function adopt(target) {
      if(!target||typeof target!=='object')return target;
      if(refused&&refused.has(target))return target;
      try { if(Object.prototype.hasOwnProperty.call(target,ADOPTED))return target; }
      catch { if(refused)refused.add(target);return target; }
      // First: a frame with a runtime of its own has the names in its own terms.
      if(frameHook)try { frameHook(target); } catch { /* the names below are the least a frame needs */ }
      for(const name of JS_HELPERS) {
        try {
          if(typeof target[name]!=='undefined')continue;
          Object.defineProperty(target,name,{configurable:true,enumerable:false,value:named[name]});
        } catch { break; }   // a window we may not touch: the ones already set still stand
      }
      try { Object.defineProperty(target,ADOPTED,{configurable:true,value:true}); } catch { /* and is asked again */ }
      return target;
    }

    /**
     * Patch the two getters a page has to read before it can run a script inside a frame it
     * created, and adopt whatever window each hands back (`contentDocument`'s `defaultView`).
     * `onAdopt`, given once, is called with each window the page reaches — the hook is here
     * because the hook point is: the read is the only door into that frame, and it happens
     * before the page's next statement, which is early enough for a sink to be in place when the
     * frame's own script or `fetch` runs.
     *
     * The read is the moment worth hooking: the page cannot reach the frame's document without
     * it, so the names are in place before the first script is appended — which is what the
     * synchronous `appendChild` of an inline script needs. `HTMLFrameElement` is included
     * because a frameset page's frames are made the same way, and a getter that is missing or
     * non-configurable (a browser that moved it) is skipped rather than fatal.
     */
    function adoptFrames(target,onAdopt) {
      if(typeof onAdopt==='function')frameHook=onAdopt;
      let patched=0;
      for(const iface of [target.HTMLIFrameElement,target.HTMLFrameElement]) {
        const proto=iface&&iface.prototype;
        if(!proto)continue;
        for(const name of ['contentWindow','contentDocument']) {
          let own=null;
          try { own=Object.getOwnPropertyDescriptor(proto,name); } catch { continue; }
          if(!own||!own.get||!own.configurable)continue;
          const get=own.get;
          try {
            Object.defineProperty(proto,name,{configurable:true,enumerable:own.enumerable,
              get() {
                // The page gets exactly what the native getter answers — a window, or a
                // document, or null — and the adoption is a side effect of the look, never a
                // substitution: a page that reads `contentDocument.body` must not find a window.
                const value=get.call(this);
                adopt(name==='contentWindow'?value:value&&value.defaultView);
                return value;
              }});
            patched++;
          } catch { /* an unpatchable prototype: the frame keeps its ReferenceError, as before */ }
        }
      }
      return patched;
    }

    return Object.assign({patch,adopt,handWindowsOut(fn,isManaged,to,up) { handOut=fn;managed=isManaged;if(to)postTo=to;if(up)ancestor=up; },findTabRoot,nativeLocation,named},helpers);
  }

  const ADOPTED='__vt$adopted';
  const ADDRESS_PARTS={href:1,origin:1,protocol:1,host:1,hostname:1,port:1,pathname:1,search:1,hash:1};
  const JS_HELPERS=['__vt$loc','__vt$top','__vt$parent','__vt$get','__vt$win','__vt$ref','__vt$moduleUrl','__vt$code','__vt$to'];

  return {createJsHelpers,JS_HELPERS,REALM_HOST};
});
