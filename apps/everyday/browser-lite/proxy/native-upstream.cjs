'use strict';
// The native engine's way out — part 3 of the four in `engine/adapter.cjs`.
//
// WHY THIS FILE IS IN proxy/ AND NOT IN engine/
//
// `engine/independence.test.js` forbids anything under `engine/` from requiring a
// module that resolves through `node_modules`, and the way out needs exactly that
// kind of module: Lite's own tunnel pool (`tunnel-pool-patch.cjs`) is what dials
// the guarded egress with a browser's TLS ClientHello, because Node's own hello is
// scored as a bot by some origins (Yahoo Finance's data API answered 429 to it).
// So the engine declares `fetch` as one of its four jobs and the gateway hands it
// this. Nothing here requires the old engine.
//
// THE WIRE, WHICH IS THE OLD ENGINE'S
//
//   http://   one request to the proxy whose path is the absolute URI, Host the site's
//   https://  CONNECT to the proxy, TLS inside the tunnel, at most 8 tunnels per host
//
// Both carry the egress's own credential in `Proxy-Authorization`, which the egress
// strips and a site never sees. Redirects are NOT followed: the old engine rewrites
// `Location` and hands the 3xx to the browser, and an engine that followed them
// itself would answer a page's `history` with a destination the proxy URL it was
// given never mentioned.
//
// THE VERSION OF HTTP THE SITE SEES
//
// `https://` asks the tunnel pool for HTTP/2 first, over the same CONNECT and the same
// browser ClientHello, and falls back to the HTTP/1.1 tunnel above. It is not a speed
// feature. Cloudflare scores a visitor partly on the version the request arrives on, and
// measured through Lite's own `/cdn-cgi/trace` the two engines were identical on ip,
// `tls=`, `kex=` and user agent and differed on one line — `http=http/2` for the engine
// being replaced, `http=http/1.1` for this door — which is what decided codepen.io: over
// h2 the pen editor loads, over h1.1 Cloudflare answers the document `403` with its
// managed challenge, and that challenge then asks for a frame this door never gets to
// serve. The old engine reaches h2 the same way (`vtHttp2SessionFor` in
// `tunnel-pool-patch.cjs`), so the pool here is that one, unmodified.
//
// WHAT A REFUSAL LOOKS LIKE
//
// The egress is the policy, and it refuses in two voices: over HTTPS it fails the
// CONNECT (403 + `X-VT-Blocked`, or `X-VT-Failed` with why the dial failed), over
// plain HTTP it answers the request itself with those same headers. Both arrive
// here as one named error, so the gateway's error page (`page-error.cjs`) says the
// same thing whichever scheme a site happens to be on. That asymmetry is still
// visible in the deployed path, where `gateway.cjs` has to wrap the old engine's
// `sendRequest` to patch the plain-HTTP voice onto the HTTPS one; here it is one
// answer at the door.
//
// THE ONE ANSWER THAT IS NOT A RESPONSE
//
// `upgrade()` is here rather than in a file of its own because dialling *is* this file's
// knowledge: the absolute-form request line that makes a plain request a proxied one, the
// CONNECT that makes a secure one, the egress credential, and the two voices of a refusal.
// A WebSocket needs all four and no body handling, so it is the same way out with a
// different last step; the policy around it — which headers the site is given, what the tab
// is handed back — is `native-websocket.cjs`.

// WHAT IS NOT HERE YET, AND SAYS SO
//
// Untouched media has to be *streamed* with its `206`/`Content-Range` intact rather
// than buffered, so `stream()` hands back the live response and leaves the body
// unread. Cookie replay on a redirect, and the pooled-connection counters, belong
// with the gateway that owns them.

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const {createTunnelPool, createHttp2Pool, BROWSER_TLS} = require('./tunnel-pool-patch.cjs');
const {zstdSupported} = require('./zstd-patch.cjs');

// RFC 9110 §7.6.1, plus the proxy's own pair: the credential is between this
// process and the egress, and a site must not find out that one exists.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'proxy-connection', 'proxy-authenticate']);

// The encodings Node can undo. `deflate` is the zlib format, which is what a
// server means by it in HTTP even though the name suggests raw deflate.
const DECODERS = {gzip: zlib.gunzipSync, 'x-gzip': zlib.gunzipSync, deflate: zlib.inflateSync, br: zlib.brotliDecompressSync};
// The capability check is `zstd-patch.cjs`'s, so the two engines agree on whether
// this Node can undo zstd rather than each deciding it from zlib separately.
if (zstdSupported()) DECODERS.zstd = zlib.zstdDecompressSync;

