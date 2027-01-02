'use strict';
// The door's half of the cookie mirror on the native path: formatting the copies the site's
// `Set-Cookie` lines leave in the jar, and reading the copies the page's `document.cookie`
// writes back into the tab's outgoing `Cookie` header.
//
// THE FORMAT IS THE SHIM'S, NOT ONE INVENTED HERE
//
// `engine/client/cookie.js` is the other half of this contract and is already tested, so this
// module reads and writes exactly what it does: a mirror name is
// `__Host-<type>|<session>|<name>|<domain>|<path>|<expires>|<lastAccessed>|<maxAge>|<flags>` —
// nine `|`-separated fields after `__Host-` (hammerhead's patched sync-cookie wire, which
// `cookie-wire-patch.cjs` pins for the old engine), the name fields URI-encoded, the times
// base-36 milliseconds, the flags the JSON `{secure,sameSite,hostOnly}`. Values are stored
// percent-encoded for `%` and `;` — a raw `;` would end the pair in any jar, and encoding `%`
// itself is what makes decoding unambiguous. `native-cookie.test.cjs` asserts these functions
// agree with the shim's own exports, so the two halves cannot drift apart silently.
//
// OUT (site → page): `serverSyncCookies()` turns cookies the jar holds into `__Host-s|…` copies —
// the jar's answer, not a re-parse of the site's line, so a cookie the jar refused (a
// public-suffix violation, an unparseable date) is mirrored with the domain, path and expiry the
// jar actually kept, or not at all. Which cookies it is handed is the door's decision, and there
// are two answers: a subresource gets the lines `jar._set` just stored, a document gets the jar's
// whole answer for its address (`gateway.cjs`'s mirror, and `native-session.cjs`'s `getCookiesSync`
// for why the page and the site are asked of the same jar). HttpOnly cookies are filtered here:
// the page cannot read them, and the old engine's transform filtered them at the same point
// (`generateSyncCookie`). A live server copy lives ten minutes on the realm
// (`max-age=600`, `boundSyncCookieLifetime`) — transport, not truth.
//
// IN (page → site): `clientSyncCopies()` reads the tab's outgoing `Cookie` header and returns
// only the page-set copies (`__Host-c|`, `__Host-cw|`) for this session; `w` copies are the
// page's own cross-tab transport and never describe a write the site has not seen. A pair with
// an empty value whose key's expiry has passed is a tombstone — the shim's spelling of a
// delete (`keyFor` dated 1970), and hammerhead's older
// `expires=1970` spelling parses the same way.
//
// WHAT IS DELIBERATELY NOT HERE
//
// The jar. Like `native-request.cjs`, this module is a policy handed values: it formats and
// parses, it never reads or writes a jar — the gateway owns that state. And no SameSite
// *enforcement*: the checks that guard a fold (Secure needs https, SameSite=None needs Secure,
// a tainted context sends only SameSite=None) are the old engine's `_applyClientSyncCookie`
// checks, and they stay in the gateway beside the jar call they guard.

const MIRROR = /^__Host-([scw]+)\|/;
const FIELDS = 9;
// A live server copy is transport for ten minutes, exactly as `boundSyncCookieLifetime`
// bounds the old engine's; a tombstone the door has not consumed yet is far shorter-lived.
const SERVER_AGE = ';path=/;Secure;max-age=600';

// The shim's codec, verbatim (its `encodeMirrorValue`/`decodeMirrorValue` exports): `;` ends a
// pair in any jar, and escaping `%` first is what makes `%3B` in a site's own value survive
// a round trip unambiguously.
const encodeMirrorValue = value => String(value).replace(/%/g, '%25').replace(/;/g, '%3B');
const decodeMirrorValue = value => String(value).replace(/%3B/g, ';').replace(/%25/g, '%');
const enc = value => encodeURIComponent(String(value));
const dec = value => { try { return decodeURIComponent(value); } catch { return null; } }
// `b36('')` is the mirror's spelling of "no expiry", so null, undefined and Infinity all mean
// it — and 0 means 0, not "absent". (The shim's `b36`/`unb36`, same contract.)
function b36(value) {
  if (value === null || value === undefined || value === 'Infinity' || !Number.isFinite(Number(value))) return '';
  return Number(value).toString(36);
}
function unb36(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = parseInt(value, 36);
  return Number.isNaN(n) ? null : n;
}
// tough-cookie's spelling of `SameSite=None`; the wire (and the shim's `vtCookieFlags`) say
// `none`, so that is what the flags JSON carries either way.
const sameSiteName = value => value === 'no_restriction' ? 'none' : (value || '');

