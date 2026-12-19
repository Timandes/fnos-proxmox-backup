import {join,resolve} from 'node:path';
import {safeDetail} from './proxmox-backup-errors.mjs';
import {fail} from './proxmox-backup-model.mjs';

// The executor owns the terminal decision. The store owns acceptance sequence,
// CAS, Task exclusion and scheduled FIFO/quota. Only OS exit releases a claim.
export function createExecutor({store,cronAdapter,processes,shares,clock=Date.now,monotonicNow=()=>performance.now()}){
 const now=typeof clock==='function'?clock:()=>clock.now();
 const later=clock.setTimeout?.bind(clock)??setTimeout,clear=clock.clearTimeout?.bind(clock)??clearTimeout;
 const entries=new Map(),resources=new Map(),pending=new Set(),launches=new Set();let recovery,backgroundError,closed=false,tail=Promise.resolve();
 const iso=()=>new Date(now()).toISOString();
 function serial(fn){const p=tail.then(fn);tail=p.catch(()=>{});return p;}
 function background(promise,launch=false){pending.add(promise);if(launch)launches.add(promise);void promise.catch(()=>{backgroundError??='storage_unavailable';}).finally(()=>{pending.delete(promise);launches.delete(promise);});}
 function recover(){
  return recovery??=(async()=>{
   const results=await processes.recover();
   if(!Array.isArray(results)||results.some(r=>r.exited!==true))fail('workflow_unavailable',503);
   await store.recoverNativeRuns();
  })();
 }
 const remaining=e=>Math.min(Date.parse(e.run.deadlineAt)-now(),e.duration-(monotonicNow()-e.acceptedMono));
 async function settle(e,patch){
  try{await store.settleRun(e.run.id,{expectedStates:['queued','running','stopping'],patch:{...patch,finishedAt:new Date(Math.max(now(),Date.parse(e.run.startedAt??e.run.requestedAt))).toISOString()}});}
  catch(error){if(error.code!=='run_state_changed')throw error;}
  clear(e.timer);entries.delete(e.run.id);if(resources.get(e.resource)===e.run.id)resources.delete(e.resource);
 }
 function arm(e){
  clear(e.timer);const left=remaining(e);
  if(!(left>0)){expire(e);return;}
  e.timer=later(()=>arm(e),Math.min(left,2147483647));
 }
 function requestStop(e,state,detail){
  if(e.provenExit)return;
  e.decision??={state,detail};
  e.controller.abort();
  if(e.phase==='queued'||e.phase==='claiming')return;
  void store.settleRun(e.run.id,{expectedStates:['running'],patch:{state:'stopping'}}).catch(error=>{if(error.code!=='run_state_changed')backgroundError??='storage_unavailable';});
  if(e.handle&&!e.terminating){
   e.terminating=true;
   // Failure to prove exit intentionally retains the claim and timer.
   void e.handle.terminate(detail).catch(()=>{});
  }
 }
 function expire(e){
  if(!entries.has(e.run.id)||e.decision)return;
  if(e.phase==='claiming'){e.timeoutPending=true;e.controller.abort();return;}
  if(e.phase==='queued'){
   e.decision={state:'expired',detail:'schedule_missed'};
   background(serial(async()=>{await settle(e,e.decision);await pump();}));
  }else requestStop(e,'timed_out','cli_timeout');
 }
 function decideOutcome(e,outcome){
  e.decision??={state:outcome.state==='succeeded'?'succeeded':'failed',...(outcome.detail?{detail:safeDetail(outcome.detail)}:{}),...Object.fromEntries(Object.entries(outcome.result??{}).filter(([key])=>['snapshot','archive','destination','shareId'].includes(key)))};
 }
 async function completed(e,outcome){
  if(!entries.has(e.run.id))return;
  decideOutcome(e,outcome);
  await settle(e,e.decision);await pump();
 }
 async function launch(e){
  e.phase='launching';resources.set(e.resource,e.run.id);
  try{
   const handle=await processes.launch({...e.plan,remainingMs:remaining(e)},{signal:e.controller.signal,remainingMs:()=>remaining(e)});e.handle=handle;e.phase='running';
   if(e.decision)requestStop(e,e.decision.state,e.decision.detail);
   // Neither failed stop nor a rejected result is proof of OS exit.
   background(Promise.all([handle.result,handle.exited]).then(([outcome])=>{e.provenExit=true;decideOutcome(e,outcome);return serial(()=>completed(e,outcome));},()=>{requestStop(e,'failed','operation_interrupted');}));
  }catch(error){
   if(error.exited===true)await serial(()=>completed(e,{state:'failed',detail:safeDetail(error.code)}));
   else requestStop(e,'failed','operation_interrupted');
  }
 }
 async function pump(){
  for(const e of [...entries.values()].sort((a,b)=>a.run.requestSeq-b.run.requestSeq)){
   if(e.phase!=='queued')continue;
   const current=await store.getRun(e.run.taskId,e.run.id);
   if(current.state!=='queued'){clear(e.timer);entries.delete(e.run.id);continue;}
   if(!(remaining(e)>0)){e.decision={state:'expired',detail:'schedule_missed'};await settle(e,e.decision);continue;}
   if(resources.has(e.resource)&&entries.get(resources.get(e.resource))?.run.taskId===e.run.taskId)continue;
   if(resources.has(e.resource)){await settle(e,{state:'failed',detail:'operation_busy'});continue;}
   // Claim may already be committed while its Promise is still pending.
   e.phase='claiming';
   const claimed=await store.claimRun(e.run.id,{now:iso()});
   if(claimed){
    e.run=claimed;
    if(e.timeoutPending||e.decision||!(remaining(e)>0)){
     e.decision??={state:'timed_out',detail:'cli_timeout'};
     await settle(e,e.decision); // No process was created for this claim.
    }else background(launch(e),true);
   }else{
    e.phase='queued';
    if(e.timeoutPending)expire(e);
   }
  }
 }
 async function prepare(resolved,uid){
  const {task,target,secret}=resolved;
  if(uid===null)return {failureDetail:'authorization_required'};
  if(typeof secret!=='string')return {failureDetail:'credential_missing'};
  const targetConnection=Object.fromEntries(['host','port','datastore','namespace','authMethod','tokenId','username','fingerprint'].filter(k=>target[k]!==undefined).map(k=>[k,target[k]]));
  let resource;
  if(task.type==='backup'){await shares.resolve(uid,task.config.shareId,'read');resource=JSON.stringify(['backup',target.host.toLowerCase(),target.port,target.datastore,target.namespace??'','host',task.config.backupId]);}
  else{
   const grant=await shares.resolve(uid,task.config.destinationShareId,'write');
   resource=JSON.stringify(['restore',resolve(join(grant.path,task.config.destination))]);
  }
  return {resource,plan:{taskId:task.id,taskType:task.type,config:structuredClone(task.config),executionUid:uid,configurationKey:resolved.configurationKey,targetConnection,credential:secret}};
 }
 async function submit(request){
  const received=now(),acceptedMono=monotonicNow();
  await recover();
  if(closed)fail('workflow_unavailable',503);
   if(backgroundError)fail('storage_unavailable',503);
   const resolved=await store.resolveTask(request.taskId,{canonical:true,allowMissingCredential:true}),{task}=resolved;
   const uid=task.executionUid??(request.trigger==='manual'?request.triggeredByUid:null);
   let duration=task.execution.timeoutSeconds*1000,deadline,prepared;
   if(request.trigger==='schedule'){
    const o=request.occurrence;deadline=Date.parse(o?.scheduledAt)+Math.min(duration,Date.parse(o?.nextScheduledAt)-Date.parse(o?.scheduledAt));
   }else{
    try{if(task.schedule?.enabled)duration=Math.min(duration,cronAdapter.interval(task.schedule,received).intervalMs);}
    catch(error){prepared={failureDetail:safeDetail(error.code)};}
    deadline=received+duration;
   }
   try{prepared??=await prepare(resolved,uid);}catch(error){prepared={failureDetail:safeDetail(error.code)};}
   if(!Number.isFinite(deadline))fail('invalid_run');
   return serial(async()=>{
   if(closed)fail('workflow_unavailable',503);
   if(backgroundError)fail('storage_unavailable',503);
   const admission=await store.admitRun(request,{now:iso(),requestedAt:new Date(received).toISOString(),expired:monotonicNow()-acceptedMono>=deadline-received,deadlineAt:new Date(deadline).toISOString(),executionUid:uid,configurationKey:resolved.configurationKey,...(prepared.failureDetail?{failureDetail:prepared.failureDetail}:{})});
   const run=admission.run;
   if(admission.duplicate||run.state!=='queued')return run;
   // Re-resolve after the one-time binding; the pre-bind snapshot is stale.
   if(run.configurationKey!==resolved.configurationKey){
    const bound=await store.resolveTask(task.id,{canonical:true,allowMissingCredential:true});
    if(bound.configurationKey!==run.configurationKey){
     await store.settleRun(run.id,{expectedStates:['queued'],patch:{state:'cancelled',detail:'operation_interrupted',finishedAt:iso()}});
     return store.getRun(task.id,run.id);
    }
    prepared.plan.config=structuredClone(bound.task.config);
   }
   prepared.plan.configurationKey=run.configurationKey;prepared.plan.executionUid=run.executionUid;
   const e={run,plan:{...prepared.plan,runId:run.id},resource:prepared.resource,phase:'queued',controller:new AbortController(),acceptedMono,duration:Math.max(0,deadline-received)};
   entries.set(run.id,e);arm(e);
   for(const id of admission.stopRunIds){const old=entries.get(id);if(old)requestStop(old,'cancelled','operation_interrupted');}
   // Receipt never waits for launching, capacity, predecessor exit or outcome.
   background(serial(pump));return run;
  });
 }
 async function configurationChanged({taskId,targetId}={}){
  await recover();return serial(async()=>{
   for(const e of [...entries.values()])if(e.phase==='queued'&&(!taskId||e.run.taskId===taskId)){
    const resolved=await store.resolveTask(e.run.taskId,{canonical:true,allowMissingCredential:true});
    if((!targetId||resolved.task.targetId===targetId)&&resolved.configurationKey!==e.run.configurationKey)await settle(e,{state:'cancelled',detail:'operation_interrupted'});
   }
   await pump();
  });
 }
 async function scheduleDisabled(taskId){await recover();return serial(async()=>{
  for(const e of [...entries.values()])if(e.run.taskId===taskId&&e.run.trigger==='schedule'&&e.phase==='queued')await settle(e,{state:'cancelled',detail:'schedule_disabled'});
  await pump();
 });}
 async function settingsChanged(){await recover();return serial(pump);}
 async function stop(){
  closed=true;await recovery;
  await serial(async()=>{for(const e of [...entries.values()]){if(e.phase==='queued')await settle(e,{state:'cancelled',detail:'operation_interrupted'});else requestStop(e,'interrupted','operation_interrupted');}});
  // Cancel launch controllers before retiring the manager. A launch may still
  // be in preflight, before the manager has a reservation to close.
  while(launches.size)await Promise.allSettled([...launches]);
  await processes.close();
  while(pending.size)await Promise.allSettled([...pending]);
  await serial(async()=>{for(const e of [...entries.values()])if(e.provenExit)await completed(e,{state:'failed',detail:'operation_interrupted'});});
  await tail;
  if(entries.size)fail('workflow_unavailable',503);
 }
 return {submit,configurationChanged,scheduleDisabled,settingsChanged,recover,stop};
}
