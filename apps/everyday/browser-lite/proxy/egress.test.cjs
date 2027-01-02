'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EgressProxy,publicAddress}=require('./egress.cjs');
for(const address of ['127.0.0.1','0.0.0.0','10.1.2.3','172.16.2.3','192.168.1.2','169.254.169.254','100.64.0.1','224.0.0.1','240.0.0.1','::','::1','fc00::1','fe80::1','ff02::1','::ffff:127.0.0.1','64:ff9b::a00:1','2002:7f00:1::1','2001:db8::1']) {
 test('deny '+address,()=>assert.equal(publicAddress(address),false));
}
test('public IPv4 and IPv6',()=>{
 for(const ip of ['1.1.1.1','8.8.8.8','2606:4700:4700::1111'])assert.equal(publicAddress(ip),true);
});
test('mixed public/private DNS fails closed',async()=>{
 const p=new EgressProxy({resolve:async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]});
 await assert.rejects(p.destination('mixed.example',443),/Destination/);
});
test('global IPv6 addresses on local networks and newly assigned addresses are denied',async()=>{
 let local={eth0:[{address:'2600:1700:abcd:1::5',cidr:'2600:1700:abcd:1::5/64'}]};
 const p=new EgressProxy({interfaces:()=>local});
 await assert.rejects(p.destination('2600:1700:abcd:1::99',443));
 local={eth0:[{address:'8.8.8.8',cidr:'8.8.8.8/32'}]};
 await assert.rejects(p.destination('8.8.8.8',443));
});
test('socket connects to checked IP, never repeats hostname lookup',async()=>{
 const {EventEmitter}=require('node:events');let checks=0;let target;
 const p=new EgressProxy({resolve:async()=>{checks++;return [{address:'8.8.8.8',family:4}]},
  connect:options=>{target=options;const s=new EventEmitter();s.setTimeout=()=>{};queueMicrotask(()=>s.emit('connect'));return s}});
 await p.open('public.example',443);assert.equal(checks,1);assert.equal(target.host,'8.8.8.8');
});
test('a lookup that fails for a moment is tried again, one that keeps failing is reported',async()=>{
 const fail=code=>Object.assign(new Error('getaddrinfo '+code),{code}),run=async codes=>{let n=0;
  const p=new EgressProxy({resolve:async()=>{const code=codes[n++];if(code)throw fail(code);return [{address:'8.8.8.8',family:4}];}});
  return p.destination('public.example',443).then(a=>a.address+' '+n,e=>e.code+' '+n);};
 assert.deepEqual(await Promise.all([run(['EAI_AGAIN']),run(['EAI_AGAIN','EAI_AGAIN']),run(['ENOTFOUND']),run(Array(9).fill('EAI_AGAIN')),run(Array(9).fill('ENOTFOUND')),run(['EPERM'])]),
  ['8.8.8.8 2','8.8.8.8 3','8.8.8.8 2','EAI_AGAIN 3','ENOTFOUND 2','EPERM 1']);
});
test('nonweb ports and local aliases are denied',async()=>{
 const p=new EgressProxy({resolve:async()=>[{address:'127.0.0.1',family:4}]});
 await assert.rejects(p.destination('localhost.example',443));
 await assert.rejects(p.destination('public.example',22));
});
test('loopback listener requires its own random proxy credential',async()=>{
 const p=new EgressProxy();await p.listen();
 try {const status=await new Promise((resolve,reject)=>{require('node:http').get('http://127.0.0.1:'+p.server.address().port+'/',r=>{r.resume();resolve(r.statusCode)}).on('error',reject)});assert.equal(status,407)}
 finally{await p.close()}
});

test('HTTP relay uses the pinned socket and strips proxy credentials',async()=>{
 const http=require('node:http');const net=require('node:net');let seen;
 const target=http.createServer((req,res)=>{seen=req.headers;res.end('public fixture')});
 await new Promise(r=>target.listen(0,'127.0.0.1',r));
 const p=new EgressProxy({resolve:async()=>[{address:'8.8.8.8',family:4}],
   connect:options=>{assert.equal(options.host,'8.8.8.8');return net.createConnection({host:'127.0.0.1',port:target.address().port})}});
 await p.listen();
 try{
  const result=await new Promise((resolve,reject)=>{
   http.get({host:'127.0.0.1',port:p.server.address().port,path:'http://public.example/path',headers:{'Proxy-Authorization':p.authorization}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve([r.statusCode,b]))}).on('error',reject);
  });
  assert.deepEqual(result,[200,'public fixture']);assert.equal(seen.host,'public.example');assert.equal(seen['proxy-authorization'],undefined);
 }finally{await p.close();await new Promise(r=>target.close(r))}
});

