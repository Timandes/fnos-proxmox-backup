import {executeOperation} from './proxmox-backup-operations.mjs';
import {runCli as executeCli} from './proxmox-backup-cli.mjs';
import {randomUUID} from 'node:crypto';
import {chmod,mkdir,realpath,lstat} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {parseConnection,testConnection} from './proxmox-backup-connection.mjs';
import {assertRelative} from './proxmox-backup-files.mjs';
import {safeDetail} from './proxmox-backup-errors.mjs';
import {parseSchedule,nextOccurrence,dueDecision} from './proxmox-backup-schedule.mjs';
import {createCredentialVault} from './proxmox-backup-credentials.mjs';
import {createStateStore} from './proxmox-backup-store.mjs';
import {fail,validateTask,executionKey} from './proxmox-backup-model.mjs';
const inputKeys=(body,keys)=>body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).every(key=>keys.includes(key));
const requireRevision=(task,body)=>{if(body?.expectedRevision!==undefined&&body.expectedRevision!==task.expectedRevision)fail('task_changed',409);};
const calendarOf=s=>({enabled:s.enabled,time:s.time,timeZone:s.timeZone});
const binding=(task,ownerUid)=>({taskId:task.id,ownerUid,shareId:task.shareId,source:task.source,backupId:task.backupId,connection:task.connection});
// Transitional caller until the unified executor replaces this workflow.
const runCli=(cliPath,args,settings,signal,timeout,json=false,monitorPath,cwd,tempDir)=>executeCli(cliPath,args,settings,{credential:settings.secret,signal,remainingMs:()=>timeout,json,monitorPath,cwd,tempDir});


