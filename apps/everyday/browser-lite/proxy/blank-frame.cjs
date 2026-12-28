'use strict';
// Runs in the page. A frame without an address (about:blank, document.write)
// gets the engine but never our bridge, so every address it made named no tab
// and the gateway refused it: scripts, pictures and requests of embedded
// players, editors and consent tools all failed. The frame belongs to its
// parent's origin, so let the parent's engine make its addresses.
function inheritAddresses(parent,child) {
  // Its own cookieStore would write to the realm host (see client-bridge.js).
  if(child.CookieStore)try{Object.defineProperty(child,'cookieStore',{configurable:true,value:parent.cookieStore});child.CookieStore=parent.CookieStore;}catch{}
  const override=child.overrideGetProxyUrl;
  if(typeof override!=='function')return;
  const urls=parent['%hammerhead%'].utils.url;
  // An address on the default port names none; the engine compares the two.
  child.overrideParseProxyUrl(original=>url=>{
    const parsed=original(url);
    if(parsed?.proxy && !parsed.proxy.port)parsed.proxy.port=/^\s*(https|wss):/i.test(url)?'443':'80';
    return parsed;
  });
  override(function(original) {
    return function(url,options) {
      // In about:blank "//host/x" has no protocol to take.
      if(/^\s*\/\//.test(String(url)))return urls.getProxyUrl(url,options);
      const result=original(url,options),parsed=urls.parseProxyUrl(result);
      // "//host/x" resolved against about:blank comes out as "about:host/x".
      const lost=parsed&&/^about:(?!blank|srcdoc)\/*([^/]+\..*)$/.exec(parsed.destUrl);
      if(lost)parsed.destUrl='https://'+lost[1];
      if(!parsed||!/^(https?|wss?):/.test(parsed.destUrl))return result;
      return urls.getProxyUrl(parsed.destUrl,Object.assign({},options,{resourceType:parsed.resourceType||undefined}));
    };
  });
  // The page's own engine removes these when it starts; nothing did here.
  // New tabs and _top from its links (link-target.js, through client-bridge.js).
  parent['%hammerhead%'].vtChildFrame?.(child);
  delete child.overrideGetProxyUrl;delete child.overrideParseProxyUrl;delete child.overrideIsCrossDomainWindows;
}
module.exports={inheritAddresses};
