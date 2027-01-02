'use strict';
// With an upstream proxy (Lite's egress), Hammerhead built a new tunnel-agent
// for every HTTPS request, so each request paid a fresh CONNECT, TCP and TLS
// handshake and nothing was reused. claude.ai's ~160 module scripts became
// ~160 simultaneous connections to one host, and Anthropic's asset CDN started
// resetting them ("Can't reach Claude"). Browsers send these over one HTTP/2
// connection, or at most 6 HTTP/1.1 ones. Use one keep-alive agent per proxy
// that opens each connection through a CONNECT tunnel and reuses it, at most 8
// per host.
const fs=require('node:fs');
// Node's default TLS ClientHello does not look like a browser's, and some
// origins refuse it: Yahoo Finance's data API answered every chart and crumb
// request with 429, so charts never loaded, while real Chrome on the same IP
// got 200. Offer Chrome's cipher suites, signature algorithms and curves, in
// Chrome's order. The pools are serialized into the engine, so they take these
// as an argument rather than closing over them.
// With the chrometls helper the tunnel's TLS terminates in that local process,
// which validates the site's real certificate; the engine's client then trusts
// the private local hop (VT_EGRESS_MITM) instead of the certificate it can no
// longer see. The egress says which tunnels those are (X-VT-TLS): for every other one,
// and when the helper has died, Node validates as before.
const BROWSER_TLS={
  ciphers:['TLS_AES_128_GCM_SHA256','TLS_AES_256_GCM_SHA384','TLS_CHACHA20_POLY1305_SHA256',
    'ECDHE-ECDSA-AES128-GCM-SHA256','ECDHE-RSA-AES128-GCM-SHA256','ECDHE-ECDSA-AES256-GCM-SHA384','ECDHE-RSA-AES256-GCM-SHA384',
    'ECDHE-ECDSA-CHACHA20-POLY1305','ECDHE-RSA-CHACHA20-POLY1305','ECDHE-RSA-AES128-SHA','ECDHE-RSA-AES256-SHA',
    'AES128-GCM-SHA256','AES256-GCM-SHA384','AES128-SHA','AES256-SHA'].join(':'),
  sigalgs:'ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256:rsa_pkcs1_sha256:ecdsa_secp384r1_sha384:rsa_pss_rsae_sha384:rsa_pkcs1_sha384:rsa_pss_rsae_sha512:rsa_pkcs1_sha512',
  ecdhCurve:'X25519:P-256:P-384',
};
function createTunnelPool(browserTls) {
  var http = require('http'), https = require('https'), tls = require('tls'), net = require('net');
  var agents = new Map();
  class TunnelAgent extends https.Agent {
    constructor(proxy) {
      super({keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8, maxFreeSockets: 8, timeout: 30000, scheduling: 'lifo'});
      this.vtProxy = proxy;
    }
    createConnection(options, callback) {
      var proxy = this.vtProxy, host = options.host || options.hostname, target = host + ':' + options.port;
      var headers = {host: target}, settled = false, agent = this, name = options._agentKey;
      if (proxy.authHeader) headers['proxy-authorization'] = proxy.authHeader;
      // Node counts a socket toward maxSockets only once an async
      // createConnection finishes, so a burst would open one tunnel per
      // request. Hold the slot with a placeholder until then; further
      // requests queue and reuse the pooled connections.
      var placeholder = {destroy: function () {}, vtPlaceholder: true};
      (agent.sockets[name] = agent.sockets[name] || []).push(placeholder);
      function finish(error, socket) {
        if (settled) { if (socket) socket.destroy(); return; }
        settled = true;
        var list = agent.sockets[name], at = list ? list.indexOf(placeholder) : -1;
        if (at >= 0) list.splice(at, 1);
        if (list && !list.length) delete agent.sockets[name];
        callback(error, socket);
      }
      var req = http.request({host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: target, headers: headers, agent: false});
      req.once('connect', function (res, socket) {
        if (res.statusCode !== 200) {
          socket.destroy();
          // The egress refused this destination by policy (X-VT-Blocked):
          // say so, under a code Hammerhead won't report as a DNS failure.
          var kind = res.headers['x-vt-blocked'];
          if (kind === 'local' || kind === 'port') {
            var denied = new Error('Destination blocked (VT-BLOCKED:' + kind + ')'); denied.code = 'EVTBLOCKED';
            return finish(denied);
          }
          // The egress says why it could not connect; ECONNRESET reads as DNS.
          var why = {dns: 'DNS: no such address', refused: 'ECONNREFUSED', timeout: 'Connect timeout', unreachable: 'Destination unreachable'}[res.headers['x-vt-failed']];
          var refused = new Error(why || 'Tunnel refused with ' + res.statusCode); refused.code = why ? 'EVTFAILED' : 'ECONNRESET';
          return finish(refused);
        }
        finish(null, tls.connect(Object.assign({}, browserTls, {socket: socket, servername: options.servername || (net.isIP(host) ? undefined : host),
          rejectUnauthorized: !(process.env.VT_EGRESS_MITM && res.headers['x-vt-tls'] === 'helper'), ca: options.ca, session: options.session, ALPNProtocols: ['http/1.1']})));
      });
      req.once('error', function (error) { finish(error); });
      req.setTimeout(20000, function () { req.destroy(new Error('Tunnel timeout')); });
      req.end();
    }
  }
  function idle(agent) {
    return !Object.keys(agent.sockets).length && !Object.keys(agent.freeSockets).length && !Object.keys(agent.requests).length;
  }
  return function agentFor(proxy, destination) {
    var key = proxy.hostname + ':' + proxy.port + ':' + (proxy.authHeader || '') + '|' + destination;
    var agent = agents.get(key);
    if (!agent) {
      if (agents.size >= 256) agents.forEach(function (old, oldKey) { if (idle(old)) { old.destroy(); agents.delete(oldKey); } });
      agent = new TunnelAgent(proxy); agents.set(key, agent);
    }
    return agent;
  };
}
// HTTP/1.1 keep-alive still caps a host at 8 connections, so ChatGPT's ~300
// preloaded chunks queued for 15 s behind them. Browsers send these over one
// HTTP/2 connection. Offer h2 by ALPN inside the same CONNECT tunnel and reuse
// one session per destination; servers that answer http/1.1 keep the pool.
function createHttp2Pool(browserTls) {
  var http = require('http'), http2 = require('http2'), tls = require('tls'), net = require('net');
  var sessions = new Map(), pending = new Map(), h1Only = new Map();
  var H1_RETRY_MS = 10 * 60 * 1000, CONNECT_MS = 10000, IDLE_MS = 60000, MAX_SESSIONS = 256;
  // Chrome's SETTINGS and Chrome's connection window, not Node's, because the session opens
  // behind Chrome's ClientHello and Cloudflare reads both. Its bot score is built from the
  // HTTP/2 fingerprint — SETTINGS, the stream-0 `WINDOW_UPDATE`, and the pseudo-header order —
  // and a hello that says Chrome over frames that say Node reads as a spoof rather than as a
  // browser. Measured through this pool against the same site: Lite `2:0;4:4194304|33488897|0`
  // where the browser that gets through sends `1:65536;2:0;4:6291456;6:262144|15663105|0`, and
  // claude.ai answers Lite 403 at the document while the same browser from the same IP is let
  // in. Node reaches 32 MB on stream 0 and so sends a different increment; Chrome sits at
  // 15 MB (`65535 + 15663105`), which is still room for ChatGPT's 5 MB chunks.
  var SETTINGS = {headerTableSize: 65536, enablePush: false, initialWindowSize: 6291456, maxHeaderListSize: 262144};
  var SESSION_WINDOW = 15 * 1024 * 1024, SESSION_MEMORY_MB = 96;
  // A home router forgets a quiet connection without telling either end. Nothing closes it here, and every new
  // request goes into it: that site timed out for as long as its reader kept trying. Ask as Chrome does, with
  // a PING; a connection on which nothing at all came back meanwhile is dead. A slow answer is no proof, its
  // bytes count as life.
  var ASK_MS = 10000, ANSWER_MS = 5000;
  function watch(session, socket) {
    var asked = Date.now(), waiting = false;
    session.vtCheck = function (now) {
      if (waiting || session.closed || session.destroyed || (!now && Date.now() - asked < ASK_MS)) return;
      asked = Date.now(); waiting = true;
      var heard = socket.bytesRead, timer;
      function look() {
        if (socket.bytesRead === heard) return session.destroy(Object.assign(new Error('The connection to the site died'), {code: 'ERR_HTTP2_SESSION_ERROR'}));
        heard = socket.bytesRead; timer = setTimeout(look, ANSWER_MS); timer.unref();
      }
      timer = setTimeout(look, ANSWER_MS); timer.unref();
      session.once('close', function () { clearTimeout(timer); });
      try { session.ping(function () { waiting = false; clearTimeout(timer); }); } catch (e) { waiting = false; clearTimeout(timer); }
    };
  }
  function open(proxy, host, port, done) {
    var settled = false, timer = setTimeout(function () { finish(null); }, CONNECT_MS);
    function finish(session) { if (settled) return; settled = true; clearTimeout(timer); done(session); }
    var headers = {host: host + ':' + port};
    if (proxy.authHeader) headers['proxy-authorization'] = proxy.authHeader;
    var req = http.request({host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: host + ':' + port, headers: headers, agent: false});
    req.once('error', function () { finish(null); });
    req.once('connect', function (res, socket) {
      if (res.statusCode !== 200) { socket.destroy(); return finish(null); }
      var secure = tls.connect(Object.assign({}, browserTls, {socket: socket, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: !(process.env.VT_EGRESS_MITM && res.headers['x-vt-tls'] === 'helper'), ALPNProtocols: ['h2', 'http/1.1']}));
      secure.once('error', function () { secure.destroy(); finish(null); });
      secure.once('secureConnect', function () {
        if (secure.alpnProtocol !== 'h2') { h1Only.set(host + ':' + port, Date.now()); secure.destroy(); return finish(null); }
        // Node's default 64 KB stream window caps the whole shared session at
        // 64 KB per round trip: ChatGPT's 5 MB of chunks took 1.8 s, not 0.3 s.
        // Chrome's own window is wider still, so opening it up costs nothing.
        // Node refuses new streams (ENHANCE_YOUR_CALM) once a session buffers
        // more than maxSessionMemory (10 MB by default): room for the windows.
        var session = http2.connect('https://' + host + ':' + port, {createConnection: function () { return secure; },
          maxSessionMemory: SESSION_MEMORY_MB, settings: SETTINGS});
        watch(session, socket);
        // Never rethrow from a session event: one bad upstream must not end the process.
        session.on('error', function () { session.destroy(); });
        session.once('connect', function () {
          try { session.setLocalWindowSize(SESSION_WINDOW); } catch (e) {}
          finish(session);
        });
        session.once('close', function () { finish(null); });
      });
    });
    req.end();
  }
  // `lane` splits one destination across more than one session. A ChatGPT-class load asks for
  // ~300 script bundles at once; over the single session this pool keeps per host they fill the
  // server's maxConcurrentStreams (Cloudflare answers 100) and Node queues the rest FIFO — so the
  // app's own `conversation/init` POST, issued into that storm, waits behind ~200 queued bundle
  // GETs for a stream slot (measured through this pool against a 100-slot server: 5.7 s behind 300
  // slow GETs, 0 ms after). A browser never shares one connection between a script flood and its
  // XHRs; it keeps separate connections, and h2's one-connection-per-host is the whole reason the
  // queue exists. So the door asks for a second lane for non-GET traffic: same host, same browser
  // TLS, its own 100 slots, so a POST never queues behind the bundle storm. The old engine's
  // patched agent calls this with three arguments and stays on the one shared lane it always had.
  return function sessionFor(proxy, host, port, lane) {
    port = Number(port) || 443;
    var destination = host + ':' + port, key = proxy.hostname + ':' + proxy.port + ':' + (proxy.authHeader || '') + '|' + destination + (lane ? '#' + lane : '');
    var failed = h1Only.get(destination);
    if (failed && Date.now() - failed < H1_RETRY_MS) return Promise.resolve(null);
    var current = sessions.get(key);
    if (current && !current.closed && !current.destroyed) { current.vtCheck(); return Promise.resolve(current); }
    if (pending.has(key)) return pending.get(key);
    var promise = new Promise(function (resolve) {
      open(proxy, host, port, function (session) {
        pending.delete(key);
        if (!session) return resolve(null);
        if (sessions.size >= MAX_SESSIONS) sessions.forEach(function (old, oldKey) { old.close(); sessions.delete(oldKey); });
        sessions.set(key, session);
        session.setTimeout(IDLE_MS, function () { session.close(); });
        session.once('close', function () { if (sessions.get(key) === session) sessions.delete(key); });
        session.once('goaway', function () { if (sessions.get(key) === session) sessions.delete(key); });
        resolve(session);
      });
    });
    pending.set(key, promise);
    return promise;
  };
}
const SEND_FROM=`        const http2Session = !this.opts.disableHttp2 && this.opts.isHttps && !this.opts.isWebSocket && !this.opts.proxy &&
            await (0, http2_1.getHttp2Session)(this.opts.requestId, this.opts.protocol + '//' + this.opts.host);`;
