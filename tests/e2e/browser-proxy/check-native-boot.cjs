'use strict';
// Boot the door with the native engine and serve a page, a script and the client bundle
// through the real gateway — the smallest check that says "this engine can answer a tab".
//
// It runs against a checkout by default and against an installed release with
// `VT_TEST_PROXY_ROOT=/opt/vibetop-browser-proxy/releases/<sha>`, which is what makes it
// useful after a deploy: the unit tests prove the modules, and this proves the shipped
// directory still starts, still rewrites, and still ships the client it rewrites *for*.
//
// Run: node tests/e2e/browser-proxy/check-native-boot.cjs
// The engine is a *process* choice (the door reads it at load and a gateway may not disagree
// with it), so it is set before anything is required rather than passed in afterwards.
process.env.VT_BROWSER_ENGINE = 'native';
const http = require('node:http'), net = require('node:net'), fs = require('node:fs'),
  os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');

const ROOT = process.env.VT_TEST_PROXY_ROOT
  || path.resolve(__dirname, '../../../apps/everyday/browser-lite/proxy');
const {BrowserGateway} = require(path.join(ROOT, 'gateway.cjs'));
const {RealmOrigins} = require(path.join(ROOT, 'realm-origins.cjs'));
const {EgressProxy} = require(path.join(ROOT, 'egress.cjs'));
const codec = require(path.join(ROOT, 'engine/url-codec.cjs'));
const {JS_HELPERS} = require(path.join(ROOT, 'engine/rewrite-js.cjs'));

const SITE = 'http://shop.example';
const UI = 'https://ui.proxy.example.com';
// What the site serves, and what the door has to do with each of it.
const PAGE = '<!doctype html><title>Deployed</title><script src="/app.js"></script>';
const SCRIPT = 'var t = top; var here = location.href; import("./chunk.js");';

(async () => {
  const source = http.createServer((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, {'content-type': 'application/javascript', 'cache-control': 'public, max-age=60'});
      res.end(SCRIPT);
      return;
    }
    res.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY',
      'cache-control': 'public, max-age=60'});
    res.end(PAGE);
  });
  await new Promise(r => source.listen(0, '127.0.0.1', r));
  const egress = new EgressProxy({resolve: async () => [{address: '1.1.1.1', family: 4}],
    connect: () => net.createConnection({host: '127.0.0.1', port: source.address().port})});
  const registry = new RealmOrigins({uid: 1000, profile: 'a'.repeat(32), secret: 'test',
    domain: 'realms.proxy.example.com'});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-boot-'));
  const identity = {uid: 1000, profile: 'a'.repeat(32), epoch: 1};
  const gateway = new BrowserGateway({registry, ingressIdentity: identity, engineSessionId: 'bootCheck',
    externalProxy: await egress.listen(), parentOrigin: UI, cookieFile: path.join(dir, 'cookies.json'),
    engine: 'native'});
  await gateway.listen(path.join(dir, 'g.sock'));
  assert.equal(gateway.engine, 'native', 'the door was built for the engine the check is about');

  const authorization = {...identity, lease: 'b'.repeat(32), relay: 'test.relay',
    expires: Math.floor(Date.now() / 1000) + 120};
  const signed = Object.fromEntries(Object.entries(authorization).map(([k, v]) => ['X-VT-Browser-' + k, String(v)]));
  const get = (url, {referer = UI + '/'} = {}) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const rq = http.request({socketPath: path.join(dir, 'g.sock'), path: u.pathname + u.search,
      headers: {...signed, Host: u.host, 'X-VT-Browser-Role': 'auth', Accept: 'text/html',
        'User-Agent': 'Mozilla/5.0 (boot)', 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-site', Referer: referer}}, res => {
          const c = []; res.on('data', d => c.push(d));
          res.on('end', () => resolve({status: res.statusCode, headers: res.headers,
            text: Buffer.concat(c).toString('utf8')}));
        });
    rq.on('error', reject); rq.end();
  });

  // The entry flow, as a tab hits it: an address from `open()`, then the redirect it points at.
  const opened = registry.scope.run({authorization}, () => gateway.open(SITE + '/', {tabId: 'tab-1', epoch: 2}));
  const entry = await get(opened.entry);
  if (entry.status >= 400) throw new Error('entry ' + entry.status + ': ' + entry.text.slice(0, 200));
  const page = await get(entry.headers.location);
  const host = new URL(entry.headers.location).host;
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.ok(page.text.includes('<title>Deployed</title>'), 'the site body survived');
  assert.match(page.text, /src="\/__vt\/engine\/client\.js\?v=[0-9a-f]{32}"/,
    'Lite\'s bundle, cache-busted: ' + page.text.slice(0, 240));
  assert.ok(!page.text.includes('hammerhead.js'), 'and no 590 KB sandbox in front of it');
  assert.equal(page.headers['x-frame-options'], undefined, 'the door answered the headers, not the site');
  assert.equal(page.headers['cache-control'], 'no-store', 'a rewritten document is never stale');

  const rewritten = [...page.text.matchAll(/src="(https:\/\/[^"]+)"/g)].map(m => m[1]);
  assert.equal(rewritten.length, 1, 'the script tag: ' + rewritten.length);
  const parsed = codec.parseProxyUrl(rewritten[0]);
  assert.equal(parsed.destUrl, SITE + '/app.js',
    'the URL the door wrote reads back with our codec: ' + rewritten[0]);
  assert.equal(parsed.resourceType, 's', 'and says it is a script');
  assert.equal(new URL(rewritten[0]).host, host, 'on the page\'s own realm host');

  // The script, fetched the way the tab fetches it: rewritten where the named list reaches.
  const asset = await get(rewritten[0], {referer: entry.headers.location});
  assert.equal(asset.status, 200, asset.text.slice(0, 200));
  assert.match(asset.text, /__vt\$top\(top\)/, 'a bare `top` became the helper call: ' + asset.text);
  assert.match(asset.text, /__vt\$loc\(location\)/, 'and so did a bare `location`: ' + asset.text);
  assert.notEqual(asset.text, SCRIPT, 'so this is not the bytes the site sent');

  // The bundle the page was told to load, which is the other half of the ABI: a rewritten
  // script without these globals is a ReferenceError on the page's first statement.
  const bundlePath = page.text.match(/src="(\/__vt\/engine\/client\.js[^"]*)"/)[1];
  const bundle = await get('https://' + host + bundlePath, {referer: entry.headers.location});
  assert.equal(bundle.status, 200, bundle.text.slice(0, 200));
  assert.ok(bundle.text.length > 4000, 'one script, not a stub: ' + bundle.text.length + ' bytes');
  for (const name of JS_HELPERS)
    assert.ok(bundle.text.includes("'" + name + "'") || bundle.text.includes(name + '='),
      name + ' is defined by the bundle the page loads');
  assert.ok(bundle.text.includes('vibetopCookie') && bundle.text.includes('vibetopJsHelpers'),
    'the cookie shim and the JS helpers are both in it');
  assert.ok(bundle.text.includes('__vtEngine'),
    'and so is the engine seam Lite\'s own page code asks of an engine');

  await gateway.close(); await egress.close();
  await new Promise(r => source.close(r)); fs.rmSync(dir, {recursive: true, force: true});
  console.log('PASS: ' + ROOT.replace(/^.*releases\//, 'release ').replace(/^.*\//, '') +
    ' boots in native mode, rewrites a script, and ships the helpers it rewrote it for (realm ' + host + ')');
})().catch(e => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
