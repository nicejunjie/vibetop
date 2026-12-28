'use strict';
// Ways of giving a page code or markup that the engine (2024) does not know.
// Whatever goes through them reached the page unrewritten, so its addresses
// and `location` were the realm's own:
//  - a <script>'s own textContent and innerText. Trusted Types gave
//    HTMLScriptElement accessors of its own (Chrome, Safari 26), which hide the
//    ones the engine replaces on Node and HTMLElement;
//  - Trusted Types objects. The engine rewrites strings only, and a
//    TrustedScript is an object: Salesforce evals all its code that way;
//  - shadowRoot.innerHTML, setHTMLUnsafe, setHTML, getHTML, parseHTMLUnsafe
//    and parseHTML.
const fs=require('node:fs');
const MARKER='/* vt-html-sinks */';

// The string inside a Trusted Types object; anything else is returned as it is.
// Lite sends pages no Trusted Types policy, so the sinks accept the string.
function createPlainText(scope) {
  const apply=Reflect.apply,readers=[];
  for(const name of ['TrustedScript','TrustedHTML','TrustedScriptURL'])
    if(typeof scope[name]==='function'&&scope[name].prototype)readers.push(scope[name].prototype.toString);
  return function(value) {
    if(value===null||typeof value!=='object')return value;
    for(const read of readers)try{return apply(read,value,[]);}catch{}
    return value;
  };
}

// Runs inside WindowSandbox.attach, for each window; `tools` are the engine's own.
function installHtmlSinks(sandbox,tools) {
  const {native,overrideDescriptor,overrideFunction,processHtml,cleanUpHtml,contextKey}=tools;
  const w=sandbox.window,own=Object.getOwnPropertyDescriptor,script=w.HTMLScriptElement.prototype;
  // What the page wrote, for reading it back: rewriting cannot be undone.
  const written=new WeakMap();
  const nativeText=node=>native.scriptTextGetter.call(node);
  for(const [name,Base] of [['text',null],['textContent',w.Node],['innerText',w.HTMLElement]]) {
    const base=own(Base?Base.prototype:script,name);
    if(!own(script,name)||!base)continue;
    overrideDescriptor(script,name,{
      getter:function(){
        const kept=written.get(this);
        return kept&&kept.result===nativeText(this)?kept.source:base.get.call(this);
      },
      setter:function(value){
        base.set.call(this,value);
        written.set(this,{source:value===null&&name!=='text'?'':String(value),result:nativeText(this)});
      },
    });
  }
  const changed=node=>sandbox.nodeSandbox.processNodes(node);
  const rewrite=(node,html)=>processHtml(String(html),{parentTag:node.tagName||'div',processedContext:node[contextKey]});
  // A <template> keeps its children where the rewriter does not look. That is
  // right for a template (its clones are rewritten), but these templates become
  // shadow roots as they are.
  const shadows=(html,whole)=>{
    if(!/shadowrootmode/i.test(html))return html;
    const blank=native.createHTMLDocument.call(w.document.implementation,'');
    const holder=whole?native.DOMParserParseFromString.call(new w.DOMParser(),html,'text/html').documentElement:native.createElement.call(blank,'div');
    if(!whole)native.elementInnerHTMLSetter.call(holder,html);
    for(const template of native.elementQuerySelectorAll.call(holder,'template[shadowrootmode]'))
      native.elementInnerHTMLSetter.call(template,shadows(processHtml(native.elementInnerHTMLGetter.call(template)),false));
    return (whole?native.elementOuterHTMLGetter:native.elementInnerHTMLGetter).call(holder);
  };
  const isText=node=>node.tagName==='SCRIPT'||node.tagName==='STYLE';
  const targets=[w.Element.prototype];
  if(w.ShadowRoot) {
    const root=w.ShadowRoot.prototype,html=own(root,'innerHTML');
    targets.push(root);
    if(html&&html.set)overrideDescriptor(root,'innerHTML',{
      getter:function(){return cleanUpHtml(html.get.call(this));},
      setter:function(value){html.set.call(this,value===null?value:rewrite(this,value));changed(this);},
    });
  }
  for(const target of targets) {
    const {setHTMLUnsafe,setHTML,getHTML}=target;
    if(setHTMLUnsafe)overrideFunction(target,'setHTMLUnsafe',function(html,...rest) {
      if(!arguments.length)return setHTMLUnsafe.call(this);
      if(isText(this)){this.textContent=String(html);return;}
      setHTMLUnsafe.call(this,shadows(rewrite(this,html)),...rest);changed(this);
    });
    // The sanitizer has to see the page's markup, not ours: it would remove the
    // attributes the engine keeps the original addresses in.
    if(setHTML)overrideFunction(target,'setHTML',function(html,...rest) {
      if(!arguments.length||isText(this))return setHTML.apply(this,arguments);
      const blank=native.createHTMLDocument.call(w.document.implementation,'');
      const scratch=native.createElement.call(blank,this.tagName||'div');
      setHTML.call(scratch,String(html),...rest);
      this.innerHTML=native.elementInnerHTMLGetter.call(scratch);
    });
    if(getHTML)overrideFunction(target,'getHTML',function(){return cleanUpHtml(getHTML.apply(this,arguments));});
  }
  const {parseHTMLUnsafe,parseHTML}=w.Document;
  if(parseHTMLUnsafe)overrideFunction(w.Document,'parseHTMLUnsafe',function(html,...rest) {
    if(!arguments.length)return parseHTMLUnsafe.call(w.Document);
    const parsed=parseHTMLUnsafe.call(w.Document,shadows(processHtml(String(html)),true),...rest);
    tools.removeOwnScripts(parsed);
    return parsed;
  });
  if(parseHTML)overrideFunction(w.Document,'parseHTML',function(html,...rest) {
    if(!arguments.length)return parseHTML.call(w.Document);
    const clean=parseHTML.call(w.Document,String(html),...rest);
    return new w.DOMParser().parseFromString(native.elementOuterHTMLGetter.call(clean.documentElement),'text/html');
  });
}

