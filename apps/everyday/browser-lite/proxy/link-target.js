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
      if(!link||event.vtLinkSeen||event.button>1)return;
      try{Object.defineProperty(event,'vtLinkSeen',{value:true});}catch{}
      timeout(()=>{
        if(event.defaultPrevented||link.hasAttribute('download'))return;
        // Read late, as the browser does: search results set the address in their click handler, and
        // verisign.com's the target too.
        const target=(link.getAttribute('target')||link.target?.baseVal||base()).trim();
        const kind=event.button===1||event.ctrlKey||event.metaKey?NEW:kindOf(target,frameExists);
        if(!handled(kind))return;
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
    // True: the app has it, the browser must not send it too.
    function sent(form,submitter) {
      const target=(submitter?.getAttribute('formtarget')||form.getAttribute('target')||base()).trim(),kind=kindOf(target,frameExists);
      if(!handled(kind))return false;
      const method=(submitter?.getAttribute('formmethod')||form.getAttribute('method')||'get').toLowerCase();
      let url;
      try{url=new URL(resolve(submitter?.getAttribute('formaction')||form.getAttribute('action')||''));}catch{return false;}
      if(method==='get' && /^https?:$/.test(url.protocol)) {
        const query=new URLSearchParams();
        for(const [name,value] of new Data(form,submitter||undefined))query.append(name,typeof value==='string'?value:value.name);
        url.search=query.toString();run(kind,url.href,target);return true;
      }
      if(method==='post') {
        // A new tab cannot be handed a body: answer in this one.
        if(submitter?.hasAttribute('formtarget'))submitter.setAttribute('formtarget','_self');
        form.setAttribute('target','_self');
      }
      return false;
    }
    const submitted=event=>{
      const form=event.target;
      if(!event.defaultPrevented && form && form.localName==='form' && sent(form,event.submitter))event.preventDefault();
    };
    listen(window,'submit',submitted);
    // A submit event never leaves its shadow tree, but the click or key before it does.
    const trees=new WeakSet();
    const enter=event=>{
      const tree=event.composedPath?.()[0]?.getRootNode?.();
      if(tree && tree!==document && tree.host && !trees.has(tree)){trees.add(tree);listen(tree,'submit',submitted);}
    };
    listen(window,'click',enter,true);listen(window,'keydown',enter,true);
    // form.submit() makes no event at all (MSN's search box). In the tab's top frame _top and
    // _parent are the tab itself, and a browser reads the target before submit() returns.
    const forms=window.HTMLFormElement?.prototype,submit=forms?.submit;
    if(submit)forms.submit=function submit_(){
      const target=this.getAttribute('target');
      if(sent(this))return;
      const own=!/^_(top|parent)$/i.test((target||base()).trim()) || !!actions.top;
      if(!own)this.setAttribute('target','_self');
      try{return pass(submit,this,arguments);}
      finally{if(target===null)this.removeAttribute('target');else if(this.getAttribute('target')!==target)this.setAttribute('target',target);}
    };
  }
  return Object.assign(installLinkTargets,{kindOf});
});
