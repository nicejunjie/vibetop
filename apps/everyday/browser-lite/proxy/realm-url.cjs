'use strict';
// The door's proxy-URL builder: Lite's policy about *which address* a destination is served
// from, laid over the codec's answer about *how a proxy URL is spelled*.
//
// It is a function Lite calls itself, not a patch on the engine's URL builder. The policy is
// Lite's: one origin, one realm host, and what to do with a URL that is not a web page.
//
// WHAT THE POLICY SAYS, IN THE ORDER IT HAS TO SAY IT
//
//   1. A URL that is already one of ours and belongs to *this* session is unwrapped before it
//      is mapped. Re-proxing it would nest one proxy URL inside another, and the tab would
//      fetch a destination whose path is a proxy URL.
//   2. `about:` goes to the codec untouched, because a frame's `about:blank` is a real thing
//      to proxy and the codec says how.
//   3. Anything that is not http(s)/ws(s) is returned exactly as written, and a destination
//      with credentials in it has them dropped. Throwing here would take the runtime down,
//      closing every tab, because a site's `Location:` can name `itms-appss:`.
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
 * `urls` is the door's codec, `{getProxyUrl, parseProxyUrl}`. The policy does not depend on how
 * the codec spells a proxy URL. `session` is read at call time, not at boot, because a gateway
 * builds its session before it wires its hooks.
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