test('own proxy domain is rejected before resolving a public tunnel address',async()=>{
 let resolutions=0;
 const proxy=new EgressProxy({deniedDomains:['nicejunjie.com'],resolve:async()=>{resolutions++;return [{address:'1.1.1.1',family:4}];}});
 for(const host of ['nicejunjie.com','bl-u1000-content.nicejunjie.com','VIBETOP.NICEJUNJIE.COM.'])await assert.rejects(proxy.destination(host,443),/not allowed/);
 assert.equal(resolutions,0);
 await proxy.destination('notnicejunjie.com',443);assert.equal(resolutions,1);
});
test('a burst past the connection limit waits for a slot instead of failing',async()=>{
 const {EventEmitter}=require('node:events');const sockets=[];
 const p=new EgressProxy({maxConnections:2,slotWait:2000,resolve:async()=>[{address:'8.8.8.8',family:4}],
  connect:()=>{const s=new EventEmitter();s.setTimeout=()=>{};s.destroy=()=>s.emit('close');sockets.push(s);queueMicrotask(()=>s.emit('connect'));return s}});
 await p.open('a.example',443);await p.open('b.example',443);
 const third=p.open('c.example',443);let done=false;third.then(()=>{done=true;});
 await new Promise(r=>setTimeout(r,50));assert.equal(done,false);
 sockets[0].destroy();await third;assert.equal(sockets.length,3);
});
test('the limit still fails once the wait expires',async()=>{
 const {EventEmitter}=require('node:events');
 const p=new EgressProxy({maxConnections:1,slotWait:50,resolve:async()=>[{address:'8.8.8.8',family:4}],
  connect:()=>{const s=new EventEmitter();s.setTimeout=()=>{};queueMicrotask(()=>s.emit('connect'));return s}});
 await p.open('a.example',443);
 await assert.rejects(p.open('b.example',443),/Connection limit/);
 assert.equal(p.waiters.length,0);
});
test('a policy refusal names its kind, so the tab can say why',async()=>{
 const p=new EgressProxy({interfaces:()=>({})});
 await assert.rejects(p.destination('192.168.68.43',443),error=>error.blocked==='local');
 await assert.rejects(p.destination('1.1.1.1',8443),error=>error.blocked==='port');
 const url=await p.listen();const {hostname,port,username,password}=new URL(url);
 const auth='Basic '+Buffer.from(username+':'+password).toString('base64');
 try {
  const connect=await new Promise((resolve,reject)=>require('node:http').request({host:hostname,port,method:'CONNECT',path:'192.168.68.43:443',headers:{'proxy-authorization':auth}})
   .on('connect',(res,socket)=>{socket.destroy();resolve(res);}).on('error',reject).end());
  assert.equal(connect.statusCode,403);assert.equal(connect.headers['x-vt-blocked'],'local');
  const plain=await new Promise((resolve,reject)=>require('node:http').request({host:hostname,port,path:'http://192.168.68.43:8080/',headers:{'proxy-authorization':auth}},
   res=>{res.resume();resolve(res);}).on('error',reject).end());
  assert.equal(plain.statusCode,403);assert.equal(plain.headers['x-vt-blocked'],'port');
 } finally {await p.close();}
});
test('an address that does not answer is passed over for the next, and refusals are asked again after a pause',async()=>{
 const {EventEmitter}=require('node:events');
 const run=async(addresses,down)=>{const tried=[];
  const p=new EgressProxy({interfaces:()=>({}),refusedWaits:[5,5],resolve:async()=>addresses.map(address=>({address,family:address.includes(':')?6:4})),
   connect:o=>{tried.push(o.host);const s=new EventEmitter();s.setTimeout=()=>{};s.destroy=()=>{};const fails=down(o.host,tried.length);
    queueMicrotask(()=>fails?s.emit('error',Object.assign(new Error('connect ECONNREFUSED'),{code:'ECONNREFUSED'})):s.emit('connect'));return s;}});
  return [await p.open('public.example',443).then(()=>'open',e=>e.code),...tried];};
 assert.deepEqual(await run(['2606:4700::1','8.8.8.8','8.8.4.4'],host=>host==='8.8.8.8'),['open','8.8.8.8','8.8.4.4']);
 assert.deepEqual(await run(['8.8.8.8'],(_h,n)=>n===1),['open','8.8.8.8','8.8.8.8']);
 assert.deepEqual(await run(['8.8.8.8'],()=>true),['ECONNREFUSED','8.8.8.8','8.8.8.8','8.8.8.8']);
 // A router that refuses everything for a moment: every address, pause, every address again.
 assert.deepEqual(await run(['8.8.8.8','8.8.4.4'],(_h,n)=>n<4),['open','8.8.8.8','8.8.4.4','8.8.8.8','8.8.4.4']);
});
// The Chrome-fingerprint helper (chrometls/) sits between the egress and the
// site for HTTPS tunnels: the egress hands it the pinned address and waits for
// a status line before the tab's CONNECT succeeds.
async function withHelper(handler,body){
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),net=require('node:net');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-helper-'));
 const socketPath=path.join(dir,'helper.sock');
 const helper=net.createServer(handler);
 await new Promise(r=>helper.listen(socketPath,r));
 const p=new EgressProxy({interfaces:()=>({}),resolve:async()=>[{address:'1.1.1.1',family:4}],
  connect:()=>{throw new Error('a spliced tunnel must not dial the site')},tlsHelperSocket:socketPath,helperFor:()=>true});
 const url=new URL(await p.listen());
 const auth='Basic '+Buffer.from(url.username+':'+url.password).toString('base64');
 try {return await body({proxy:p,url,auth});}
 finally {await p.close();helper.close();fs.rmSync(dir,{recursive:true,force:true});}
}
test('an HTTPS tunnel hands the pinned address to the TLS helper and pipes through it',{timeout:10000},async()=>{
 const lines=[];
 await withHelper(client=>{
  let buffer='';
  client.once('data',chunk=>{
   buffer+=chunk;
   const at=buffer.indexOf('\n');
   lines.push(buffer.slice(0,at));
   // "200" plus one byte glued after the newline: the egress must flush that
   // byte to the tab after its CONNECT 200, not lose it.
   client.write(Buffer.from('200\nS'));
   client.on('data',data=>client.write(data));
  });
 },async({url,auth})=>{
  const net=require('node:net');
  // A raw CONNECT client: Node's http client consumes bytes coalesced into the
  // 200 response itself, and in the real sequence the first TLS record arrives
  // at least one round trip after that 200, never glued to it.
  const {status,headers,echo}=await new Promise((resolve,reject)=>{
   const socket=net.connect(url.port,url.hostname,()=>{
    socket.write('CONNECT public.example:443 HTTP/1.1\r\nhost: public.example:443\r\nproxy-authorization: '+auth+'\r\n\r\n');
    socket.write('hello');
   });
   let seen=Buffer.alloc(0);
   socket.on('data',d=>{
    seen=Buffer.concat([seen,d]);
    if(seen.length>='HTTP/1.1 200 Connection Established\r\nX-VT-TLS: helper\r\n\r\n'.length+6){
     const text=String(seen);
     socket.destroy();
     resolve({status:Number(text.split(' ')[1]),headers:text.slice(0,text.indexOf('\r\n\r\n')),echo:text.slice(text.indexOf('\r\n\r\n')+4)});
    }
   });
   socket.on('error',reject);
  });
  assert.equal(status,200);
  assert.match(headers,/X-VT-TLS: helper/,'so that the engine knows whose certificate it gets');
  assert.deepEqual(lines,['public.example 1.1.1.1 443']);
  assert.equal(echo,'Shello'); // the bytes glued after "200\n" reached the tab, then the echoed write
 });
});
test('a helper that cannot reach the site names the failure like the egress does',{timeout:10000},async()=>{
 await withHelper(client=>client.once('data',()=>client.write('refused\n')),async({url,auth})=>{
  const http=require('node:http');
  const res=await new Promise((resolve,reject)=>{
   http.request({host:url.hostname,port:url.port,method:'CONNECT',path:'public.example:443',headers:{'proxy-authorization':auth}})
    .on('connect',(_r,socket)=>{socket.destroy();resolve(_r);}).on('error',reject).end();
  });
  assert.equal(res.statusCode,403);
  assert.equal(res.headers['x-vt-failed'],'refused');
 });
});
test('policy runs before the helper: a denied domain never reaches it',{timeout:10000},async()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),net=require('node:net');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-helper-'));
 const socketPath=path.join(dir,'helper.sock');
 let reached=0;
 const helper=net.createServer(client=>{reached++;client.destroy();});
 await new Promise(r=>helper.listen(socketPath,r));
 const p=new EgressProxy({interfaces:()=>({}),deniedDomains:['private.example'],resolve:async()=>[{address:'1.1.1.1',family:4}],
  connect:()=>{throw new Error('must not dial')},tlsHelperSocket:socketPath,helperFor:()=>true});
 const url=new URL(await p.listen());
 const auth='Basic '+Buffer.from(url.username+':'+url.password).toString('base64');
 try {
  const res=await new Promise((resolve,reject)=>{
   http.request({host:url.hostname,port:url.port,method:'CONNECT',path:'private.example:443',headers:{'proxy-authorization':auth}})
    .on('connect',(_r,socket)=>{socket.destroy();resolve(_r);}).on('error',reject).end();
  });
  assert.equal(res.statusCode,403);
  assert.equal(res.headers['x-vt-blocked'],'local');
  assert.equal(reached,0);
 } finally {await p.close();helper.close();fs.rmSync(dir,{recursive:true,force:true});}
});
// The committed binary, spoken to directly: hermetic because the helper dials
// a loopback address the egress would have pinned. Skipped when the checkout
// carries no build for this platform.
test('the real vt-chrometls splices TLS with the engine\'s ALPN',{timeout:30000},async()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),tls=require('node:tls'),http2=require('node:http2');
 const {execFileSync}=require('node:child_process');
 const binary=[path.join(__dirname,'vt-chrometls'),path.join(__dirname,'..','chrometls','vt-chrometls')].find(p=>fs.existsSync(p));
 if(!binary){console.log('skip: no vt-chrometls build');return;}
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vt-chrometls-'));
 const socketPath=path.join(dir,'h.sock');
 const certificate=()=>{
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=h2.example',
   '-addext','subjectAltName=DNS:h2.example','-keyout',path.join(dir,'key.pem'),'-out',path.join(dir,'cert.pem')],{stdio:'ignore'});
  return {key:fs.readFileSync(path.join(dir,'key.pem')),cert:fs.readFileSync(path.join(dir,'cert.pem'))};
 };
 const {key,cert}=certificate();
 const h2site=http2.createSecureServer({key,cert},(req,res)=>res.end('over h2'));
 // h1-capable but h2-preferring, like Cloudflare: an http/1.1 offer must
 // actually reach it as http/1.1, or the engine's h1 agent speaks HTTP text
 // into an h2 session. A pure-h1 fixture cannot tell (it never picks h2).
 const h1site=http2.createSecureServer({key,cert,allowHTTP1:true},(req,res)=>res.end('over h1'));
 await new Promise(r=>h2site.listen(0,'127.0.0.1',r));
 await new Promise(r=>h1site.listen(0,'127.0.0.1',r));
 const {spawn}=require('node:child_process');
 const child=spawn(binary,['--socket',socketPath,'--ca',path.join(dir,'cert.pem')],{stdio:'ignore'});
 for(let i=0;i<60&&!fs.existsSync(socketPath);i++)await new Promise(r=>setTimeout(r,50));
 const hop=(port,alpn)=>new Promise((resolve,reject)=>{
  const sock=net.connect(socketPath);
  let buffer='';
  sock.on('data',function onData(chunk){
   buffer+=chunk;
   const at=buffer.indexOf('\n');
   if(at<0)return;
   const status=buffer.slice(0,at);
   if(status!=='200')return reject(new Error('helper: '+status));
   sock.removeListener('data',onData);
   const rest=buffer.slice(at+1);
   if(rest.length)sock.unshift(Buffer.from(rest,'latin1'));
   const secure=tls.connect({socket:sock,servername:'h2.example',rejectUnauthorized:false,ALPNProtocols:alpn},()=>resolve(secure));
   secure.on('error',reject);
  });
  sock.on('error',reject);
  sock.write('h2.example 127.0.0.1 '+port+'\n');
 });
 try {
  const secure=await hop(h2site.address().port,['h2','http/1.1']);
  assert.equal(secure.alpnProtocol,'h2');
  const session=http2.connect('https://h2.example',{createConnection:()=>secure});
  const body=await new Promise((resolve,reject)=>{const req=session.request({':method':'GET',':path':'/'});let b='';req.setEncoding('utf8');
   req.on('data',d=>b+=d);req.on('end',()=>resolve(b));req.on('error',reject);});
  assert.equal(body,'over h2');
  session.destroy();
  const plain=await hop(h1site.address().port,['http/1.1']);
  assert.equal(plain.alpnProtocol,'http/1.1');
  // The socket is already the TLS session: write HTTP directly into it (an
  // https.request with a socket option would wrap it in TLS a second time).
  const text=await new Promise((resolve,reject)=>{
   let b='';
   plain.on('data',d=>{b+=d;if(b.includes('over h1')){plain.destroy();resolve(b);}});
   plain.on('error',reject);
   plain.write('GET / HTTP/1.1\r\nhost: h2.example\r\nconnection: close\r\n\r\n');
  });
  assert.match(text,/200 OK[\s\S]*over h1/);
  // A destination that answers nothing comes back as the kind the tab reports.
  await assert.rejects(hop(1,['http/1.1']),/refused/);
 } finally {child.kill();h2site.close();h1site.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('a site that cannot be reached is reported by what happened',async()=>{
 const http=require('node:http'),{EventEmitter}=require('node:events'),{pageErrorReason}=require('./page-error.cjs');
 const {engineRequire}=require('./engine.cjs');
 const {vtTunnelAgentFor}=engineRequire('testcafe-hammerhead/lib/request-pipeline/destination-request/agent.js');
 const reason=async options=>{const p=new EgressProxy({interfaces:()=>({}),...options}),url=new URL(await p.listen());
  const proxy={hostname:url.hostname,port:url.port,authHeader:'Basic '+Buffer.from(url.username+':'+url.password).toString('base64')};
  try {return pageErrorReason(await new Promise((resolve,reject)=>require('node:https').request({host:'public.example',port:443,agent:vtTunnelAgentFor(proxy,'public.example:443')},reject).on('error',resolve).end()));}
  finally {await p.close();}};
 const refuse=()=>{const s=new EventEmitter();s.setTimeout=()=>{};s.destroy=()=>{};queueMicrotask(()=>s.emit('error',Object.assign(new Error('x'),{code:'ECONNREFUSED'})));return s;};
 assert.equal(await reason({resolve:async()=>[{address:'8.8.8.8',family:4}],connect:refuse}),'The site refused the connection.');
 assert.equal(await reason({resolve:async()=>{throw Object.assign(new Error('getaddrinfo'),{code:'ENODATA'});}}),'The site could not be reached.');
});
test('the helper is for the sites that need it; every other tunnel is the site\'s own, and says nothing',{timeout:10000},async()=>{
 const {usesHelper}=require('./egress.cjs');
 assert.deepEqual(['chatgpt.com','cdn.oaistatic.com','discord.com','notchatgpt.com','medium.com'].map(usesHelper),[true,true,false,false,false]);
 const http=require('node:http'),net=require('node:net');
 const site=net.createServer(s=>s.end());await new Promise(r=>site.listen(0,'127.0.0.1',r));
 const p=new EgressProxy({interfaces:()=>({}),resolve:async()=>[{address:'1.1.1.1',family:4}],
  connect:()=>net.connect(site.address().port,'127.0.0.1'),tlsHelperSocket:'/nowhere'});
 const url=new URL(await p.listen());
 try {
  const res=await new Promise((resolve,reject)=>http.request({host:url.hostname,port:url.port,method:'CONNECT',path:'discord.com:443',
   headers:{'proxy-authorization':'Basic '+Buffer.from(url.username+':'+url.password).toString('base64')}})
   .on('connect',(r,socket)=>{socket.destroy();resolve(r);}).on('error',reject).end());
  assert.equal(res.statusCode,200);assert.equal(res.headers['x-vt-tls'],undefined);
 } finally {await p.close();site.close();}
});
