'use strict';
const crypto = require('node:crypto');
// The credential modes are numbers on the wire, and both engines answer with the
// same ones — which is why this comes from the seam rather than from the engine
// being installed (`engine-choice.cjs`).
//
// Read where it is used, not at require. `codec()` answers the *chosen* engine and memoises
// per choice, so a module-scope read pins the choice at the moment this file is first
// required — before the door has necessarily said which engine it is — and on the default
// hammerhead choice it also means a process cannot so much as require this file without the
// old engine installed. Measured on CI, 2026-12-30, which installs no `node_modules`: an
// engine test that needs `realm-policy.cjs` died reaching through this chain for one
// constant used inside one function. `engine/independence.test.js` now runs every engine
// test with the old engine unresolvable, which catches the class and not just this instance.
const {codec} = require('./engine-choice.cjs');
// Scheme translation only, and it requires nothing — so requiring it at module scope cannot
// re-create the `codec()` pinning problem above.
const {webUrl} = require('./realm-url.cjs');

function upstreamUrl(input) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP or HTTPS address without embedded credentials');
  }
  return url;
}
class OriginRegistry {
  constructor({uid, profile, secret, domain, protocol = 'https:', port = '', limit = 4096}) {
    if (!Number.isSafeInteger(uid) || uid < 0 || !/^[a-f0-9]{32}$/.test(profile)) throw new Error('Invalid profile');
    if (!/^[a-z0-9.-]+$/.test(domain) || !['http:', 'https:'].includes(protocol)) throw new Error('Invalid proxy domain');
    this.uid = uid; this.profile = profile; this.secret = secret;
    this.domain = domain; this.protocol = protocol; this.port = String(port); this.limit = limit;
    this.byOrigin = new Map(); this.byHost = new Map();
  }
  hostname(origin) {
    const digest = crypto.createHmac('sha256', this.secret).update(this.profile + '\0' + origin).digest('hex').slice(0,32);
    return `bl-u${this.uid}-${digest}.${this.domain}`;
  }
  register(input) {
    const origin = upstreamUrl(input).origin;
    if (this.byOrigin.has(origin)) {
      const physical=this.byOrigin.get(origin);this.byOrigin.delete(origin);this.byOrigin.set(origin,physical);return physical;
    }
    if (this.byOrigin.size >= this.limit) {
      const oldest=this.byOrigin.keys().next().value;
      this.byHost.delete(new URL(this.byOrigin.get(oldest)).host);this.byOrigin.delete(oldest);
    }
    const host = this.hostname(origin);
    const physical = `${this.protocol}//${host}${this.port ? ':'+this.port : ''}`;
    this.byOrigin.set(origin, physical); this.byHost.set(new URL(physical).host, origin);
    return physical;
  }
  original(physical) {
    try {
      const url = new URL(physical);
      if (url.protocol !== this.protocol) return null;
      return this.byHost.get(url.host) || null;
    } catch { return null; }
  }
  verify(host, destination) {
    try {
      const expected=Buffer.from(this.hostname(upstreamUrl(destination).origin)+(this.port ? ':'+this.port : ''));
      const actual=Buffer.from(host);
      return actual.length===expected.length && crypto.timingSafeEqual(actual,expected);
    }
    catch { return false; }
  }
  entries() { return Object.fromEntries(this.byOrigin); }
  restore(origins) {
    if (!Array.isArray(origins)) throw new Error('Invalid saved origins');
    for (const origin of origins) this.register(origin);
  }
}
// A relay capability authenticates public network use only. It NEVER grants
// access to a profile cookie jar, even if the URL claims credentials=include.
function useCookieJar({role, credentials, sourceOrigin, targetOrigin}) {
  const Credentials = codec().Credentials;
  if (role !== 'auth' || credentials === Credentials.omit) return false;
  return credentials !== Credentials.sameOrigin || sourceOrigin === targetOrigin;
}
function uniqueCookie(header, name) {
  const values = String(header || '').split(';').map(x=>x.trim()).filter(x=>x.startsWith(name+'='));
  if (values.length !== 1) return null;
  return values[0].slice(name.length+1);
}
function requestOrigin(headers, registry) {
  if (headers.origin) return registry.original(headers.origin) || 'null';
  if (headers.referer) {
    try { return registry.original(new URL(headers.referer).origin) || 'null'; }
    catch { return 'null'; }
  }
  if (headers['sec-fetch-site'] === 'same-origin') {
    return registry.original(registry.protocol+'//'+headers.host) || 'null';
  }
  return 'null';
}
// The referring page, in the currency the site it is going to reads `Referer` in.
//
// WHY THE HEADER CANNOT TRAVEL AS THE TAB WROTE IT
//
// A tab's referer is one of Lite's proxy addresses — `https://bl-u1000-3f.…/sess!i/https://site/page`
// — and a site reads `Referer` as *which page asked*. Hot-link protection (`nginx`'s
// `valid_referers`) and CSRF-style checks compare that against their own domain by **host**, and a
// realm host is not their domain: the real page sits in the *path*, where no referer rule looks.
// Measured on codemirror.net 2026-12-30: `/try/` and `/style/` answer 200 to a realm referer,
// `/try/mods/` — the sandbox's ES modules — answers **403** for the same referer and 200 with no
// referer at all, so the native engine's sandbox frame loaded its document and was refused its
// module graph. The engine being replaced answers in site currency (`gateway.cjs`'s `dispatch`
// hook, asserted at the site by `origin-fixture.cjs`), which is why the same page works there.
//
// WHAT THE ANSWER IS
//
// The browser's own policy, translated into site addresses: `strict-origin-when-cross-origin`
// sends the whole address to the same site and only the origin across sites — so, the page address
// when the referring page belongs to the site now being asked, that page's origin when it does not.
// `destination` is the request this header is for, and it is what decides which of the two, exactly
// as `this.dest.domain` decides it on the old path.
//
// Two refusals to answer are part of the rule, not gaps in it. A referer whose realm host does not
// verify against the page it names (`registry.verify` recomputes the host from that page's origin)
// is a URL copied from somewhere rather than one this door sent, so it names a *site* and not a
// page. And a referer that is not one of Lite's at all — the toolbar, a stranger — names no page
// the site has ever seen, so the answer is `null`, which the gateway turns into no header. (The old
// engine leaves the header unset in both cases too; a literal `null` string is what it sends for an
// *origin*, and no referer rule reads that as a page either.)
function refererSite(headers, registry, destination = '', urls = codec()) {
  const referer = headers && headers.referer;
  if (!referer) return null;
  let physical = null, parsed = null;
  try { physical = new URL(referer).origin; parsed = urls.parseProxyUrl(referer); } catch { return null; }
  const source = registry.original(physical);   // the site this realm belongs to, or nothing
  if (!source) return null;
  let page = null;
  try { page = parsed && parsed.destUrl ? new URL(webUrl(parsed.destUrl)) : null; } catch { page = null; }
  if (!page) return source + '/';   // an origin-only referer, spelled as a browser spells one
  // The page address only when the realm host really is that page's realm — otherwise the referer
  // is a copied URL, and a copied URL is not proof of a page (see `realm-gate.cjs`).
  if (!registry.verify(new URL(referer).host, webUrl(parsed.destUrl))) return source + '/';
  let asked = null;
  try { asked = new URL(webUrl(destination)).origin; } catch { return source + '/'; }
  return page.origin === asked ? page.href : page.origin + '/';
}
module.exports = {OriginRegistry, upstreamUrl, useCookieJar, uniqueCookie, requestOrigin, refererSite};
