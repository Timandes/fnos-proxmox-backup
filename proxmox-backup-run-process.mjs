import {cleanupPublication} from './proxmox-backup-files.mjs';
import {createShareProvider} from './proxmox-backup-shares.mjs';
import {spawn as nodeSpawn} from 'node:child_process';
import {open,mkdir,chmod,readFile,writeFile,readdir,unlink,lstat,rm} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

import {runSupervisorPath as supervisor,spawnRunSupervisor} from './proxmox-backup-process.mjs';
const defaultWorker=fileURLToPath(new URL('./proxmox-backup-run-worker.mjs',import.meta.url));
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});promise.catch(()=>{});return {promise,resolve,reject};};
async function identity(pid){
 try{const text=await readFile(`/proc/${pid}/stat`,'utf8');const fields=text.slice(text.lastIndexOf(')')+2).split(' ');return {startTime:fields[19],pgid:Number(fields[2]),state:fields[0]};}
 catch(error){if(error.code==='ENOENT')return null;throw error;}
}
function groupGone(pgid){try{process.kill(-pgid,0);return false;}catch(error){if(error.code==='ESRCH')return true;throw error;}}

/** Worker protocol: read the private LaunchPlan JSON to EOF on FD3; send
 * newline-delimited {type:'ready'} and {type:'result',outcome:RunOutcome} on FD4.
 * Neither message releases run ownership: only supervisor reaping does that. */