export function createWorkflow({stateDir,tempDir,cliPath,shares,ensureCli=async()=>false,timeout=600000,clock=Date.now,credentials,authorizeScheduled}={}){
 const store=createStateStore({stateDir,clock});
 let initializing,busy=false,ticking=false,stopped=false;
 const lifetime=new AbortController(),controllers=new Set(),pendingOccurrences=new Map();
 let tempRoot=tempDir??(stateDir&&join(stateDir,'tmp'));
 const stamp=()=>new Date(clock()).toISOString();
 const boundedSignal=signal=>AbortSignal.any([lifetime.signal,...(signal?[signal]:[]),AbortSignal.timeout(timeout)]);
 const find=async id=>{const task=(await store.listTasks()).find(t=>t.id===id);if(!task)fail('task_not_found',404);return task;};
 const targetFor=async task=>{const target=(await store.listTargets()).find(a=>a.id===task.targetId);if(!target)fail('target_not_found',404);return target;};
 const virtual=(task,target)=>({...task,connection:Object.fromEntries(['host','port','datastore','namespace','authMethod','tokenId','username','fingerprint'].filter(k=>target[k]!==undefined).map(k=>[k,target[k]]))});
 const keyOf=(task,target)=>executionKey(task,target);
 const occurrenceOf=task=>{const scheduledAt=task.schedule.nextRunAt;return {scheduledAt,triggeredAt:stamp(),nextScheduledAt:nextOccurrence(calendarOf(task.schedule),Date.parse(scheduledAt)),triggerKey:task.id+':'+task.scheduleRevision+':'+scheduledAt};};
 async function record(task,kind,trigger,state,detail,occurrence){
  const target=await targetFor(task),run={id:randomUUID(),taskId:task.id,kind,trigger,state,...(occurrence??{}),startedAt:stamp(),...(state!=='running'?{finishedAt:stamp()}:{}),...(detail?{detail}:{}),configurationKey:keyOf(task,target),targetId:target.id,targetRevision:target.revision,targetName:target.name,targetSummary:`${target.host}:${target.port} · ${target.datastore} / ${target.namespace||'根命名空间'}`};
  return store.upsertRun(run);
 }
 async function init(){
  if(initializing)return initializing;
  initializing=(async()=>{
   await store.init();
   if(!tempRoot||!isAbsolute(tempRoot))fail('workflow_unavailable',503);
   if(tempDir){const parent=await realpath(tempDir),st=await lstat(parent);if(!st.isDirectory()||st.uid!==process.getuid())fail('storage_unavailable',503);tempRoot=join(parent,'proxmox-backup-private');}
   const made=await mkdir(tempRoot,{recursive:true,mode:0o700});if(made)await chmod(tempRoot,0o700);
   const st=await lstat(tempRoot);if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o7777)!==0o700)fail('storage_unavailable',503);
   credentials??=createCredentialVault({stateDir:join(await realpath(stateDir),'credentials')});
   for(const task of await store.listTasks())if(task.schedule.enabled){
    if(!(await credentials.capabilities()).available||typeof authorizeScheduled!=='function'){
     await record(task,'backup','schedule','skipped','credential_unavailable',occurrenceOf(task));await store.saveSchedule(task.id,{enabled:false});await credentials.remove(task.id).catch(()=>{});
    }else if(Date.parse(task.schedule.nextRunAt)<clock()){
     await record(task,'backup','schedule','skipped','schedule_missed',occurrenceOf(task));await store.saveSchedule(task.id,{...task.schedule,nextRunAt:nextOccurrence(calendarOf(task.schedule),clock())});
    }
   }
  })();return initializing;
 }
 async function exclusive(fn){
  await init();if(stopped)fail('operation_interrupted',409);if(busy)fail('operation_busy',409);busy=true;
  try{return await fn();}finally{try{for(const [id,expected] of pendingOccurrences){const task=(await store.listTasks()).find(t=>t.id===id);if(task?.schedule.enabled&&task.schedule.nextRunAt===expected)await store.saveSchedule(id,{...task.schedule,nextRunAt:nextOccurrence(calendarOf(task.schedule),clock())});pendingOccurrences.delete(id);}}finally{busy=false;}}
 }
 async function resolveExecution(uid,id,body,scheduledSecret){
  const task=await find(id);requireRevision(task,body);
  await shares.resolve(uid,task.shareId,'read');
  const target=await targetFor(task);
  // The manual Target store never supplies a scheduling credential.
  const secret=scheduledSecret===undefined?(await store.resolveTarget(target.id)).secret:scheduledSecret;
  const execution=virtual(task,target),credential=parseConnection({...execution.connection,secret});if(!credential)fail('credential_missing',409);
  return {task:execution,credential};
 }
 const argumentsFor=task=>['--repository',parseConnection({...task.connection,secret:'validation-only'}).repository,...(task.connection.namespace?['--ns',task.connection.namespace]:[])];
 async function snapshotsFor(task,credential,signal){
  const rows=await runCli(cliPath,['snapshot','list','host/'+task.backupId,...argumentsFor(task),'--output-format','json'],credential,signal,timeout,true,undefined,undefined,tempRoot),result=[];
  for(const row of rows){
   if(row['backup-type']!=='host'||row['backup-id']!==task.backupId||!Number.isSafeInteger(row['backup-time'])||row['backup-time']<1)continue;
   const date=new Date(row['backup-time']*1000);if(!Number.isFinite(date.getTime()))continue;
   const snapshot='host/'+task.backupId+'/'+date.toISOString().replace('.000Z','Z');
   const files=await runCli(cliPath,['snapshot','files',snapshot,...argumentsFor(task),'--output-format','json'],credential,signal,timeout,true,undefined,undefined,tempRoot);
   if(files.some(file=>file.filename==='data.pxar.didx'))result.push({snapshot,archives:['data.pxar']});if(result.length>=1000)break;
  }return result;
 }
 async function perform(uid,id,kind,body,signal,action,trigger='manual',locked=false,scheduledSecret,occurrence){
  const execute=async()=>{
   const current=await find(id);requireRevision(current,body);
   const run=await record(current,kind,trigger,'running',undefined,occurrence);
   try{
    const {task,credential}=await resolveExecution(uid,id,body,scheduledSecret);
    if(!await ensureCli())fail('cli_unavailable',503);
    Object.assign(run,await action(task,credential));run.state='succeeded';
   }catch(error){run.state=error.code==='operation_interrupted'?'interrupted':'failed';run.detail=safeDetail(error.code);run.finishedAt=stamp();await store.upsertRun(run);throw Object.assign(new Error(run.detail),{code:run.detail,status:error.status??502});}
   run.finishedAt=stamp();return store.upsertRun(run);
  };return locked?execute():exclusive(execute);
 }
 const api={
  async list(){await init();return store.listTasks();},
  async targets(){await init();return store.listTargets();},
  async runs(id){await init();return store.listRuns(id);},
  async createTarget(uid,body){return exclusive(()=>store.createTarget(body));},
  async updateTarget(uid,id,body){return exclusive(()=>store.updateTarget(id,body));},
  async deleteTarget(uid,id,body){if(!inputKeys(body,['expectedRevision']))fail('invalid_task');return exclusive(()=>store.deleteTarget(id,body.expectedRevision));},
  async testTarget(uid,id,body,signal){
   if(!inputKeys(body,['expectedRevision']))fail('invalid_task');signal=boundedSignal(signal);
   return exclusive(async()=>{const target=(await store.listTargets()).find(a=>a.id===id);if(!target)fail('target_not_found',404);if(body.expectedRevision!==target.revision)fail('target_changed',409);
    const {secret}=await store.resolveTarget(id);if(!await ensureCli())fail('cli_unavailable',503);
    const task=virtual({},target);return testConnection(cliPath,parseConnection({...task.connection,secret}),signal,Math.min(timeout,15000),tempRoot);
   });
  },
  async create(uid,body){return exclusive(async()=>{const data=validateTask(body,{allowUnnamed:true}),grant=await shares.resolve(uid,data.shareId,'read');return store.createTask({...body,name:data.name||'备份'+grant.label});});},
  async update(uid,id,body){return exclusive(async()=>{const previous=await find(id);requireRevision(previous,body);const data=validateTask(body,{allowUnnamed:true}),grant=await shares.resolve(uid,data.shareId,'read');if(!previous.schedule.enabled||data.source!==previous.source||data.shareId!==previous.shareId||data.targetId!==previous.targetId)await credentials.remove(id);return store.updateTask(id,{...body,name:data.name||'备份'+grant.label});});},
  async deleteTask(uid,id,body){if(!inputKeys(body,['expectedRevision']))fail('invalid_task');return exclusive(async()=>{requireRevision(await find(id),body);await credentials.remove(id);return store.deleteTask(id,body.expectedRevision);});},
  async deleteRun(uid,id,runId,body){if(!inputKeys(body,['expectedRevision']))fail('invalid_task');return exclusive(()=>store.deleteRun(id,runId,body.expectedRevision));},
  async scheduling(){await init();const available=(await credentials.capabilities()).available&&typeof authorizeScheduled==='function';return {available,reason:available?undefined:'credential_unavailable'};},
  async configureSchedule(uid,id,body){return exclusive(async()=>{
   if(!inputKeys(body,['enabled','time','timeZone','secret','expectedRevision']))fail('invalid_schedule');
   const task=await find(id);requireRevision(task,body);
   const schedule=parseSchedule(body.enabled?{enabled:body.enabled,time:body.time,timeZone:body.timeZone}:{enabled:body.enabled});
   if(!schedule.enabled){if(Object.keys(body).some(k=>!['enabled','expectedRevision'].includes(k)))fail('invalid_schedule');await credentials.remove(id);return store.saveSchedule(id,{enabled:false});}
   if(!task.manualBackupAt)fail('manual_backup_required',409);
   if(!(await api.scheduling()).available)fail('credential_unavailable',503);
   if(await authorizeScheduled(uid,task)!==true)fail('authorization_required',403);
   await shares.resolve(uid,task.shareId,'read');const target=await targetFor(task),all=await store.listTargets();
   if(target.authMethod!=='token'||!target.namespace||(await store.listTasks()).some(other=>other.id!==id&&all.some(a=>a.id===other.targetId&&a.host===target.host&&a.port===target.port&&a.tokenId===target.tokenId)))fail('token_scope_unverified',403);
   const execution=virtual(task,target);if(!parseConnection({...execution.connection,secret:body.secret}))fail('invalid_connection');
   await credentials.put(binding(execution,uid),body.secret);
   try{return await store.saveSchedule(id,{...schedule,ownerUid:uid,nextRunAt:nextOccurrence(schedule,clock())},{executionUid:uid,expectedRevision:body.expectedRevision});}catch(e){await credentials.remove(id).catch(()=>{});throw e;}
  });},
  async tick(){
   if(ticking||stopped)return;ticking=true;
   try{
    await init();let reserved=busy;
    const occurrences=(await store.listTasks()).filter(t=>t.schedule.enabled).map(task=>{const decision=dueDecision({nextRunAt:task.schedule.nextRunAt,now:clock(),busy:reserved});if(decision==='run')reserved=true;return {task,decision,occurrence:occurrenceOf(task)};});
    for(const {task,decision,occurrence} of occurrences){
     if(decision==='wait')continue;
     if(busy){if(!pendingOccurrences.has(task.id)){pendingOccurrences.set(task.id,task.schedule.nextRunAt);await record(task,'backup','schedule','skipped',decision==='missed'?'schedule_missed':'schedule_blocked',occurrence);}continue;}
     try{await exclusive(async()=>{
      const fresh=await find(task.id);if(!fresh.schedule.enabled||fresh.schedule.nextRunAt!==task.schedule.nextRunAt)return;
      await store.saveSchedule(task.id,{...fresh.schedule,nextRunAt:nextOccurrence(calendarOf(fresh.schedule),clock())});
      if(decision!=='run'){await record(fresh,'backup','schedule','skipped',decision==='blocked'?'schedule_blocked':'schedule_missed',occurrence);return;}
      let secret='';const previous=fresh.lastRun?.id;
      try{
       if(!(await api.scheduling()).available)fail('credential_unavailable',503);
       if(await authorizeScheduled(fresh.schedule.ownerUid,fresh)!==true)fail('authorization_required',403);
       await shares.resolve(fresh.schedule.ownerUid,fresh.shareId,'read');
       secret=await credentials.get(binding(virtual(fresh,await targetFor(fresh)),fresh.schedule.ownerUid));
       if(stopped)fail('operation_interrupted',409);
       const controller=new AbortController();controllers.add(controller);
       try{await api.backup(fresh.schedule.ownerUid,fresh.id,{},controller.signal,'schedule',true,secret,occurrence);}finally{controllers.delete(controller);}
      }catch(e){if((await find(task.id)).lastRun?.id===previous)await record(fresh,'backup','schedule','failed',safeDetail(e.code),occurrence);await store.saveSchedule(task.id,{enabled:false});await credentials.remove(task.id).catch(()=>{});}finally{secret='';}
     });}catch(e){if(e.code!=='operation_busy')throw e;if(!pendingOccurrences.has(task.id)){pendingOccurrences.set(task.id,task.schedule.nextRunAt);await record(task,'backup','schedule','skipped','schedule_blocked',occurrence);}}
    }
   }finally{ticking=false;}
  },
  stop(){stopped=true;lifetime.abort();for(const c of controllers)c.abort();},
  async close(){api.stop();await store.close();},
    async backup(uid,id,body,signal,trigger='manual',locked=false,scheduledSecret,occurrence){
      if(!inputKeys(body,['expectedRevision']))fail('invalid_task');
      signal=boundedSignal(signal);
      return perform(uid,id,'backup',body,signal,async(task,credential)=>{
        const deadline=performance.now()+timeout;
        const outcome=await executeOperation({taskId:task.id,taskType:'backup',executionUid:task.executionUid??uid,config:{shareId:task.shareId,source:task.source,backupId:task.backupId},targetConnection:task.connection,credential:credential.secret,runtime:{cliPath,workRoot:tempRoot}},{shares,signal,remainingMs:()=>deadline-performance.now()});
        if(outcome.state!=='succeeded')fail(outcome.detail,502);
        return outcome.result;
      },trigger,locked,scheduledSecret,occurrence);
    },
    async snapshots(uid,id,body,signal){
      if(!inputKeys(body,['expectedRevision']))fail('invalid_task');
      signal=boundedSignal(signal);
      return exclusive(async()=>{
        const {task,credential}=await resolveExecution(uid,id,body);
        await shares.resolve(uid,task.shareId,'read');
        if(!await ensureCli())fail('cli_unavailable',503);
        return snapshotsFor(task,credential,signal);
      });
    },
    async restore(uid,id,body,signal){
      if(!inputKeys(body,['snapshot','archive','shareId','destination','expectedRevision']))fail('invalid_task');
      signal=boundedSignal(signal);
      if(typeof body.destination!=='string'||body.destination.length>1024)fail('invalid_path');
      assertRelative(body.destination);
      return perform(uid,id,'restore',body,signal,async(task,credential)=>{
        const deadline=performance.now()+timeout;
        const outcome=await executeOperation({taskId:task.id,taskType:'restore',executionUid:task.executionUid??uid,config:{snapshot:body.snapshot,archive:body.archive,destinationShareId:body.shareId,destination:body.destination},targetConnection:task.connection,credential:credential.secret,runtime:{cliPath,workRoot:tempRoot}},{shares,signal,remainingMs:()=>deadline-performance.now()});
        if(outcome.state!=='succeeded')fail(outcome.detail,502);
        return outcome.result;
      });
    },
 };return api;
}
