'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const net=require('node:net');
const {upgradeHeaders,answerHead,failureHead,relayUpgrade}=require('./native-websocket.cjs');

// The door's WebSocket policy, tested without a gateway: what the site is given, what the tab
// is handed back, and who closes what. The sockets are real `net` sockets rather than
// `stream.Duplex` stand-ins, because the claims worth making here are about pause/resume and
// teardown — the two things a hand-rolled Duplex would agree with by construction. The site is
// a fake (`upstream`), because which socket a dial hands back is `native-upstream`'s business
// and is tested there; a real door dialling a real site is `websocket-native.test.cjs`.

// One connected pair, named as the door sees it: `socket` is what `http.createServer`'s
// `upgrade` event would hand `receive()`, `peer` is what the page's client holds.
async function tunnel(){
  let resolveConnection;
  const served=new Promise(resolve=>{resolveConnection=resolve;});
  const server=net.createServer(socket=>{server.close();resolveConnection(socket);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const peer=net.connect(server.address().port,'127.0.0.1');
  const connected=new Promise(resolve=>peer.once('connect',resolve));
  const socket=await served;await connected;
  return {socket,peer,close(){peer.destroy();socket.destroy();server.close(()=>{});}};
}
// Everything one end is sent, kept in order. Attaching it starts the flow, so a test that means
// to prove a socket was *paused* attaches it to the far side and never to the socket under test.
function collect(socket){
  const chunks=[];socket.on('data',chunk=>chunks.push(chunk));
  return {text:()=>Buffer.concat(chunks).toString('utf8')};
}
const settled=(ms=25)=>new Promise(resolve=>setTimeout(resolve,ms));

test('the site is given its own Host, Origin and cookie space, and none of the tab\'s connection pair',()=>{
  const sent=upgradeHeaders({destination:'ws://shop.example/socket',cookie:'sid=1',headers:{
    host:'bl-u0-realm.example:7681',origin:'https://bl-u0-realm.example:7681',cookie:'__Host-s|sid|one',
    referer:'https://bl-u0-realm.example:7681/s/!/ws://shop.example/',
    connection:'keep-alive, Upgrade',upgrade:'websocket','sec-websocket-version':'13','sec-websocket-key':'dGhlIHNhbXBsZQ==',
    'sec-websocket-extensions':'permessage-deflate','user-agent':'Mozilla/5.0','x-vt-left-by-the-gate':'no',via:'stale'}});
  assert.equal(sent.host,'shop.example','the socket goes to the egress, so the site must be named: '+sent.host);
  assert.equal(sent.origin,'ws://shop.example','a site checks the handshake against the page it thinks opened it: '+sent.origin);
  assert.equal(sent.cookie,'sid=1','the jar\'s answer, not the realm\'s mirror copy: '+sent.cookie);
  assert.equal(sent.connection,undefined,'the tab wrote `keep-alive, Upgrade`; the dial writes the real pair: '+sent.connection);
  assert.equal(sent.upgrade,undefined,'and the same for `Upgrade`');
  assert.equal(sent['sec-websocket-key'],'dGhlIHNhbXBsZQ==','the key is the page\'s, so the site\'s accept verifies in the browser');
  assert.equal(sent['sec-websocket-extensions'],'permessage-deflate','an extension offer is not Lite\'s to renegotiate');
  assert.equal(sent['user-agent'],'Mozilla/5.0','and the rest of the handshake travels as the tab wrote it');
  assert.equal(sent.referer,undefined,'a handshake carries no referer, and the tab\'s would be a proxy URL');
  assert.equal(sent.via,'stale','`via` is not hop-by-hop — a proxy appends to it, so it travels as written');
  assert.equal(sent['keep-alive'],undefined,'and the one header that is, is');
  assert.equal(sent['x-vt-left-by-the-gate'],'no','a Lite header is the gate\'s to delete, not this policy\'s');
});

test('a secure destination keeps its port in Host and its own scheme in Origin',()=>{
  const sent=upgradeHeaders({destination:'wss://chat.example:8443/live?t=2',headers:{host:'bl.example'}});
  assert.equal(sent.host,'chat.example:8443','a site on a port is dialled on it: '+sent.host);
  assert.equal(sent.origin,'wss://chat.example:8443','and a wss page is a different origin to a ws one: '+sent.origin);
  assert.equal(sent.cookie,undefined,'a jar with nothing to send sends no header at all');
  assert.equal(sent.referer,undefined,'and a handshake with no referer is not given one');
});

test('a switch is answered with the handshake and nothing the tab cannot act on',()=>{
  const head=answerHead({statusCode:101,upgraded:true,headers:{
    'sec-websocket-accept':'sQqC','sec-websocket-protocol':'chat','sec-websocket-extensions':'permessage-deflate',
    server:'gunicorn/20.1',date:'Tue, 30 Dec 2025 00:00:00 GMT',connection:'keep-alive','set-cookie':'session=abc; Path=/'},
  copies:['__Host-s|sid|chat=abc; Secure; SameSite=None; Path=/']});
  assert.match(head,/^HTTP\/1\.1 101 Switching Protocols\r\n/,'a page\'s WebSocket reads the status line: '+head.split('\r\n')[0]);
  assert.match(head,/Connection: Upgrade\r\n/,'which a browser requires, whatever the site wrote');
  assert.match(head,/Upgrade: websocket\r\n/);
  assert.match(head,/Sec-WebSocket-Accept: sQqC\r\n/,'the site\'s accept must come back or the browser fails the socket');
  assert.match(head,/Sec-WebSocket-Protocol: chat\r\n/);
  assert.match(head,/Sec-WebSocket-Extensions: permessage-deflate\r\n/);
  assert.match(head,/Set-Cookie: __Host-s\|sid\|chat=abc; Secure; SameSite=None; Path=\/\r\n/,'the mirror copy, in place of the site\'s raw line');
  assert.equal(head.match(/gunicorn/g),null,'the site\'s own headers are a fingerprint the tab cannot use');
  assert.equal(head.match(/keep-alive/g),null,'and a socket is not keep-alive');
  assert.ok(head.endsWith('\r\n\r\n'),'the head ends where the frames begin');
});

test('a refusal is answered with a status line and a closed connection',()=>{
  const head=answerHead({statusCode:401,copies:['__Host-s|sid|gone=; Expires=Wed, 21 Oct 2015 07:28:00 GMT']});
  assert.equal(head.split('\r\n')[0],'HTTP/1.1 401 Unauthorized','the site\'s own answer, not Lite\'s: '+head.split('\r\n')[0]);
  assert.match(head,/Connection: close\r\n/,'nothing is being upgraded, so nothing stays open');
  assert.equal(head.match(/Upgrade: websocket/),null,'a browser that saw `Upgrade` on a 401 would be lied to');
  assert.match(head,/Set-Cookie: __Host-s\|sid\|gone=/,'a refused handshake can still retire a cookie');
});

test('a socket that could not be dialled is answered with the egress\'s own vocabulary',()=>{
  assert.equal(failureHead(new Error('Upstream timeout: the site took too long to answer the WebSocket handshake')).split('\r\n')[0],'HTTP/1.1 504 Gateway Timeout');
  assert.match(failureHead(new Error('connect ECONNREFUSED 1.1.1.1:80')),/X-VT-Failed: refused/);
  assert.match(failureHead(Object.assign(new Error('Destination unreachable'),{vtFailed:'unreachable'})),/X-VT-Failed: unreachable/);
  assert.ok(failureHead(new Error('socket hang up')).endsWith('\r\n\r\n'),'and a head, not a body: a handshake answer is headers only');
});

test('an upgrade is relayed both ways, and either end hanging up ends the other',async()=>{
  const tab=await tunnel(),site=await tunnel();
  const toTab=collect(tab.peer),toSite=collect(site.peer);
  const upstream={calls:[],upgrade(options){this.calls.push(options);
    return Promise.resolve({statusCode:101,headers:{'sec-websocket-accept':'sQqC'},socket:site.socket,head:Buffer.from('early')});}};
  // A frame the page writes while the site is still deciding is part of the conversation, so it
  // must arrive after the switch rather than being lost to a socket nobody was reading.
  tab.peer.write('first frame');
  const state=await relayUpgrade({upstream,req:{headers:{host:'bl.example',origin:'https://bl.example','sec-websocket-key':'k'}},
    socket:tab.socket,head:Buffer.from(''),destination:'ws://shop.example/socket',cookie:'sid=1'});
  assert.equal(state,'upgraded');
  assert.equal(upstream.calls.length,1,'one dial per upgrade: '+upstream.calls.length);
  assert.equal(upstream.calls[0].headers.origin,'ws://shop.example','the dial is made with the site\'s own handshake');
  assert.equal(upstream.calls[0].headers['sec-websocket-key'],'k','and with the key the page wrote, so its accept verifies');
  await settled();
  assert.match(toTab.text(),/^HTTP\/1\.1 101 /,'the tab was answered before any frame: '+toTab.text().split('\r\n')[0]);
  assert.ok(toTab.text().endsWith('early'),'bytes the site sent inside the same read as its switch are frames already');
  assert.equal(toSite.text(),'first frame','and the tab\'s frame, written before the answer, reached the site: '+toSite.text());
  site.peer.write('second');
  await settled();
  assert.ok(toTab.text().endsWith('second'),'and the site\'s frames reach the tab');
  site.socket.destroy();
  await new Promise(resolve=>tab.socket.once('close',resolve));
  assert.ok(tab.socket.destroyed,'a site dropping the line ends the page\'s socket rather than leaving it CONNECTING');
  tab.close();site.close();
});

test('a site that answers the handshake like a request is relayed, not piped',async()=>{
  const tab=await tunnel();
  const toTab=collect(tab.peer),seen=[];
  const state=await relayUpgrade({upstream:{upgrade:()=>Promise.resolve({statusCode:401,headers:{'set-cookie':'session=; Path=/'},socket:null,head:null})},
    req:{headers:{}},socket:tab.socket,destination:'wss://shop.example/socket',
    mirror:lines=>{seen.push(lines);return ['__Host-s|sid|session=; Expires=Wed, 21 Oct 2015 07:28:00 GMT'];}});
  assert.equal(state,'answered','a refusal is an answer, and it is the site\'s own');
  assert.deepEqual(seen,[['session=; Path=/']],'the jar is offered the raw line even when the socket did not switch');
  await settled();
  assert.equal(toTab.text().split('\r\n')[0],'HTTP/1.1 401 Unauthorized',toTab.text().split('\r\n').join('|'));
  assert.ok(tab.socket.destroyed,'and the answer ends the socket: a page must not sit CONNECTING');
  tab.close();
});

test('a dial that fails is a named refusal, not a socket that goes quiet',async()=>{
  const tab=await tunnel();
  const toTab=collect(tab.peer);
  const state=await relayUpgrade({upstream:{upgrade:()=>Promise.reject(new Error('connect ECONNREFUSED 1.1.1.1:80'))},
    req:{headers:{}},socket:tab.socket,destination:'ws://shop.example/socket'});
  assert.equal(state,'failed');
  await settled();
  assert.match(toTab.text(),/X-VT-Failed: refused/,'a page cannot tell a blocked site from a broken door without a word: '+toTab.text().split('\r\n').join('|'));
  tab.close();
});

test('a tab that hangs up is not waited for, and leaves no site socket behind',async()=>{
  // During the dial: the abort is what stops a dial nobody is waiting for any more.
  const during=await tunnel(),siteDuring=await tunnel();
  let release;
  const pending={upgrade:({signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(Object.assign(new Error('aborted'),{name:'AbortError'})));
    release=()=>resolve({statusCode:101,headers:{},socket:siteDuring.socket,head:null});})};
  const relaying=relayUpgrade({upstream:pending,req:{headers:{}},socket:during.socket,destination:'ws://shop.example/socket'});
  during.peer.destroy();
  assert.equal(await relaying,'abandoned','a closed tab is not somebody to answer');
  release();during.close();siteDuring.close();
  // After it: the site socket the dial did hand back is destroyed rather than left open.
  const after=await tunnel(),siteAfter=await tunnel();
  after.peer.destroy();
  await new Promise(resolve=>after.socket.once('close',resolve));
  const state=await relayUpgrade({upstream:{upgrade:()=>Promise.resolve({statusCode:101,headers:{},socket:siteAfter.socket,head:null})},
    req:{headers:{}},socket:after.socket,destination:'ws://shop.example/socket'});
  assert.equal(state,'abandoned');
  assert.ok(siteAfter.socket.destroyed,'the site\'s socket is not left open behind a tab that went');
  after.close();siteAfter.close();
});

test('a tab that resets mid-dial is survived, because the dial costs a round trip',async()=>{
  // The ordinary death of an upgrade, not the exotic one: the tab is gone while the
  // CONNECT+TLS dial is still out. A `close` listener does not swallow an `error` — with no
  // `error` listener on yet, Node rethrows it as an unhandled `error` event, and that ends
  // the whole per-user door: every other tab the user has, for one closed tab.
  const tab=await tunnel(),site=await tunnel();
  let release;
  const pending={upgrade:()=>new Promise(resolve=>{release=()=>resolve({statusCode:101,headers:{},socket:site.socket,head:null});})};
  const relaying=relayUpgrade({upstream:pending,req:{headers:{}},socket:tab.socket,destination:'ws://shop.example/socket'});
  await settled();
  assert.ok(tab.socket.listenerCount('error')>0,'the listener goes on before the dial, not after it');
  tab.socket.emit('error',new Error('read ECONNRESET'));   // what an RST from the tab arrives as
  await settled();
  release();
  assert.equal(await relaying,'upgraded','a reset the door cannot undo is still answered, not left hanging');
  tab.close();site.close();
});

test('the relay insists on the two things only the door can supply',async()=>{
  await assert.rejects(()=>relayUpgrade({req:{headers:{}},socket:{pause(){}},destination:'ws://a/'}),/way out/);
  await assert.rejects(()=>relayUpgrade({upstream:{upgrade(){}},req:{headers:{}},socket:{pause(){}},destination:''}),/destination/);
});
