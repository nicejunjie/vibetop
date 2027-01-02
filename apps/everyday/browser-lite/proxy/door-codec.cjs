'use strict';
// The door's words for what it asks of an address and of a cookie: `engine/url-codec.cjs` and the
// srcset parser under the names the door uses, in one object. It is one object on purpose: the
// gateway replaces `getProxyUrl` in it with its own policy (`realm-url.cjs`), for every holder at once.
const url = require('./engine/url-codec.cjs');
const srcset = require('./engine/srcset.cjs');

const names = {
  getProxyUrl: url.proxyUrl,
  parseProxyUrl: url.parseProxyUrl,
  parseResourceType: url.parseResourceType,
  getResourceTypeString: url.resourceTypeString,
  handleUrlsSet: srcset.handleUrlsSet,
  Credentials: url.Credentials,
};
const codec = () => names;

/** The cookie library: one copy per process, because its jar refuses a `Cookie` of another copy. */
const toughCookie = () => require('tough-cookie');

module.exports = {codec, toughCookie};
