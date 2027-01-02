(function(root,factory){
  if(typeof module==='object' && module.exports)module.exports=factory();
  else root.vibetopFetchShim=factory();
})(typeof window==='object'?window:globalThis,function(){
  'use strict';
  // `fetch`, `XMLHttpRequest` and `navigator.sendBeacon`, seen from inside the page.
  //
  // WHAT THIS IS FOR
  //
  // A page's `fetch('/api/x')` is a relative reference, and unpatched the browser
  // resolves it against the *realm* — so the request arrives at the gateway as
  // `https://bl-u1000-3f.vt-proxy…:443/api/x`, a path with no session, no window and
  // no resource type in it. The gateway can only route what it is told, so a page's
  // data request has to leave the page as a proxy URL, and it has to be told what kind
  // of request it is: the same bytes are a document to a navigation and data to
  // `fetch`, and the server rewrites the first and hands over the second
  // (`engine/request-path.cjs`, `resourceKind`).
  //
  // So the shim does three things and nothing else:
  //
  //   1. resolve the input against the *document* and build a proxy URL for it;
  //   2. mark it as a data request, so a `text/html` answer is not rewritten as a page;
  //   3. say whether it carries credentials, which is what upstream CORS depends on and
  //      cannot be recovered from the address afterwards.
  //
  // And one thing on the way back: `response.url` is the address the browser actually
  // used — a proxy URL — and a page comparing it to its own links must see the site's.
  //
  // WHY `credentials` IS A NUMBER
  //
  // `Credentials` is the codec's own enum (`engine/url-codec.cjs`), the one the
  // descriptor carries and the old engine's request pipeline reads. The browser's
  // spelling (`'include'`, `'omit'`, `'same-origin'`) and XHR's boolean
  // (`withCredentials`) are translated to it here, once, at the only place that knows
  // which request it is holding. Anything a shim cannot tell is `unknown` rather than
  // a guess, because a guessed `same-origin` is what turns a credentialed cross-origin
  // call into a CORS failure three sites later.
  //
  // A STREAM BODY IS READ HERE, NOT HANDED DOWN
  //
  // WebKit cannot put a `ReadableStream` request body on the wire. Measured with this browser and no
  // proxy in front of it at all — a page on `127.0.0.1` fetching its own server — a body that is a
  // stream rejects with the generic `Load failed` and the server receives nothing, while the same call
  // with a `Blob` or a string answers 200. It is not a Lite artefact, and it is not the door's: the
  // request never leaves the browser. YouTube's media player writes exactly this shape
  // (`new Request(streamUrl, {method: 'POST', body: <stream>, duplex: 'half'})`) for every stream
  // segment, so on the native engine every one of them failed, `MediaSource` was never fed, and
  // `video.play()` never settled; the engine being replaced answers 200 for the same request because
  // its wrapper reads the body rather than passing it along. So read it here and hand the browser
  // bytes — the same thing the door does on the far side, where `BodyBudget.read` concatenates the
  // body into one buffer before dialing.
  //
  // WHAT IS DELIBERATELY NOT HERE
  //
  // `Request`/`Response` construction itself, `AbortSignal`, the *response* stream, and the
  // `document.baseURI` a page can change with `<base>`: this module turns an input into
  // the address to ask for and an answer back into the address to read, and leaves the
  // rest of `fetch` to the browser.

  const FETCH_CREDENTIALS = {
    include: 'include', omit: 'omit', 'same-origin': 'same-origin',
  };

  // The fields a `Request` carries that a `fetch` has to keep. Listed rather than copied wholesale
  // because the copy has to be a plain dictionary: `request.body` hands back a *stream* whatever the
  // request was built from, so re-wrapping a request would put the unreadable body straight back again.
  const REQUEST_FIELDS = ['method', 'headers', 'mode', 'credentials', 'cache', 'redirect', 'referrer',
    'referrerPolicy', 'integrity', 'keepalive', 'signal'];

  /** The request's body, when it is a stream the browser cannot send and this shim can read. */
  function streamBody(request, init) {
    // `init` wins when the caller passed one, as it does in the browser's own `fetch(request, init)`.
    const body = init && init.body !== undefined ? init.body : (request ? request.body : null);
    // A locked stream has already been read by somebody else; leave that call exactly as written.
    return !!(body && typeof body.getReader === 'function') && !body.locked ? body : null;
  }

  /** Drain a stream into one `Uint8Array` — a `BodyInit` every browser can send. */
  function readStream(stream) {
    const reader = stream.getReader();
    const chunks = [];
    let size = 0;
    const next = () => reader.read().then(({done, value}) => {
      if (done) return undefined;
      chunks.push(value);
      size += value.length;
      return next();
    });
    return next().then(() => {
      reader.releaseLock();
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
      return bytes;
    }, (error) => { try { reader.releaseLock(); } catch { /* the caller is about to see `error` */ } throw error; });
  }

  /** What to hand `new Request(...)` in place of a request, with the body replaced by bytes. */
  function requestFields(request, bytes) {
    const out = {};
    for (const name of REQUEST_FIELDS) {
      // An explicit `undefined` is treated as absent by the dictionary conversion, but only for members
      // that have a default — carrying the field only when the request has one keeps that a detail.
      if (request[name] !== undefined) out[name] = request[name];
    }
    out.body = bytes;
    return out;
  }

  /**
   * `createFetchShim({realm, url, parse, Credentials, resourceType})`
   *
   * - `realm`        — the realm from `realm.js`: the document is what a relative
   *                    reference is resolved against.
   * - `url`          — destination → proxy URL, given `{resourceType, credentials}`.
   * - `parse`        — proxy URL → `{destUrl}` for one of ours, else null.
   * - `Credentials`  — the codec's enum.
   * - `resourceType` — the string that marks a data request (the codec's
   *                    `resourceTypeString({isAjax:true})`). A caller that passes
   *                    something else is asking for a different kind of request, and
   *                    the shim will use it verbatim.
   */
  function createFetchShim({realm, url, parse, Credentials, resourceType, cookies} = {}) {
    if (!realm || typeof realm.resolve !== 'function') throw new Error('the fetch shim needs a realm');
    if (typeof url !== 'function') throw new Error('the fetch shim needs a proxy-URL builder');
    if (!Credentials || typeof Credentials.include !== 'number') throw new Error('the fetch shim needs the credential modes');
    const kind = resourceType || 'a';

    // The browser's spelling, or XHR's boolean, into the descriptor's number.
    function credentialsFor(value) {
      if (value === true) return Credentials.include;          // xhr.withCredentials
      if (value === false) return Credentials.sameOrigin;      // and its default
      if (value === undefined || value === null || value === '' || value === 'same-origin') return Credentials.sameOrigin;
      if (value === 'include') return Credentials.include;
      if (value === 'omit') return Credentials.omit;
      if (value === 'navigate') return Credentials.sameOrigin; // not fetch's, but a Request can carry it
      return Credentials.unknown;                              // FETCH_CREDENTIALS is the whole list; anything else is not ours to guess
    }

    // The address a page asked for, before it is resolved: a string, a URL, or a
    // Request/Response-like object with a `url` on it.
    function requested(input) {
      if (input === null || input === undefined) return '';
      if (typeof input === 'string') return input;
      const value = input.url !== undefined ? input.url : String(input);
      return value === null || value === undefined ? '' : String(value);
    }

    /**
     * The proxy URL to ask for, and what to hand the native call.
     *
     * Returns `{url, input}` where `input` is the caller's own input when it was a
     * plain string (so a `Request` keeps being a `Request` and its body, signal and
     * method are untouched) and the proxy URL string when it was not — a `URL` or a
     * `Request` cannot keep its own identity across a changed address, and Lite's
     * pages pass strings or `Request`s, not `URL`s.
     */
    function translate(input, init) {
      const raw = requested(input);
      const credentials = credentialsFor(init && init.credentials !== undefined ? init.credentials
        : (input && typeof input === 'object' ? input.credentials : undefined));
      const ours = typeof parse === 'function' ? parse(raw) : null;
      // Already one of ours — a page re-fetching a URL it read from a previous
      // response's `url`, or from an attribute. Re-wrapping it would nest.
      if (ours && ours.destUrl) return {url: raw, destination: ours.destUrl, credentials, input};
      // `siteAddress` after `resolve`, because the two answer different questions: `resolve` where a
      // written address *means* (a path is this document's), `siteAddress` whose host a realm-currency
      // value was standing for (`location.origin` in code the rewrite never reached, which is the one
      // read a realm document cannot virtualise at runtime). Without it a page that composes
      // `origin + '/api/log'` asks the door for a realm host as if it were a site, and the door has no
      // session to find in it — measured as YouTube's `att/log` POST, answered 400.
      // The native call refuses what no browser can place (globo.com's player asks for `https://` and
      // counts on the error); resolved, it was the page's own address and came back as a page.
      if (realm.placeable && !realm.placeable(raw)) return {url: raw, destination: raw, credentials, input};
      const resolved = realm.resolve(raw);
      // `blob:` and `data:` are read by the browser itself; no door can answer them, and the codec would
      // drop the scheme and ask for what is left.
      if (!/^(https?|about):/i.test(resolved)) return {url: raw, destination: raw, credentials, input};
      const destination = realm.siteAddress(resolved);
      return {url: url(destination, {resourceType: kind, credentials}), destination, credentials, input};
    }

    /** What `response.url` should answer for the address the browser used. */
    function responseUrl(value) {
      const ours = typeof parse === 'function' ? parse(String(value)) : null;
      return ours && ours.destUrl ? ours.destUrl : realm.siteAddress(realm.resolve(String(value)));
    }

    // Cookies an answer from another address of the site set for this page (`gateway.cjs`'s `tellAsker`).
    // `fetch` hands them over before the page sees the answer. An XHR has many ways to tell the page it
    // is done, in any order, so those are looked at when the page reads `document.cookie`.
    const TOLD = 'x-vt-cookies';
    const tell = value => { if (value && cookies) try { cookies.take(JSON.parse(decodeURIComponent(value))); } catch { /* not ours */ } };
    const withCookies = answer => cookies ? answer.then(response => { tell(response && response.headers && response.headers.get(TOLD)); return response; }) : answer;
    const waiting = new Set();
    if (cookies) cookies.onRead(() => { for (const look of waiting) look(); });

    /**
     * Install over a `globals`-like object. Returns what was patched and what was not,
     * for the same reason `dom-urls.js` does: a shim that silently failed to wrap
     * `fetch` looks like a site bug rather than like an absent interface.
     */
    function patch(globals) {
      const patched = [], skipped = [];
      if (typeof globals.fetch === 'function') {
        const nativeFetch = globals.fetch;
        globals.fetch = function (input, init) {
          const request = translate(input, init);
          // A `Request` carries its own body, method and signal; giving the native
          // fetch the proxy URL *and* the request as init is how the address changes
          // without any of the rest being rebuilt here.
          const isRequest = input !== null && typeof input === 'object' && typeof input.clone === 'function';
          const asRequest = isRequest && typeof globals.Request === 'function';
          const streaming = streamBody(asRequest ? input : null, init);
          if (!streaming) {
            // `init` overrides the request, as it does in the browser's own `fetch(request, init)`.
            if (asRequest) return withCookies(nativeFetch.call(this, new globals.Request(request.url, input), init));
            return withCookies(nativeFetch.call(this, request.url, init));
          }
          // Reading the body makes the call asynchronous by one step, which is what the engine being
          // replaced does too; a stream that errors is the page's own error to receive, unchanged.
          const self = this;
          return withCookies(readStream(streaming).then((bytes) => (asRequest
            ? nativeFetch.call(self, new globals.Request(request.url, requestFields(input, bytes)),
              init && Object.assign({}, init, {body: bytes}))
            : nativeFetch.call(self, request.url, Object.assign({}, init, {body: bytes})))));
        };
        patched.push('fetch');
      } else skipped.push('fetch');

      // Where the answer came from, and what a `Request` names. A page resolves the next address
      // against `response.url`, and compares it to the one it asked for to see a redirect.
      for (const [name, property] of [['Response', 'url'], ['Request', 'url'], ['XMLHttpRequest', 'responseURL']]) {
        const proto = globals[name] && globals[name].prototype;
        const found = proto && Object.getOwnPropertyDescriptor(proto, property);
        if (!found || typeof found.get !== 'function') { skipped.push(name + '.' + property); continue; }
        Object.defineProperty(proto, property, {
          configurable: true, enumerable: found.enumerable,
          get() { const raw = found.get.call(this); return raw ? responseUrl(raw) : raw; },
        });
        patched.push(name + '.' + property);
      }

      const xhr = globals.XMLHttpRequest && globals.XMLHttpRequest.prototype;
      if (xhr && typeof xhr.open === 'function' && typeof xhr.send === 'function') {
        const nativeOpen = xhr.open, nativeSend = xhr.send, nativeHeader = xhr.setRequestHeader;
        // What a page asked for, and what the browser was told. `withCredentials` is
        // set *after* `open` by most code, so the credentials slot is not knowable
        // there — `send` corrects it, and re-opens only when the correction actually
        // changed the address.
        const asked = new WeakMap();
        Object.defineProperty(xhr, 'open', {
          configurable: true, enumerable: xhr.propertyIsEnumerable('open'),
          value: function (method, address, async, user, password) {
            const request = translate(address, undefined);
            // The *effective* mode, not the argument: `open('GET', url)` means async,
            // and a corrected re-open that passed `undefined` would silently change it.
            const mode = async === undefined ? true : async;
            asked.set(this, {address, proxied: request.url, method, async: mode, user, password, headers: []});
            return nativeOpen.call(this, method, request.url, mode, user, password);
          },
        });
        Object.defineProperty(xhr, 'send', {
          configurable: true, enumerable: xhr.propertyIsEnumerable('send'),
          value: function (body) {
            const record = asked.get(this);
            if (record) {
              const corrected = translate(record.address, {credentials: this.withCredentials}).url;
              if (corrected !== record.proxied) {
                nativeOpen.call(this, record.method, corrected, record.async, record.user, record.password);
                // `open` empties the header list, and the page has already filled it.
                for (const [name, value] of record.headers) nativeHeader.call(this, name, value);
              }
            }
            if (cookies && typeof this.addEventListener === 'function') {
              const look = () => {
                if (this.readyState < 2) return;
                waiting.delete(look);
                // Asked only when it is there: a browser logs a refusal for a header that is not.
                if (/^x-vt-cookies:/im.test(this.getAllResponseHeaders() || '')) tell(this.getResponseHeader(TOLD));
              };
              waiting.add(look);
              this.addEventListener('loadend', look, {once: true});
            }
            return nativeSend.call(this, body);
          },
        });
        if (typeof nativeHeader === 'function') Object.defineProperty(xhr, 'setRequestHeader', {
          configurable: true, enumerable: xhr.propertyIsEnumerable('setRequestHeader'),
          value: function (name, value) {
            nativeHeader.call(this, name, value);   // first: a refused header throws, and is not one to repeat
            const record = asked.get(this);
            if (record) record.headers.push([name, value]);
          },
        });
        patched.push('XMLHttpRequest.open', 'XMLHttpRequest.send');
      } else skipped.push('XMLHttpRequest.open', 'XMLHttpRequest.send');

      // `navigator.sendBeacon`, for the same reason `fetch` is here: it is a request the
      // page builds out of a *value*, and the value is often not a URL the door ever saw.
      // GitHub's analytics read theirs out of `<meta name="octolytics-url"
      // content="https://collector.github.com/github/collect">` — `content` is not a URL
      // attribute, so nothing rewrote it — and handed the site's own address to the
      // beacon, which walked out to `collector.github.com` while every other request on
      // the page came through the door. Measured against the engine being replaced, which
      // patches this and answers 0 escaped requests on the same page.
      //
      // It goes through `translate`, so a beacon for a relative path resolves against the
      // document rather than the realm, one that is already ours is not wrapped twice, and
      // the answer is typed as a data request — a beacon's response is discarded, and a
      // `text/html` answer must not be rewritten as a page.
      const navigator = globals.Navigator && globals.Navigator.prototype;
      if (navigator && typeof navigator.sendBeacon === 'function') {
        const nativeBeacon = navigator.sendBeacon;
        Object.defineProperty(navigator, 'sendBeacon', {
          configurable: true, enumerable: navigator.propertyIsEnumerable('sendBeacon'),
          value: function (address, data) {
            return nativeBeacon.call(this, translate(address, undefined).url, data);
          },
        });
        patched.push('Navigator.sendBeacon');
      } else skipped.push('Navigator.sendBeacon');
      return {patched, skipped};
    }

    return {credentialsFor, translate, responseUrl, patch, resourceType: kind, FETCH_CREDENTIALS,
      streamBody, readStream, requestFields};
  }

  return {createFetchShim, FETCH_CREDENTIALS, streamBody, readStream, requestFields};
});
