'use strict';
const {authorizeResource,authorizeChild}=require('./realm-policy.cjs');
const ANONYMOUS=new Set(['script','style','image','audio','video','track']);
// What a sandboxed document also asks for, by `fetch` or for its text.
const OPAQUE=new Set([...ANONYMOUS,'empty','font']);
function samePhysical(value,record) {
 try{return new URL(value).origin===record.physical;}catch{return false;}
}
function sourceRecord(headers,target,registry) {
 // An `Origin` of `null` is an opaque origin — a document the site sandboxed without
 // `allow-same-origin`, a `blob:`/`data:` document — and it names nobody, so it is stepped
 // past rather than refused outright: the referer below still says which document asked, and
 // the realm test after this still has to agree with it, so an opaque document gets its own
 // realm's resources and nothing else. Refusing on the header alone cost codemirror.net/try/
// its sandbox (measured 2026-12-30): its output frame is
 // `sandbox="allow-scripts allow-popups allow-modals allow-forms"`, so its document is opaque,
 // WebKit marks that document's module fetches `sec-fetch-site: cross-site` + `Origin: null`
 // even though the URL is same-origin, and every module in the graph was denied as a stranger.
 if(headers.origin&&headers.origin!=='null') {
  const record=registry.original(headers.origin);
  if(headers['sec-fetch-site']==='same-origin' && !samePhysical(headers.origin,target))return null;
  return record;
 }
 if(headers['sec-fetch-site']==='same-origin')return target;
 if(headers.referer)return registry.original(headers.referer);
 return null;
}
// Browser-controlled source headers prove entry into a context; signed target
// URLs only recover target metadata. Possessing or copying a URL is not proof.
function authorizeRequest(headers,target,registry,{approvedMain=false,websocket=false,workerModule=false,opaque=false}={}) {
 // Browser WebSocket handshakes omit Fetch Metadata and Referer. Their native
 // Origin is mandatory here; an actual upgrade is supplied by the server, never
 // inferred from a website-controlled request header or a copied proxy URL.
 if(websocket) {
  if(headers['sec-fetch-mode'] && headers['sec-fetch-mode']!=='websocket')return {allowed:false};
  const source=headers.origin && headers.origin!=='null' ? registry.original(headers.origin) : null;
  return {allowed:authorizeResource(source,target),source,navigation:false};
 }
 const mode=headers['sec-fetch-mode'],dest=headers['sec-fetch-dest'];
 if(!mode || !dest || !headers['sec-fetch-site'])return {allowed:false};
 if(['serviceworker','sharedworker','object','embed'].includes(dest))return {allowed:false};
 const source=sourceRecord(headers,target,registry);
 if(mode==='navigate' || ['document','iframe','frame'].includes(dest)) {
  if(mode!=='navigate' || dest!=='iframe' || target.resourceOnly)return {allowed:false};
  // A frame inside a document sandboxed without `allow-same-origin`: every realm is one site, so only
  // an initiator with no origin makes this `cross-site`. Chromium names nobody; WebKit still sends the
  // address the document was given. Nobody is who asks either way, so the page it gets is nobody's: no
  // cookie, and `sandboxed` has the door send it with a sandbox of its own, which leaves a copied
  // address nothing to gain in any other embedder.
  if(opaque && !approvedMain && headers['sec-fetch-site']==='cross-site' && (!headers.origin || headers.origin==='null') && (!headers.referer || source))
   return {allowed:true,source:null,navigation:true,anonymous:true,cookies:false,sandboxed:true};
  return {allowed:approvedMain || authorizeChild(source,target),source,navigation:true};
 }
 // Both engines use worker/cors for module dependencies, but worker/same-origin
 // for entries. A graph flag never promotes a resource-only host to an entry.
 const moduleDependency=workerModule && dest==='worker' && mode==='cors';
 if(['worker','sharedworker'].includes(dest) && !moduleDependency
    && (target.resourceOnly || !source || source.origin!==target.origin))return {allowed:false};
 // A document without an address (about:blank, document.write in WebKit) sends
 // neither Origin nor Referer with its scripts and pictures, and so does a page
 // that asks for no-referrer. Someone inside Lite asked, but not provably this
 // context: the gateway serves it without SameSite cookies and never lets a
 // cache keep it, so a copied address gains nothing and primes nothing.
 if(!source && !headers.origin && !headers.referer && mode==='no-cors' && headers['sec-fetch-site']==='same-site' && ANONYMOUS.has(dest))
  return {allowed:true,source:null,navigation:false,anonymous:true};
 // A document sandboxed without `allow-same-origin` names itself `null` and, in Chromium, no referer.
 // It is a stranger to every site, and is served as less than one: without any cookie, never cached,
 // and what it may read is the site's own CORS answer to `Origin: null`. The `opaque` option is the
 // native engine's: the other one has no such documents.
 if(opaque && !source && !headers.referer && (!headers.origin || headers.origin==='null') && ['cors','no-cors'].includes(mode)
   && headers['sec-fetch-site']==='cross-site' && OPAQUE.has(dest))
  return {allowed:true,source:null,navigation:false,anonymous:true,cookies:false};
 return {allowed:authorizeResource(source,target),source,navigation:false};
}
module.exports={sourceRecord,authorizeRequest};
