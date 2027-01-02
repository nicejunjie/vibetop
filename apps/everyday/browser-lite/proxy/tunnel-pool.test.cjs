'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),https=require('node:https'),net=require('node:net'),tls=require('node:tls');
const {execFileSync}=require('node:child_process');
const {hammerhead}=require('./engine.cjs');
function certificate(name='localhost'){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-tunnel-'));
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:'+name,
    '-keyout',path.join(dir,'key.pem'),'-out',path.join(dir,'cert.pem')],{stdio:'ignore'});
  const pair={key:fs.readFileSync(path.join(dir,'key.pem')),cert:fs.readFileSync(path.join(dir,'cert.pem'))};
  fs.rmSync(dir,{recursive:true,force:true});
  return pair;
}
async function listen(server){await new Promise(r=>server.listen(0,'127.0.0.1',r));return server.address().port;}
test('HTTPS through the egress reuses a capped pool of tunnels',async()=>{
  const {key,cert}=certificate();
  const site=https.createServer({key,cert},(req,res)=>setTimeout(()=>res.end('ok '+req.url),20));
  const sitePort=await listen(site);
  const tunnels=[],sockets=new Set();
  const proxy=http.createServer();
  proxy.on('connect',(req,client,head)=>{
    sockets.add(client);
    tunnels.push({target:req.url,auth:req.headers['proxy-authorization']});
    if(req.headers['proxy-authorization']!=='Basic secret'){client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');return;}
    const remote=net.connect(sitePort,'127.0.0.1');sockets.add(remote);remote.once('connect',()=>{client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)remote.write(head);client.pipe(remote).pipe(client);});
    remote.on('error',()=>client.destroy());client.on('error',()=>remote.destroy());
  });
  const proxyPort=await listen(proxy);
  const agentFor=hammerhead('request-pipeline/destination-request/agent').vtTunnelAgentFor;
  const settings={host:'127.0.0.1:'+proxyPort,hostname:'127.0.0.1',port:String(proxyPort),authHeader:'Basic secret'};
  assert.equal(agentFor(settings,'localhost:'+sitePort),agentFor({...settings},'localhost:'+sitePort));
  assert.notEqual(agentFor(settings,'localhost:'+sitePort),agentFor(settings,'other:443'));
  const get=(agent,i)=>new Promise((resolve,reject)=>https.get({host:'localhost',port:sitePort,path:'/'+i,agent,ca:cert},res=>{
    let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve(body));}).on('error',reject));
  const agent=agentFor(settings,'localhost:'+sitePort);
  for(let i=0;i<5;i++)assert.equal(await get(agent,i),'ok /'+i);
  assert.equal(tunnels.length,1);
  assert.equal(tunnels[0].target,'localhost:'+sitePort);
  const bodies=await Promise.all(Array.from({length:40},(_,i)=>get(agent,'p'+i)));
  assert.equal(bodies.length,40);
  assert.ok(tunnels.length<=8,'opened '+tunnels.length+' tunnels for 40 requests');
  const wrong=agentFor({...settings,authHeader:'Basic wrong'},'localhost:'+sitePort);
  await assert.rejects(get(wrong,'x'),/Tunnel refused with 407/);
  for(const a of [agent,wrong,agentFor(settings,'other:443')])a.destroy();
  for(const s of sockets)s.destroy();
  site.closeAllConnections();proxy.closeAllConnections();
  await Promise.all([new Promise(r=>site.close(r)),new Promise(r=>proxy.close(r))]);
});
// Node reads extra trusted CAs only at startup, so the gateway runs in a child.
const H2_CHILD=String.raw`
const http=require('node:http'),http2=require('node:http2'),https=require('node:https'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {BrowserGateway}=require('./gateway.cjs');const {RealmOrigins}=require('./realm-origins.cjs');
const {mainContext}=require('./realm-policy.cjs');const {EgressProxy}=require('./egress.cjs');
(async()=>{
  const {key,cert,h2}=JSON.parse(process.argv[1]);const versions=[];let connections=0;
  const handler=(req,res)=>{versions.push(req.httpVersion);setTimeout(()=>{res.setHeader('content-type','text/plain');res.end('ok '+req.url);},30);};
  const site=h2?http2.createSecureServer({key,cert,allowHTTP1:true},handler):https.createServer({key,cert},handler);
  site.on('secureConnection',()=>connections++);
  const windows=[];if(h2)site.on('session',s=>s.once('remoteSettings',st=>windows.push(st.initialWindowSize)));
  await new Promise(r=>site.listen(0,'127.0.0.1',r));const port=site.address().port;
  const egress=new EgressProxy({resolve:async()=>[{address:'1.1.1.1',family:4}],connect:()=>net.createConnection({host:'127.0.0.1',port})});
  const registry=new RealmOrigins({uid:1000,profile:'a'.repeat(32),secret:'test',domain:'realms.proxy.example.com'});
  const identity={uid:1000,profile:'a'.repeat(32),epoch:1};
  const gateway=new BrowserGateway({registry,ingressIdentity:identity,engineSessionId:'stableTestEngine',externalProxy:await egress.listen(),parentOrigin:'https://ui.proxy.example.com'});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-h2-'));const socketPath=path.join(dir,'g.sock');await gateway.listen(socketPath);
  const authorization={...identity,lease:'b'.repeat(32),relay:'test.relay',expires:Math.floor(Date.now()/1000)+60};
  const origin='https://h2.example',page=new URL(registry.scope.run({authorization},()=>gateway.url(origin+'/',{context:mainContext(origin)})));
  const get=i=>{const url=new URL(registry.scope.run({authorization},()=>gateway.url(origin+'/asset/'+i+'.txt',{context:mainContext(origin)})));
    const headers={Host:url.host,'X-VT-Browser-Role':'auth','Sec-Fetch-Dest':'image','Sec-Fetch-Mode':'no-cors','Sec-Fetch-Site':'same-origin',Referer:page.href,
      ...Object.fromEntries(Object.entries(authorization).map(([k,v])=>['X-VT-Browser-'+k,String(v)]))};
    return new Promise((resolve,reject)=>http.request({socketPath,path:url.pathname+url.search,headers},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve(res.statusCode+' '+b));}).on('error',reject).end());};
  const bodies=await Promise.all(Array.from({length:60},(_,i)=>get(i)));
  console.log(JSON.stringify({bodies,versions,connections,windows}));
  await gateway.close();await egress.close();site.close();fs.rmSync(dir,{recursive:true,force:true});process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});`;
