'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {OriginRegistry}=require('./origin-policy.cjs');
const {framePolicies}=require('./frame-policy.cjs');
function registry(){return new OriginRegistry({uid:1000,profile:'a'.repeat(32),secret:'test',domain:'proxy.example.com'});}
const chrome='https://ui.example.com',site='https://site.example';
test('DENY permits only browser chrome, SAMEORIGIN also permits original self',()=>{
 const r=registry();
 assert.deepEqual(framePolicies({'x-frame-options':'DENY'},site,r,chrome),['frame-ancestors '+chrome]);
 assert.deepEqual(framePolicies({'x-frame-options':'SAMEORIGIN'},site,r,chrome),['frame-ancestors '+chrome+' '+r.register(site)]);
});
test('CSP overrides XFO and retains intersection of multiple policies',()=>{
 const r=registry(),partner=r.register('https://partner.example');
 assert.deepEqual(framePolicies({'x-frame-options':'DENY','content-security-policy':["frame-ancestors 'self' https://partner.example", "frame-ancestors 'none'"]},site,r,chrome),[
 'frame-ancestors '+chrome+' '+r.register(site)+' '+partner,'frame-ancestors '+chrome]);
});
test('wildcard original hosts do not permit unrelated proxy siblings',()=>{
 const r=registry(),allowed=r.register('https://child.allowed.example');r.register('https://evil.example');
 assert.deepEqual(framePolicies({'content-security-policy':'frame-ancestors https://*.allowed.example'},site,r,chrome),['frame-ancestors '+chrome+' '+allowed]);
});
test('sources are read as CSP reads them: no scheme means the page\'s own',()=>{
 const r=registry();
 const site='https://time.example',at=Object.fromEntries(['https://www.nist.example','https://nist.example','http://old.nist.example','https://www.nist.example:8443','https://notnist.example'].map(u=>[u,r.register(u)]));
 const allowed=sources=>{const line=framePolicies({'content-security-policy':'frame-ancestors '+sources},site,r,'https://ui.vt.example')[0];return Object.keys(at).filter(u=>line.split(' ').includes(at[u]));};
 assert.deepEqual(allowed('*.nist.example localhost'),['https://www.nist.example']);
 assert.deepEqual(allowed('nist.example'),['https://nist.example']);
 assert.deepEqual(allowed('www.nist.example:*'),['https://www.nist.example','https://www.nist.example:8443']);
 assert.deepEqual(allowed('http://*.nist.example'),['https://www.nist.example','http://old.nist.example']);
 assert.deepEqual(allowed("'none'"),[]);
});
