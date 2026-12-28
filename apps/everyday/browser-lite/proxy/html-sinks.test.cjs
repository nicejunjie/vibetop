'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {engineRequire}=require('./engine.cjs');
const {createPlainText,installHtmlSinks,patchHtmlSinks}=require('./html-sinks-patch.cjs');
const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js');

test('Trusted Types objects give their string, everything else stays itself',()=>{
  class TrustedScript{#v;constructor(v){this.#v=v;}toString(){return this.#v;}}
  const plain=createPlainText({TrustedScript});
  assert.equal(plain(new TrustedScript('location.href')),'location.href');
  const other={toString(){throw new Error('must not be asked');}};
  for(const value of ['x',null,undefined,5,other])assert.equal(plain(value),value);
  assert.equal(createPlainText({})(other),other);
});

// A window with just the members the installer looks at.
function world() {
  class Node{get textContent(){return this.raw||'';}set textContent(v){this.raw=v===null?'':'base:'+v;}}
  class Element extends Node{
    constructor(tag='DIV'){super();this.tagName=tag;}
    get innerHTML(){return this.html;}set innerHTML(v){this.html='engine:'+v;}
    setHTMLUnsafe(v,...rest){this.html=v;this.rest=rest;}
    setHTML(v){this.html='clean '+v;}
    getHTML(){return this.html;}
  }
  class HTMLElement extends Element{get innerText(){return this.raw;}set innerText(v){this.raw='base:'+v;}}
  class HTMLScriptElement extends HTMLElement{
    constructor(){super('SCRIPT');}
    get text(){return this.raw;}set text(v){this.raw='base:'+v;}
    get textContent(){return this.raw;}set textContent(v){this.raw=v;}
    get innerText(){return this.raw;}set innerText(v){this.raw=v;}
  }
  class ShadowRoot extends Node{get innerHTML(){return this.html;}set innerHTML(v){this.html=v;}setHTMLUnsafe(v){this.html=v;}getHTML(){return this.html;}}
  class Document extends Node{static parseHTMLUnsafe(v){return {html:v};}}
  const window={Node,Element,HTMLElement,HTMLScriptElement,ShadowRoot,Document,document:{implementation:{}}};
  const processed=[],define=(o,k,{getter,setter})=>Object.defineProperty(o,k,{configurable:true,get:getter,set:setter});
  const of=(C,k)=>Object.getOwnPropertyDescriptor(C.prototype,k);
  installHtmlSinks({window,nodeSandbox:{processNodes:n=>processed.push(n)}},{
    native:{scriptTextGetter:of(HTMLScriptElement,'text').get,createHTMLDocument:()=>({}),createElement(tag){return new Element(tag);},elementInnerHTMLGetter:of(Element,'innerHTML').get},
    overrideDescriptor:define,overrideFunction:(o,k,f)=>{o[k]=f;},processHtml:(v,c)=>'rewritten:'+v+(c?'@'+c.parentTag:''),
    cleanUpHtml:v=>String(v).replace(/^rewritten:|@.*$/g,''),contextKey:'ctx',removeOwnScripts:d=>{d.cleaned=true;}});
  return {...window,processed};
}
test('a script element\'s own textContent and innerText go through the engine and read back as written',()=>{
  const {HTMLScriptElement}=world();
  for(const name of ['text','textContent','innerText']) {
    const script=new HTMLScriptElement();script[name]='location.href';
    assert.equal(script.raw,'base:location.href',name);
    for(const read of ['text','textContent','innerText'])assert.equal(script[read],'location.href',name+' read as '+read);
    script.raw='changed otherwise';
    assert.equal(script[name],'changed otherwise');
  }
});
test('markup put in by newer APIs and into shadow roots is rewritten and read back clean',()=>{
  const {Element,ShadowRoot,Document,processed}=world(),el=new Element(),root=new ShadowRoot(),options={runScripts:true};
  el.setHTMLUnsafe('<a>',options);
  assert.equal(el.html,'rewritten:<a>@DIV');assert.deepEqual(el.rest,[options]);assert.equal(el.getHTML(),'<a>');
  root.innerHTML='<b>';assert.equal(root.html,'rewritten:<b>@div');assert.equal(root.innerHTML,'<b>');
  root.setHTMLUnsafe('<i>');assert.equal(root.html,'rewritten:<i>@div');
  assert.deepEqual(processed,[el,root,root]);
  // The sanitizer sees the page's own markup; the engine gets what it leaves.
  el.setHTML('<p>');assert.equal(el.html,'engine:clean <p>');
  const parsed=Document.parseHTMLUnsafe('<u>');assert.equal(parsed.html,'rewritten:<u>');assert.ok(parsed.cleaned);
  assert.equal('parseHTML' in Document,false);
});
test('the engine makes the value plain at every place that takes code or markup, and patching twice changes nothing',()=>{
  const code=fs.readFileSync(file,'utf8');
  assert.equal(code.split('vtPlainText(').length-1>=7,true);
  assert.equal(code.split('vtInstallHtmlSinks(this').length,2);
  patchHtmlSinks(engineRequire);assert.equal(fs.readFileSync(file,'utf8'),code);
});
