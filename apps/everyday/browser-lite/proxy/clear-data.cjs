'use strict';
// "Clear cookies and sign-ins" in the toolbar's settings. The jar is the door's and goes at once. What the
// user's own browsers hold for a site (the mirror copies of its cookies, its storage) is out of reach
// until that site's host is next visited, on any device: so the time of the clearing is kept, and what is older
// is taken out then — the copies by the door, the storage by the first script of the page.
const fs=require('node:fs');
const MAX_SITES=1024;
class ClearTimes {
  constructor(file) {
    this.file=file;this.all=0;this.sites=new Map();
    try {
      const saved=JSON.parse(fs.readFileSync(file,'utf8'));
      if(Number.isSafeInteger(saved.all))this.all=saved.all;
      for(const [site,time] of Object.entries(saved.sites||{}))if(Number.isSafeInteger(time))this.sites.set(site,time);
    } catch {}
  }
  get any(){return this.all>0||this.sites.size>0;}
  at(...sites){return Math.max(this.all,...sites.map(site=>this.sites.get(site)||0));}
  set(site,time) {
    if(site===null){this.all=time;this.sites.clear();}else {this.sites.delete(site);this.sites.set(site,time);}
    while(this.sites.size>MAX_SITES)this.sites.delete(this.sites.keys().next().value);
    if(!this.file)return;
    const temporary=this.file+'.tmp';
    fs.writeFileSync(temporary,JSON.stringify({all:this.all,sites:Object.fromEntries(this.sites)}),{mode:0o600});fs.renameSync(temporary,this.file);
  }
}
// Runs in the page, before anything else there. Once for each clearing: the mark is a cookie of the host, as a
// site that empties its own storage would take a mark in there along and lose its next sign-in to us.
function clearStorage(time) {
  if(typeof document==='undefined')return;
  const MARK='__Host-vt-cleared';
  const done=()=>document.cookie.split('; ').some(pair=>pair.startsWith(MARK+'=')&&Number(pair.slice(MARK.length+1))>=time);
  try {
    if(done())return;
    document.cookie=MARK+'='+time+';path=/;Secure;max-age=34560000';
    if(!done())return;   // no cookies here, so no way to do this only once
  } catch { return; }
  for(const name of ['localStorage','sessionStorage'])try { window[name].clear(); } catch { /* none here */ }
  try { caches.keys().then(names=>names.forEach(name=>caches.delete(name)),()=>{}); } catch { /* none here */ }
  // The names come later than the page's first `open`, and a deletion after that would wait for the page to
  // leave and take its new sign-in along: so each name's deletion goes right before its first `open`.
  try {
    const factory=indexedDB,proto=IDBFactory.prototype,open=proto.open,gone=new Set();
    const drop=name=>{if(!gone.has(name)){gone.add(name);factory.deleteDatabase(name);}};
    const own=Object.getOwnPropertyDescriptor(proto,'open');
    Object.defineProperty(proto,'open',{...own,value:{open(name){if(arguments.length)drop(String(name));return open.apply(this,arguments);}}.open});
    factory.databases().then(list=>{for(const entry of list)drop(entry.name);}).catch(()=>{}).then(()=>Object.defineProperty(proto,'open',own));
  } catch { /* none here */ }
}
const clearScript=time=>time>0?'('+clearStorage+')('+Number(time)+');\n':'';
module.exports={ClearTimes,clearStorage,clearScript};
