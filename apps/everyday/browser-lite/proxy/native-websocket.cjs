'use strict';
// The native door's WebSocket answer: which headers the site is given for a handshake, what
// the tab is handed back, and who closes what when either end hangs up.
//
// WHY THIS IS NOT THE REQUEST PATH
//
// A WebSocket handshake is a request only in its first hundred bytes. After the site's
// `101 Switching Protocols` there is no status, no body and no end — the socket *is* the rest
// of the conversation, in frames neither end reads. So the door cannot run a socket through
// `native-serve.cjs`, which buffers a body and writes a status line; it dials
// (`native-upstream.cjs`'s `upgrade()`), answers the tab, and then gets out of the way and
// pipes. This module is the part between those three steps: the policy, and the teardown.
//
// THE THREE HEADER DECISIONS THAT ARE NOT COPYING
//
// `Host` and `Cookie` are the site's own, for the same reasons the request path gives: the
// socket goes to the egress, and the realm's cookie space holds Lite's `__Host-s|…` mirror
// rather than the site's names (`native-request.cjs` says why forwarding the tab's `Cookie`
// as written would introduce the site to names Lite invented).
//
// `Origin` is the site's own origin, which is *not* what `native-request.cjs` decides for a
// request — and the two answers are not in conflict. A request's `Origin` is the realm's,
// because the realm is the origin the site should see for this tab and Lite's CORS policy
// answers in those terms. A handshake is different: a site checks it against the page that
// opened the socket (cross-site WebSocket hijacking is checked exactly this way), and the page
// it means is `https://site.example`, not a `bl-…` host the site never wrote. That page is the
// caller's to name (`origin`): it is often not the host the socket goes to. This used to send the
// destination's own, `wss://ws.qualified.com` for a page of optimizely.com, and a chat that
// checks refused every visitor.
//
// `Referer` is dropped. A browser sends none with a handshake, and the tab's would be a proxy
// URL: a `bl-…` address with a session id in it, which the site could only misread.
//
// `Connection` and `Upgrade` are *removed* here, not set: the tab writes
// `Connection: keep-alive, Upgrade`, and the dial (`native-upstream.cjs`'s `upgrade()`) asserts
// the pair itself, because a dial that sent neither completes as an ordinary `200`.
//
// WHAT IS NOT RELAYED BACK
//
// The tab gets the switch it asked for: the status line, `Upgrade`/`Connection`, the site's
// `Sec-WebSocket-*` answers, and the mirror copies of any `Set-Cookie` the handshake carried
// (the jar is fed first — a cookie a socket set is a cookie the page then reads). The site's
// `Server`, `Date` and `Connection: keep-alive` are not: a socket is not keep-alive, and a
// header the tab cannot act on is only a thing to fingerprint.
//
// WHO CLOSES WHAT
//
// Either end ending ends the other, as it does for a streamed body: a tab that navigates away
// must not leave a site's socket open, and a site that drops the line must fail the page's
// `WebSocket` rather than leave it `CONNECTING` forever. A tab that hangs up *during* the dial
// gets nothing at all — there is nobody left to tell — and a tab that is still there gets a
// named `502`/`504`, because a socket that fails without a word cannot be told apart from a
// blocked site.

const http = require('node:http');
const {HOP_BY_HOP} = require('./native-upstream.cjs');
const {failedKind} = require('./egress.cjs');

// The tab's own address, the tab's own cookie space, and a header a handshake does not send.
const TAB_ONLY = new Set(['host', 'origin', 'cookie', 'referer']);

// What a site's switch may say back, in the case a browser writes them in.
// `upgrade`/`connection` are written by the door rather than copied, because a browser
// requires them and a site that omitted them still switched.
const SWITCH_HEADERS = [['sec-websocket-accept', 'Sec-WebSocket-Accept'],
  ['sec-websocket-extensions', 'Sec-WebSocket-Extensions'], ['sec-websocket-protocol', 'Sec-WebSocket-Protocol']];

/**
 * The handshake to send the site: the tab's, with the realm's address and cookie space
 * undone, and the upgrade's own two headers left for the dial to assert.
 *
 * `destination` is the site's own URL (`ws://site.example/socket`); `cookie` is the header
 * the door's jar produced for it, or null when the jar holds nothing; `origin` is the site
 * origin of the page that opened the socket.
 */
function upgradeHeaders({headers = {}, cookie = null, destination = '', origin = null} = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const lower = name.toLowerCase();
    // `HOP_BY_HOP` carries the tab's `connection: keep-alive, Upgrade` and `upgrade` away with
    // it, which is right here: the dial writes the pair itself, in the one form that is an
    // upgrade rather than a suggestion of one.
    if (HOP_BY_HOP.has(lower) || TAB_ONLY.has(lower)) continue;
    out[lower] = value;
  }
  let target = null;
  try { target = new URL(destination); } catch {}
  if (target) out.host = target.host;
  if (origin) out.origin = origin;
  if (cookie) out.cookie = cookie;
  return out;
}