// The egress's address, as `egress-relay.cjs` prints it, in the shape the tunnel
// pool and a plain `http.request` both want — the same shape the old engine's
// `setExternalProxySettings` builds, so one string configures either engine.
function parseEgressProxy(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('The egress proxy must be a URL, got ' + JSON.stringify(value)); }
  if (url.protocol !== 'http:') throw new Error('The egress proxy is reachable over http, not ' + url.protocol);
  if (!url.hostname) throw new Error('The egress proxy needs a host: ' + value);
  const credential = url.username || url.password
    ? Buffer.from(decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)).toString('base64')
    : '';
  return {host: url.host, hostname: url.hostname, port: url.port || '80', authHeader: credential ? 'Basic ' + credential : ''};
}

// The browser's own `Accept-Encoding` goes out unchanged when Node can undo every
// token in it; zstd is stripped when it cannot, because a body this process cannot
// decode is a blank tab (a Cloudflare challenge served as zstd did exactly that).
// Stripping is also what keeps a Chrome user looking like Chrome to the site.
function acceptEncoding(value, supported = !!DECODERS.zstd) {
  if (value === undefined || supported) return value;
  const kept = String(value).split(',').map(part => part.trim()).filter(part => part && !/^zstd(\s*;.*)?$/i.test(part));
  return kept.length ? kept.join(', ') : 'identity';
}

// Read a header the way HTTP says to: by name, whatever case it was written in.
function header(headers, name) {
  for (const [held, value] of Object.entries(headers || {})) if (held.toLowerCase() === name) return value;
  return undefined;
}

// Copy the caller's headers without the hop-by-hop ones, keeping the case it wrote
// them in: the old engine goes as far as rebuilding the browser's original case from
// `rawHeaders` because some servers ignore a lower-cased header, so dropping case on
// the floor here would be a regression the first time one of those is opened.
function forwardHeaders(headers, overrides) {
  const out = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null || HOP_BY_HOP.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  for (const [name, value] of Object.entries(overrides)) {
    for (const held of Object.keys(out)) if (held.toLowerCase() === name) delete out[held];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

// HTTP/2 forbids on the wire what `HOP_BY_HOP` already keeps off, plus `Host` (the
// authority goes in `:authority`) and the `h2-settings` draft header. The same list the
// old engine's `formatRequestHttp2Headers` subtracts, so both doors hand a site the same
// header block. Names are lower-cased because the version says they must be — which is
// also what a browser sends on h2, so the case the page wrote them in is not lost so much
// as never having been on this particular wire.
const H2_FORBIDDEN = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'http2-settings', 'host']);

// The four pseudo-headers in Chrome's order, with `:scheme` written out rather than left to
// Node: the key order here is the order they go on the wire, and Cloudflare reads that order
// straight off the header block (it is the last field of the Akamai HTTP/2 fingerprint). Node's
// order is `:method, :path, :authority` + an appended `:scheme` — `m,p,a,s` — where Chrome sends
// `m,a,s,p`, and that difference alone is enough for a site to tell Lite from the browser whose
// ClientHello Lite just sent. See `tunnel-pool-patch.cjs` for the frame half of the same story.
function http2Headers(method, path, authority, headers, scheme = 'https') {
  const out = {':method': method, ':authority': authority, ':scheme': scheme, ':path': path};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (H2_FORBIDDEN.has(lower)) continue;
    out[lower] = value;
  }
  return out;
}

// A stream the site never answered was never processed upstream, so the request can be
// sent again — over HTTP/1.1, which is what the old engine's patched `DestinationRequest`
// does with exactly these two families: the two `NGHTTP2` protocol errors it names itself
// (a session that turned out to want HTTP/1.1), and the codes that mean a session was
// closing under the stream. Anything after a response is a truncated body, which is an
// error and not a retry: the page has already been told the status.
// An internal error may have come after the site acted, so only a read is repeated on one
// (office.com's document, 2026-12-30).
function http2Retryable(error, responded, method = 'GET') {
  const text = String(error && error.code) + ' ' + String(error && error.message);
  if (!responded && /NGHTTP2_INTERNAL_ERROR/.test(text)) return method === 'GET' || method === 'HEAD';
  if (/ERR_HTTP2_STREAM_ERROR.*(NGHTTP2_PROTOCOL_ERROR|NGHTTP2_HTTP_1_1_REQUIRED)/.test(text)) return true;
  return !responded && /REFUSED_STREAM|ENHANCE_YOUR_CALM|GOAWAY|ERR_HTTP2_INVALID_SESSION|ERR_HTTP2_STREAM_CANCEL|ERR_HTTP2_SESSION_ERROR/.test(text);
}

