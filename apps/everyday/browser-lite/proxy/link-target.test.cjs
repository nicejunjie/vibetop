'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const install=require('./link-target.js');
function page({base,frames=[],actions,name=''}={}) {
  const handlers={},log=[],late=[];
  const document={querySelector:()=>base?{target:base}:null,querySelectorAll:()=>frames.map(frame=>({name:frame}))};
  const window={name,HTMLElement:{prototype:{click(){log.push('native click');}}},HTMLFormElement:{prototype:{submit(){log.push('native submit '+this.getAttribute('target'));}}}};window.parent=window;
  const record=kind=>(url,target)=>log.push([kind,url,...(target===undefined?[]:[target])]);
  install({window,document,FormData:class{constructor(form){this.form=form;}[Symbol.iterator](){return this.form.fields[Symbol.iterator]();}},
    listen:(node,type,handler,options)=>{(handlers[type]??=[]).push({handler,options,node});},timeout:run=>late.push(run),resolve:href=>new URL(href,'https://site.example/dir/').href,
    actions:actions?Object.fromEntries(actions.map(kind=>[kind,record(kind)])):{tab:record('tab'),named:record('named')}});
  const node=(localName,attributes,extra={})=>({nodeType:1,localName,href:attributes.href,isConnected:true,getAttribute:key=>attributes[key]??null,hasAttribute:key=>key in attributes,setAttribute:(key,value)=>{attributes[key]=value;},removeAttribute:key=>{delete attributes[key];},attributes,...extra});
  const fire=(type,event)=>{event.preventDefault??=()=>{event.defaultPrevented=true;};for(const {handler} of handlers[type])handler(event);event.after?.();while(late.length)late.shift()();return event;};
  const click=(attributes,event={})=>fire(event.button===1?'auxclick':'click',{button:0,composedPath:()=>[{nodeType:1,localName:'b',hasAttribute:()=>false},node('a',attributes)],...event});
  return {log,click,fire,node,window,handlers};
}
test('a new tab opens for _blank, <base target>, an unknown name, ctrl and the middle button',()=>{
  let p=page();p.click({href:'a',target:'_blank'});p.click({href:'/b',target:'news'});p.click({href:'c'},{ctrlKey:true});p.click({href:'d'},{button:1});
  assert.deepEqual(p.log,[['tab','https://site.example/dir/a'],['named','https://site.example/b','news'],['tab','https://site.example/dir/c'],['tab','https://site.example/dir/d']]);
  p=page({base:'_blank'});p.click({href:'a'});p.click({href:'b',target:'_self'});assert.deepEqual(p.log,[['tab','https://site.example/dir/a']]);
});
test('links the browser handles are left alone',()=>{
  const p=page({frames:['viewer'],name:'me'});
  for(const target of ['','_self','_top','_parent','viewer','me'])p.click({href:'a',target});
  p.click({href:'a',target:'_blank',download:''});p.click({href:'mailto:a@b.example',target:'_blank'});p.click({href:'javascript:void 0',target:'_blank'});
  assert.deepEqual(p.log,[]);
});
test('the page can cancel the click, also after stopping it, and can set the address late',()=>{
  const p=page();
  p.click({href:'a',target:'_blank'},{after(){this.defaultPrevented=true;}});assert.deepEqual(p.log,[]);
  const link=p.node('a',{href:'old',target:'_blank'});
  p.fire('click',{button:0,composedPath:()=>[link],after:()=>{link.href='new';}});assert.deepEqual(p.log,[['tab','https://site.example/dir/new']]);
});
test('the page can set the target during the click',()=>{
  const p=page(),link=p.node('a',{href:'result'});
  p.fire('click',{button:0,composedPath:()=>[link],after:()=>link.setAttribute('target','_blank')});
  assert.deepEqual(p.log,[['tab','https://site.example/dir/result']]);
  p.fire('click',{button:0,composedPath:()=>[link],after:()=>link.setAttribute('target','_self')});assert.equal(p.log.length,1);
});
test('an embedded frame asks for _top and _parent',()=>{
  const p=page({actions:['tab','named','top','parent']});p.click({href:'a',target:'_top'});p.click({href:'b',target:'_parent'});
  assert.deepEqual(p.log,[['top','https://site.example/dir/a'],['parent','https://site.example/dir/b']]);
});
test('a.click() on a link outside the document is seen',()=>{
  const p=page(),link=p.node('a',{href:'a',target:'_blank'},{isConnected:false});
  p.window.HTMLElement.prototype.click.call(link);
  const own=p.handlers.click.at(-1);assert.equal(own.node,link);assert.deepEqual(own.options,{once:true});
  p.window.HTMLElement.prototype.click.call(p.node('button',{}));assert.equal(p.handlers.click.at(-1),own);
});
test('a form to a new tab: a search opens there, a post answers in this one',()=>{
  const p=page();
  const search=p.node('form',{action:'/s?old=1',target:'_blank'},{fields:[['q','猫 a'],['f',{name:'x.png'}]]});
  assert.equal(p.fire('submit',{target:search,submitter:null}).defaultPrevented,true);
  assert.deepEqual(p.log,[['tab','https://site.example/s?q=%E7%8C%AB+a&f=x.png']]);
  const post=p.node('form',{action:'/p',target:'_blank',method:'POST'});
  assert.ok(!p.fire('submit',{target:post,submitter:null}).defaultPrevented);assert.equal(post.attributes.target,'_self');
});
test('the engine leaves link clicks to this module',()=>{
  const code=require('node:fs').readFileSync(require('./engine.cjs').engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),'utf8');
  assert.match(code,/handleClickOnLinkOrArea = function \(el\) \{ return; \/\* vt-link-target \*\//);
});
test('form.submit() fires no event, and goes to its new tab all the same',()=>{
  const p=page(),form=(attributes)=>p.node('form',attributes,{fields:[['q','weather Paris']]}),submit=p.window.HTMLFormElement.prototype.submit;
  submit.call(form({action:'/search?x=1',target:'_blank'}));
  assert.deepEqual(p.log.splice(0),[['tab','https://site.example/search?q=weather+Paris']]);
  submit.call(form({action:'/search'}));
  const top=form({action:'/login',method:'post',target:'_top'});submit.call(top);
  assert.deepEqual(p.log.splice(0),['native submit null','native submit _self']);
  assert.equal(top.getAttribute('target'),'_top','the page finds its form as it left it');
});
test('a form inside a component is seen: its submit event stays in there',()=>{
  const p=page(),tree={host:{}},inner=p.node('input',{},{getRootNode:()=>tree}),form=p.node('form',{action:'/s',target:'_blank'},{fields:[['q','a']]});
  p.fire('keydown',{composedPath:()=>[inner]});p.fire('keydown',{composedPath:()=>[inner]});
  const own=p.handlers.submit.filter(entry=>entry.node===tree);assert.equal(own.length,1);
  let stopped=false;own[0].handler({target:form,preventDefault(){stopped=true;}});
  assert.ok(stopped);assert.deepEqual(p.log,[['tab','https://site.example/s?q=a']]);
});
