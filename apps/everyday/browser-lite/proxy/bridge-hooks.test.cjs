'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'client-bridge.js'),'utf8');
test('every message is sent as the page wrote it, to the destination that stands for the site',()=>{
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
  assert.deepEqual(object,{type:'player'},'and nothing was written into it');
  post(target,[{a:1},'*'],'*');
  post(target,[Object.freeze({state:'ready'}),'https://x.example'],'https://x.example');
  assert.equal(sent.length,4,'a frozen message is sent too, rather than lost to the same throw');
  post(target,[{m:'vt-relative'},'x'],'feed');
  assert.equal(sent.length,5,'a relative targetOrigin sends, because the browser resolves one against the document');
});

test('the options shape transfers ports and defaults to `*`, like the browser',()=>{
  // The realm fixture's MessageChannel check, run against the door (measured 2026-12-30): a page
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