// The egress's plain-HTTP voice of a policy refusal, which arrives as an ordinary
// response rather than as a failed tunnel.
function egressRefusal(statusCode, headers) {
  const blocked = headers['x-vt-blocked'];
  if (statusCode === 403 && (blocked === 'local' || blocked === 'port')) return 'Destination blocked (VT-BLOCKED:' + blocked + ')';
  if (statusCode === 407) return 'The egress refused this process\'s proxy credential (407)';
  return null;
}

function decodeBody(body, encoding) {
  if (!encoding) return body;
  const decode = DECODERS[encoding];
  if (!decode) throw new Error('The site sent a body encoded as ' + encoding + ', which this process cannot decode');
  try { return decode(body); }
  catch (error) { throw new Error('The site\'s ' + encoding + ' body could not be decoded: ' + error.message); }
}

/**
 * `createNativeUpstream({proxy})` — one way out for one gateway.
 *
 * `.fetch({url, method, headers, body})`   → `{statusCode, headers, body, encoding}`
 * `.stream({url, ...})`                    → `{statusCode, headers, res}` with the body unread
 *
 * Both are the shape `engine/adapter.cjs` expects in its `fetch` slot.
 */
function createNativeUpstream({proxy, ca, maxSockets = 8, timeout = 30000} = {}) {
  const settings = typeof proxy === 'string' ? parseEgressProxy(proxy) : proxy;
  if (!settings || !settings.hostname) throw new Error('A guarded egress proxy is required');
  // The pool Lite already ships: keep-alive tunnels through the egress, at most 8
  // per host, Chrome's cipher order, and the named errors for a refused CONNECT.
  const agentFor = createTunnelPool(BROWSER_TLS);
  // A second pool of the same shape, used only by `upgrade()` below, so a page that opens a
  // dozen sockets on load cannot queue its own fetches behind its own handshakes (`upgrade()`
  // says why that is the reason, and why a socket already open is not).
  const upgradedFor = createTunnelPool(BROWSER_TLS);
  const plain = new http.Agent({keepAlive: true, maxSockets, maxFreeSockets: maxSockets, timeout});
  const tunnels = new Map();
  const upgradedTunnels = new Map();
  // HTTP/2 over the same CONNECT and the same ClientHello, one session per destination —
  // the old engine's pool, with its ten-minute backoff for a site that answers `http/1.1`
  // and its 60 s idle close. This door remembers the sessions it was handed so `close()`
  // can shut the ones it opened (the pool keeps its own map, and drops a session when it
  // closes, however that happened).
  const sessionFor = createHttp2Pool(ca ? {...BROWSER_TLS, ca} : BROWSER_TLS);
  const sessions = new Set();

  function destinationOf(url) { return url.hostname + ':' + (url.port || (url.protocol === 'https:' ? '443' : '80')); }

  // HTTP/1.1, through the tunnel (`https`) or straight at the egress (`http`).
  // `refusalIsAResponse` is the plain branch's second voice of the egress's policy: a
  // blocked destination over `http://` answers as an ordinary response carrying
  // `X-VT-Blocked`, where over `https://` the same policy fails the CONNECT.
  function sendOverHttp11(transport, where, {method, headers, path}, body, refusalIsAResponse) {
    return new Promise((resolve, reject) => {
      const request = transport.request({...where, method, headers, path, timeout}, resolve);
      // `timeout` is Node's socket idle timeout, so a 50 MB download over one slow
      // tunnel is not a site that took too long to respond; the CONNECT has its own
      // 20 s inside the pool. The word `timeout` in the message is load-bearing —
      // page-error.cjs reads the reason out of it, and a name it cannot classify
      // blames DNS for a site that was merely slow.
      request.once('timeout', () => request.destroy(new Error('Upstream timeout: the site took too long to respond')));
      // A CONNECT the egress refused names itself (tunnel-pool-patch.cjs); a socket
      // failure arrives as Node's own code, which page-error.cjs reads.
      request.once('error', reject);
      if (body === null || body === undefined) request.end();
      else request.end(body);
    }).then(response => {
      const refusal = refusalIsAResponse && egressRefusal(response.statusCode, response.headers);
      if (refusal) { response.resume(); return Promise.reject(Object.assign(new Error(refusal), {blocked: response.headers['x-vt-blocked']})); }
      return response;
    });
  }

  // The same request over HTTP/2, resolving with the same shape: a readable stream with
  // `statusCode` and `headers` on it, which is what `collect()` and `stream()` read. The
  // pseudo-headers are the frame's business, not the header block a page may see, so
  // `:status` becomes `statusCode` and its cousins are dropped. A stream that dies before
  // the site answers comes back marked `vtHttp2Retry`, because `send()` can still send
  // that request — over the tunnel above.
  function sendOverHttp2(session, {method, path, authority, headers, body}) {
    return new Promise((resolve, reject) => {
      let responded = false;
      // No answer yet: a slow site, or a connection that died (`watch` in the pool tells them apart).
      const doubt = setTimeout(() => session.vtCheck && session.vtCheck(true), 5000);
      doubt.unref();
      const fail = error => clearTimeout(doubt) || reject(Object.assign(error, {vtHttp2Retry: http2Retryable(error, responded, method)}));
      let stream;
      try { stream = session.request(http2Headers(method, path, authority, headers), {endStream: body === null || body === undefined}); }
      catch (error) { return fail(error); }   // a session closed between asking and sending
      stream.once('response', answer => {
        responded = true; clearTimeout(doubt);
        const statusCode = Number(answer[':status']);
        const responseHeaders = {};
        for (const [name, value] of Object.entries(answer)) if (!name.startsWith(':')) responseHeaders[name] = value;
        resolve(Object.assign(stream, {statusCode, headers: responseHeaders}));
      });
      stream.once('error', fail);
      // An idle timeout on this stream, with the same meaning it has on a tunnel request.
      stream.setTimeout(timeout, () => stream.destroy(new Error('Upstream timeout: the site took too long to respond')));
      if (body !== null && body !== undefined) stream.end(body);
    });
  }

  // Diagnostics only (`VT_BROWSER_DIAGNOSTICS=1`): name the request a site answered badly.
  // The destination is the one thing a proxy URL hides — the browser sees a hashed token
  // path — so without this line "a `400` on chatgpt.com" is a symptom with no route, and the
  // only way to get one is to reproduce the page in a fixture. Status and URL only, never a
  // header or a body.
  function noteStatus(response, target) {
    if (process.env.VT_BROWSER_DIAGNOSTICS !== '1' || !(response.statusCode >= 400)) return response;
    console.error('Browser upstream ' + response.statusCode + ' ' + String(target.href).slice(0, 160));
    return response;
  }

  // One request, sent. Returns the live response; `fetch` and `stream` decide what
  // happens to its body. `https://` asks the site over HTTP/2 first (see the header).
  async function send({url, method = 'GET', headers = {}, body = null, http1 = false}) {
    const target = typeof url === 'string' ? new URL(url) : url;
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error('The egress carries http and https, not ' + target.protocol);
    }
    const secure = target.protocol === 'https:';
    const port = Number(target.port) || (secure ? 443 : 80);
    const offered = header(headers, 'accept-encoding');
    const sent = forwardHeaders(headers, {
      // The site must see its own Host even though the socket goes to the proxy.
      host: target.host,
      'accept-encoding': acceptEncoding(offered),
    });
    if (target.username || target.password) {
      // Credentials belong in the URL's destination, not in the request line the
      // egress parses: it refuses a target that still carries them.
      if (!Object.keys(sent).some(name => name.toLowerCase() === 'authorization')) {
        sent.authorization = 'Basic ' + Buffer.from(decodeURIComponent(target.username) + ':' + decodeURIComponent(target.password)).toString('base64');
      }
    }
    const path = target.pathname + target.search;
    if (secure) {
      // `null` is the pool's way of saying this site is not HTTP/2 — refused CONNECT, no
      // ALPN match, dial failed — and it parks such a destination for ten minutes, so a
      // site that is genuinely HTTP/1.1-only pays for one dial, not for every request.
      // Non-GET traffic gets its own HTTP/2 session (see `createHttp2Pool`'s `lane`): a page's
      // POST — ChatGPT's `conversation/init`, a form submit, a `fetch` mutation — must not queue
      // behind the ~300 bundle GETs that fill the shared session's stream slots on a heavy load.
      const lane = method === 'GET' || method === 'HEAD' ? undefined : 'api';
      // `http1`: the caller saw this site break off an HTTP/2 body and wants the other protocol.
      // A request whose connection turned out to be dead goes out again on a new one, once, as in Chrome.
      for (let again = false; ; again = true) {
        const session = http1 ? null : await sessionFor(settings, target.hostname, port, lane).catch(() => null);
        if (!session || session.closed || session.destroyed) break;
        sessions.add(session);
        try {
          return noteStatus(await sendOverHttp2(session, {method, path, authority: target.host, headers: sent, body}), target);
        } catch (error) {
          if (!error.vtHttp2Retry) throw error;
          if (again || !/connection to the site died/.test(error.message)) break;
        }
      }
      const key = destinationOf(target);
      let agent = tunnels.get(key);
      if (!agent) { agent = agentFor(settings, key); tunnels.set(key, agent); }
      return noteStatus(await sendOverHttp11(https, {agent, hostname: target.hostname, port, servername: target.hostname, ca},
        {method, headers: sent, path}, body, false), target);
    }
    // The absolute URI in the path is what makes this a proxied request rather
    // than a request to the proxy's own root; the credential rides with it and
    // the egress removes it before forwarding.
    if (settings.authHeader) sent['proxy-authorization'] = settings.authHeader;
    return noteStatus(await sendOverHttp11(http, {agent: plain, host: settings.hostname, port: Number(settings.port)},
      {method, headers: sent, path: target.protocol + '//' + target.host + path}, body, true), target);
  }

  function collect(response) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('aborted', () => reject(new Error('The site closed the connection mid-body')));
      response.once('end', () => resolve(Buffer.concat(chunks)));
    });
  }

  // The body, undone — unless the caller asked to read it itself. `stream: true` hands
  // back the live response with its headers, which is what lets a pipeline decide from
  // the `Content-Type` alone whether a 40 MB video is worth buffering at all. An
  // encoding this process has no decoder for is reported in `encoding` and left as the
  // site sent it rather than thrown on: the header stays on the response, so a caller
  // that is only passing bytes through still delivers something a browser can read, and
  // a caller that means to rewrite the text can look at the field and decline. That is
  // the old engine's answer too.
  async function fetch(request) {
    const response = await send(request);
    if (request && request.stream) return {statusCode: response.statusCode, headers: response.headers, res: response, url: request.url};
    const body = await collect(response);
    const encoding = String(response.headers['content-encoding'] || '').toLowerCase().split(/[,;]\s*/)[0];
    const decoded = decodeBody(body, DECODERS[encoding] ? encoding : '');
    const headers = {...response.headers};
    // Only a body that was actually undone loses its header: a token with no decoder left the
    // bytes as the site sent them, and stripping the header would hand the browser encoded
    // bytes labelled plain — the opposite of the pass-through the comment above promises.
    if (DECODERS[encoding]) { delete headers['content-encoding']; delete headers['content-length']; }
    return {statusCode: response.statusCode, headers, body: decoded, encoding: encoding || null, url: request.url};
  }

  // A body this process will not read — a video, a font — keeps its bytes, its
  // `Content-Encoding` and its `206` exactly as the site sent them.
  async function stream(request) {
    return fetch({...request, stream: true});
  }

  // A WebSocket, dialled. `send()` waits for a response and hands back a body; an upgrade has
  // no body — the site answers `101 Switching Protocols` and the socket *is* the rest of the
  // conversation — so this resolves with the live socket:
  //
  //   `.upgrade({url, headers, head, signal})` → `{statusCode, headers, socket, head}`
  //
  // `socket` is the connection to the site, non-null only when the site switched protocols;
  // anything else (`401`, `404`, the egress's own `403`) arrives with `socket: null` and the
  // dial already closed, because nobody is reading a WebSocket handshake's body. `head` is any
  // frame bytes the site sent inside the same read as its handshake — they belong to the page,
  // so they travel out with the answer rather than being read here.
  //
  // WHY IT DOES NOT BORROW THE POOL ABOVE
  //
  // The reason is the handshake, not the open socket — which is the opposite of what this
  // comment claimed until it was measured. A live upgraded socket costs the pool nothing: Node
  // takes it out of the agent's accounting the moment it switches protocols, so twelve live
  // sockets leave the agent counting zero and a page requested over that same agent answers
  // immediately. A *burst* of handshakes does cost: `tunnel-pool-patch.cjs` holds a placeholder
  // in `agent.sockets` while each CONNECT is in flight (that is what stops a burst opening one
  // tunnel per request), so twelve simultaneous upgrades fill the eight slots and the ninth
  // waits for one to clear — measured as two waves, with a page issued in the same tick ending
  // up thirteenth in the queue. A page that opens a dozen sockets on load is exactly that
  // burst, and it would then be waiting for its own assets behind its own handshakes.
  //
  // So this dials its own: a fresh socket for `ws:`, and a tunnel pool of its own for `wss:` —
  // the same CONNECT, the same browser ClientHello and the same egress credential as the
  // request path above. Borrowing the request pool would also couple the two lifetimes:
  // `close()` drops one pool's tunnels without touching sockets a page is still using.
  function upgrade({url, headers = {}, head = null, signal = null} = {}) {
    const target = typeof url === 'string' ? new URL(url) : url;
    // The destination arrives in its **web** form — `http://site/socket`, even for a `wss:`
    // socket — because that is what a proxy URL's destination slot carries: a proxy URL whose
    // slot says `ws:` is one neither engine's codec parses (`realm-url.cjs`'s `webUrl` is what
    // turns it back for the registry, and this line is what turns it round again). The `ws:`/
    // `wss:` spellings are accepted too, because a caller holding a socket's own URL should not
    // have to un-write it.
    const scheme = {'ws:': 'ws', 'wss:': 'wss', 'http:': 'ws', 'https:': 'wss'}[target.protocol];
    if (!scheme) return Promise.reject(new Error('A WebSocket dials ws or wss, not ' + target.protocol));
    const secure = scheme === 'wss';
    const port = Number(target.port) || (secure ? 443 : 80);
    // The two headers that *make* it an upgrade are asserted here rather than trusted from the
    // caller: a dial that forgot them completes as a `200` with a body, which is a wrong answer
    // nobody would notice until a page's socket hung.
    const sent = {...headers, connection: 'Upgrade', upgrade: 'websocket'};
    const options = {method: 'GET', headers: sent, path: target.pathname + target.search, signal, timeout};
    if (secure) {
      const key = destinationOf(target);
      let agent = upgradedTunnels.get(key);
      if (!agent) { agent = upgradedFor(settings, key); upgradedTunnels.set(key, agent); }
      Object.assign(options, {agent, hostname: target.hostname, port, servername: target.hostname, ca});
    } else {
      // Absolute-form, like the plain branch of `send()`, and with the same reason: the egress
      // reads the destination out of the request line. It answers an upgrade whose target is
      // `ws:` or `http:` (`egress.cjs`'s `upgrade()`), rewrites the request line to the site's
      // own path, and pipes the bytes back — so the scheme the site is dialled under is `ws:`.
      Object.assign(options, {agent: false, host: settings.hostname, port: Number(settings.port),
        path: 'ws://' + target.host + target.pathname + target.search});
      if (settings.authHeader) sent['proxy-authorization'] = settings.authHeader;
    }
    return new Promise((resolve, reject) => {
      const transport = secure ? https : http;
      const request = transport.request(options);
      request.once('upgrade', (response, socket, prefix) => {
        // `timeout` above is a *request* idle timeout; a socket a page leaves quiet for ten
        // minutes is a healthy socket, not one that took too long to answer.
        socket.setTimeout(0);
        resolve({statusCode: response.statusCode, headers: response.headers, socket, head: prefix});
      });
      request.once('response', response => {
        // Not a switch: the site (or the egress) answered the handshake like a request.
        const refusal = !secure && egressRefusal(response.statusCode, response.headers);
        response.destroy();
        if (refusal) reject(Object.assign(new Error(refusal), {blocked: response.headers['x-vt-blocked']}));
        else resolve({statusCode: response.statusCode, headers: response.headers, socket: null, head: null});
      });
      request.once('timeout', () => request.destroy(new Error('Upstream timeout: the site took too long to answer the WebSocket handshake')));
      request.once('error', reject);
      request.end(head && head.length ? head : undefined);
    });
  }

  return {
    proxy: settings,
    fetch,
    stream,
    upgrade,
    async close() {
      plain.destroy();
      for (const agent of tunnels.values()) agent.destroy();
      for (const agent of upgradedTunnels.values()) agent.destroy();
      // `close()` not `destroy()`: a session that is mid-stream would have its streams cut,
      // and the pool drops each of these from its own map the same way on an idle close.
      for (const session of sessions) { try { session.close(); } catch (error) { /* already gone */ } }
      sessions.clear();
      tunnels.clear();
      upgradedTunnels.clear();
    },
  };
}

module.exports = {createNativeUpstream, parseEgressProxy, acceptEncoding, forwardHeaders, header, decodeBody, egressRefusal,
  http2Headers, http2Retryable, HOP_BY_HOP, H2_FORBIDDEN, DECODERS};