export function createRunProcessManager({stateDir,workerPath=defaultWorker,spawn=nodeSpawn,clock=()=>Date.now(),monotonicNow=()=>performance.now(),getRuntime=async()=>({})}={}){
 if(!stateDir)throw new Error('stateDir is required');
 const directory=join(stateDir,'runs'),active=new Map(),retired=new Map();let closing=false,recovery=Promise.resolve();
 async function prepare(){if(process.platform!=='linux')throw new Error('Run supervisor requires Linux');await mkdir(directory,{recursive:true,mode:0o700});await chmod(directory,0o700);}
 const leasePath=id=>join(directory,`${id}.json`);
 const workPath=id=>join(directory,`${id}.work`);
 const cleanupWork=async id=>{
  try{
  // No journal means only the private app-owned root needs cleaning.
  let hasJournal=true;try{await lstat(join(workPath(id),'publication.json'));}catch(error){if(error.code==='ENOENT')hasJournal=false;else return false;}
  if(hasJournal){try{const runtime=await getRuntime({runId:id});const {socketPath,token}=runtime.shareProvider;const shares=createShareProvider({socketPath,getToken:()=>token});if(!await cleanupPublication(workPath(id),id,shares))return false;}catch{return false;}}
  await rm(workPath(id),{recursive:true,force:true});return true;
  }catch{return false;}
 };
 const proofPath=id=>join(directory,`${id}.reaped`);
 const absent=async path=>{try{await lstat(path);return false;}catch(error){if(error.code==='ENOENT')return true;throw error;}};
 async function syncDirectory(){const fd=await open(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await fd.sync();}finally{await fd.close();}}
 async function trustedOrphanProof(runId){
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(runId)||!await absent(leasePath(runId))||!await absent(workPath(runId)))return false;
  const dir=await lstat(directory);
  if(!dir.isDirectory()||dir.uid!==process.getuid()||(dir.mode&0o7777)!==0o700)return false;
  const fd=await open(proofPath(runId),constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const stat=await fd.stat();return stat.isFile()&&stat.uid===process.getuid()&&stat.nlink===1&&(stat.mode&0o7777)===0o600&&(await fd.readFile('utf8'))==='reaped\n';}
  finally{await fd.close();}
 }
 // OS exit and housekeeping are separate completion points. Register the
 // unique owner synchronously, then run cleanup without holding execution slots.
 function queueHousekeeping(runId,lease){
  let entry=retired.get(runId);
  if(!entry){entry={lease,promise:null};retired.set(runId,entry);}
  if(entry.promise)return;
  entry.promise=Promise.resolve().then(async()=>{
   let persisted;
   try{persisted=JSON.parse(await readFile(leasePath(runId),'utf8'));}
   catch(error){
    if(error.code!=='ENOENT')throw error;
    // After lease removal, a crash may leave only the native proof. Never
    // infer a deletion target from it: work must already be absent.
    if(await absent(proofPath(runId))){if(!await absent(workPath(runId)))return false;await syncDirectory();return true;}
    if(!await trustedOrphanProof(runId))return false;
    await syncDirectory();await unlink(proofPath(runId));await syncDirectory();return true;
   }
   if(JSON.stringify(persisted)!==JSON.stringify(entry.lease))return false;
   if(!await cleanupWork(runId))return false;
   // Commit lease removal before discarding the only same-boot exit proof.
   await unlink(leasePath(runId));await syncDirectory();
   await unlink(proofPath(runId)).catch(error=>{if(error.code!=='ENOENT')throw error;});
   await syncDirectory();return true;
  }).then(cleaned=>{if(cleaned)retired.delete(runId);else entry.promise=null;},()=>{entry.promise=null;});
 }
 // The private filesystem is the trust boundary, not the numeric PID. A
 // complete lease from a different boot describes processes that cannot live
 // in this boot, even if their PID values now belong to unrelated processes.
 async function trustedLease(runId){
  const dir=await lstat(directory);
  if(!dir.isDirectory()||(dir.mode&0o7777)!==0o700||dir.uid!==process.getuid())throw new Error('Untrusted run directory');
  const file=await open(leasePath(runId),constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
   const info=await file.stat();
   if(!info.isFile()||(info.mode&0o777)!==0o600||info.nlink!==1||info.uid!==process.getuid())throw new Error('Untrusted run lease');
   const lease=JSON.parse(await file.readFile('utf8'));
   const pid=value=>Number.isSafeInteger(value)&&value>1;
   const ticks=value=>typeof value==='string'&&/^[0-9]+$/.test(value);
   if(lease.runId!==runId||!/^[A-Za-z0-9_-]{1,128}$/.test(runId)||
      typeof lease.bootId!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(lease.bootId)||
      !pid(lease.pid)||!pid(lease.pgid)||!pid(lease.supervisorPgid)||!ticks(lease.startTime)||!ticks(lease.workerStartTime))throw new Error('Incomplete run lease');
   return lease;
  }finally{await file.close();}
 }
 async function authenticated(lease){
  if(!Number.isSafeInteger(lease.pid)||lease.pid<=1||!Number.isSafeInteger(lease.pgid)||lease.pgid<=1)return false;
  if(lease.bootId!==(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim())return false;
  const current=await identity(lease.pid);
  if(!current||current.startTime!==lease.startTime||current.pgid!==lease.supervisorPgid)return false;
  const worker=await identity(lease.pgid);
  return !worker||worker.startTime===lease.workerStartTime&&worker.pgid===lease.pgid;
 }
 async function waitAbsent(lease){
  const end=monotonicNow()+10000;
  while(monotonicNow()<end){if(!await identity(lease.pid)&&groupGone(lease.pgid))return;await delay(20);}
  throw new Error('Run exit confirmation timed out; lease retained');
 }
 async function launch(plan,{signal,remainingMs}={}){
  const launchController=new AbortController();
  signal=signal?AbortSignal.any([signal,launchController.signal]):launchController.signal;
  const launchStarted=monotonicNow();
  const left=remainingMs??(()=>Number.isFinite(plan.remainingMs)?plan.remainingMs-(monotonicNow()-launchStarted):Infinity);
  function checkpoint(){
   const budget=left();
   if(signal?.aborted||!(budget>0))throw Object.assign(new Error('Run launch cancelled'),{code:budget>0?'operation_interrupted':'cli_timeout'});
   return budget;
  }
  // Runtime lookup only obtains trusted context. It may outlive cancellation,
  // but its eventual resolution/rejection can never resume this launch.
  function runtimeContext(){
   checkpoint();
   return new Promise((resolve,reject)=>{
    const abort=()=>reject(Object.assign(new Error('Run launch cancelled'),{code:left()>0?'operation_interrupted':'cli_timeout'}));
    signal?.addEventListener('abort',abort,{once:true});
    Promise.resolve().then(()=>getRuntime(plan)).then(resolve,reject).finally(()=>signal?.removeEventListener('abort',abort));
   });
  }
  await recovery;await prepare();if(closing)throw new Error('Run manager is closed');
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(plan.runId))throw new Error('Invalid runId');
  if(active.has(plan.runId))throw new Error('Run is active');
  if(retired.has(plan.runId))throw new Error('Run cleanup is pending');
  const reserved=deferred();reserved.cancel=()=>launchController.abort();active.set(plan.runId,reserved);
  const ready=deferred(),result=deferred(),exited=deferred(),born=deferred(),closed=deferred();
  let lease,outcome,stopped=false,proof=false,termination;
  const waitExited=()=>Promise.race([exited.promise,delay(10000,undefined,{ref:false}).then(()=>{throw new Error('Run exit confirmation timed out; lease retained');})]);
  let child,proofFile,ownsLease=false,ownsWork=false,ownsProof=false;
  const abortLaunch=()=>{child?.stdio[3]?.end();};
  signal?.addEventListener('abort',abortLaunch,{once:true});
  try{
   if(!await absent(proofPath(plan.runId))){
    let trusted=false;try{trusted=await trustedOrphanProof(plan.runId);}catch{ /* Preserve malformed or linked proof files. */ }
    if(trusted)queueHousekeeping(plan.runId,null);
    throw new Error('Existing run proof; cleanup is pending');
   }
   // The lease reservation prevents replacing an unrecovered run from a prior manager.
   await writeFile(leasePath(plan.runId),JSON.stringify({runId:plan.runId}),{mode:0o600,flag:'wx'});ownsLease=true;
   proofFile=await open(proofPath(plan.runId),'wx',0o600);ownsProof=true;
   await mkdir(workPath(plan.runId),{mode:0o700});ownsWork=true;await chmod(workPath(plan.runId),0o700);
   const runtime={...await runtimeContext(),workRoot:workPath(plan.runId)};
   checkpoint();
   child=spawnRunSupervisor(process.execPath,workerPath,{stdio:['ignore','pipe','ignore','pipe','pipe','pipe',proofFile.fd],env:{PATH:'/usr/bin:/bin',LANG:'C'}},spawn);
   for(const fd of [3,4])child.stdio[fd].on('error',()=>{});
   child.once('error',error=>{born.reject(error);closed.resolve();});
   child.once('close',()=>{born.reject(new Error('Supervisor exited before registration'));closed.resolve();});
   const controlLines=createInterface({input:child.stdout});
   controlLines.on('line',line=>{try{const message=JSON.parse(line);if(message.pgid)born.resolve(message.pgid);if(message.exited===true)proof=true;}catch{}});
   const messages=createInterface({input:child.stdio[5]});
   messages.on('line',line=>{try{const message=JSON.parse(line);if(message.type==='ready')ready.resolve();if(message.type==='result'&&['succeeded','failed'].includes(message.outcome?.state))outcome=message.outcome;}catch{}});
   const pgid=await born.promise;
   const current=await identity(child.pid),worker=await identity(pgid);
   if(!current||!worker)throw new Error('Run identity unavailable during registration');
   lease={runId:plan.runId,bootId:(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim(),pid:child.pid,startTime:current.startTime,pgid,workerStartTime:worker.startTime,supervisorPgid:current.pgid};
   await writeFile(leasePath(plan.runId),JSON.stringify(lease),{mode:0o600});
   // Sending secrets only after the identity lease is durable and before release.
   const freshBudget=checkpoint();
   child.stdio[4].end(JSON.stringify({...plan,...(Number.isFinite(freshBudget)?{remainingMs:freshBudget}:{}),runtime}));
   checkpoint();
   child.stdio[3].write('A');
   const handle={runId:plan.runId,ready:ready.promise,result:result.promise,exited:exited.promise,
    terminate(reason){
     if(termination)return termination;
     termination=(async()=>{
      if(!active.has(plan.runId))return;
      let persisted;
      try{persisted=JSON.parse(await readFile(leasePath(plan.runId),'utf8'));}
      catch(error){if(error.code==='ENOENT'&&proof){await waitExited();return;}throw error;}
      if(JSON.stringify(persisted)!==JSON.stringify(lease))throw new Error('Run identity mismatch; lease retained');
      if(proof&&!await identity(lease.pid)&&groupGone(lease.pgid)){await waitExited();return;}
      if(!await authenticated(persisted))throw new Error('Run identity mismatch; lease retained');
      stopped=true;child.stdio[3].end('S');
      await waitExited();
     })().catch(error=>{termination=undefined;throw error;});return termination;
    }};
   reserved.resolve(handle);active.set(plan.runId,handle);
   void (async()=>{
    await closed.promise;
    try{
     if(!proof||(await readFile(join(directory,`${plan.runId}.reaped`),'utf8'))!=='reaped\n')throw new Error('Supervisor exited without descendant reaping confirmation; lease retained');
     await waitAbsent(lease);
     active.delete(plan.runId);
     queueHousekeeping(plan.runId,lease);
     ready.reject(new Error('Run exited before ready'));
     result.resolve(stopped?{state:'failed',detail:'Run terminated'}:outcome??{state:'failed',detail:'Worker exited without a result'});
     exited.resolve();
    }catch(error){ready.reject(error);result.reject(error);exited.reject(error);}
   })();
   return handle;
  }catch(error){
   if(child){child.stdio[3]?.end();await closed.promise;}
   // Failed registration is safe to release only after native reaping proof.
   if(ownsLease&&(!child||proof)){
    if(ownsWork)queueHousekeeping(plan.runId,lease??{runId:plan.runId});
    else{try{await unlink(leasePath(plan.runId));await syncDirectory();if(ownsProof)await unlink(proofPath(plan.runId));await syncDirectory();}catch{ /* Preserve any remaining reservation metadata. */ }}
   }
   if(!ownsLease||!child||proof)active.delete(plan.runId);
   // Exclusive lease ownership is required: collisions can represent an
   // existing live owner even when this invocation never spawned a child.
   if(ownsLease&&!child)error.exited=true;
   else if(ownsLease&&proof&&lease){
    try{if((await readFile(join(directory,`${plan.runId}.reaped`),'utf8'))==='reaped\n'){await waitAbsent(lease);error.exited=true;}}catch{ /* Keep uncertainty private and retain the executor claim. */ }
   }
   reserved.reject(error);throw error;
  }finally{signal?.removeEventListener('abort',abortLaunch);await proofFile?.close();}
 }
 async function recoverOnce(){
  await prepare();const results=[];
  // retired owns confirmed-exit cleanup independently of on-disk metadata.
  // Only successful housekeeping removes its entry; failure waits for recover.
  const pending=new Set(retired.keys());
  for(const runId of pending){queueHousekeeping(runId,retired.get(runId).lease);results.push({runId,exited:true,cleanupPending:true});}
  for(const file of await readdir(directory)){
   if(!file.endsWith('.json'))continue;
   const runId=file.slice(0,-5);if(pending.has(runId))continue;let success=false;
   try{
    if(retired.has(runId)){queueHousekeeping(runId,retired.get(runId).lease);results.push({runId,exited:true,cleanupPending:true});continue;}
    // An active owner is the only code allowed to remove its lease/proof.
    const entry=active.get(runId);
    if(entry){const handle=entry.promise?await entry.promise:entry;await handle.terminate('recover');results.push({runId,exited:true,...(retired.has(runId)?{cleanupPending:true}:{})});continue;}
    let lease;try{lease=await trustedLease(runId);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    const bootId=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
    if(lease.bootId.toLowerCase()!==bootId.toLowerCase()){
     queueHousekeeping(runId,lease);results.push({runId,exited:true,cleanupPending:true});continue;
    }
    const reaped=(await readFile(join(directory,`${runId}.reaped`),'utf8').catch(()=>''))==='reaped\n';
    if(lease.runId===runId&&lease.bootId===bootId&&reaped&&!await identity(lease.pid)&&groupGone(lease.pgid)){
     queueHousekeeping(runId,lease);results.push({runId,exited:true,cleanupPending:true});continue;
    }
    if(lease.runId!==runId||!await authenticated(lease)){
     // An absent supervisor alone cannot prove that escaped descendants exited.
     results.push({runId,exited:false});continue;
    }
    const killer=nodeSpawn(supervisor,['--stop',String(lease.pid),lease.startTime,lease.bootId],{stdio:'ignore'});
    await new Promise((resolve,reject)=>{killer.once('error',reject);killer.once('exit',code=>code===0?resolve():reject(new Error('Run identity changed; lease retained')));});
    await waitAbsent(lease);
    if((await readFile(join(directory,`${runId}.reaped`),'utf8'))!=='reaped\n')throw new Error('Missing descendant reaping proof');
    queueHousekeeping(runId,lease);results.push({runId,exited:true,cleanupPending:true});continue;
   }catch{ /* Keep identity failures and failed stops reserved for an operator. */ }
   results.push({runId,exited:success});
  }
  // Metadata-only orphan recovery never signals processes or scans shares.
  for(const file of await readdir(directory)){
   if(!file.endsWith('.reaped'))continue;
   const runId=file.slice(0,-7);
   if(pending.has(runId)||active.has(runId)||retired.has(runId))continue;
   try{if(await trustedOrphanProof(runId)){queueHousekeeping(runId,null);results.push({runId,exited:true,cleanupPending:true});}}catch{ /* Unknown proofs remain reserved. */ }
  }
  return results;
 }
 function recover(){const operation=recovery.then(recoverOnce);recovery=operation.catch(()=>{});return operation;}
 async function close(){
  closing=true;
  const entries=[...active.values()];
  for(const entry of entries)entry.cancel?.();
  await Promise.all(entries.map(async entry=>{
   let handle;
   try{handle=entry.promise?await entry.promise:entry;}
   catch(error){if(error.exited===true)return;throw error;}
   await handle.terminate('manager_close');
  }));
 }
 return {launch,recover,close};
}
