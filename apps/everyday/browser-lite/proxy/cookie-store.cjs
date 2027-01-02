'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {hammerhead}=require('./engine.cjs');
// The default jar is still the old engine's (`session/cookies`) — that is the dependency the
// plan names as what the door last needs it for. Asking for it here rather than at module
// scope is the difference between *loading* the door and *booting* it: a process that chose
// the native engine can require this file, and only pays the engine's price when a jar is
// actually built (`CookieStore.get`).
//
// Which jar gets built is now the door's say so, twice over. The main jar is *adopted*: the
// gateway hands `get` the session's own, so the fallback below never runs for it. A partition
// jar is not adopted — nothing hands the store a jar for a context it has just met — so a
// native door passes `jarFor`, and without that one option a native-only host would resolve
// rammerhead the first time a partitioned context asked for a jar.
let Jar=null;
const cookieJar=()=>Jar||(Jar=hammerhead('session/cookies'));
class CookieStore {
 constructor({file,maxJars=1024,maxCookies=3000,jarFor=null,saveDelay=500}={}) {
  Object.assign(this,{file,maxJars,maxCookies,jarFor,saveDelay,timer:null});this.jars=new Map();this.saved=new Map();
  if(file && fs.existsSync(file)) {
   const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
   try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o077))throw new Error('Cookie profile permissions are unsafe');
    if(stat.size>32*1024*1024)throw new Error('Cookie profile is too large');
    const data=JSON.parse(fs.readFileSync(fd,'utf8'));
    if(data.version!==1||!Array.isArray(data.jars)||data.jars.length>maxJars)throw new Error('Invalid cookie profile');
    if(data.jars.some(entry=>!Array.isArray(entry)||entry.length!==2||typeof entry[0]!=='string'||entry[0].length>4096||typeof entry[1]!=='string'))throw new Error('Invalid cookie partitions');
    this.saved=new Map(data.jars);if(this.saved.size!==data.jars.length)throw new Error('Duplicate cookie partitions');
   }finally{fs.closeSync(fd);}
  }
 }
 get(key,existing) {
  if(this.jars.has(key))return this.jars.get(key);
  if(new Set([...this.jars.keys(),...this.saved.keys()]).size>=this.maxJars && !this.saved.has(key))throw new Error('Cookie partition limit');
  // `jarFor` is the door's own class, for a jar nobody supplied; the engine's is the default
  // because that is what a hammerhead door has always built, byte for byte.
  const jar=existing||(this.jarFor?this.jarFor():new (cookieJar())());
  if(this.saved.has(key)){jar.setJar(this.saved.get(key));this.saved.delete(key);}
  const set=jar._set,store=this;
  jar._set=function(...args){const result=set.apply(this,args);if(result.length)store.saveSoon();return result;};
  this.jars.set(key,jar);return jar;
 }
 // A save is the whole profile (17 ms at 3000 cookies), and a page's request folds in each cookie the page
 // holds, one `_set` at a time: saving on each cost ChatGPT's requests half a second apiece, all on
 // the door's one thread. So the changes of the next moment are one save. `close()` writes what is waiting.
 saveSoon() {
  this.timer??=setTimeout(()=>{
   try{this.save();}catch(error){console.error('Cookie profile was not saved: '+error.message);}
  },this.saveDelay);
 }
 close() {if(this.timer)this.save();}
 /** Remove the cookies `which(jar key, cookie domain)` picks, in every partition, and save at once. */
 clear(which) {
  for(const key of [...this.saved.keys()])this.get(key);
  for(const [key,jar] of this.jars)for(const cookie of jar._getAllCookiesSync())
   if(which(key,cookie.domain))jar._removeCookieSync(cookie.domain,cookie.path,cookie.key);
  this.save();
 }
 save() {
  clearTimeout(this.timer);this.timer=null;
  // Load saved partitions before enforcing a profile-wide limit, so inactive
  // partitions cannot grow an unbounded on-disk profile across restarts.
  for(const key of [...this.saved.keys()])this.get(key);
  const all=[];
  for(const jar of this.jars.values())for(const cookie of jar._getAllCookiesSync())all.push({jar,cookie});
  all.sort((a,b)=>new Date(a.cookie.lastAccessed||a.cookie.creation)-new Date(b.cookie.lastAccessed||b.cookie.creation));
  for(const {jar,cookie} of all.slice(0,Math.max(0,all.length-this.maxCookies)))jar._removeCookieSync(cookie.domain,cookie.path,cookie.key);
  if(!this.file)return;
  const data=JSON.stringify({version:1,jars:[...this.jars].map(([key,jar])=>[key,jar.serializeJar()])});
  const temporary=this.file+'.'+crypto.randomBytes(8).toString('hex')+'.tmp';
  try {
   const fd=fs.openSync(temporary,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
   try {fs.writeFileSync(fd,data);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
   fs.renameSync(temporary,this.file);
   const directory=fs.openSync(path.dirname(this.file),fs.constants.O_RDONLY);try{fs.fsyncSync(directory);}finally{fs.closeSync(directory);}
  }finally{try{fs.unlinkSync(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}}
 }
}
module.exports={CookieStore};
