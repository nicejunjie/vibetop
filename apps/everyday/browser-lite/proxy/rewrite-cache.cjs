'use strict';
// A script or stylesheet is rewritten once, on a worker thread, and kept.
//
// Rewriting costs ~200 ms a megabyte and ChatGPT ships ~14 MB, so each of its page loads held the
// door's one thread for seconds and every other request waited. Its files are the same bytes each time;
// what differs is the proxy addresses inside them, which name the tab. So the worker leaves those
// out and lists them, and the kept form is the text between them plus that list: one entry serves every
// tab, and an address is built by the door for each answer, as it always was.
//
// The key is the *content* (with the file's own address, which `import.meta.url` puts in the output), so
// nothing has to be invalidated: a site's new release is new bytes. The body is still asked of the site each
// time. Entries live beside the profile's cookies, because a first visit after a restart is still a visit.
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {createWorkerPool}=require('./worker-pool.cjs');

const WORKER_SOURCE=`
const {parentPort,workerData}=require('node:worker_threads');
const {createNativeEngine}=require(workerData.adapter);
parentPort.on('message',({id,kind,text,baseUrl,mark})=>{
  try {
    const refs=[];
    const engine=createNativeEngine({url:(destination,options)=>{refs.push([destination,options]);return mark+(refs.length-1)+'x';}});
    const pieces=engine.rewrite({kind,text,baseUrl}).split(new RegExp(mark+'(\\\\d+)x'));
    parentPort.postMessage({id,entry:{text:pieces.filter((_,at)=>at%2===0),refs:pieces.filter((_,at)=>at%2===1).map(at=>refs[at])}});
  } catch (error) {parentPort.postMessage({id,error:String(error&&error.message||error)});}
});`;

const ENGINE=path.join(__dirname,'engine');
/** What the output depends on besides its input: the engine's own source. */
function engineRevision() {
  const hash=crypto.createHash('sha256');
  const add=file=>hash.update(path.relative(__dirname,file)).update('\0').update(fs.readFileSync(file)).update('\0');
  add(__filename);add(path.join(__dirname,'module-specifier.cjs'));
  for(const name of fs.readdirSync(ENGINE).sort())if(name.endsWith('.cjs')&&!name.endsWith('.test.cjs'))add(path.join(ENGINE,name));
  add(path.join(ENGINE,'vendor','acorn.js'));
  return hash.digest('hex');
}
const valid=entry=>!!entry&&Array.isArray(entry.text)&&Array.isArray(entry.refs)&&entry.text.length===entry.refs.length+1;

/**
 * `dir` — where entries are kept, or null for memory only. `minLength` — below it a rewrite is cheaper than
 * a look. The answer is `rewrite({kind,text,baseUrl,url})`, or null for "do it yourself", which is
 * what every failure here comes to.
 */
function createRewriteCache({dir=null,size=Math.max(1,Math.min(8,require('node:os').availableParallelism()-1)),
  minLength=4096,memoryBytes=96*1024*1024,diskBytes=384*1024*1024,revision=engineRevision()}={}) {
  const pool=createWorkerPool({source:WORKER_SOURCE,workerData:{adapter:path.join(ENGINE,'adapter.cjs')},size});
  const memory=new Map(),working=new Map(),stats={hits:0,disk:0,made:0};
  let held=0,written=0,pruning=null;
  const file=key=>path.join(dir,key+'.json');

  function remember(key,entry) {
    const bytes=entry.text.reduce((sum,piece)=>sum+piece.length,0)+entry.refs.length*200;
    memory.set(key,{entry,bytes});held+=bytes;
    for(const [old,kept] of memory){if(held<=memoryBytes)break;memory.delete(old);held-=kept.bytes;}
    return entry;
  }
  async function read(key) {
    if(!dir)return null;
    try {
      const entry=JSON.parse(await fs.promises.readFile(file(key),'utf8'));
      if(!valid(entry))return null;
      const now=new Date();fs.promises.utimes(file(key),now,now).catch(()=>{});   // the oldest *use* goes first
      return entry;
    } catch { return null; }
  }
  async function write(key,entry) {
    if(!dir)return;
    const temporary=file(key)+'.'+crypto.randomBytes(6).toString('hex');
    try {
      await fs.promises.mkdir(dir,{recursive:true,mode:0o700});
      const body=JSON.stringify(entry);
      await fs.promises.writeFile(temporary,body,{mode:0o600});
      await fs.promises.rename(temporary,file(key));
      written+=body.length;
      if(written>diskBytes/16){written=0;await prune();}
    } catch { fs.promises.unlink(temporary).catch(()=>{}); }
  }
  function prune() {
    return pruning??=(async()=>{
      const files=[];
      for(const name of await fs.promises.readdir(dir).catch(()=>[])) {
        const at=path.join(dir,name),found=await fs.promises.stat(at).catch(()=>null);
        if(found)files.push({at,size:found.size,used:found.mtimeMs});
      }
      let total=files.reduce((sum,one)=>sum+one.size,0);
      for(const one of files.sort((a,b)=>a.used-b.used)){if(total<=diskBytes)break;await fs.promises.unlink(one.at).catch(()=>{});total-=one.size;}
    })().finally(()=>{pruning=null;});
  }
  if(dir)prune();

  async function entryFor(key,{kind,text,baseUrl}) {
    const kept=memory.get(key);
    if(kept){memory.delete(key);memory.set(key,kept);stats.hits++;return kept.entry;}
    if(working.has(key))return working.get(key);   // two tabs, one rewrite
    const work=(async()=>{
      const found=await read(key);
      if(found){stats.disk++;return remember(key,found);}
      // The mark must not be a word of the file; it stands inside strings, so it is one the lexer reads through.
      const made=await pool.run({kind,text,baseUrl,mark:'vt'+crypto.randomBytes(8).toString('hex')+'u'});
      if(made.error||!valid(made.entry))return null;
      stats.made++;write(key,made.entry);
      return remember(key,made.entry);
    })().finally(()=>working.delete(key));
    working.set(key,work);
    return work;
  }

  async function rewrite({kind,text,baseUrl,url}) {
    if((kind!=='script'&&kind!=='css')||text.length<minLength)return null;
    const key=crypto.createHash('sha256').update(JSON.stringify([revision,kind,baseUrl])).update('\0').update(text).digest('hex');
    const entry=await entryFor(key,{kind,text,baseUrl});
    if(!entry)return null;
    let out=entry.text[0];
    entry.refs.forEach(([destination,options],at)=>{
      const address=String(url(destination,options));
      // In a script an address is written inside a JSON string (`rewrite-js.cjs`), in a sheet as it is.
      out+=(kind==='script'?JSON.stringify(address).slice(1,-1):address)+entry.text[at+1];
    });
    return out;
  }
  return {rewrite,stats,close:()=>pool.close()};
}
module.exports={createRewriteCache,engineRevision};
