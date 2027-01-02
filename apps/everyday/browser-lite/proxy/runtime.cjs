'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {PrefsStore, DEFAULTS} = require('./prefs-store.cjs');
const {engineChoice} = require('./engine-choice.cjs');
// Which engine this door runs, decided before `gateway.cjs` is loaded — that module reads
// the choice at require time (`nativeDoor`), so a door that decided later would build half
// of itself for the other engine.
//
// An explicit `VT_BROWSER_ENGINE` in the unit's environment wins: that is how an operator
// pins a host, and how the test harness boots one engine's column. Otherwise the user's
// saved preference says, which is what the toolbar switch writes. It takes effect when this
// unit starts, not while it runs: the codec is memoised per choice for the life of the
// process, so switching engines means a new process — the manager restarts this unit.
function chooseEngine(configPath) {
  if (process.env.VT_BROWSER_ENGINE === undefined) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const prefsFile = config.cookieFile ? path.join(path.dirname(config.cookieFile), 'prefs.json') : null;
      process.env.VT_BROWSER_ENGINE = new PrefsStore(prefsFile).load().engine;
    } catch { process.env.VT_BROWSER_ENGINE = DEFAULTS.engine; /* no config to read: the default engine still boots */ }
  }
  return engineChoice();
}
const engine = chooseEngine(process.argv[2]);
const {BrowserGateway} = require('./gateway.cjs');
const {OriginRegistry} = require('./origin-policy.cjs');
const {RealmOrigins} = require('./realm-origins.cjs');
const {Capabilities} = require('./capability.cjs');
const {createEgressRelay} = require('./egress-relay.cjs');
const {controlError}=require('./control-errors.cjs');
const {usesHelper}=require('./egress.cjs');
// Cloudflare binds cf_clearance to the fingerprint of the session that earned it —
// the TLS hello *and* the HTTP/2 one. When the egress's ClientHello changed (Node ->
// Chrome through vt-chrometls), every clearance stored from the old era mismatched,
// and CF answered each navigation with a challenge Lite cannot solve — the wall
// survives the fix until the stale cookie is gone (measured: same request, 403
// cf-mitigated with it, 200 without). Drop them once per profile when the splice is
// on; anything CF issues from here on matches the new hello.
// Bump the marker whenever the connection's fingerprint moves again, for the same
// reason: the clearance was granted *to* a fingerprint, so changing SETTINGS or the
// window (the h2 half, `tunnel-pool-patch.cjs`) strands every clearance on disk.
// v3: only the sites in `egress.cjs`'s list still go through the helper; theirs stay good.
function dropStaleClearances(config) {
  if (!config.egressMitm || !config.cookieFile) return 0;
  let dropped = 0;
  try {
    const marker = path.join(path.dirname(config.cookieFile), 'chrometls-clearance-v3');
    if (fs.existsSync(marker)) return 0;
    if (fs.existsSync(config.cookieFile)) {
      const jar = JSON.parse(fs.readFileSync(config.cookieFile, 'utf8'));
      for (const entry of jar.jars || []) {
        const store = JSON.parse(entry[1]);
        const keep = (store.cookies || []).filter(c => c.key !== 'cf_clearance' || usesHelper(String(c.domain || '')));
        if (keep.length !== (store.cookies || []).length) {
          dropped += (store.cookies || []).length - keep.length;
          store.cookies = keep;
          entry[1] = JSON.stringify(store);
        }
      }
      if (dropped) fs.writeFileSync(config.cookieFile, JSON.stringify(jar));
    }
    fs.writeFileSync(marker, String(dropped));
  } catch { return 0; } // a broken marker or jar must never stop the runtime
  return dropped;
}
async function main(config) {
  // Set before any upstream request: the pooled TLS clients read it per
  // connection to decide whether the egress terminates TLS for them.
  if (config.egressMitm) process.env.VT_EGRESS_MITM = '1';
  dropStaleClearances(config);
  const registry = config.legacyOrigins?new OriginRegistry(config):new RealmOrigins(config);
  if (config.origins && config.legacyOrigins) registry.restore(config.origins);
  const authority = new Capabilities(config);
  const relay = await createEgressRelay(config.egressSocket,config.egressSecret);
  // Rewrite large scripts off the request thread (script-workers.cjs). The pool runs the old
  // engine's own script processor, which the native path never calls — and resolving it
  // reaches into `node_modules`, so loading it unconditionally would mean a native door
  // cannot start on a host where the old engine is not installed. That is exactly the host
  // the toolbar switch is for, so the pool is built only for the engine that uses it.
  if (engine !== 'native') {
    const {engineRequire}=require('./engine.cjs');
    globalThis.vtProcessScriptAsync=require('./script-workers.cjs').createScriptWorkers({
      processPath:engineRequire.resolve('testcafe-hammerhead/lib/processing/script/index.js'),
      size:Math.max(1,Math.min(4,require('node:os').availableParallelism()-1))});
  }
  const gateway = new BrowserGateway({registry,authority,externalProxy:relay.url,parentOrigin:config.parentOrigin,cookieFile:config.cookieFile,
    engineSessionId:config.engineSessionId,relayCapability:config.relayCapability,
    ingressIdentity:config.ingressIdentity,trustedAncestors:config.trustedAncestors,engine});
  if(config.ingressIdentity) {
    if(process.env.LISTEN_FDS!=='1'||Number(process.env.LISTEN_PID)!==process.pid)throw new Error('Root-owned ingress socket is required');
    await gateway.listen({fd:3});
  } else await gateway.listen(config.proxySocket);
  const control = http.createServer(async (req,res) => {
    res.setHeader('Content-Type','application/json');
    let body;
    try {
      if (req.method !== 'POST' || !['/open','/approve','/close','/heartbeat','/revoke-lease','/logins','/tabs','/shortcuts','/prefs'].includes(req.url)) { res.writeHead(404);res.end('{}');return; }
      let size=0;const chunks=[];
      for await (const chunk of req) {
        size+=chunk.length;
        // An "open" may carry one site's logins from the full Browser.
        if (size > (['/open','/logins'].includes(req.url) ? 160 * 1024 : req.url==='/tabs' ? 96 * 1024 : req.url==='/shortcuts' ? 20 * 1024 : req.url==='/prefs' ? 4 * 1024 : 8192)) { res.writeHead(413);res.end('{}');return; }
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks));
      res.end(JSON.stringify(gateway.control(req.url.slice(1),body)));
    } catch(error) { res.writeHead(409);res.end(JSON.stringify(controlError(error,body))); }
  });
  control.requestTimeout = 15000;
  // Private user-owned control directory; remove only the stale socket name,
  // never follow or open it. systemd retains the separate root ingress socket.
  try{fs.unlinkSync(config.controlSocket);}catch(error){if(error.code!=='ENOENT')throw error;}
  await new Promise((resolve,reject)=>{
    control.once('error',reject);control.listen(config.controlSocket,resolve);
  });
  fs.chmodSync(config.controlSocket,0o600);
  // Named in the log because the answer is not visible from the unit: the same unit file
  // runs either engine, and which one it picked depends on an environment variable and a
  // file in the user's profile directory.
  console.log('Browser proxy ready engine=' + engine);
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal,async()=>{
    control.closeAllConnections();control.close();await gateway.close();await relay.close();process.exit();
  });
}
if (require.main === module) main(JSON.parse(fs.readFileSync(process.argv[2],'utf8')))
  .catch(error=>{console.error(error.message);process.exit(1)});
module.exports = {main, dropStaleClearances, chooseEngine};