const SEND_TO=`        const http2Session = this.opts.proxy && this.opts.isHttps && !this.opts.isWebSocket && !this.vtHttp1
            ? await requestAgent.vtHttp2SessionFor(this.opts.proxy, this.opts.hostname, this.opts.port)
            : !this.opts.disableHttp2 && this.opts.isHttps && !this.opts.isWebSocket && !this.opts.proxy &&
            await (0, http2_1.getHttp2Session)(this.opts.requestId, this.opts.protocol + '//' + this.opts.host);`;
// A stream refused before any response (GOAWAY, REFUSED_STREAM, a session
// that just closed) was never processed upstream: resend it over HTTP/1.1.
const RETRY_FROM=`            if (DestinationRequest._isHttp2ProtocolError(err)) {
                session.destroy();
                this._sendReal();
            }`;
const RETRY_TO=`            if (DestinationRequest._isHttp2ProtocolError(err) || (!this.vtHttp2Responded && /REFUSED_STREAM|ENHANCE_YOUR_CALM|GOAWAY|ERR_HTTP2_INVALID_SESSION|ERR_HTTP2_STREAM_CANCEL|ERR_HTTP2_SESSION_ERROR/.test(String(err.code) + ' ' + err.message))) {
                if (DestinationRequest._isHttp2ProtocolError(err)) session.destroy();
                this.vtHttp1 = true;
                this._sendReal();
            }`;
