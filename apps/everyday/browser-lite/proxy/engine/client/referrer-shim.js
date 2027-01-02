(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopReferrer=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // `document.referrer`, seen from inside a realm page on the native engine.
  //
  // WHAT THE BROWSER ANSWERS, MEASURED
  //
  // A realm page's referrer is the browser's own answer, and the browser is sitting on a proxy
  // URL, so it answers in realm currency. Measured through the door on Wikipedia 2026-12-30: after
  // a same-site link click the native value is the referring page's whole proxy address —
  // `https://bl-u1000-31d6….vt-proxy.example.com/<session>*<window~tab~relay>~<capability>/https://en.wikipedia.org/wiki/Ada_Lovelace`,
  // five hundred-odd characters because the session and the signed relay capability live in the
  // path — where the engine being replaced answers `https://en.wikipedia.org/wiki/Ada_Lovelace`.
  // And the document opened from Lite's own toolbar answers `https://ui.vt-proxy.example.com/`
  // here, `''` there.
  //
  // WHY THAT IS NOT MERELY UGLY
  //
  // `location.origin` answers the **site** (the location read is edited — `rewrite-js.cjs`, and the
  // entry `docs/design-decisions.md` records why it has to be), so the one test a page can do with a
  // referrer, `new URL(document.referrer).origin === location.origin` — "did I come from inside?" —
  // answers **false** on native for every internal link, and the page that branches on it treats a
  // reader arriving from the article next door as a stranger. The second cost is the token: a page
  // that logs the referrer, puts it in a query string, or truncates it to 256 characters is handling
  // a value that is mostly Lite's own session.
  //
  // THE RULE, WHICH IS LITE'S AND NOT THE ENGINE'S
  //
  // Read a proxied referrer as the page it stands for, and answer the empty string for anything
  // else. That is what Lite patched into the engine being replaced (`top-level-patch.cjs`:
  // `''` when the native referrer is not a proxied page, else its destination) and the reason there
  // is a patch to copy is a product decision: a tab is *top-level*, it was not embedded in anything,
  // and it was opened by Lite's UI rather than by a page — so it should read like a typed address.
  // Sites that read a foreign referrer as "embedded" change their chrome over it (claude.ai drops its
  // sidebar), which is a UI defect caused by an address the user never typed.
  //
  // WHY THE CLIENT CAN ANSWER IT WITHOUT ASKING THE DOOR
  //
  // The common case — an internal link, an SPA navigation, an analytics beacon — is a **full** proxy
  // URL, and the codec's reader names its destination. A cross-site referrer arrives under
  // `strict-origin-when-cross-origin` as a bare realm *origin* with no destination in it at all, and
  // the reader refuses it, so the answer is `''`. Reversing a realm host back to its origin needs the
  // registry's table (the page can digest origin→host, not host→origin), which is why this answers
  // "not one of ours, so no page" rather than guessing at the site behind it — and the old engine,
  // which has the same reader in front of the same bytes, gives the same `''`.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // A setter: `document.referrer` is read-only, the browser's accessor has no setter, and an
  // assignment in sloppy mode drops silently — so this shadows the getter and leaves the drop alone.
  // `PerformanceNavigationTiming` and the `Referer` *header*, which is the door's business
  // (`origin-policy.cjs`'s `refererSite`, converted on the way out to the site). And workers: no
  // `document`, so the report says `document.referrer` was skipped, exactly as `cookie.js` does.

  /**
   * `createReferrerShim({document, parse})`
   *
   * - `document` — the real document, whose native `referrer` getter this shadows.
   * - `parse`    — the codec's reader: proxy URL → `{destUrl}` for one of ours, `null` for anything
   *                else, which is the whole decision.
   */
  function createReferrerShim({document,parse}={}) {
    if(!document)throw new Error('the referrer shim needs a document');
    if(typeof parse!=='function')throw new Error('the referrer shim needs the codec reader');
    // The native getter, read off the prototype chain before `patch` shadows it — the rule
    // `cookie.js` and `dom-urls.js` follow: stand on what the browser has, and where the browser has
    // nothing, say so rather than defining an accessor over thin air.
    let native=null;
    for(let target=document;target&&!native;target=Object.getPrototypeOf(target)) {
      const found=Object.getOwnPropertyDescriptor(target,'referrer');
      if(found&&typeof found.get==='function')native=found;
    }
    if(!native)throw new Error('the referrer shim needs a document with a referrer accessor');

    function read() {
      const raw=native.get.call(document);
      if(!raw)return '';
      let ours=null;
      // A reader that throws would be a page that cannot read its own referrer; the empty string is
      // the same answer the rule already gives for a value that names no proxied page.
      try{ours=parse(raw);}catch{ours=null;}
      if(ours&&ours.destUrl)return ours.destUrl;
      // A page reached from another site came through Lite's toolbar; the door knows from where.
      if(shim.arrived)return shim.arrived;
      // A frame of another site is told its embedder's origin and nothing else, and the door told
      // this frame whose that is. An embed checks it before it agrees to play.
      try{const page=shim.embedder;return page&&page.original&&new URL(raw).origin===new URL(page.physical).origin?page.original+'/':'';}
      catch{return '';}
    }

    function patch(globals) {
      if(!globals||globals.document!==document)return{patched:[],skipped:['document.referrer']};
      Object.defineProperty(document,'referrer',{
        configurable:native.configurable!==false,enumerable:native.enumerable!==false,
        get(){return read();},
      });
      return{patched:['document.referrer'],skipped:[]};
    }

    // `raw` is the browser's own answer, for a test or a diagnostics panel that wants to see what
    // this shim is standing in front of.
    // `embedder` is the page around a frame of another site (`{physical, original}`). The bridge
    // fills it in from its own config, which arrives after this bundle.
    const shim={read,patch,embedder:null,arrived:'',raw:()=>native.get.call(document)};
    return shim;
  }

  return {createReferrerShim};
});
