'use strict';
// The page's end and the site's end of a WebSocket, for the door's socket tests: real handshakes and
// real frames over a real socket, short ones only. (A test file by name, so a release leaves it out.)
const {test}=require('node:test'),assert=require('node:assert/strict');
const http=require('node:http'),crypto=require('node:crypto'),{EventEmitter,once}=require('node:events');
const accept=key=>crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
class Peer extends EventEmitter {
  constructor(masks){super();this.masks=masks;this.readyState=0;this.held=Buffer.alloc(0);}
  attach(socket,head) {
    this.socket=socket;this.readyState=1;
    socket.on('data',chunk=>this.read(chunk));socket.on('error',()=>{});
    socket.on('close',()=>{this.readyState=3;this.emit('close');});
    if(head&&head.length)this.read(head);
    return this;
  }
  read(chunk) {
    this.held=Buffer.concat([this.held,chunk]);
    while(this.held.length>=2) {
      const masked=this.held[1]&128,length=this.held[1]&127,start=masked?6:2;
      assert.ok(length<126,'a short frame');
      if(this.held.length<start+length)return;
      const data=Buffer.from(this.held.subarray(start,start+length)),code=this.held[0]&15;
      if(masked)for(let i=0;i<length;i++)data[i]^=this.held[2+i%4];
      this.held=this.held.subarray(start+length);
      if(code===8){this.readyState=2;this.socket.end();}
      else if(code<3)this.emit('message',data,code===2);
    }
  }
  frame(code,data) {
    const mask=this.masks?crypto.randomBytes(4):null,body=Buffer.from(data);
    if(mask)for(let i=0;i<body.length;i++)body[i]^=mask[i%4];
    this.socket.write(Buffer.concat([Buffer.from([128|code,(mask?128:0)|body.length]),mask||Buffer.alloc(0),body]));
  }
  send(data,{binary=typeof data!=='string'}={}){this.frame(binary?2:1,data);}
  close(){if(this.readyState===1){this.readyState=2;this.frame(8,'');this.socket.end();}}
  terminate(){if(this.socket)this.socket.destroy();else this.request?.destroy();}
}
class WebSocket extends Peer {
  constructor(address,{headers,createConnection}) {
    super(true);
    const url=new URL(address.replace(/^ws/,'http')),key=crypto.randomBytes(16).toString('base64');
    this.request=http.request({host:url.hostname,path:url.pathname+url.search,createConnection,
      headers:{Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':key,...headers}});
    this.request.on('upgrade',(response,socket,head)=>{
      assert.equal(response.headers['sec-websocket-accept'],accept(key));
      this.emit('upgrade',response);this.attach(socket,head);this.emit('open');
    }).on('response',response=>{response.resume();this.emit('error',new Error('Unexpected server response: '+response.statusCode));})
      .on('error',error=>{if(this.readyState===0&&this.listenerCount('error'))this.emit('error',error);}).end();
  }
}
WebSocket.CLOSING=2;WebSocket.CLOSED=3;
class WebSocketServer {
  constructor(){this.clients=new Set();}
  handleUpgrade(request,socket,head,ready) {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '
      +accept(request.headers['sec-websocket-key'])+'\r\n\r\n');
    const client=new Peer(false).attach(socket,head);this.clients.add(client);client.on('close',()=>this.clients.delete(client));
    ready(client);
  }
  close(){}
}
module.exports={WebSocket,WebSocketServer};
if(require.main===module)test('the two ends understand each other',async()=>{
  const server=new WebSocketServer(),site=http.createServer();
  site.on('upgrade',(req,socket,head)=>server.handleUpgrade(req,socket,head,client=>client.on('message',(data,binary)=>client.send(data,{binary}))));
  await new Promise(done=>site.listen(0,'127.0.0.1',done));
  const client=new WebSocket('ws://127.0.0.1/',{headers:{},createConnection:()=>require('node:net').connect(site.address().port,'127.0.0.1')});
  await once(client,'open');client.send('中文');
  assert.deepEqual(await once(client,'message'),[Buffer.from('中文'),false]);
  const closed=once(client,'close');client.close();await closed;site.close();
});
