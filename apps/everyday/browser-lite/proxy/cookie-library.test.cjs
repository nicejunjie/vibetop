'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {toughCookie}=require('./door-codec.cjs');

// The cookie policy's library comes from Lite's own `package.json`; its public-suffix list is the
// answer to "same site?", so a version with another list is another security boundary.
// `getPublicSuffix` *throws* for a special-use domain (`localhost`), hence the try/catch here and there.
const suffix=host=>{ try { return toughCookie().getPublicSuffix(host); } catch { return 'throws'; } };

test('the answer is the site the policy means, not the suffix its name suggests',()=>{
  // Worth pinning as a table, because both policy modules compare this value as "same
  // site?" and its quirks are the reason two of Lite's special cases exist.
  const SITES={
    'example.com':'example.com',
    'a.b.example.com':'example.com',
    'sub.example.co.uk':'example.co.uk',   // a multi-part suffix: why this is a library and not a split on dots
    'x.github.io':'x.github.io',           // `github.io` is itself a suffix, so each pages.dev site is its own
    '192.168.68.43':'68.43',               // nonsense, which is exactly why `realm-policy` special-cases IPs
    'no-tld':null,
    localhost:'throws',                    // and an uncaught throw here fails the request, hence the try/catch in both
  };
  for(const [host,answer] of Object.entries(SITES)){
    assert.equal(suffix(host),answer,host);
  }
});
