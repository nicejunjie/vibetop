(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopUrlCodec=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // Browser Lite's proxy URL, written by hand.
  //
  // The wire format predates this directory — it is the one the URL-rewriting
  // engine Browser Lite grew up on — and it is kept byte-for-byte, because a
  // proxy URL is not an internal detail: it is what a tab's address bar history,
  // an already-rewritten script sitting in a page's cache, a bookmark, a test
  // probe and the client bridge all carry around. Changing it would mean changing
  // them at the same time, for no user-visible gain.
  // proxy/url-codec-parity.test.cjs therefore drives this file and the old
  // engine's own implementation with the same corpus and requires the same answer
  // from both, until that engine is deleted.
  //
  // WHY THIS FILE IS A UMD FACTORY
  //
  // It was plain CommonJS for as long as only the door required it. The page needs
  // the same codec — the client bundle rewrites URLs synchronously and cannot stop
  // to ask the server — and with no build step the only way to hand one file to
  // both runtimes is the shape the bundle's other files use: `require` still gets
  // `module.exports`, and a page gets `window.vibetopUrlCodec`. One implementation
  // of the wire format, two runtimes, so a descriptor change cannot reach the door
  // and miss the page. The file does not move: the door's requires all point here,
  // and `adapter.cjs`'s `CLIENT_BUNDLE` names it as `../url-codec.cjs` — the one
  // entry that lives outside `engine/client/`, on purpose.
  //
  //   https://<realm-host>:<port>/<sessionId>[*<windowId>][!<resourceType>][!<charset>][!<credentials>][!<origin>]/<destination>
  //
  // Separation between users comes from the realm *host*, so the descriptor holds
  // only what a request needs to be attributed to: the session, the window
  // (`<context>~<tab>~<relay>`), the kind of resource being fetched, and — for
  // scripts — the charset the destination declared. The destination follows the
  // descriptor unencoded, which is why a proxy URL stays readable when a user
  // pastes it somewhere, and why a path segment inside it cannot be mistaken for
  // the descriptor: the descriptor ends at the first `/`, and a destination always
  // starts with a scheme and `//`.
  const DESCRIPTOR_SEPARATOR = '!';
  const SESSION_SEPARATOR = '*';
  const SPECIAL_PAGES = ['about:blank', 'about:error'];
  const SUPPORTED_DESTINATION = /^(?:https?|file):/i;
  // Order is part of the format: a resource-type string lists its flags in this
  // order, and a parser recognises a flag by letter alone.
  const RESOURCE_FLAGS = [
    ['isIframe', 'i'], ['isForm', 'f'], ['isScript', 's'], ['isWorkerModule', 'm'],
    ['isEventSource', 'e'], ['isHtmlImport', 'h'], ['isWebSocket', 'w'],
    ['isServiceWorker', 'c'], ['isAjax', 'a'], ['isObject', 'o'],
  ];
  // What the browser said it was sending, in the numeric form the descriptor
  // carries for `fetch`/XHR (a request's credentialed-ness cannot be recovered
  // from the URL alone, and upstream CORS answers depend on it).
  //
  // Both directions, because both are used: the descriptor writes the number, and
  // `origin-policy.cjs` and the old engine's own pipeline read a name back from it.
  // The numbers are therefore wire values shared with the engine being replaced —
  // `engine-choice.test.cjs` pins that the two engines agree on the whole table,
  // in both directions, rather than on the four names that happen to be convenient.
  const CREDENTIAL_MODES = ['include', 'sameOrigin', 'omit', 'unknown'];
  const Credentials = Object.freeze(Object.fromEntries([
    ...CREDENTIAL_MODES.map((name, value) => [name, value]),
    ...CREDENTIAL_MODES.map((name, value) => [String(value), name]),
  ]));
  // The origin slot is shortened to keep URLs short: `https://` becomes `s*`,
  // `http://` disappears, and a null origin disappears entirely.
  const SHORT_ORIGIN_RE = /^http(s)?:\/\//;
  const IS_SECURE_ORIGIN_RE = /^s\*/;
  // Same shape the old engine matched with, kept deliberately: it accepts a URL
  // with or without a scheme, splits the userinfo, host and port off, and treats
  // everything else as the path. It is not a validator — an unsupported scheme is
  // caught when the destination is parsed back.
  const URL_RE = /^\s*([\w-]+?:)?(?:\/\/(?:([^/]+)@)?(([^/%?;#: ]{0,80000})(?::(\d+))?))?(.{0,80000}?)\s{0,100}$/;
  const PATH_AFTER_HOST_RE = /^\/([^/]+?)\/([\S\s]+)$/;
  const HTTP_RE = /^https?:/;
  const FILE_RE = /^file:/i;

  // A URL as the browser sent it: line breaks and tabs are stripped before anything
  // else (a page can build one out of a template literal), then a mistyped or
  // over-joined run of slashes is repaired so that `http:///a.example` parses.
  function cleanUrl(url, pageProtocol = '') {
    const value = String(url).replace(/[\n\t]/g, '');
    if (FILE_RE.test(value) || FILE_RE.test(pageProtocol)) {
      return value
        .replace(/^(file:)?\/{1,100}(\/\/\/.*$)/i, '$1$2')
        .replace(/^(file:)?\/*([A-Za-z]):/, '$1///$2:');
    }
    return value.replace(/^(https?:)?\/{1,100}(\/\/.*$)/i, '$1$2');
  }

  function parseUrl(url, pageProtocol) {
    const value = cleanUrl(url, pageProtocol);
    if (!value) return {};
    const match = value.match(URL_RE);
    return match ? {
      protocol: match[1], auth: match[2], host: match[3], hostname: match[4], port: match[5], partAfterHost: match[6],
    } : {};
  }

  function formatUrl(parsed) {
    // A relative URL has no host to rebuild, only a path to hand back.
    if (parsed.protocol !== 'file:' && parsed.protocol !== 'about:' &&
        !parsed.host && (!parsed.hostname || !parsed.port)) return parsed.partAfterHost || '';
    let url = parsed.protocol || '';
    if (parsed.protocol !== 'about:') url += '//';
    if (parsed.auth) url += parsed.auth + '@';
    if (parsed.host) url += parsed.host;
    else if (parsed.hostname) url += parsed.hostname + (parsed.port ? ':' + parsed.port : '');
    if (parsed.partAfterHost) url += parsed.partAfterHost;
    return url;
  }

  // Upstream servers treat scheme and host case-insensitively while a page does
  // not, so a destination is normalised on the way in and stays normalised: one
  // site must not end up with two realms because one link capitalised its host.
  function normaliseDestination(url) {
    const parsed = parseUrl(url);
    parsed.protocol = parsed.protocol && parsed.protocol.toLowerCase();
    parsed.host = parsed.host && parsed.host.toLowerCase();
    return formatUrl(parsed);
  }

  // A browser drops a default port when it reads one back; a proxy URL that kept
  // `https://a.example:443/` would therefore name an origin the site never used.
  function omitDefaultPort(url) {
    const parsed = parseUrl(url);
    const isDefault = (parsed.protocol === 'https:' && parsed.port === '443') ||
                      (parsed.protocol === 'http:' && parsed.port === '80');
    if (!isDefault) return url;
    return formatUrl({ ...parsed, host: parsed.hostname, port: '' });
  }

  function isSpecialPage(url) {
    return SPECIAL_PAGES.indexOf(url) !== -1;
  }

  function encodeOrigin(origin) {
    if (origin === 'null') return '';
    return encodeURIComponent(origin.replace(SHORT_ORIGIN_RE, (match, secure) => (secure ? 's*' : '')));
  }

  function decodeOrigin(origin) {
    if (!origin) return 'null';
    return IS_SECURE_ORIGIN_RE.test(origin) ? origin.replace(IS_SECURE_ORIGIN_RE, 'https://') : 'http://' + origin;
  }

  // `{isScript:true, isWorkerModule:true}` -> `'sm'`; nothing set -> `null`.
  function resourceTypeString(parsedResourceType) {
    if (!parsedResourceType) return null;
    let flags = '';
    for (const [name, flag] of RESOURCE_FLAGS) if (parsedResourceType[name]) flags += flag;
    return flags || null;
  }

  function parseResourceType(resourceType) {
    const parsed = {};
    if (!resourceType) return parsed;
    for (const [name, flag] of RESOURCE_FLAGS) if (resourceType.indexOf(flag) > -1) parsed[name] = true;
    return parsed;
  }

  // Build the URL a browser should request for `destination`.
  //
  //   proxyUrl('https://example.com/a', {sessionId, windowId, resourceType,
  //     charset, credentials, reqOrigin, proxyProtocol, proxyHostname, proxyPort})
  //
  // `proxy*` say which host the browser is talking to (a realm host and the port
  // nginx answers on) — the destination alone cannot say that, and the client
  // bridge rewrites URLs synchronously, so it computes them locally instead of
  // asking the server.
  function proxyUrl(destination, options = {}) {
    if (!options.sessionId) throw new Error('A proxy URL needs a session');
    const sessionInfo = [options.sessionId];
    if (options.windowId) sessionInfo.push(options.windowId);
    const fields = [sessionInfo.join(SESSION_SEPARATOR)];
    if (options.resourceType) fields.push(options.resourceType);
    if (options.charset) fields.push(String(options.charset).toLowerCase());
    if (typeof options.credentials === 'number') fields.push(String(options.credentials));
    if (options.reqOrigin) fields.push(encodeOrigin(options.reqOrigin));
    const descriptor = fields.join(DESCRIPTOR_SEPARATOR);
    const proxyProtocol = options.proxyProtocol || 'http:';
    return `${proxyProtocol}//${options.proxyHostname}${options.proxyPort ? ':' + options.proxyPort : ''}/${descriptor}/${normaliseDestination(destination)}`;
  }

  // Read a proxy URL back. Returns null for anything that is not one — a plain
  // path on the realm host, or a destination the proxy does not serve — which is
  // how the gateway tells "a request for a site" from "a request for Lite itself".
  function parseProxyUrl(url) {
    const parsed = parseUrl(url);
    if (!parsed.partAfterHost) return null;
    const match = parsed.partAfterHost.match(PATH_AFTER_HOST_RE);
    if (!match) return null;
    const descriptor = parseDescriptor(match[1]);
    if (!descriptor) return null;
    let destination = match[2];
    // A page can redirect to a special page that carries a hash; the hash is not
    // part of the address for the *decision*, but the address is returned as it
    // arrived, so a caller can hand it back unchanged.
    const withoutHash = destination.replace(/#[\S\s]*$/, '');
    if (!isSpecialPage(withoutHash) && !SUPPORTED_DESTINATION.test(destination)) return null;
    if (!isSpecialPage(withoutHash)) destination = omitDefaultPort(destination);
    return {
      destUrl: destination,
      partAfterHost: parsed.partAfterHost,
      proxy: { hostname: parsed.hostname || '', port: parsed.port || '' },
      sessionId: descriptor.sessionId,
      resourceType: descriptor.resourceType,
      charset: descriptor.charset,
      reqOrigin: descriptor.reqOrigin,
      windowId: descriptor.windowId,
      credentials: descriptor.credentials,
    };
  }

  function parseDescriptor(descriptor) {
    const [sessionInfo, resourceType, ...resourceData] = descriptor.split(DESCRIPTOR_SEPARATOR);
    if (!sessionInfo) return null;
    const [sessionId, windowId] = sessionInfo.split(SESSION_SEPARATOR);
    const parsed = { sessionId, resourceType: resourceType || null };
    if (windowId) parsed.windowId = windowId;
    // The trailing fields are positional and only meaningful for the kinds that
    // send them: a script names its charset, a WebSocket/iframe its requesting
    // origin, a fetch its credential mode. Reading them by resource kind is what
    // keeps the descriptor short.
    if (resourceType && resourceData.length) {
      const kind = parseResourceType(resourceType);
      if (kind.isScript || kind.isServiceWorker) parsed.charset = resourceData[0];
      else if (kind.isWebSocket) parsed.reqOrigin = decodeOrigin(decodeURIComponent(resourceData[0]));
      else if (kind.isIframe && resourceData[0]) parsed.reqOrigin = decodeOrigin(decodeURIComponent(resourceData[0]));
      else if (kind.isAjax) {
        parsed.credentials = parseInt(resourceData[0], 10);
        if (resourceData.length === 2) parsed.reqOrigin = decodeOrigin(decodeURIComponent(resourceData[1]));
      }
    }
    return parsed;
  }

  // `ensureOriginTrailingSlash`: a browser adds the trailing slash itself when a
  // URL names only host and port, so a rewritten URL must already have it or the
  // same page arrives under two addresses.
  function ensureOriginTrailingSlash(url) {
    const parsed = parseUrl(url);
    if (!parsed.partAfterHost && parsed.protocol && HTTP_RE.test(parsed.protocol)) return url + '/';
    return url;
  }

  return {
    Credentials, RESOURCE_FLAGS, SPECIAL_PAGES,
    proxyUrl, parseProxyUrl, resourceTypeString, parseResourceType,
    encodeOrigin, decodeOrigin, omitDefaultPort, ensureOriginTrailingSlash, isSpecialPage,
    parseUrl, formatUrl, cleanUrl,
  };
});
