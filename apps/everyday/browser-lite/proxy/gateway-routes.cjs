'use strict';
// Lite's own routes, answered at the gateway's door rather than by the rewrite
// engine's router. They are Lite's API and Lite's own scripts — nothing about
// them is engine-specific, so serving them is not something the gateway should
// have to ask an engine for.
//
// The behaviour is hammerhead's, reproduced deliberately: it matched on
// `<METHOD> <pathname>` with the query stripped, hashed a static body with md5
// into a bare ETag, answered `If-None-Match` with a bare 304, and took the
// freshness lifetime from `staticContentCaching`. The shared bridge is cached
// for a year and revalidated by the `?v=<etag>` in its URL, so a changed header
// here is a page that refetches 40 KB on every navigation — hence the tests
// pin the values rather than merely the status.
//
// Only literal paths are matched, because that is all Lite registers. A route
// with a `:param` fails at registration instead of quietly falling through to
// the engine and being fetched as if it were a website.

const crypto = require('node:crypto');

class GatewayRoutes {
  constructor(caching = {maxAge:31536000, mustRevalidate:false}) {
    this.caching = caching;
    this.routes = new Map();
  }
  GET(path, handler) { return this.add('GET', path, handler); }
  // The cache-busting `?v=<etag>` an injected <script> is addressed with. Only a
  // static body has one: Lite's per-document config is a function route, because
  // its content is the document it describes, and versioning that by content hash
  // would hand every page a URL no browser has ever cached.
  etagFor(path) { return this.routes.get('GET ' + path)?.etag; }
  POST(path, handler) { return this.add('POST', path, handler); }
  add(method, path, handler) {
    if (path.split('/').some(token => token.startsWith(':')))
      throw new Error(`Route params are not supported: ${method} ${path}`);
    if (typeof handler !== 'function' && !handler.contentType)
      throw new Error(`A static route needs a contentType: ${method} ${path}`);
    const route = typeof handler === 'function' ? {handler}
      : {content:handler.content, contentType:handler.contentType, anyOrigin:!!handler.anyOrigin, etag:crypto.createHash('md5').update(handler.content).digest('hex')};
    this.routes.set(`${method} ${path}`, route);
    return this;
  }
  // True when this request was Lite's own and has been answered, so the caller
  // must not also hand it to an engine.
  route(req, res) {
    const route = this.routes.get(`${req.method} ${req.url.split('?')[0]}`);
    if (!route) return false;
    if (!route.handler) return this.#respondStatic(req, res, route);
    route.handler(req, res);
    return true;
  }
  #respondStatic(req, res, {content, contentType, etag, anyOrigin}) {
    if (anyOrigin) res.setHeader('access-control-allow-origin', '*');   // the same code for everyone
    if (req.headers['if-none-match'] === etag) { res.statusCode = 304; res.end(); return true; }
    const {maxAge, mustRevalidate} = this.caching;
    res.setHeader('cache-control', `max-age=${maxAge}${mustRevalidate ? ', must-revalidate' : ''}`);
    res.setHeader('etag', etag);
    res.setHeader('content-type', contentType);
    res.end(content);
    return true;
  }
}

module.exports = {GatewayRoutes};
