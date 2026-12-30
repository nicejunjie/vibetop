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
// WHAT IS NOT HERE YET, AND SAYS SO
//
// Untouched media has to be *streamed* with its `206`/`Content-Range` intact rather
// than buffered, so `stream()` hands back the live response and leaves the body
// unread. Cookie replay on a redirect, and the pooled-connection counters, belong
// with the gateway that owns them.

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const {createTunnelPool, BROWSER_TLS} = require('./tunnel-pool-patch.cjs');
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
  const plain = new http.Agent({keepAlive: true, maxSockets, maxFreeSockets: maxSockets, timeout});
  const tunnels = new Map();

  function destinationOf(url) { return url.hostname + ':' + (url.port || (url.protocol === 'https:' ? '443' : '80')); }

  // One request, sent. Returns the live response; `fetch` and `stream` decide what
  // happens to its body.
  function send({url, method = 'GET', headers = {}, body = null}) {
    const target = typeof url === 'string' ? new URL(url) : url;
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return Promise.reject(new Error('The egress carries http and https, not ' + target.protocol));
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
    const options = {method, headers: sent, path: target.pathname + target.search};
    if (secure) {
      const key = destinationOf(target);
      let agent = tunnels.get(key);
      if (!agent) { agent = agentFor(settings, key); tunnels.set(key, agent); }
      Object.assign(options, {agent, hostname: target.hostname, port, servername: target.hostname, ca});
    } else {
      // The absolute URI in the path is what makes this a proxied request rather
      // than a request to the proxy's own root; the credential rides with it and
      // the egress removes it before forwarding.
      Object.assign(options, {agent: plain, host: settings.hostname, port: Number(settings.port),
        path: target.protocol + '//' + target.host + target.pathname + target.search});
      if (settings.authHeader) sent['proxy-authorization'] = settings.authHeader;
    }
    return new Promise((resolve, reject) => {
      const transport = secure ? https : http;
      const request = transport.request({...options, timeout}, resolve);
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
      const refusal = !secure && egressRefusal(response.statusCode, response.headers);
      if (refusal) { response.resume(); return Promise.reject(Object.assign(new Error(refusal), {blocked: response.headers['x-vt-blocked']})); }
      return response;
    });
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
    if (encoding) { delete headers['content-encoding']; delete headers['content-length']; }
    return {statusCode: response.statusCode, headers, body: decoded, encoding: encoding || null, url: request.url};
  }

  // A body this process will not read — a video, a font — keeps its bytes, its
  // `Content-Encoding` and its `206` exactly as the site sent them.
  async function stream(request) {
    return fetch({...request, stream: true});
  }

  return {
    proxy: settings,
    fetch,
    stream,
    async close() {
      plain.destroy();
      for (const agent of tunnels.values()) agent.destroy();
      tunnels.clear();
    },
  };
}

module.exports = {createNativeUpstream, parseEgressProxy, acceptEncoding, forwardHeaders, header, decodeBody, egressRefusal, HOP_BY_HOP};
