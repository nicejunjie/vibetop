'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {hammerhead}=require('./engine.cjs');
const urls=hammerhead('utils/url');
const codec=require('./engine/url-codec.cjs');

// engine/url-codec.test.js says the codec does what its own documentation says.
// This says something stronger and narrower: for the same inputs it answers
// exactly what the engine Browser Lite is replacing answers, so a URL written
// by one engine means the same thing to the other while both are deployed
// (a tab that is already open, a rewritten script in a cache, a probe URL).
// When that engine is deleted, this test becomes the format's definition — which
// is why the corpus below keeps the odd cases rather than only the pretty ones.
const PROXIES=[
  {proxyProtocol:'https:',proxyHostname:'bl-u1000-3f.vt-proxy.example.com',proxyPort:443},
  {proxyProtocol:'http:',proxyHostname:'localhost',proxyPort:7680},
  {proxyProtocol:'wss:',proxyHostname:'bl-u1000-3f.vt-proxy.example.com',proxyPort:8443},
];
const DESTINATIONS=[
  'https://example.com/a/b?q=1#f',
  'https://example.com/',
  'https://example.com',
  'http://example.com:8080/x/',
  'http://example.com:80/x',            // a default port a browser would drop
  'https://example.com:443/x',
  'HTTPS://Example.COM/A/B',            // scheme and host are normalised
  'https://EXAMPLE.com/a',
  'https://example.com/a%20b/c%2Bd',
  'https://example.com/100%/x',
  'https://example.com/search?q=a b&c={d}#results',
  'https://example.com/a!b*c/d?p=1',    // the descriptor's own separators, inside
  'https://example.com/a\nb',           // built from a template literal
  'http://[::1]:8080/x',
  'https://example.com/very'+'/.long'.repeat(40)+'/end',
  'wss://example.com/ws',               // parses as nothing: the upgrade carries the scheme
  'blob:https://example.com/uuid',
  'data:text/html,<p>hi',
  'mailto:someone@example.com',
  'about:blank',
  'about:blank#x',
  'about:error',
];
const OPTION_SETS=[
  {},
  {windowId:'CTX~TAB'},
  {windowId:'CTX~TAB~RELAY'},
  {resourceType:'i'},
  {resourceType:'s',charset:'UTF-8'},
  {resourceType:'sm',charset:'utf-8'},
  {resourceType:'c',charset:'windows-1251'},
  {resourceType:'w',reqOrigin:'https://a.example'},
  {resourceType:'w',reqOrigin:'http://a.example:8080'},
  {resourceType:'w',reqOrigin:'null'},
  {resourceType:'a',credentials:codec.Credentials.include,reqOrigin:'https://a.example'},
  {resourceType:'a',credentials:codec.Credentials.omit},
  {resourceType:'a',credentials:codec.Credentials.unknown,reqOrigin:'null'},
  {windowId:'CTX~TAB~RELAY',resourceType:'sm',charset:'utf-8'},
  {windowId:'CTX~TAB~RELAY',resourceType:'e'},
  {windowId:'CTX~TAB~RELAY',resourceType:'o',charset:'utf-8',reqOrigin:'https://a.example'},
];
// The fields Lite reads. The old engine also returns a parsed destination and
// the raw path, which nothing in Lite uses; the codec returns them too, but a
// format guarantee is only about what is consumed.
const FIELDS=['destUrl','sessionId','windowId','resourceType','charset','reqOrigin','credentials'];
const read=parsed=>parsed?Object.fromEntries(FIELDS.map(name=>[name,parsed[name]]).concat([['proxy',parsed.proxy]])):null;

test('both engines build the same proxy URL',()=>{
  for(const proxy of PROXIES)for(const destination of DESTINATIONS)for(const options of OPTION_SETS) {
    const mine=codec.proxyUrl(destination,{sessionId:'S1',...proxy,...options});
    const theirs=urls.getProxyUrl(destination,{sessionId:'S1',...proxy,...options});
    assert.equal(mine,theirs,`${destination} ${JSON.stringify(options)}`);
  }
});

test('both engines read a proxy URL the same way',()=>{
  for(const proxy of PROXIES)for(const destination of DESTINATIONS)for(const options of OPTION_SETS) {
    const url=codec.proxyUrl(destination,{sessionId:'S1',...proxy,...options});
    assert.deepEqual(read(codec.parseProxyUrl(url)),read(urls.parseProxyUrl(url)),url);
  }
});

test('neither engine reads a request for Lite itself as a proxy URL',()=>{
  for(const path of ['/__vt/bridge.js','/__vt/client.js?document=https%3A%2F%2Fa.example%2F','/hammerhead.js','/task.js','/','/__vt/worker?id='+('w'.repeat(43))]) {
    const url='https://bl-u1000-3f.vt-proxy.example.com'+path;
    assert.deepEqual(codec.parseProxyUrl(url),urls.parseProxyUrl(url),path);
  }
});

test('a resource type string lists and means the same flags in both engines',()=>{
  const flags=['isIframe','isForm','isScript','isWorkerModule','isEventSource','isHtmlImport','isWebSocket','isServiceWorker','isAjax','isObject'];
  // Every subset, in both directions: the order a string lists its flags is
  // part of the format, and a string is recognised by letter alone.
  for(let mask=0;mask<(1<<flags.length);mask++) {
    const parsed={};
    for(const [index,name] of flags.entries())if(mask&(1<<index))parsed[name]=true;
    const mine=codec.resourceTypeString(parsed),theirs=urls.getResourceTypeString(parsed);
    assert.equal(mine,theirs,flags.filter(name=>parsed[name]).join('+'));
    if(mine)assert.deepEqual(codec.parseResourceType(mine),urls.parseResourceType(mine),mine);
  }
  assert.equal(codec.resourceTypeString({}),urls.getResourceTypeString({}));
  assert.deepEqual(codec.parseResourceType(''),urls.parseResourceType(''));
  assert.deepEqual(codec.parseResourceType(null),urls.parseResourceType(null));
});

test('the origin shortening both engines write is the one the gateway reads back',()=>{
  for(const origin of ['https://a.example','http://a.example:8080','https://a.example/','null']) {
    const url=codec.proxyUrl('https://example.com/ws',{sessionId:'S1',...PROXIES[0],resourceType:'w',reqOrigin:origin});
    assert.equal(codec.parseProxyUrl(url).reqOrigin,urls.parseProxyUrl(url).reqOrigin,origin);
  }
});
