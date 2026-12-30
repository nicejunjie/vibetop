'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
// Said before `gateway.cjs` is required: the door's engine is a process-wide choice. This file
// is the native twin of `websocket-gateway.test.cjs` — the same harness, the same real
// handshakes over a real Unix socket, the same claims about what the site sees — because the
// claim worth making about a fork is that a page cannot tell the two apart.
process.env.VT_BROWSER_ENGINE='native';
const http=require('node:http'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {once}=require('node:events');
const {engineRequire}=require('./engine.cjs');
const {WebSocket,WebSocketServer}=engineRequire('ws');
const {BrowserGateway}=require('./gateway.cjs');
const {RealmOrigins}=require('./realm-origins.cjs');
const {mainContext}=require('./realm-policy.cjs');
const {EgressProxy}=require('./egress.cjs');

// The door's WebSocket answer, end to end: a real gateway in native mode, a real egress guard,
// a real site speaking real frames. `native-websocket.test.cjs` holds the policy up; this is the
// one that says a page's `new WebSocket()` gets an echo, a cookie, and a refusal it can see.
//
// `ws` here is the *test's* client and the *site's* server, not the door's engine: the native
// door dials with `native-upstream.cjs` and pipes bytes it never parses.

test('a native door speaks WebSocket for real: echo, cookies, and a refusal with no upstream request',{timeout:20000},async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'vt-wsnative-'));
  const source=http.createServer(),server=new WebSocketServer({noServer:true});
  const seen=[];let upgrades=0;
  source.on('upgrade',(req,socket,head)=>{
    upgrades++;
    seen.push({url:req.url,origin:req.headers.origin,cookie:req.headers.cookie||'',host:req.headers.host,
      key:req.headers['sec-websocket-key'],version:req.headers['sec-websocket-version'],
      vt:Object.keys(req.headers).filter(name=>name.startsWith('x-vt-')),referer:req.headers.referer});
    // The site sets a cookie in the handshake itself, which is the case Lite's cookie mirror
    // has to survive on a socket. `ws`'s `handleUpgrade` writes its own 101 head and takes no
    // extra headers, so the line is inserted into the head as it is written rather than asked
    // for — the site's frames must still be `ws`'s, because the point is Lite piping a real
    // conversation it never parses.
    let injected=false;
    const write=socket.write.bind(socket);
    socket.write=(chunk,...rest)=>{
      // The CRLF that ended the head has to be put back as the new line's own terminator, or the
      // two headers arrive on one line and the client reads `abc=Set-Cookie: ws=1; Path=/` as its
      // accept (measured, on this host, in the failing run before this line existed).
      if(!injected){injected=true;chunk=String(chunk).replace('\r\n\r\n','\r\nSet-Cookie: ws=1; Path=/\r\n\r\n');}
      return write(chunk,...rest);
    };
    server.handleUpgrade(req,socket,head,client=>client.on('message',(data,binary)=>client.send(data,{binary})));
  });
  await new Promise(resolve=>source.listen(0,'127.0.0.1',resolve));
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],
    connect:()=>net.createConnection({host:'127.0.0.1',port:source.address().port})});
  const registry=new RealmOrigins({uid:1000,profile:'b'.repeat(32),secret:'test',domain:'realms.proxy.example.com'});
  const identity={uid:1000,profile:'b'.repeat(32),epoch:1};
  const gateway=new BrowserGateway({registry,ingressIdentity:identity,engineSessionId:'stableTestEngine',
    externalProxy:await egress.listen(),parentOrigin:'https://ui.proxy.example.com',engine:'native',
    cookieFile:path.join(temporary,'cookies.json')});
  const socketPath=path.join(temporary,'gateway.sock');await gateway.listen(socketPath);
  const lease={...identity,lease:'c'.repeat(32),relay:'test.relay',expires:Math.floor(Date.now()/1000)+120};
  // The address a page's own rewriting writes for a socket: the realm's host under a websocket
  // *proxy* protocol, the `!w` type flag, and the destination in its web form — `http://`, even
  // though the page wrote `ws://`. That is what the wire has always carried, because a proxy URL
  // whose destination slot says `ws:` is one neither engine's codec can read back (measured:
  // `check-gateway.py`'s upgrade request line ends `…!w!a.source-one.test/http://a.source-one
  // .test/socket`). Turning the web form back into a transport decision is the socket dial's job.
  const url=new URL(registry.scope.run({authorization:lease},()=>gateway.url('http://owned.example/socket',
    {context:mainContext('http://owned.example'),resourceType:'w'})));
  const realm=url.origin.replace(/^ws/,'http');
  const devices=new Set(),upgradesByClient=[];
  function connect({origin=realm,pathname=url.pathname,cookie='realm=mine',headers={}}={}){
    const client=new WebSocket('ws://'+url.host+pathname,{createConnection:()=>net.createConnection({path:socketPath}),
      headers:{Host:url.host,Origin:origin,'X-VT-Browser-Role':'auth',Cookie:cookie,
        ...Object.fromEntries(Object.entries(lease).map(([key,value])=>['X-VT-Browser-'+key,String(value)])),...headers}});
    devices.add(client);let upgrade=null;client.on('upgrade',reply=>{upgrade=reply;});
    return new Promise((resolve,reject)=>{
      client.once('open',()=>resolve({client,get upgrade(){return upgrade;}}));
      client.once('error',error=>reject(error));});
  }
  async function echo(client,value){const reply=once(client,'message');client.send(value);return (await reply)[0];}
  try {
    // A cookie the site set on an ordinary page read, which is what the jar holds for it. The
    // socket must carry the site's own name, not the realm's `__Host-s|…` mirror copy.
    gateway.session.cookies._set('http://owned.example/socket',['sid=1; Path=/'],false);
    const opened=await connect();
    assert.equal((await echo(opened.client,'中文')).toString(),'中文','a text frame with non-ASCII in it');
    assert.deepEqual(await echo(opened.client,Buffer.from([0,127,128,255])),Buffer.from([0,127,128,255]),'and a binary one, unchanged');
    const first=seen[0];
    assert.equal(upgrades,1,'one upgrade reached the site: '+upgrades);
    assert.equal(first.url,'/socket','the site is sent its own path: '+first.url);
    assert.equal(first.host,'owned.example','and its own Host, though the socket went to the egress');
    assert.equal(first.origin,'http://owned.example','the site checks the page it thinks opened the socket: '+first.origin);
    assert.equal(first.cookie,'sid=1','the jar\'s answer for the site, not the realm\'s mirror: '+first.cookie);
    assert.equal(first.referer,undefined,'a handshake carries no referer, so a proxy URL never reaches the site');
    assert.deepEqual(first.vt,[],'and Lite\'s own headers stop at the door');
    assert.match(String(first.key),/^[A-Za-z0-9+/=]{16,}$/,'the page\'s own key travels, so its accept verifies in the browser: '+first.key);
    assert.equal(first.version,'13');
    // The site's handshake `Set-Cookie` went into the jar and came back as the mirror copy the
    // page can actually store on a realm host.
    const mirrored=[].concat(opened.upgrade.headers['set-cookie']||[]).join('\n');
    assert.match(mirrored,/__Host-s\|stableTestEngine\|ws\|owned\.example\|/,'the mirror copy, in place of the site\'s raw line: '+mirrored);
    assert.doesNotMatch(mirrored,/ws=1; Path=/,'the raw line is not handed to a realm that would refuse it: '+mirrored);
    // A second socket therefore carries the cookie the first one's handshake set.
    const again=await connect();
    assert.equal(seen[1].cookie.split('; ').sort().join('; '),'sid=1; ws=1','a cookie a socket set is a cookie the next socket sends: '+seen[1].cookie);
    again.client.close();
    // Refusals, which are the milestone's security claim wearing a socket: the site is never
    // dialled for a handshake the door will not carry.
    const before=upgrades;
    await assert.rejects(connect({origin:'https://elsewhere.example'}),/403/,'a foreign Origin is not this realm\'s page');
    await assert.rejects(connect({headers:{'Sec-Fetch-Mode':'navigate'}}),/403/,'a socket that claims to be a navigation is lying');
    await assert.rejects(connect({pathname:url.pathname.replace('!w/','/')}),/403/,'and a copied proxy URL without the websocket type is not proof');
    assert.equal(upgrades,before,'and the site was never asked about any of them: '+upgrades);
    // Logout closes the device's open sockets, which for a WebSocket means the page sees a close.
    const closed=once(opened.client,'close');
    gateway.control('revoke-lease',{authorization:lease});
    await closed;
    assert.ok(opened.client.readyState===WebSocket.CLOSED||opened.client.readyState===WebSocket.CLOSING,'a revoked lease ends the socket, not just the tab');
  } finally {
    for(const client of devices)client.terminate();
    for(const client of server.clients)client.terminate();
    await gateway.close();await egress.close();server.close();
    await new Promise(resolve=>source.close(resolve));fs.rmSync(temporary,{recursive:true,force:true});
  }
});