// The bytes the tab is answered with. `status` is a code, `headers` the site's, `copies` the
// mirror `Set-Cookie` lines the door decided to hand back.
function answerHead({statusCode = 502, headers = {}, upgraded = false, copies = []} = {}) {
  const lines = ['HTTP/1.1 ' + statusCode + ' ' + (http.STATUS_CODES[statusCode] || 'Unknown')];
  if (upgraded) {
    lines.push('Upgrade: websocket', 'Connection: Upgrade');
    for (const [name, written] of SWITCH_HEADERS) {
      const value = headers[name];
      if (value !== undefined && value !== null) lines.push(written + ': ' + value);
    }
  } else {
    lines.push('Connection: close');
  }
  for (const copy of [].concat(copies || [])) lines.push('Set-Cookie: ' + copy);
  return lines.join('\r\n') + '\r\n\r\n';
}

// A refusal the page can see. `X-VT-Failed` is the egress's own header name, so a journal
// line about a socket reads the same as one about a page.
function failureHead(error) {
  const kind = failedKind(error);
  return 'HTTP/1.1 ' + (kind === 'timeout' ? '504 Gateway Timeout' : '502 Bad Gateway') +
    '\r\nConnection: close\r\nX-VT-Failed: ' + kind + '\r\n\r\n';
}

/**
 * Answer one admitted upgrade.
 *
 * `upstream` is `createNativeUpstream()`'s answer (only `.upgrade()` is called), `socket` is
 * the tab's socket — a `Duplex`, not a `ServerResponse`, which is how `receive()` knows an
 * upgrade from a request — and `destination`/`cookie` are the two facts the door alone holds:
 * which site this socket is for, and what that site's jar says to send.
 *
 * `mirror(setCookies)` is the door's jar, fed and turned into the copies the tab may keep;
 * without it a handshake's `Set-Cookie` is dropped rather than misread as the realm's own.
 *
 * Resolves to one word for the tests and the log: `upgraded`, `answered` (the site refused the
 * switch), `failed` (it could not be dialled), `abandoned` (the tab hung up first).
 */
async function relayUpgrade({upstream, req, socket, head = null, destination, origin = null, cookie = null, mirror = null, log = () => {}} = {}) {
  if (!upstream || typeof upstream.upgrade !== 'function') throw new Error('the native WebSocket answer needs a way out (upstream.upgrade)');
  if (!destination) throw new Error('the native WebSocket answer needs a destination');
  // The tab's bytes are part of the conversation from the first frame, and a socket in flowing
  // mode loses whatever nobody has taken yet — so it waits, and the pipe resumes it.
  socket.pause();
  // Hang the error listener up before the dial, not after it. The dial below needs a full
  // CONNECT+TLS round trip, and a tab closed during it — the ordinary way a WebSocket upgrade
  // dies, not the exotic way — emits `error` on this socket. A `close` listener does not
  // swallow an `error`: Node rethrows it as an unhandled `error` event, and that ends the
  // whole per-user door, taking every other tab the user has open with it.
  socket.on('error', () => {});
  const controller = new AbortController();
  const hungUp = () => controller.abort();
  socket.once('close', hungUp);
  let answer;
  try {
    answer = await upstream.upgrade({url: destination, head, signal: controller.signal,
      headers: upgradeHeaders({headers: req.headers, cookie, destination, origin})});
  } catch (error) {
    socket.removeListener('close', hungUp);
    if (socket.destroyed) return 'abandoned';
    log('failed', error);
    socket.end(failureHead(error));
    return 'failed';
  }
  socket.removeListener('close', hungUp);
  const setCookies = answer.headers && answer.headers['set-cookie'] ? [].concat(answer.headers['set-cookie']) : [];
  const copies = mirror && setCookies.length ? [].concat(mirror(setCookies) || []) : [];
  if (!answer.socket) {
    // The site answered the handshake like a request — `401`, `404`, the egress's own `403`.
    socket.end(answerHead({statusCode: answer.statusCode, copies}));
    return 'answered';
  }
  // The site's end gets the same treatment the moment this process holds it: it may already
  // have been reset by the time the write below reaches it.
  answer.socket.on('error', () => {});
  if (socket.destroyed) { answer.socket.destroy(); return 'abandoned'; }
  socket.write(answerHead({statusCode: answer.statusCode, headers: answer.headers, upgraded: true, copies}));
  // Bytes the site sent inside the same read as its switch are already frames.
  if (answer.head && answer.head.length) socket.write(answer.head);
  answer.socket.pipe(socket);
  socket.pipe(answer.socket);
  const finish = () => { answer.socket.destroy(); socket.destroy(); };
  answer.socket.once('close', finish);
  socket.once('close', finish);
  // An aborted socket mid-frame is how both a tab closing and a site dropping the line
  // arrive; the teardown above has already run by the time either would be reported, and
  // neither socket can throw any more — both listeners went on at the top of this function.
  log('upgraded', answer);
  return 'upgraded';
}

module.exports = {upgradeHeaders, answerHead, failureHead, relayUpgrade, TAB_ONLY, SWITCH_HEADERS};