// One pair of a `Cookie` header, or null when it is not a mirror cookie at all — Lite's own
// session cookie, a probe leftover, a malformed sibling. (The shim's `parseJar`, same shape.)
function parseMirrorPair(pair) {
  const text = String(pair).trim();
  if (!text) return null;
  const at = text.indexOf('=');
  if (at < 0) return null;
  const key = text.slice(0, at), value = text.slice(at + 1);
  const typed = MIRROR.exec(key);
  if (!typed) return null;
  const fields = key.slice(7).split('|');
  if (fields.length !== FIELDS) return null;
  const name = dec(fields[2]), domain = dec(fields[3]), path = dec(fields[4]);
  if (!name || domain === null || path === null) return null;
  const expires = unb36(fields[5]);
  return { type: typed[1], sid: fields[1], name, domain: domain.toLowerCase(), path,
    expires, lastAccessed: unb36(fields[6]) || 0, maxAge: unb36(fields[7]), flags: fields[8],
    value: decodeMirrorValue(value), syncKey: key };
}

// The flags field, or null when it is not flags at all — a malformed sibling is ignored
// rather than folded, which is what `cookie-wire.test.cjs` pins for the old engine's parser.
function parseMirrorFlags(entry) {
  try {
    const flags = JSON.parse(decodeURIComponent(entry.flags || ''));
    return { secure: flags.secure === true, hostOnly: flags.hostOnly === true,
      sameSite: ['lax', 'strict', 'none'].indexOf(flags.sameSite) >= 0 ? flags.sameSite : '' };
  } catch { return null; }
}

// The moment a mirrored cookie stops being visible: `Max-Age` counts from when the copy was
// written, `Expires` is absolute, and neither exists forever. (The shim's `expiryOf`.)
function expiryOf(entry) {
  if (entry.expires !== null) return entry.expires;
  if (entry.maxAge !== null) return entry.lastAccessed + entry.maxAge * 1000;
  return Infinity;
}

/**
 * The mirror copies for cookies the jar holds, in the browser's terms: what `jar._set(destUrl,
 * lines, false)` returned for a subresource, or what `jar.getCookiesSync(destUrl)` answers for a
 * document. HttpOnly cookies get no copy — a page that cannot read one must not be told it exists.
 */
// Type `s` is news: this response set it, and other open pages of the site hear of it too. `ss` is
// what the jar held already, for the page being loaded alone.
function serverSyncCookies(stored, { sid = '', now = Date.now, type = 's' } = {}) {
  const stamp = typeof now === 'function' ? now() : now;
  return [].concat(stored || []).filter(cookie => cookie && !cookie.httpOnly && cookie.key).map(cookie => {
    const expires = cookie.expires === undefined || cookie.expires === null || cookie.expires === 'Infinity'
      || cookie.expires === Infinity ? null : +new Date(cookie.expires);
    const maxAge = cookie.maxAge === undefined || cookie.maxAge === null || cookie.maxAge === ''
      || !Number.isFinite(Number(cookie.maxAge)) ? null : Number(cookie.maxAge);
    const lastAccessed = cookie.lastAccessed ? +new Date(cookie.lastAccessed) : stamp;
    const flags = JSON.stringify({ secure: !!cookie.secure, sameSite: sameSiteName(cookie.sameSite),
      hostOnly: !!cookie.hostOnly });
    return '__Host-' + type + '|' + sid + '|' + enc(cookie.key) + '|' + enc(cookie.domain || '') + '|' + enc(cookie.path || '/') +
      '|' + b36(expires) + '|' + b36(lastAccessed) + '|' + b36(maxAge) + '|' + enc(flags) +
      '=' + encodeMirrorValue(cookie.value || '') + SERVER_AGE;
  });
}

