(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopJsHelpers=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // The five globals a rewritten script body names.
  //
  // WHY THEY EXIST AT ALL
  //
  // `engine/rewrite-js.cjs` turns a bare `location`, `top` or `parent` read into a call of
  // its helper, passing the read's own value in (`__vt$top(top)`). Passing the value is what
  // lets a shadowed binding survive without scope analysis: inside `function f(location)` the
  // argument is the parameter, and the helper can see that it is not the native location and
  // hand it back untouched. So the helper is where the realm's answer lives, and the rewrite
  // is only a pointer to it — which means the rewrite is a syntax error waiting to happen
  // until this file has run. That is why the server does not rewrite scripts yet.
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
  // `code` returns its argument untouched. A page has no parser — the whole reason
  // `rewrite-js.cjs` vendors one is that a scanner cannot tell a regex from a division — so
  // the client cannot rewrite an `eval`'d string, and `__vt$code(x)` is the named seam where
  // that would hang rather than a promise this file makes. `moduleUrl` does no specifier
  // normalisation beyond `new URL`: bare specifiers (`import('lodash')`) have no meaning
  // without a package map, and a wrong answer there looks like a working page.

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
  function createJsHelpers({realm,url,globals,realmHost=realmHostPattern}={}) {
    if(!realm||!realm.location)throw new Error('the JS helpers need a realm');
    if(!globals)throw new Error('the JS helpers need a window');
    if(typeof url!=='function')throw new Error('the JS helpers need the bundle URL builder');
    // Bracket access, as in the twin patch: an engine that rewrites `window.top` must not
    // rewrite the read that is trying to find out what the native `window.top` was.
    const nativeLocation=globals['location'];

    function isRealmOrigin(origin,realm) {
      // A realm origin is `https://<prefix><hash><suffix>` with no path.
      const text=String(origin);
      return text.indexOf('https://'+realm.prefix)===0&&text.slice(-realm.suffix.length)===realm.suffix
        &&text.slice(8).indexOf('/')===-1;
    }

    let tabRoot;   // memoised: `null` is an answer, not a missing cache entry
    /** The outermost window of this tab's own frame tree, or null when it cannot be known. */
    function findTabRoot() {
      if(tabRoot!==undefined)return tabRoot;
      let root=null;
      try {
        const here=nativeLocation,ancestors=here&&here.ancestorOrigins,realm=realmHost(here&&here.host);
        if(ancestors&&realm) {
          // Counting the realm-hosted ancestors rather than stopping at the first non-realm one
          // is deliberate: it is the same answer when Lite's frames are contiguous (they are),
          // and it does not bet the page on which end of the tree `ancestorOrigins` starts at.
          let above=0;
          for(let i=0;i<ancestors.length;i++) if(isRealmOrigin(ancestors[i],realm))above++;
          let w=globals;
          for(let i=0;i<above&&w;i++)w=w['parent'];
          root=w||globals;
        }
      } catch { root=null; }
      tabRoot=root;
      return root;
    }

    const helpers={
      /** A bare `location` read: the realm's, when the value is the window's own. */
      loc(value) {
        if(value===realm.location)return value;
        return value===nativeLocation?realm.location:value;
      },
      /** A bare `top` read: this tab's root, because the native one is Lite's shell. */
      top(value) {
        const root=findTabRoot();
        return root&&value===globals['top']?root:value;
      },
      /** A bare `parent` read, but only from the root — below it the native parent is honest. */
      parent(value) {
        const root=findTabRoot();
        return root&&globals===root&&value===globals['parent']?root:value;
      },
      /** A dynamic `import(specifier)`: the specifier becomes a proxy URL, or stays as it was. */
      moduleUrl(specifier,baseUrl) {
        if(typeof specifier!=='string'||!specifier)return specifier;
        try {
          const absolute=new URL(specifier,String(baseUrl||realm.destination));
          // Already a proxy address — a chunk loader that resolved once and cached the answer.
          // Handing it back untouched is what makes a second pass harmless; the rewriter has
          // its own guard against wrapping the call twice, so this is the runtime half.
          if(realmHost(absolute.host))return specifier;
          return url(absolute.href);
        } catch { return specifier; }
      },
      /** An `eval`/`new Function` body: the seam, not yet a rewrite. */
      code(value) { return value; },
    };

    // The same five functions under the names the rewritten text uses. Two spellings because
    // the short ones are what a test or a bridge calls, and the long ones are a wire contract
    // with `rewrite-js.cjs` — so the mapping is written once, here, rather than by stripping a
    // prefix at runtime, which would silently agree with a name nobody chose.
    const named={'__vt$loc':helpers.loc,'__vt$top':helpers.top,'__vt$parent':helpers.parent,
      '__vt$moduleUrl':helpers.moduleUrl,'__vt$code':helpers.code};

    /**
     * Define the five globals on `target` (the window), share them one level up, and hand them
     * to every frame the page creates from now on.
     *
     * WHY A DEFINITION ON THE WINDOW IS NOT ENOUGH
     *
     * These names are a wire contract with the server pass, so they appear in *served bytes* —
     * and bytes the door served can run in a document the door never served. GeoGebra is the
     * measured case: `web3d.nocache.js` fetches its 7.9 MB permutation as text (so the door
     * rewrites it as a script), then appends it as an inline script into a frame the page made
     * for itself — an `about:blank` iframe with no runtime in it, where the file died at top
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
      return{patched,skipped,shared:share(target),frames:adoptFrames(target,onAdopt)};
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

    // Frames this bundle has already handed over, so a page that reads `iframe.contentWindow`
    // in a loop does not pay five cross-window property reads per iteration. A `WeakSet`
    // because the frame, not this bundle, decides when it is gone.
    const adopted=typeof WeakSet==='function'?new WeakSet():null;

    // What else a frame the page made for itself needs, once per window. `js-helpers` does not
    // know what the hook installs (`bootstrap.js` passes the network sinks, and knows nothing
    // about them here) — it only knows that the read below is the one moment before the page can
    // run anything inside that frame, so it is the moment to hand anything over.
    let frameHook=null;

    /** Give a window the names, leaving any it already has — including its own realm's. */
    function adopt(target) {
      if(!target||typeof target!=='object')return target;
      if(adopted&&adopted.has(target))return target;
      for(const name of JS_HELPERS) {
        try {
          if(typeof target[name]!=='undefined')continue;
          Object.defineProperty(target,name,{configurable:true,enumerable:false,value:named[name]});
        } catch { break; }   // a window we may not touch: the ones already set still stand
      }
      if(adopted)adopted.add(target);
      // The page gets the window the native getter answered whether the hook liked it or not, so
      // a sink that cannot install itself in a foreign realm (a cross-origin window throws on the
      // first property read) costs that frame its sinks, not the page its `contentWindow`.
      if(frameHook)try { frameHook(target); } catch { /* the frame keeps its own runtime */ }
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

    return Object.assign({patch,adopt,findTabRoot,nativeLocation,named},helpers);
  }

  const JS_HELPERS=['__vt$loc','__vt$top','__vt$parent','__vt$moduleUrl','__vt$code'];

  return {createJsHelpers,JS_HELPERS,REALM_HOST};
});