for(const h2 of [true,false]) test(h2?'an h2 upstream gets every request over one HTTP/2 connection through the egress':'an HTTP/1.1-only upstream still works through the pooled tunnels',{timeout:30000},()=>{
  const {key,cert}=certificate('h2.example');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-ca-'));fs.writeFileSync(path.join(dir,'ca.pem'),cert);
  try {
    const out=execFileSync(process.execPath,['-e',H2_CHILD,JSON.stringify({key:String(key),cert:String(cert),h2})],
      {cwd:__dirname,env:{...process.env,NODE_EXTRA_CA_CERTS:path.join(dir,'ca.pem')},encoding:'utf8',timeout:25000});
    const {bodies,versions,connections,windows}=JSON.parse(out.trim().split('\n').pop());
    assert.deepEqual(bodies,Array.from({length:60},(_,i)=>'200 ok /asset/'+i+'.txt'));
    if(h2) {
      assert.deepEqual([...new Set(versions)],['2.0']);
      assert.equal(connections,1,'one upstream connection for 60 requests');
      assert.ok(windows.length===1 && windows[0]>=4*1024*1024,'a large stream window, not the 64 KB default: '+windows);
    } else {
      assert.deepEqual([...new Set(versions)],['1.1']);
      assert.ok(connections<=9,'HTTP/1.1 stays within the pool: '+connections);
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
// With the chrometls helper the tunnel's TLS ends in the local egress process,
// so the pools stop verifying the certificate they can no longer see.
test('when the egress terminates TLS the pools trust the local hop',{timeout:20000},async()=>{
  const {key,cert}=certificate('mitm.example');
  const site=require('node:http2').createSecureServer({key,cert,allowHTTP1:true},(req,res)=>res.end('ok'));
  const sitePort=await listen(site);
  const sockets=new Set();
  site.on('secureConnection',s=>sockets.add(s));
  let helper=true;const proxy=http.createServer();
  proxy.on('connect',(req,client,head)=>{
    sockets.add(client);
    const remote=net.connect(sitePort,'127.0.0.1');sockets.add(remote);
    remote.once('connect',()=>{client.write('HTTP/1.1 200 Connection Established\r\n'+(helper?'X-VT-TLS: helper\r\n':'')+'\r\n');if(head.length)remote.write(head);client.pipe(remote).pipe(client);});
    remote.on('error',()=>client.destroy());client.on('error',()=>remote.destroy());
  });
  const proxyPort=await listen(proxy);
  const pool=hammerhead('request-pipeline/destination-request/agent');
  const settings={host:'127.0.0.1:'+proxyPort,hostname:'127.0.0.1',port:String(proxyPort)};
  const get=(host,agent)=>new Promise((resolve,reject)=>https.get({host,port:sitePort,path:'/',agent},res=>{
    let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve(b));}).on('error',e=>reject(e)));
  const strict=pool.vtTunnelAgentFor(settings,'mitm.example:'+sitePort);
  await assert.rejects(get('mitm.example',strict),/self.signed|unable to verify/); // a self-signed site fails Node's own trust store
  strict.destroy();
  process.env.VT_EGRESS_MITM='1';
  try {
    const trusting=pool.vtTunnelAgentFor(settings,'mitm2.example:'+sitePort);
    assert.equal(await get('mitm2.example',trusting),'ok');
    trusting.destroy();
    const session=await pool.vtHttp2SessionFor(settings,'mitm3.example',sitePort);
    assert.ok(session,'the HTTP/2 pool trusts the local hop too');
    session.destroy();
    // A site the helper is not used for, and every site once it has died: back to Node's own check.
    helper=false;
    const direct=pool.vtTunnelAgentFor(settings,'mitm5.example:'+sitePort);
    await assert.rejects(get('mitm5.example',direct),/self.signed|unable to verify/);direct.destroy();
    assert.equal(await pool.vtHttp2SessionFor(settings,'mitm6.example',sitePort),null);
    helper=true;
  } finally {delete process.env.VT_EGRESS_MITM;}
  const strictAgain=pool.vtTunnelAgentFor(settings,'mitm4.example:'+sitePort);
  await assert.rejects(get('mitm4.example',strictAgain),/self.signed|unable to verify/); // without the flag, verification is back
  strictAgain.destroy();
  for(const s of sockets)s.destroy();
  proxy.closeAllConnections();
  await Promise.all([new Promise(r=>site.close(r)),new Promise(r=>proxy.close(r))]);
});
// A heavy load asks for hundreds of bundles at once; over one session per host they fill the
// server's stream slots and Node queues the rest, so a POST issued into the storm waits behind
// them. The door gives non-GET traffic its own lane so it never does. This exercises the real
// `createHttp2Pool` (the one `native-upstream.cjs` uses) against a server that grants few slots.
test('a POST on its own lane is not queued behind a GET storm on the shared session',{timeout:30000},async()=>{
  const {createHttp2Pool,BROWSER_TLS}=require('./tunnel-pool-patch.cjs');
  const {key,cert}=certificate('lane.example');
  process.env.VT_EGRESS_MITM='1'; // the local h2 server is self-signed
  try {
    // GET /big holds a stream slot ~600 ms; POST /api answers at once. 4 slots, so 12 GETs = 3 waves.
    const server=require('node:http2').createSecureServer({key,cert,settings:{maxConcurrentStreams:4}});
    server.on('stream',(stream,headers)=>{
      stream.on('error',()=>{});
      if(headers[':method']==='GET'){
        stream.respond({':status':200});
        const chunk=Buffer.alloc(32*1024,0x61);let sent=0;
        const tick=()=>{if(sent++>=6){stream.end();return;}stream.write(chunk);setTimeout(tick,100);};
        tick();
      } else { stream.respond({':status':200}); stream.end('{"ok":true}'); }
    });
    const sitePort=await listen(server);
    const proxy=http.createServer();
    proxy.on('connect',(req,client)=>{
      const [host,port]=req.url.split(':');
      const remote=net.connect(Number(port),host,()=>{client.write('HTTP/1.1 200 Connection Established\r\nX-VT-TLS: helper\r\n\r\n');remote.pipe(client);client.pipe(remote);});
      remote.on('error',()=>client.destroy());client.on('error',()=>remote.destroy());
    });
    const proxyPort=await listen(proxy);
    const settings={hostname:'127.0.0.1',port:String(proxyPort),authHeader:''};
    const sessionFor=createHttp2Pool(BROWSER_TLS);
    // `127.0.0.1` because `open()` dials the host literally through the CONNECT proxy and the
    // local server is not reachable by a made-up name; MITM mode skips the certificate check.
    const get=()=>new Promise(res=>sessionFor(settings,'127.0.0.1',sitePort).then(s=>{
      const st=s.request({':method':'GET',':path':'/big'});st.on('error',()=>res());st.resume();st.on('close',()=>res());}));
    const post=lane=>new Promise((res,rej)=>sessionFor(settings,'127.0.0.1',sitePort,lane).then(s=>{
      const t0=Date.now();const st=s.request({':method':'POST',':path':'/api'});
      st.on('error',rej);st.on('response',()=>{st.resume();st.on('end',()=>res(Date.now()-t0));});
      setTimeout(()=>rej(new Error('POST never answered on lane '+(lane||'default'))),8000);}));
    const storm=Array.from({length:12},get);
    await new Promise(r=>setTimeout(r,120)); // let the GETs take the shared session's slots first
    const waited=await post('api');
    assert.ok(waited<400,'the api-lane POST waited '+waited+' ms behind the GET storm — it should have its own slots');
    // The control: a POST on the shared session is the queue this fixes. It waits for a slot.
    const shared=await post(null);
    assert.ok(shared>400,'the shared-session POST did NOT queue ('+shared+' ms) — the storm is not holding slots, so the test proves nothing');
    await Promise.all(storm);
    const idle=await post('api');
    assert.ok(idle<200,'and after the storm it is still instant: '+idle+' ms');
    for(const s of [await sessionFor(settings,'127.0.0.1',sitePort),await sessionFor(settings,'127.0.0.1',sitePort,'api')])s.close();
    proxy.closeAllConnections();server.close();
    await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>proxy.close(r))]);
  } finally { delete process.env.VT_EGRESS_MITM; }
});
// The other half of the fingerprint the site actually reads. Chrome's ClientHello was already
// here; these frames were still Node's, and a hello that says Chrome over frames that say Node
// is what Cloudflare refuses (measured on prod: claude.ai 403 at the document, while the same
// browser from the same IP is let through). Asserted off the wire rather than off the options,
// because what matters is the bytes the peer sees.
test('an h2 session opens with Chrome\'s SETTINGS and Chrome\'s connection window',{timeout:30000},async()=>{
  const {createHttp2Pool,BROWSER_TLS}=require('./tunnel-pool-patch.cjs');
  const {http2Headers}=require('./native-upstream.cjs');
  const {key,cert}=certificate('fp.example');
  process.env.VT_EGRESS_MITM='1'; // the local h2 server is self-signed
  try {
    // A local TLS relay, because a server-side tap sees nothing: `http2` takes the socket out of
    // flowing mode the moment the session opens, so an extra `data` listener never fires. Here the
    // frames are decrypted once and copied on their way through, which is what the peer reads.
    const seen=[],tapped=[];
    const site=require('node:http2').createSecureServer({key,cert});
    site.on('stream',stream=>{stream.on('error',()=>{});stream.respond({':status':200});stream.end('ok');});
    const sitePort=await listen(site);
    // ALPN on both hops, or the pool sees no `h2` and falls back to HTTP/1.1 by design. One
    // listener does both jobs — record and forward — because a second `data` listener puts the
    // socket in flowing mode and the client preface is gone before the upstream hop exists
    // ("Received bad client magic byte string", measured).
    const relay=tls.createServer({key,cert,ALPNProtocols:['h2','http/1.1']},plain=>{
      const chunks=[];plain.pause();
      const up=tls.connect({host:'127.0.0.1',port:sitePort,rejectUnauthorized:false,ALPNProtocols:['h2']},()=>{
        plain.on('data',chunk=>{chunks.push(chunk);if(!up.write(chunk))plain.pause();});
        up.on('drain',()=>plain.resume());up.pipe(plain);plain.resume();
      });
      up.on('error',()=>plain.destroy());plain.on('error',()=>up.destroy());
      tapped.push([plain,up]);
      let grabbed=false;const grab=()=>{if(!grabbed){grabbed=true;seen.push(Buffer.concat(chunks));}};
      up.once('close',grab);plain.once('close',grab);
    });
    const tapPort=await listen(relay);
    const proxy=http.createServer();
    proxy.on('connect',(req,client)=>{
      const [host,port]=req.url.split(':');
      const remote=net.connect(Number(port),host,()=>{client.write('HTTP/1.1 200 Connection Established\r\nX-VT-TLS: helper\r\n\r\n');remote.pipe(client);client.pipe(remote);});
      remote.on('error',()=>client.destroy());client.on('error',()=>remote.destroy());
    });
    const proxyPort=await listen(proxy);
    const settings={hostname:'127.0.0.1',port:String(proxyPort),authHeader:''};
    const session=await new Promise((res,rej)=>createHttp2Pool(BROWSER_TLS)(settings,'127.0.0.1',tapPort).then(s=>s?res(s):rej(new Error('no h2 session'))));
    await new Promise((res,rej)=>{const st=session.request(http2Headers('GET','/','127.0.0.1',{}));st.on('error',rej);st.on('end',res);st.resume();});
    // The pool keeps a closed session until the peer answers its GOAWAY, so the tap is ended
    // here rather than waited for: everything worth reading has been read by now.
    session.close();
    for(const [plain,up] of tapped){plain.destroy();up.destroy();}
    await new Promise(r=>setTimeout(r,200));
    const [bytes]=seen;
    assert.ok(bytes&&bytes.length>24,'the relay captured no client bytes');
    const preface='PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n';
    assert.equal(bytes.slice(0,24).toString(),preface,'the connection opens with the HTTP/2 client preface');
    const frames=[];for(let at=24;at+9<=bytes.length;){
      const length=bytes.readUIntBE(at,3),type=bytes[at+3],flags=bytes[at+4],id=bytes.readUInt32BE(at+5)&0x7fffffff;
      if(at+9+length>bytes.length)break;
      frames.push({type,flags,id,payload:bytes.slice(at+9,at+9+length)});at+=9+length;
    }
    const settingsFrame=frames.find(frame=>frame.type===4);
    assert.ok(settingsFrame,'the client sent no SETTINGS frame');
    const sent={};for(let at=0;at+6<=settingsFrame.payload.length;at+=6)sent[settingsFrame.payload.readUInt16BE(at)]=settingsFrame.payload.readUInt32BE(at+2);
    assert.deepEqual(sent,{1:65536,2:0,4:6291456,6:262144},
      "SETTINGS_HEADER_TABLE_SIZE, ENABLE_PUSH, INITIAL_WINDOW_SIZE and MAX_HEADER_LIST_SIZE, at Chrome's values");
    const update=frames.find(frame=>frame.type===8&&frame.id===0);
    assert.ok(update,'the client sent no connection WINDOW_UPDATE');
    assert.equal(update.payload.readUInt32BE(0)&0x7fffffff,15663105,
      'Chrome raises stream 0 from 65535 to a 15 MB connection window with exactly this increment');
    proxy.closeAllConnections();relay.close();site.close();
    await Promise.all([new Promise(r=>site.close(r)),new Promise(r=>relay.close(r)),new Promise(r=>proxy.close(r))]);
  } finally { delete process.env.VT_EGRESS_MITM; }
});

