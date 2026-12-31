'use strict';
// Rewriting a large script costs ~2 s of the gateway's single thread (ChatGPT
// alone ships 18 MB), and every other request waits behind it. Large scripts
// are rewritten on worker threads instead. The engine's URL replacer needs the
// gateway's realm state, so in the worker it returns a placeholder token and
// records its arguments; the gateway then substitutes the real URLs. The
// output is identical to rewriting on the main thread. A result that would need
// escaping in a string literal, or any worker failure, falls back to the
// main thread.
const crypto=require('node:crypto');
const {createWorkerPool}=require('./worker-pool.cjs');
const WORKER_SOURCE=`
const {parentPort,workerData}=require('node:worker_threads');
const {processScript}=require(workerData.processPath);
parentPort.on('message',({id,script,swAllowed,nativeAutomation,nonce,base})=>{
  const calls=[];
  try {
    // Dynamic import parses resolver('./') for the document base: give it the real value.
    const resolver=(...args)=>{if(base!==null&&args.length===1&&args[0]==='./')return base;calls.push(args);return 'vt'+nonce+'u'+(calls.length-1)+'x';};
    parentPort.postMessage({id,code:processScript(script,true,false,resolver,swAllowed,nativeAutomation),calls});
  } catch (error) {parentPort.postMessage({id,error:String(error&&error.message||error)});}
});`;
const UNSAFE=/["'`\\\r\n\u2028\u2029]|\$\{/;
function createScriptWorkers({processPath,size=4,minLength=16*1024}) {
  const pool=createWorkerPool({source:WORKER_SOURCE,workerData:{processPath},size});
  async function processScript(script,urlReplacer,swAllowed,nativeAutomation) {
    if(pool.closed||typeof script!=='string'||script.length<minLength)return null;
    const nonce=crypto.randomBytes(8).toString('hex');
    let base=null;try{base=String(urlReplacer('./'));}catch{}
    const result=await pool.run({script,swAllowed,nativeAutomation,nonce,base});
    if(result.error||typeof result.code!=='string')return null;
    const values=result.calls.map(args=>String(urlReplacer(...args)));
    if(values.some(value=>UNSAFE.test(value)))return null;
    let valid=true;
    const code=result.code.replace(new RegExp('vt'+nonce+'u(\\d+)x','g'),(_match,index)=>{
      const value=values[Number(index)];if(value===undefined){valid=false;return '';}return value;
    });
    return valid?code:null;
  }
  processScript.close=()=>pool.close();
  return processScript;
}
module.exports={createScriptWorkers};
