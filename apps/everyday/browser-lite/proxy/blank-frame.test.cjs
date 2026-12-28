'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {inheritAddresses}=require('./blank-frame.cjs');
const parse=url=>{const m=/^P(\w*)\/(.*)$/.exec(url);return m?{resourceType:m[1]||null,destUrl:m[2]}:null;};
function frames() {
  const parent={'%hammerhead%':{utils:{url:{parseProxyUrl:parse,
    getProxyUrl:(url,o)=>'TAB'+(o?.resourceType||'')+'/'+(String(url).startsWith('//')?'https:'+url:url)}}}};
  let make=(url,o)=>/^(data|blob):/.test(url)?url:'P'+(o?.resourceType||'')+'/'+String(url).replace(/^\/\//,'about:');
  const child={overrideGetProxyUrl(f){make=f(make);},overrideParseProxyUrl(){},overrideIsCrossDomainWindows(){}};
  inheritAddresses(parent,child);
  return {child,make:(u,o)=>make(u,o)};
}
test('a frame without an address makes the same addresses as its parent',()=>{
  const {make}=frames();
  assert.equal(make('https://a.example/x.js',{resourceType:'s'}),'TABs/https://a.example/x.js');
  assert.equal(make('https://a.example/x.png'),'TAB/https://a.example/x.png');
  assert.equal(make('//cdn.example/x.js',{resourceType:'s'}),'TABs/https://cdn.example/x.js');
  assert.equal(make('about:cdn.example/x.js',{resourceType:'s'}),'TABs/https://cdn.example/x.js');
});
test('on the default port an address reads as having that port',()=>{
  let parse=url=>({proxy:{port:/:(\d+)\//.exec(url)?.[1]||''}});
  const child={overrideGetProxyUrl(){},overrideParseProxyUrl(f){parse=f(parse);}};
  inheritAddresses({'%hammerhead%':{utils:{url:{}}}},child);
  assert.deepEqual(['https://a/x','http://a/x','wss://a/x','https://a:8443/x'].map(u=>parse(u).proxy.port),['443','80','443','8443']);
});
test('the engine starts with the default port where the address has none',()=>{
  const code=fs.readFileSync(require('./engine.cjs').engineRequire.resolve('testcafe-hammerhead/lib/client/hammerhead.js'),'utf8');
  const start=code.indexOf('var DEFAULT_PROXY_SETTINGS = '),end=code.indexOf('})();',start)+5;
  const settings=location=>new Function('globalContextInfo','window',code.slice(start,end)+'return DEFAULT_PROXY_SETTINGS;')({isInWorker:false},{location});
  assert.equal(settings({hostname:'realm',protocol:'https:',port:''}).port,'443');
  assert.equal(settings({hostname:'realm',protocol:'https:',port:'8443'}).port,'8443');
});
test('addresses the engine leaves alone stay alone',()=>{
  const {make}=frames();
  for(const url of ['data:,x','blob:https://a/1'])assert.equal(make(url),url);
  assert.equal(make('about:blank'),'P/about:blank');
});
test('the engine hooks do not stay visible to the site, and a bare window is left as it is',()=>{
  const {child}=frames();
  assert.deepEqual(Object.keys(child),[]);
  assert.doesNotThrow(()=>inheritAddresses({}, {}));
});
test('the built engine calls it before the frame starts',()=>{
  assert.match(fs.readFileSync('build-engine.cjs','utf8'),/inheritAddresses\.toString\(\)/);
});
