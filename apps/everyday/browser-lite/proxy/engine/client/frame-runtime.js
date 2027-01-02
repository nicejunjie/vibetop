(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else {
    root.vibetopFrameRuntime=factory();
    // First in the bundle: a document served into a frame whose blank window was given a runtime
    // may run in that very window, and everything after this line reads the browser's originals.
    root.vibetopFrameRuntime.reset(root);
  }
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // Frames the door never served: `about:blank`, `srcdoc`, `document.write`.
  //
  // Their scripts are rewritten like any other, so they need what a served document's scripts need.
  // The parent has it all in memory and shares their origin, so it installs it: no request, and in
  // place before the page's next statement. A frame that may not see its parent (sandboxed without
  // `allow-same-origin`) loads the bundle itself, in the first script of its document.
  //
  // WHY AN INSTALL CAN BE TAKEN BACK
  //
  // A browser hands the initial blank window on to the document that loads into it when both are of
  // one origin (measured in Chromium and WebKit: a property set on `contentWindow` right after
  // `appendChild` is still there after `src` has loaded). That document brings its own runtime,
  // whose "originals" would then be this one's wrappers, calling each other for ever.

  const KEY='__vt$frame';
  // Before `js-helpers.js` hides Lite's own names from it: those are what has to be taken back.
  const allKeys=Reflect.ownKeys;
  // Every interface a shim patches; `check-frames.py` compares a window that was given a runtime and
  // had it taken back with an untouched one, so a missing name fails there.
  const INTERFACES=['Function','Window','EventTarget','Node','Element','Document','DocumentFragment','ShadowRoot','Attr','NamedNodeMap','Range','DOMParser',
    'XMLSerializer','History','Navigator','XMLHttpRequest','XMLHttpRequestEventTarget','Request','Response','MessageEvent','HashChangeEvent',
    'PerformanceEntry','PerformanceResourceTiming','PerformanceNavigationTiming','PerformanceObserverEntryList','Performance','StyleSheet','CSSStyleSheet','CSSStyleDeclaration','CharacterData','CSSRule','CSSStyleRule',
    'CSSGroupingRule','FontFace','EventSource','WebSocket','Worker','SharedWorker','HTMLElement','SVGElement','SVGAnimatedString','URL',
    'HTMLAnchorElement','HTMLAreaElement','HTMLBaseElement','HTMLLinkElement','HTMLImageElement','HTMLSourceElement','HTMLTrackElement',
    'HTMLScriptElement','HTMLStyleElement','HTMLFrameElement','HTMLIFrameElement','HTMLEmbedElement','HTMLObjectElement','HTMLMediaElement',
    'HTMLVideoElement','HTMLAudioElement','HTMLInputElement','HTMLButtonElement','HTMLFormElement','HTMLMetaElement','HTMLHtmlElement'];

  function snapshot(win) {
    const saved=[];
    const keep=target=>{if(target)saved.push([target,Object.getOwnPropertyDescriptors(target)]);};
    keep(win);keep(win.document);keep(win.Document);
    for(const name of INTERFACES)keep(win[name]&&win[name].prototype);
    return saved;
  }
  const same=(a,b)=>!!a&&!!b&&a.value===b.value&&a.get===b.get&&a.set===b.set;
  /** `[target, key, the original, ours]` for everything an install changed. */
  function changes(before,after) {
    const made=[];
    before.forEach(([target,held],at)=>{
      const now=after[at][1];
      for(const key of allKeys(now))if(!same(now[key],held[key]))made.push([target,key,held[key],now[key]]);
    });
    return made;
  }
  function restore(made) {
    for(const [target,key,original,ours] of made)try {
      if(!same(Object.getOwnPropertyDescriptor(target,key),ours))continue;   // the page has replaced it since
      if(original)Object.defineProperty(target,key,original);else delete target[key];
    } catch { /* not configurable: it was never ours */ }
  }

  /** Take back what `mark` recorded; a window nobody gave a runtime is left alone. */
  function reset(win) {
    const held=win&&Object.prototype.hasOwnProperty.call(win,KEY)?win[KEY]:null;
    if(held){delete win[KEY];delete win['__vt$adopted'];held.undo();}
  }
  /** Run `install`, which patches `win`, so that `reset` can take it back. */
  function installed(win,install) {
    const before=snapshot(win);
    let made=[];
    try { return install(); }
    finally {
      made=changes(before,snapshot(win));
      Object.defineProperty(win,KEY,{configurable:true,enumerable:false,value:{document:win.document,undo:()=>restore(made)}});
    }
  }
  const marked=win=>Object.prototype.hasOwnProperty.call(win,KEY)&&win[KEY].document===win.document;

  /**
   * The first script of a document written into a frame. `loaders` are the bundle's scripts for a
   * frame that has to fetch them; `document.write` keeps them ahead of everything that follows.
   */
  const MARK='data-vt-frame';
  function starter(loaders,{served=false}={}) {
    const tags=loaders.map(address=>'<script '+MARK+' src="'+String(address).replace(/&/g,'&amp;').replace(/"/g,'&quot;')+'"></script>').join('');
    return '<script '+MARK+'>(function(s){try{if('+(served?'self.__vtClient':'self.__vtClient||parent.__vtClient.adoptFrame(self)')+')return}catch(e){}finally{s.remove()}'
      +'document.write('+JSON.stringify(tags).replace(/</g,'\\u003c')+')})(document.currentScript)</script>';
  }
  /**
   * What a frame that sees nobody loads. The door's cookie does not travel with what such a frame
   * asks for, so the addresses carry the tab's own capability, as every rewritten address does.
   */
  function frameLoaders({origin,document,windowId,paths,parent=origin}) {
    const cap=String(windowId||'').split('~')[2]||'';
    const own=path=>origin+path+(path.includes('?')?'&':'?')+'cap='+encodeURIComponent(cap);
    return [own('/__vt/engine/config.js'),own(paths.client),
      own('/__vt/client.js?'+new URLSearchParams({document,nested:'1',parent,windowId:String(windowId||'')})),own(paths.bridge)];
  }
  const STARTER=new RegExp('<script '+MARK+'[^>]*>[^]*?</script>','g');
  const withoutStarter=html=>html.indexOf(MARK)<0?html:html.replace(STARTER,'');

  /** Where a script goes to run first without changing how the document is read. */
  function spliceFirst(html,text) {
    const lead=/^(?:\ufeff|\s|<!--[^]*?-->)*<!doctype[^>]*>/i.exec(html);
    let at=lead?lead[0].length:0;
    const tag=/^(?:\s|<!--[^]*?-->)*<(?:html|head)(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*>/i;
    for(let found=tag.exec(html.slice(at));found;found=tag.exec(html.slice(at)))at+=found[0].length;
    return html.slice(0,at)+text+html.slice(at);
  }

  return {reset,installed,marked,snapshot,changes,starter,frameLoaders,withoutStarter,spliceFirst,INTERFACES,KEY};
});
