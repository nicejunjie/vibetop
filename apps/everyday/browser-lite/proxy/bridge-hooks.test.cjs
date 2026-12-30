'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'client-bridge.js'),'utf8');
// Taobao's bot check puts a function of its own in Function.prototype.apply and
// then reads its byte code; it got that function's answer for every read.
test('reading, writing and calling still work while the page has replaced apply and call',()=>{
  const start=source.indexOf('const pass=Reflect.apply;'),end=source.indexOf('// This document is a popup tab:',start);
  assert.ok(start>0&&end>start);
  const window={'__get$':(o,k)=>o[k],'__set$':(o,k,v)=>o[k]=v,'__call$':(o,k,a)=>Reflect.apply(o[k],o,a),'__get$Loc':l=>l,'__set$Loc':(l,v)=>v};
  new Function('window','popups','popupIndex','send','popupLocation','navigatePopup',source.slice(start,end))(window,new WeakSet(),()=>-1,()=>{},()=>{},()=>{});
  const {apply,call}=Function.prototype;let result;
  try {
    Function.prototype.apply=Function.prototype.call=function(){return '[]';};
    const list=[39,1,4];
    result=[window.__get$(list,1),window.__set$(list,2,7),list[2],window.__call$(list,'indexOf',[39]),window.__get$Loc('here'),window.__set$Loc('here','there')];
  } finally {Function.prototype.apply=apply;Function.prototype.call=call;}
  assert.deepEqual(result,[1,7,7,0,'here','there']);
});
test('a message that cannot carry a field is still sent, because the stamp is not the send',()=>{
  // Measured on YouTube on the native engine: two `postMessage`s per load, both with a *string*
  // message, both lost to `Attempted to assign to readonly property`. The bridge writes the
  // destination into the message, and on the old engine that message is always an envelope
  // (`{message, originUrl, targetUrl, type}`) the engine made; on the native engine it is the
  // page's own value, and a property cannot be assigned to a string. The throw happened before the
  // one native send, so the page lost the conversation, not just the field.
  const start=source.indexOf('window.vibetopPostMessage=function'),end=source.indexOf('\n  };',start)+5;
  assert.ok(start>0&&end>start,'the postMessage hook is where this test thinks it is');
  const sent=[];
  const window={},native={postMessage(message,destination,transfer){sent.push([message,destination,transfer]);}};
  const post=new Function('window','native','config','physicalOrigin','resolveMessageTarget','knownWindows','isChild','popups','messageTarget',
    `'use strict';${source.slice(start,end)};return window.vibetopPostMessage;`)(
      window,native,{realmMode:true,documentOrigin:'https://site.example',messageParent:null},
      'https://bl-site.proxy.example',()=>'DEST',new Map(),()=>false,new Set(),()=>'T');
  const target={location:{origin:'https://bl-site.proxy.example'}};
  post(target,['vt-message','https://x.example'],'https://x.example');
  assert.equal(sent.length,1,'the string message reached the browser');
  assert.deepEqual(sent[0],['vt-message','DEST',undefined],'unchanged, and routed as usual: '+JSON.stringify(sent[0]));
  const object={type:'player'};
  post(target,[object,'https://x.example'],'https://x.example');
  assert.equal(sent[1][0],object,'an object message is still the same object');
  assert.equal(object.targetUrl,'https://x.example','and it carries where it was going');
  post(target,[{a:1},'*'],'*');
  assert.equal(sent[2][0].targetUrl,'*','`*` travels as itself');
  post(target,[Object.freeze({state:'ready'}),'https://x.example'],'https://x.example');
  assert.equal(sent.length,4,'a frozen message is sent too, rather than lost to the same throw');
  post(target,[{m:'vt-relative'},'x'],'feed');
  assert.equal(sent.length,5,'a relative targetOrigin sends, because the browser resolves one against the document');
  assert.equal(sent[4][0].targetUrl,'https://site.example','and the hint names the resolved origin');
  assert.throws(()=>post(target,['x','http:// bad'],'http:// bad'),TypeError,
    'a malformed targetOrigin still fails the call rather than sending to a destination nobody named');
  assert.equal(sent.length,5,'and it failed before the send, as the browser\'s own check does');
});

test('the options shape transfers ports and defaults to `*`, like the browser',()=>{
  // The realm fixture's MessageChannel check, run against the native door 2026-12-30: a page
  // posting `(message, {targetOrigin, transfer})` got its message back with `event.ports` empty
  // — the bridge read the transfer from `args[2]`, which that shape never fills, and read the
  // dictionary itself where an origin was expected. And a post with no origin at all — which
  // means `*` — was resolved through `new URL(undefined)` to the string path `"undefined"`,
  // i.e. the document's own origin, and dropped in transit.
  const start=source.indexOf('window.vibetopPostMessage=function'),end=source.indexOf('\n  };',start)+5;
  const sent=[],seen=[];
  const window={},native={postMessage(message,destination,transfer){sent.push([message,destination,transfer]);}};
  const post=new Function('window','native','config','physicalOrigin','resolveMessageTarget','knownWindows','isChild','popups','messageTarget',
    `'use strict';${source.slice(start,end)};return window.vibetopPostMessage;`)(
      window,native,{realmMode:true,documentOrigin:'https://site.example',messageParent:null},
      'https://bl-site.proxy.example',({expected})=>{seen.push(expected);return 'DEST';},new Map(),()=>false,new Set(),()=>'T');
  const target={location:{origin:'https://bl-site.proxy.example'}},PORT={};
  post(target,['transfer-test',{targetOrigin:'https://x.example',transfer:[PORT]}],{targetOrigin:'https://x.example',transfer:[PORT]});
  assert.deepEqual(seen,['https://x.example'],'the dictionary names the origin the resolver is asked about');
  assert.deepEqual(sent[0][2],[PORT],'and the transferred port reaches the browser');
  assert.equal(sent[0][1],'DEST','and the message is routed as any other');
  post(target,['no origin'],undefined);
  assert.equal(seen[1],'*','a post with no origin means `*`, not the document\'s own');
  post(target,['port only',{transfer:[PORT]}],{transfer:[PORT]});
  assert.equal(seen[2],'*','a dictionary without an origin is `*` too');
  assert.deepEqual(sent[2][2],[PORT],'and its port travels');
  post(target,['null is a dictionary',null],null);
  assert.equal(seen[3],'*','null converts to the empty dictionary, as the browser converts it');
  post(target,['legacy','https://x.example','the-port'],'https://x.example');
  assert.equal(sent[4][2],'the-port','the legacy shape still reads its transfer from the third argument');
  assert.throws(()=>post(target,['symbol',{targetOrigin:Symbol('origin')}],{targetOrigin:Symbol('origin')}),TypeError,
    'a Symbol origin throws, as the browser\'s DOMString conversion throws');
  assert.equal(sent.length,5,'and nothing was sent to a destination nobody named');
});

test('calling what is not a function throws a TypeError, as in a browser',()=>{
  const code=require('node:fs').readFileSync(require('./engine.cjs').engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),'utf8');
  const start=code.indexOf('MethodCallInstrumentation._error = '),end=code.indexOf('};',start)+2;
  const error=new Function('MethodCallInstrumentation',code.slice(start,end)+'return MethodCallInstrumentation._error;')({});
  assert.throws(()=>error("'x' is not a function"),TypeError);
});