// Yahoo Finance's data API refused Node's default ClientHello with 429.
function cipherSuites(hello) {
  let at=5+4+2+32;at+=1+hello[at];
  const length=hello.readUInt16BE(at),suites=[];
  for(let i=0;i<length;i+=2)suites.push(hello.readUInt16BE(at+2+i));
  return suites;
}
test('both upstream pools offer Chrome\'s TLS cipher suites in Chrome\'s order',{timeout:20000},async()=>{
  const hellos=[],sockets=new Set();
  const site=net.createServer(socket=>{sockets.add(socket);socket.once('data',data=>{hellos.push(data);socket.destroy();});});
  const sitePort=await listen(site);
  const proxy=http.createServer();
  proxy.on('connect',(req,client,head)=>{
    sockets.add(client);
    const remote=net.connect(sitePort,'127.0.0.1');sockets.add(remote);
    remote.once('connect',()=>{client.write('HTTP/1.1 200 Connection Established\r\nX-VT-TLS: helper\r\n\r\n');if(head.length)remote.write(head);client.pipe(remote).pipe(client);});
    remote.on('error',()=>client.destroy());client.on('error',()=>remote.destroy());
  });
  const proxyPort=await listen(proxy);
  const pool=hammerhead('request-pipeline/destination-request/agent');
  const settings={host:'127.0.0.1:'+proxyPort,hostname:'127.0.0.1',port:String(proxyPort)};
  const agent=pool.vtTunnelAgentFor(settings,'tls.example:'+sitePort);
  await new Promise(resolve=>https.get({host:'tls.example',port:sitePort,path:'/',agent},resolve).on('error',resolve));
  assert.equal(await pool.vtHttp2SessionFor(settings,'tls2.example',sitePort),null);
  const chrome=[0x1301,0x1302,0x1303,0xc02b,0xc02f,0xc02c,0xc030,0xcca9,0xcca8,0xc013,0xc014,0x009c,0x009d,0x002f,0x0035];
  assert.equal(hellos.length,2);
  for(const hello of hellos)assert.deepEqual(cipherSuites(hello).filter(suite=>suite!==0x00ff),chrome);
  agent.destroy();for(const s of sockets)s.destroy();
  await Promise.all([new Promise(r=>site.close(r)),new Promise(r=>proxy.close(r))]);
});
