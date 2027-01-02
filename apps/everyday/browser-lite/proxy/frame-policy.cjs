'use strict';
// Keep the trusted browser chrome as an allowed ancestor while preserving the
// original site's restrictions on other websites framing it. Separate CSP
// policies remain separate: the browser applies their intersection.
// One source of the site's list against one page's address, as CSP reads it: a source without a
// scheme (`*.nist.gov`, the usual spelling) means the policy's own, and http also covers https.
function matches(source, page, scheme) {
  if (/^https?:$/i.test(source)) return page.protocol === source.toLowerCase() || source.toLowerCase() === 'http:';
  const parts = /^(?:(https?):\/\/)?(\*\.)?([^/:*]+)(?::(\d+|\*))?(?:\/.*)?$/i.exec(source);
  if (!parts) return false;
  const wanted = parts[1] ? parts[1].toLowerCase()+':' : scheme, host = parts[3].toLowerCase();
  if (page.protocol !== wanted && !(wanted === 'http:' && page.protocol === 'https:')) return false;
  if (parts[2] ? !page.hostname.endsWith('.'+host) : page.hostname !== host) return false;
  return parts[4] ? parts[4] === '*' || parts[4] === (page.port || (page.protocol === 'https:' ? '443' : '80')) : page.port === '';
}
function framePolicies(headers, destination, registry, parentOrigin, trustedAncestors=[]) {
  const origin = new URL(destination).origin;
  const documents=()=>registry.isRealm
    ? [...registry.realms.records.values()].filter(record=>!record.resourceOnly).map(record=>[record.origin,record.physical])
    : [...registry.byOrigin];
  const addOrigin=(allowed,upstream)=>{
    if(registry.isRealm) {
      for(const [original,physical] of documents())if(original===new URL(upstream).origin)allowed.add(physical);
    } else allowed.add(registry.register(upstream));
  };
  const wildcard = `${registry.protocol}//*.${registry.domain}${registry.port ? ':'+registry.port : ''}`;
  const policies = (Array.isArray(headers['content-security-policy']) ? headers['content-security-policy']
    : [headers['content-security-policy'] || '']).flatMap(value => value.split(','));
  const ancestors = policies.map(policy => policy.split(';').map(x=>x.trim()).find(x=>/^frame-ancestors(?:\s|$)/i.test(x)))
    .filter(Boolean).map(directive=>directive.split(/\s+/).slice(1));
  if (!ancestors.length) {
    const xfo = String(headers['x-frame-options'] || '').trim().toUpperCase();
    if (xfo === 'DENY') ancestors.push([]);
    else if (xfo === 'SAMEORIGIN') ancestors.push(["'self'"]);
  }
  const trusted=[parentOrigin,...trustedAncestors];
  if (!ancestors.length) return [`frame-ancestors ${trusted.join(' ')} ${wildcard}`];
  return ancestors.map(sources => {
    const allowed = new Set(trusted);
    for (const source of sources) {
      if (source === "'self'") addOrigin(allowed,origin);
      else if (source === '*') allowed.add(wildcard);
      else {
        // Everything else only matches upstream origins, never physical sibling
        // names. Every actual ancestor was registered first.
        if (/^https?:\/\/[^*]+$/i.test(source)) { try { addOrigin(allowed,source); } catch {} }
        for (const [upstream,physical] of documents()) if (matches(source,new URL(upstream),new URL(destination).protocol)) allowed.add(physical);
      }
    }
    return 'frame-ancestors '+[...allowed].join(' ');
  });
}
module.exports={framePolicies};