const INSTALL='        this.overrideTextContentInNode();';
// [anchor, replacement] in the page's engine; the value is made plain first.
const PLAIN=[
  ["            var tagString = args[0];","            args[0] = vtPlainText(args[0]);\n            var tagString = args[0];"],
  ["            if (typeof args[functionBodyArgIndex] === 'string')","            for (var vtArg = 0; vtArg < args.length; vtArg++) args[vtArg] = vtPlainText(args[vtArg]);\n            if (typeof args[functionBodyArgIndex] === 'string')"],
  ["            var str = args[0];","            var str = args[0] = vtPlainText(args[0]);"],
  ["                    if (typeof script === 'string')","                    script = vtPlainText(script);\n                    if (typeof script === 'string')"],
  ["                if (isApply) {","                script = isApply ? vtPlainFirst(script) : vtPlainText(script);\n                if (isApply) {"],
  ["        var isScriptFirstArg = typeof args[0] === 'string';","        args[0] = vtPlainText(args[0]);\n        var isScriptFirstArg = typeof args[0] === 'string';"],
];
const TOP='	var domMutationTracker = new DOMMutationTracker();';
function patchHtmlSinks(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');
  let code=fs.readFileSync(file,'utf8');
  if(code.includes(MARKER))return;
  const swap=(from,to)=>{if(code.split(from).length!==2)throw new Error('HTML sink patch anchor changed: '+from);code=code.replace(from,()=>to);};
  swap(TOP,TOP+'\n'+MARKER+' var vtPlainText = ('+createPlainText+')(global$1), vtInstallHtmlSinks = '+installHtmlSinks+';\n'
    +'function vtPlainFirst(args) { return args && args.length && typeof args[0] === "object" ? [vtPlainText(args[0])].concat(Array.prototype.slice.call(args, 1)) : args; }');
  swap(INSTALL,INSTALL+'\n        vtInstallHtmlSinks(this, {native: nativeMethods, overrideDescriptor: overrideDescriptor, overrideFunction: overrideFunction,'
    +' processHtml: processHtml, cleanUpHtml: cleanUpHtml, contextKey: INTERNAL_PROPS.processedContext,'
    +' removeOwnScripts: ShadowUISandbox.removeSelfRemovingScripts});');
  for(const [from,to] of PLAIN)swap(from,to);
  fs.writeFileSync(file,code);
}
module.exports={createPlainText,installHtmlSinks,patchHtmlSinks};
