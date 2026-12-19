import {randomUUID} from 'node:crypto';
import {executionKey,fail,validateStoredRun,targetSummary} from './proxmox-backup-model.mjs';
import {RUN_DETAILS} from './proxmox-backup-errors.mjs';
import {writeRun} from './proxmox-backup-schema.mjs';

const terminal=new Set(['succeeded','failed','interrupted','skipped','cancelled','timed_out','expired']);
const uid=value=>Number.isSafeInteger(value)&&value>=0&&value<=0xfffffffe;
const time=value=>{
 const date=new Date(value);
 if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)||!Number.isFinite(date.getTime())||date.toISOString().replace('.000Z','Z')!==value.replace('.000Z','Z'))fail('invalid_run');
 return date.getTime();
};

// All callbacks are private to the owning store and execute synchronously inside
// its short transactions. This module never opens another business connection.
export function createRunStore({db,access,transaction,taskRow,targetRow,taskVersion,publicTask,clock,pruneRuns}){
 const rows=sql=>db().prepare(sql).all().map(row=>JSON.parse(row.body));
 const read=id=>{const row=db().prepare('SELECT body FROM runs WHERE id=?').get(id);if(!row)fail('run_not_found',404);return JSON.parse(row.body);};
 const save=r=>{const validated=validateStoredRun(r,{taskType:taskRow(r.taskId).type,legacy:r.recordOrigin==='legacy'});writeRun(db(),validated);pruneRuns();return validated;};
 const settings=()=>({scheduledConcurrency:db().prepare("SELECT value FROM metadata WHERE key='scheduled_concurrency'").get().value});
 function bind(task,identity){
  if(!uid(identity))fail('invalid_run');
  if(task.executionUid!==null){if(task.executionUid!==identity)fail('execution_uid_changed',409);return task;}
  db().prepare('UPDATE tasks SET execution_uid=?,revision=revision+1,execution_revision=execution_revision+1 WHERE id=? AND execution_uid IS NULL').run(identity,task.id);
  return taskRow(task.id);
 }
 function cancelQueuedSync({taskId,configurationKey,scheduledOnly=false,detail='operation_interrupted'}={},now=new Date(clock()).toISOString()){
  const cancelled=[];
  for(const r of rows("SELECT body FROM runs WHERE state='queued' ORDER BY request_seq")){
   if(taskId!==undefined&&r.taskId!==taskId||configurationKey!==undefined&&r.configurationKey!==configurationKey||scheduledOnly&&r.trigger!=='schedule')continue;
   cancelled.push(save({...r,state:'cancelled',finishedAt:now,detail}));
  }
  return cancelled;
 }
 return {
  bind, cancelQueuedSync,
  methods:{
   bindExecutionUid:(taskId,identity,expectedRevision)=>access(()=>transaction(()=>{const task=taskRow(taskId);taskVersion(task,expectedRevision);return publicTask(bind(task,identity),{canonical:true});})),
   admitRun:(request,options)=>access(()=>transaction(()=>{
    if(!request||!options||!['manual','schedule'].includes(request.trigger))fail('invalid_run');
    let task=taskRow(request.taskId);const target=targetRow(task.targetId);
    const failure=options.failureDetail;if(failure!==undefined&&!RUN_DETAILS.has(failure))fail('invalid_run');
    const nowMs=time(options.now),end=time(options.deadlineAt);
    const requestedAt=options.requestedAt??options.now;time(requestedAt);
    if(options.expired!==undefined&&typeof options.expired!=='boolean')fail('invalid_run');
    const expired=end<=nowMs||options.expired===true;const scheduled=request.trigger==='schedule',o=request.occurrence;
    if(request.triggeredByUid!==null&&!uid(request.triggeredByUid)||!uid(options.executionUid)&&!(failure&&options.executionUid===null))fail('invalid_run');
    let triggerKey=null;
    if(scheduled){
     if(!o||time(o.nextScheduledAt)<=time(o.scheduledAt)||!Number.isFinite(time(o.triggeredAt))||typeof o.localKey!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?$/.test(o.localKey)||typeof o.triggerKey!=='string'||!o.triggerKey||o.triggerKey.length>800||/[\x00-\x1f\x7f]/.test(o.triggerKey))fail('invalid_run');
     triggerKey=`${task.id}:${request.scheduleRevision}:${o.triggerKey}`;
     const duplicate=db().prepare('SELECT body FROM runs WHERE trigger_key=? AND task_id=?').get(triggerKey,task.id);
     if(duplicate)return {run:JSON.parse(duplicate.body),duplicate:true,stopRunIds:[]};
    }else if(request.occurrence!==undefined)fail('invalid_run');
    if(!scheduled)taskVersion(task,request.expectedRevision);
    if(options.configurationKey!==executionKey(task,target))fail('task_changed',409);
    if(task.executionUid!==null&&task.executionUid!==options.executionUid)fail('execution_uid_changed',409);
    if(scheduled){
     if(task.type!=='backup'||!task.schedule?.enabled)fail('schedule_disabled',409);
     if(request.scheduleRevision!==task.scheduleRevision)fail('task_changed',409);
     if(task.executionUid===null&&!failure)fail('authorization_required',409);
     const checkpoint=task.scheduleCheckpoint;
     if(checkpoint?.scheduleRevision===task.scheduleRevision&&(o.localKey<=checkpoint.localKey||time(o.scheduledAt)<=time(checkpoint.scheduledAt)))fail('schedule_missed',409);
    }
    // An already exhausted request cannot bind identity or replace existing work.
    if(!expired&&task.executionUid===null&&!(scheduled&&failure)){
     if(scheduled||!uid(request.triggeredByUid)||request.triggeredByUid!==options.executionUid)fail('authorization_required',409);
     task=bind(task,request.triggeredByUid);
    }
    const seq=db().prepare("UPDATE metadata SET value=value+1 WHERE key='run_sequence' RETURNING value").get().value;
    const run={id:randomUUID(),taskId:task.id,kind:task.type,targetId:target.id,targetRevision:target.revision,targetName:target.name,targetSummary:targetSummary(target),trigger:request.trigger,state:expired?'expired':failure?'failed':'queued',requestSeq:seq,triggerKey,triggeredByUid:request.triggeredByUid,executionUid:task.executionUid,
     requestedAt,scheduledAt:scheduled?o.scheduledAt:null,triggeredAt:scheduled?o.triggeredAt:null,nextScheduledAt:scheduled?o.nextScheduledAt:null,deadlineAt:options.deadlineAt,startedAt:null,finishedAt:expired||failure?options.now:null,...(failure&&!expired?{detail:failure}:{}),configurationKey:executionKey(task,target),previousRunId:null,recordOrigin:'native'};
    const stopRunIds=[];
    if(run.state==='queued'){
     const existing=db().prepare("SELECT body FROM runs WHERE task_id=? AND state IN ('queued','running','stopping') ORDER BY request_seq").all(task.id).map(row=>JSON.parse(row.body));
     if(existing.length&&task.execution.overlapPolicy==='skip'){run.state='skipped';run.previousRunId=existing.at(-1).id;run.finishedAt=options.now;run.detail='operation_busy';}
     else if(existing.length){
      run.previousRunId=existing.at(-1).id;
      for(const old of existing){
       if(old.state==='queued')save({...old,state:'cancelled',finishedAt:options.now,detail:'operation_interrupted'});
       else{if(old.state==='running')save({...old,state:'stopping'});stopRunIds.push(old.id);}
      }
     }
    }
    const stored=save(run);
    if(scheduled)db().prepare('UPDATE tasks SET schedule_checkpoint=? WHERE id=?').run(JSON.stringify({scheduleRevision:task.scheduleRevision,scheduledAt:o.scheduledAt,localKey:o.localKey,triggerKey,runId:run.id}),task.id);
    return {run:stored,duplicate:false,stopRunIds};
   })),
   claimRun:(runId,{now})=>access(()=>transaction(()=>{
    const instant=time(now),r=read(runId);if(r.state!=='queued')return null;
    const task=taskRow(r.taskId);
    if(instant>=time(r.deadlineAt)){save({...r,state:'expired',finishedAt:now,detail:'schedule_missed'});return null;}
    if(r.configurationKey!==executionKey(task,targetRow(task.targetId))||task.executionUid!==r.executionUid||r.trigger==='schedule'&&!task.schedule?.enabled){save({...r,state:'cancelled',finishedAt:now,detail:'operation_interrupted'});return null;}
    if(db().prepare("SELECT id FROM runs WHERE task_id=? AND state IN ('running','stopping')").get(r.taskId))return null;
    if(r.trigger==='schedule'){
     if(db().prepare("SELECT id FROM runs WHERE trigger='schedule' AND state='queued' ORDER BY request_seq LIMIT 1").get()?.id!==r.id)return null;
     const active=db().prepare("SELECT count(*) AS n FROM runs WHERE trigger='schedule' AND state IN ('running','stopping')").get().n;
     if(active>=settings().scheduledConcurrency)return null;
    }
    return save({...r,state:'running',startedAt:now});
   })),
   settleRun:(runId,{expectedStates,patch})=>access(()=>transaction(()=>{
    const r=read(runId);if(!Array.isArray(expectedStates)||!expectedStates.includes(r.state)||terminal.has(r.state))fail('run_state_changed',409);
    if(!patch||Object.keys(patch).some(k=>!['state','finishedAt','detail','snapshot','archive','destination','shareId'].includes(k))||!terminal.has(patch.state)&&!(r.state==='running'&&patch.state==='stopping')||r.state==='queued'&&!['cancelled','expired','failed','skipped'].includes(patch.state))fail('invalid_run');
    return save({...r,...patch});
   })),
   cancelQueued:options=>access(()=>transaction(()=>cancelQueuedSync(options))),
   listQueuedScheduled:()=>access(()=>rows("SELECT body FROM runs WHERE trigger='schedule' AND state='queued' ORDER BY request_seq")),
   getRun:(taskId,runId)=>access(()=>{taskRow(taskId);const r=read(runId);if(r.taskId!==taskId)fail('run_not_found',404);return r;}),
   getSettings:()=>access(settings),
   saveSettings:value=>access(()=>transaction(()=>{if(!value||Object.keys(value).some(k=>k!=='scheduledConcurrency')||!Number.isInteger(value.scheduledConcurrency)||value.scheduledConcurrency<1||value.scheduledConcurrency>8)fail('invalid_settings');db().prepare("UPDATE metadata SET value=? WHERE key='scheduled_concurrency'").run(value.scheduledConcurrency);return settings();})),
  },
 };
}
