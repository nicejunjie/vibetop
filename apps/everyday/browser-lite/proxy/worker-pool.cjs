'use strict';
// A few worker threads that answer one message each at a time. `run()` never rejects: a worker that
// throws, dies or is closed answers `{error}`, and the caller does the work itself.
const {Worker}=require('node:worker_threads');
function createWorkerPool({source,workerData,size}) {
  const idle=[],waiting=[],pending=new Map(),all=new Set();let next=0,closed=false;
  function spawn() {
    const worker=new Worker(source,{eval:true,workerData});all.add(worker);
    worker.unref();
    worker.on('message',message=>{
      const job=pending.get(message.id);pending.delete(message.id);
      release(worker);job?.resolve(message);
    });
    worker.on('error',()=>{});
    worker.on('exit',()=>{
      all.delete(worker);
      for(const [id,job] of pending)if(job.worker===worker){pending.delete(id);job.resolve({error:'worker exited'});}
      const at=idle.indexOf(worker);if(at>=0)idle.splice(at,1);
      if(!closed)idle.push(spawn());pump();
    });
    return worker;
  }
  for(let i=0;i<size;i++)idle.push(spawn());
  function release(worker){if(!closed){idle.push(worker);pump();}}
  function pump() {
    while(idle.length && waiting.length) {
      const worker=idle.shift(),{message,resolve}=waiting.shift();
      pending.set(message.id,{resolve,worker});worker.postMessage(message);
    }
  }
  return {
    get closed(){return closed;},
    run(message){return closed?Promise.resolve({error:'closed'})
      :new Promise(resolve=>{waiting.push({message:{...message,id:++next},resolve});pump();});},
    async close() {
      closed=true;for(const {resolve} of waiting.splice(0))resolve({error:'closed'});
      await Promise.all([...all].map(worker=>worker.terminate()));
    },
  };
}
module.exports={createWorkerPool};
