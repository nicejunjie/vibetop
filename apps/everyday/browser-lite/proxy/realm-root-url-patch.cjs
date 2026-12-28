'use strict';
// Hammerhead maps a URL that a page resolved against the proxy's own origin
// ("/cdn/x.js" -> https://<realm>/cdn/x.js) back to the site's origin, but it
// compares the URL's port with the proxy port as strings: realms report "443",
// while a parsed https URL has port "". The check never matched, so such URLs
// were proxied with the realm itself as the destination and failed (ChatGPT's
// import.meta.resolve("/cdn/assets/...") chunk loader on iPhone).
const fs=require('node:fs');
const FROM='parsedUrl.port === proxyPort) {';
const TO="(parsedUrl.port || (parsedUrl.protocol === 'https:' ? '443' : '80')) === (proxyPort || (proxyServerProtocol === 'https:' ? '443' : '80'))) { /* vt-realm-root-port */";
function patchRealmRootUrls(engineRequire) {
  for(const name of ['client/hammerhead.js','client/worker-hammerhead.js']) {
    const file=engineRequire.resolve('testcafe-hammerhead/lib/'+name);
    const code=fs.readFileSync(file,'utf8');
    if(code.includes('/* vt-realm-root-port */'))continue;
    if(code.split(FROM).length!==2)throw new Error('Realm root URL patch anchor changed: '+file);
    fs.writeFileSync(file,code.replace(FROM,()=>TO));
  }
  // A frame without an address starts the engine alone. With no port to read it
  // made "https://host:/...", which it could not take apart again. Rammerhead
  // gives pages their port; the worker's is in worker-origin-patch.cjs.
  const file=engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),code=fs.readFileSync(file,'utf8');
  if(code.includes('/* vt-default-port */'))return;
  const port='port: proxyLocation.port.toString(),';
  if(code.split(port).length!==2)throw new Error('Default port patch anchor changed');
  fs.writeFileSync(file,code.replace(port,()=>"port: proxyLocation.port.toString() || (proxyLocation.protocol === 'https:' ? '443' : '80'), /* vt-default-port */"));
}
module.exports={patchRealmRootUrls};