/**
 * The page-set copies on the tab's outgoing `Cookie` header, in the jar's terms:
 * `{name, value, domain, path, expires, secure, sameSite, hostOnly, deleted}`. `expires` is
 * epoch milliseconds or null for a session cookie; `deleted` is the tombstone — an empty
 * value whose key's expiry has passed, which the gateway folds as a removal and then takes
 * out of the tab's jar by its `syncKey`.
 *
 * `sid` filters by session: copies from a stale realm (an earlier login on this host)
 * describe cookies this session never set. `now` is injectable so a tombstone is testable
 * without waiting.
 */
function clientSyncCopies(header, { sid = '', now = Date.now } = {}) {
  const stamp = typeof now === 'function' ? now() : now;
  const out = [];
  const entries = String(header || '').split(';').map(parseMirrorPair).filter(Boolean);
  // A write takes the site's news in first (`engine/client/cookie.js`'s `sync`), so a write beside
  // news of the same cookie is the older of the two and must not go over it.
  const identity = entry => [entry.sid, entry.name, entry.domain, entry.path].join('|');
  const news = new Set(entries.filter(entry => entry.type === 's').map(identity));
  for (const entry of entries) {
    // `c` and `cw` are the copies the page set; `w` is the page's own window transport and
    // `s` a server copy the page has not consumed yet — neither is a write the jar lacks.
    if (/^s/.test(entry.type) || entry.type === 'w' || news.has(identity(entry))) continue;
    if (sid && entry.sid !== sid) continue;
    const flags = parseMirrorFlags(entry);
    if (!flags) continue;
    const expiry = expiryOf(entry);
    out.push({ name: entry.name, value: entry.value, domain: entry.domain, path: entry.path,
      expires: Number.isFinite(expiry) ? expiry : null, secure: flags.secure, sameSite: flags.sameSite,
      hostOnly: flags.hostOnly, deleted: entry.value === '' && Number.isFinite(expiry) && expiry <= stamp, syncKey: entry.syncKey });
  }
  return out;
}

/**
 * For the page that asked, when it stands on another address of the site than the one that answered
 * (`www` asking `acs`): the copies of what this answer set and that page may read. It cannot read the
 * answering host's own jar, and its next line of script often needs the cookie (`engine/client/cookie.js`'s
 * `take`). Only `path=/`: a `Referer` does not say which page of the site it is.
 */
function cookiesForAsker(stored, askerOrigin, { sid = '', now = Date.now } = {}) {
  let host;
  try { host = new URL(askerOrigin).hostname.toLowerCase(); } catch { return []; }
  return serverSyncCookies([].concat(stored || []).filter(cookie => cookie && !cookie.hostOnly && cookie.path === '/'
    && (host === cookie.domain || host.endsWith('.' + cookie.domain))), { sid, now }).map(line => line.slice(0, -SERVER_AGE.length));
}

/** Script text with a line before it that hands the page those copies. A `"use strict"` stays first. */
function scriptWithCookies(body, copies) {
  const strict = /^\uFEFF?(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(['"])use strict\1/.test(body.subarray(0, 4096).toString('utf8'));
  // U+2028 and its like are fine in a string since ES2019; `<` cannot matter, this is never in markup.
  return Buffer.concat([Buffer.from((strict ? '"use strict";' : '') + 'self.__vt$cookies&&self.__vt$cookies(' + JSON.stringify(copies) + ');'), body]);
}

module.exports = { cookiesForAsker, scriptWithCookies, parseMirrorPair, parseMirrorFlags, serverSyncCookies, clientSyncCopies,
  encodeMirrorValue, decodeMirrorValue };