const RESPONSE_FROM=`        stream.on('response', headers => {
            const http2res`;
const RESPONSE_TO=`        stream.on('response', headers => {
            this.vtHttp2Responded = true;
            const http2res`;
const FROM=`        reqOpts.agent = tunnel_agent_1.default.httpsOverHttp({
            proxy,
            rejectUnauthorized: true,
        });
        return;`;
function patchTunnelPool(engineRequire) {
  const file=engineRequire.resolve('testcafe-hammerhead/lib/request-pipeline/destination-request/agent.js');
  let code=fs.readFileSync(file,'utf8');
  if(!code.includes('vtTunnelAgentFor(proxy')) {
    if(code.split(FROM).length!==2)throw new Error('Tunnel pool patch anchor changed: '+file);
    code=code.replace(FROM,()=>"        reqOpts.agent = vtTunnelAgentFor(proxy, reqOpts.hostname + ':' + (reqOpts.port || 443));\n        return;");
  }
  if(!code.includes('/* vt-tunnel-pool-v6 */')) {
    // A reused engine tree may carry earlier pool versions: replace them.
    const prior=code.indexOf('\n/* vt-tunnel-pool');
    if(prior>=0)code=code.slice(0,prior);
    const tlsLook=JSON.stringify(BROWSER_TLS);
    code+='\n/* vt-tunnel-pool-v6 */ var vtTunnelAgentFor = ('+createTunnelPool.toString()+')('+tlsLook+');\nexports.vtTunnelAgentFor = vtTunnelAgentFor;\n';
    code+='/* vt-http2-pool-v6 */ var vtHttp2SessionFor = ('+createHttp2Pool.toString()+')('+tlsLook+');\nexports.vtHttp2SessionFor = vtHttp2SessionFor;\n';
  }
  fs.writeFileSync(file,code);
  const sender=engineRequire.resolve('testcafe-hammerhead/lib/request-pipeline/destination-request/index.js');
  let send=fs.readFileSync(sender,'utf8');
  if(send.includes('vtHttp2SessionFor')) {
    // Upgrade an earlier version of the retry list in a reused engine tree.
    const prior='/REFUSED_STREAM|GOAWAY|ERR_HTTP2_INVALID_SESSION|';
    if(send.includes(prior))fs.writeFileSync(sender,send.replace(prior,'/REFUSED_STREAM|ENHANCE_YOUR_CALM|GOAWAY|ERR_HTTP2_INVALID_SESSION|'));
    return;
  }
  for(const [from,to] of [[SEND_FROM,SEND_TO],[RETRY_FROM,RETRY_TO],[RESPONSE_FROM,RESPONSE_TO]]) {
    if(send.split(from).length!==2)throw new Error('HTTP/2 tunnel patch anchor changed: '+from.slice(0,60));
    send=send.replace(from,()=>to);
  }
  fs.writeFileSync(sender,send);
}
module.exports={patchTunnelPool,createTunnelPool,createHttp2Pool,BROWSER_TLS};
