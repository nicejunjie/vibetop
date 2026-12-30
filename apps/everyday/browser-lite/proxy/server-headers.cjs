'use strict';
// The response headers Lite decides for every answer it gives the browser — a
// proxied page, one of its own routes, or a refusal at the gate.
//
// This used to be Rammerhead's own header map, which meant the rewrite engine
// decided what a Browser Lite response looks like. Both engines have to answer
// with the same headers (a tab must not behave differently depending on which
// one served it), so the gateway owns the map and applies it at its own door.
//
// A policy is called with the value the response carried and returns what it
// should carry; `undefined` removes the header.

const SERVER_HEADERS = {
  // A tab sees the realm host, not the site, so the upstream's own choice is
  // wrong twice: it can name the realm host in a Referer, and a policy written
  // for the site's origin does not describe this one.
  'referrer-policy': () => 'strict-origin-when-cross-origin',
  // Dropped rather than rewritten. Rammerhead's intent was to keep synchronous
  // XHR alive (it rewrote the `sync-xhr` feature name), but the branch that
  // serves the pipeline's header form called the policy without the value, so a
  // proxied page has never carried a Permissions-Policy at all. Keeping it
  // dropped is also the safer reading: `self`-scoped entries would deny features
  // to an origin that is not the site's own.
  'permissions-policy': () => undefined,
  'feature-policy': () => undefined,
  'cross-origin-embedder-policy': () => undefined,
  // Nothing in a framed tab can act on these; several of them cost a request.
  link: () => undefined,
  nel: () => undefined,
  'reporting-endpoints': () => undefined,
  'report-to': () => undefined,
  'speculation-rules': () => undefined,
  'clear-site-data': () => undefined,
};

// Wrap one response's writeHead, so the decision is made once, at the door, from
// the headers the handler actually chose — including a handler that answers
// before the engine is ever asked.
function applyServerHeaders(res, policies = SERVER_HEADERS) {
  const original = res.writeHead;
  res.writeHead = function (statusCode, statusMessage, headers) {
    if (!headers) { headers = statusMessage; statusMessage = undefined; }
    // Only a real header collection is decided: writeHead(204, 'No Content')
    // carries a status message where the headers would be.
    if (headers && typeof headers === 'object') {
      const decided = [];
      if (Array.isArray(headers)) {
        // [name, value, name, value…]
        for (let index = 0; index < headers.length - 1; index += 2) {
          const name = String(headers[index]).toLowerCase();
          if (!(name in policies)) continue;
          decided.push(name);
          headers[index + 1] = policies[name](headers[index + 1]);
          if (!headers[index + 1]) { headers.splice(index, 2); index -= 2; }
        }
        for (const name in policies) {
          if (decided.includes(name)) continue;
          const value = policies[name]();
          if (value) headers.push(name, value);
        }
      } else {
        for (const name in headers) {
          const lower = name.toLowerCase();
          if (!(lower in policies)) continue;
          decided.push(lower);
          headers[name] = policies[lower](headers[name]);
          if (!headers[name]) delete headers[name];
        }
        for (const name in policies) {
          if (decided.includes(name)) continue;
          const value = policies[name]();
          if (value) headers[name] = value;
        }
      }
    }
    return statusMessage ? original.call(this, statusCode, statusMessage, headers)
      : original.call(this, statusCode, headers);
  };
}

module.exports = { SERVER_HEADERS, applyServerHeaders };
