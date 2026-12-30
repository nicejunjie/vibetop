'use strict';
// The door's proxy-URL builder: Lite's policy about *which address* a destination is served
// from, laid over the codec's answer about *how a proxy URL is spelled*.
//
// WHY THIS IS A MODULE AND NOT A PATCH
//
// It began life as a monkeypatch: `gateway.cjs`'s `installHooks()` replaced
// `hammerhead('utils/url').getProxyUrl` with a function that mapped the destination to its
// realm host before the engine built the URL. That worked — even the old engine's own
// internals called Lite's mapper, because the patch replaced the shared module's name — but
// it meant the most load-bearing policy in the door (one origin, one realm host, and what to
// do with a URL that is not a web page) existed only as a rewrite of somebody else's
// function. A second engine then had two bad options: keep that patch alive for an engine
// that never calls it, or reimplement the policy somewhere else and hope the two agree. It is
// now a function Lite calls itself, and `gateway.cjs` still assigns it over the old engine's
// name, so the hammerhead path is unchanged byte for byte.
//
// WHAT THE POLICY SAYS, IN THE ORDER IT HAS TO SAY IT
//
//   1. A URL that is already one of ours and belongs to *this* session is unwrapped before it
//      is mapped. Re-proxing it would nest one proxy URL inside another, and the tab would
//      fetch a destination whose path is a proxy URL.
//   2. `about:` goes to the codec untouched, because a frame's `about:blank` is a real thing
//      to proxy and the codec says how.
//   3. Anything that is not http(s)/ws(s) is returned exactly as written, and a destination
//      with credentials in it has them dropped. Both of these used to throw inside the old
//      engine's header transform and take the runtime down with it — closing every tab, not
//      just the page — because a site's `Location:` can name `itms-appss:`.
//   4. Everything else is mapped: in realm mode to the physical host that origin is served
//      from (and the window id that came with the mapping), in shared mode to the registered
//      origin's host. A `wss:` destination keeps a websocket scheme, because a WebSocket
//      request asked for from `https://…` is a different request to a browser.

/**
 * The registry's spelling of a destination: the registry speaks http(s) and a WebSocket
 * arrives as `ws(s)`, so the scheme is translated before it is looked up and the codec puts
 * it back afterwards.
 */
function webUrl(value) { return String(value).replace(/^ws:/, 'http:').replace(/^wss:/, 'https:'); }

const WEB_SCHEME = /^(https?|wss?):$/;

/**
 * `createRealmUrl({registry, session, urls})` → `(destination, options) => proxy URL`.
 *
 * `urls` is the door's codec — `{getProxyUrl, parseProxyUrl}` from either engine — which is
 * the whole point of the seam: this policy is the same whichever engine a process chose, and
 * `realm-url.test.cjs` requires both codecs to be handed the same corpus and answer the same
 * string. `session` is read at call time rather than at boot because a gateway builds its
 * session before it installs its hooks.
 */
function createRealmUrl({registry, session, urls} = {}) {
  if (!registry || !session || !urls) throw new Error('the proxy-URL builder needs a registry, a session and a codec');
  const build = urls.getProxyUrl;
  return function realmUrl(destination, options = {}) {
    const prior = urls.parseProxyUrl(destination);
    if (prior && prior.sessionId === session.id) destination = prior.destUrl;
    if (/^about:/.test(destination)) return build(destination, options);
    let parsed; try { parsed = new URL(destination); } catch { return build('about:blank', options); }
    if (!WEB_SCHEME.test(parsed.protocol)) return destination;
    if (parsed.username || parsed.password) { parsed.username = ''; parsed.password = ''; destination = parsed.href; }
    try { return mapProxyUrl(destination, options); } catch { return build('about:blank', options); }
  };

  function mapProxyUrl(destination, options) {
    const mapped = registry.isRealm ? registry.map(webUrl(destination), options) : null;
    const physical = new URL(mapped?.physical || registry.register(webUrl(destination)));
    const websocket = /^wss?:/.test(destination);
    return build(destination, {...options, ...(mapped ? {windowId: mapped.windowId} : {}),
      proxyHostname: physical.hostname,
      proxyPort: physical.port || (physical.protocol === 'https:' ? 443 : 80),
      proxyProtocol: websocket ? physical.protocol.replace('http', 'ws') : physical.protocol});
  }
}

module.exports = {createRealmUrl, webUrl};
