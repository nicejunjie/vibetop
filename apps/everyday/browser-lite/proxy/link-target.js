(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopInstallLinkTargets=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // Where a clicked link or submitted form goes when that is not its own frame.
  // The tab's sandbox allows neither popups nor leaving the tab, so the browser
  // drops all of these silently: a new tab (target=_blank, <base target>, a
  // window name nobody has, ctrl/middle click), and _top/_parent from an
  // embedded frame. Do what the browser would have done, by asking the app.
  //
  // The page decides first: its handlers may cancel the click, so act after the
  // event is over. The browser's own attempt is refused by the sandbox anyway.
  const NEW='new',SELF='self';
  function kindOf(target,frameExists) {
    const name=String(target||'').trim(),lower=name.toLowerCase();
    if(!name||lower==='_self')return SELF;
    if(lower==='_top'||lower==='_parent')return lower.slice(1);
    if(lower==='_blank')return NEW;
    return frameExists(name)?SELF:'named';
  }
  function linkOf(event) {
    // composedPath sees into shadow trees; event.target stops at their host.
    for(const node of event.composedPath?event.composedPath():[event.target])
      if(node && node.nodeType===1 && /^(a|area)$/i.test(node.localName) && node.hasAttribute('href'))return node;
    return null;
  }
  // actions: {tab(url), named(url,name), top(url), parent(url)}. A top frame of
  // the tab handles _top/_parent itself (client-bridge.js) and passes neither.
  function installLinkTargets({window,document,listen,timeout,resolve,actions,FormData:Data}) {
    const base=()=>document.querySelector('base[target]')?.target||'';
    function frameExists(name) {
      if(window.name===name)return true;
      for(const frame of document.querySelectorAll('iframe[name],frame[name]'))if(frame.name===name)return true;
      try{return window.parent!==window && !!window.parent[name]&&window.parent[name].window===window.parent[name];}catch{return false;}
    }
    const run=(kind,url,name)=>{if(kind===NEW)actions.tab(url);else if(kind==='named')actions.named(url,name);else actions[kind]?.(url);};
    const handled=kind=>kind===NEW||kind==='named'||!!actions[kind];
    function clicked(event,link=linkOf(event)) {
      if(!link||event.vtLinkSeen||link.hasAttribute('download')||event.button>1)return;
      const target=(link.getAttribute('target')||link.target?.baseVal||base()).trim();
      const kind=event.button===1||event.ctrlKey||event.metaKey?NEW:kindOf(target,frameExists);
      if(!handled(kind))return;
      try{Object.defineProperty(event,'vtLinkSeen',{value:true});}catch{}
      timeout(()=>{
        if(event.defaultPrevented)return;
        // Read late: search results set the address in their click handler.
        const href=typeof link.href==='string'?link.href:link.href?.baseVal||link.getAttribute('href');
        let url;try{url=resolve(href);}catch{return;}
        if(/^https?:/i.test(url))run(kind,url,target);
      });
    }
    listen(document,'click',event=>clicked(event),true);
    listen(document,'auxclick',event=>{if(event.button===1)clicked(event);},true);
    // a=document.createElement('a'); a.target='_blank'; a.click(): no document
    // ever sees that click.
    const proto=window.HTMLElement?.prototype,click=proto?.click,pass=Reflect.apply;
    if(click)proto.click=function click_(){
      if(/^(a|area)$/i.test(this.localName||'') && !this.isConnected && this.hasAttribute('href'))listen(this,'click',event=>clicked(event,this),{once:true});
      return pass(click,this,arguments);
    };
    listen(window,'submit',event=>{
      const form=event.target,submitter=event.submitter;
      if(event.defaultPrevented||!form||form.localName!=='form')return;
      const target=(submitter?.getAttribute('formtarget')||form.getAttribute('target')||base()).trim(),kind=kindOf(target,frameExists);
      if(!handled(kind))return;
      const method=(submitter?.getAttribute('formmethod')||form.getAttribute('method')||'get').toLowerCase();
      let url;
      try{url=new URL(resolve(submitter?.getAttribute('formaction')||form.getAttribute('action')||''));}catch{return;}
      if(method==='get' && /^https?:$/.test(url.protocol)) {
        const query=new URLSearchParams();
        for(const [name,value] of new Data(form,submitter||undefined))query.append(name,typeof value==='string'?value:value.name);
        url.search=query.toString();event.preventDefault();run(kind,url.href,target);
      }else if(method==='post') {
        // A new tab cannot be handed a body: answer in this one.
        if(submitter?.hasAttribute('formtarget'))submitter.setAttribute('formtarget','_self');
        form.setAttribute('target','_self');
      }
    });
  }
  return Object.assign(installLinkTargets,{kindOf});
});
