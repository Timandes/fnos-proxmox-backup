import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStateStore} from './proxmox-backup-store.mjs';
const now='2030-01-01T00:00:00.000Z', deadlineAt='2030-01-01T00:30:00.000Z';
const schedule={enabled:true,mode:'cron',timeZone:'UTC',expression:'* * * * *'};
async function fixture(t,{uid=0,policy='skip',historyLimit=500}={}){
 const dir=await mkdtemp(join(tmpdir(),'run-store-'));const store=createStateStore({stateDir:join(dir,'state'),historyLimit});
 t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
 const target=await store.createTarget({name:'Target',host:'pbs.example.test',port:8007,datastore:'main',namespace:'',authMethod:'token',tokenId:'fixture@pbs!desktop',fingerprint:'',secret:'private'});
 async function task(){return store.createTask({name:'Task',type:'backup',targetId:target.id,config:{shareId:'share',source:'docs'},execution:{timeoutSeconds:1800,overlapPolicy:policy}},{creatorUid:uid});}
 async function admit(task,overrides={},options={}){const resolved=await store.resolveTask(task.id,{canonical:true});return store.admitRun({taskId:task.id,trigger:'manual',triggeredByUid:7,expectedRevision:task.expectedRevision,...overrides},{now,deadlineAt,configurationKey:resolved.configurationKey,executionUid:resolved.task.executionUid??7,...options});}
 return {store,target,task,admit,stateDir:join(dir,'state')};
}
const occurrence=(n=0)=>({scheduledAt:`2030-01-01T00:0${n}:00.000Z`,triggeredAt:now,nextScheduledAt:`2030-01-01T00:0${n+1}:00.000Z`,localKey:`2030-01-01T00:0${n}:00.000`,triggerKey:`UTC|2030-01-01T00:0${n}:00.000`});
test('admission_is_idempotent_and_fifo_uses_request_seq',async t=>{
 const f=await fixture(t);let a=await f.task(),b=await f.task();a=await f.store.saveSchedule(a.id,schedule);b=await f.store.saveSchedule(b.id,schedule);
 const request={trigger:'schedule',triggeredByUid:null,occurrence:occurrence(),scheduleRevision:a.scheduleRevision};
 const first=await f.admit(a,request),second=await f.admit(a,request);assert.equal(second.run.id,first.run.id);assert.equal(second.duplicate,true);
 await f.admit(b,{...request,scheduleRevision:b.scheduleRevision},{now:'2029-12-31T23:59:59.000Z'});
 const fifo=await f.store.listQueuedScheduled();assert.deepEqual(fifo.map(r=>r.requestSeq),[first.run.requestSeq,first.run.requestSeq+1]);
 assert.equal((await f.store.resolveTask(a.id,{canonical:true})).task.scheduleCheckpoint.localKey,occurrence().localKey);
});
test('replace_marks_old_stopping_before_new_claim',async t=>{
 const f=await fixture(t,{policy:'replace'}),task=await f.task(),old=(await f.admit(task)).run;await f.store.claimRun(old.id,{now});
 const next=await f.admit(task);assert.deepEqual(next.stopRunIds,[old.id]);assert.equal((await f.store.getRun(task.id,old.id)).state,'stopping');assert.equal(next.run.state,'queued');assert.equal(await f.store.claimRun(next.run.id,{now}),null);
 await f.store.settleRun(old.id,{expectedStates:['stopping'],patch:{state:'cancelled',finishedAt:now}});assert.equal((await f.store.claimRun(next.run.id,{now})).state,'running');
});
test('concurrent_first_uid_binding_has_one_winner',async t=>{
 const f=await fixture(t,{uid:null}),task=await f.task();const results=await Promise.allSettled([f.store.bindExecutionUid(task.id,0,task.expectedRevision),f.store.bindExecutionUid(task.id,8,task.expectedRevision)]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);const winner=results.find(r=>r.status==='fulfilled').value.executionUid;assert.equal((await f.store.resolveTask(task.id,{canonical:true})).task.executionUid,winner);
 await assert.rejects(f.store.bindExecutionUid(task.id,winner===0?8:0),{code:'execution_uid_changed'});
});
test('legacy_null_uid_binds_only_on_explicit_manual_or_enable',async t=>{
 const f=await fixture(t,{uid:null});const task=await f.task();assert.equal((await f.store.resolveTask(task.id,{canonical:true})).task.executionUid,null);
 const accepted=await f.admit(task,{triggeredByUid:0},{executionUid:0});assert.equal(accepted.run.executionUid,0);assert.equal(accepted.run.state,'queued');assert.equal((await f.store.claimRun(accepted.run.id,{now})).state,'running');
 const other=await f.task();const enabled=await f.store.saveSchedule(other.id,schedule,{executionUid:0,expectedRevision:other.expectedRevision});assert.equal(enabled.executionUid,0);assert.equal(enabled.schedule.enabled,true);
});
test('skip_and_invalid_replacement_leave_active_run_untouched',async t=>{
 const f=await fixture(t),task=await f.task(),first=(await f.admit(task)).run;await f.store.claimRun(first.id,{now});const skipped=(await f.admit(task)).run;assert.equal(skipped.state,'skipped');assert.equal(skipped.previousRunId,first.id);
 await assert.rejects(f.admit(task,{}, {executionUid:2}),{code:'execution_uid_changed'});assert.equal((await f.store.getRun(task.id,first.id)).state,'running');
});
test('stale_completion_does_not_overwrite_success',async t=>{
 const f=await fixture(t),task=await f.task(),r=(await f.admit(task)).run;await f.store.claimRun(r.id,{now});await f.store.settleRun(r.id,{expectedStates:['running'],patch:{state:'succeeded',finishedAt:now}});
 await assert.rejects(f.store.settleRun(r.id,{expectedStates:['running','stopping'],patch:{state:'failed',finishedAt:now}}),{code:'run_state_changed'});assert.equal((await f.store.getRun(task.id,r.id)).state,'succeeded');
});
test('claim_reads_current_limit_and_manual_is_outside_scheduled_quota',async t=>{
 const f=await fixture(t);assert.deepEqual(await f.store.getSettings(),{scheduledConcurrency:2});await f.store.saveSettings({scheduledConcurrency:1});
 for(const value of [0,9,1.5,'2',null])await assert.rejects(f.store.saveSettings({scheduledConcurrency:value}),{code:'invalid_settings'});
 let a=await f.task(),b=await f.task();a=await f.store.saveSchedule(a.id,schedule);b=await f.store.saveSchedule(b.id,schedule);
 const req={trigger:'schedule',triggeredByUid:null,occurrence:occurrence()};const x=(await f.admit(a,{...req,scheduleRevision:a.scheduleRevision})).run,y=(await f.admit(b,{...req,scheduleRevision:b.scheduleRevision})).run;
 assert.equal(await f.store.claimRun(y.id,{now}),null);await f.store.claimRun(x.id,{now});assert.equal(await f.store.claimRun(y.id,{now}),null);
 const c=await f.task();assert.equal((await f.store.claimRun((await f.admit(c)).run.id,{now})).state,'running');await f.store.saveSettings({scheduledConcurrency:2});assert.equal((await f.store.claimRun(y.id,{now})).state,'running');
});
test('target_edit_cancels_only_old_pending_config',async t=>{
 const f=await fixture(t),a=await f.task(),b=await f.task();const running=(await f.admit(a)).run;await f.store.claimRun(running.id,{now});const queued=(await f.admit(b)).run;
 await f.store.updateTarget(f.target.id,{name:'Target',host:'changed.example.test',port:8007,datastore:'main',namespace:'',authMethod:'token',tokenId:'fixture@pbs!desktop',fingerprint:'',expectedRevision:f.target.revision});assert.equal((await f.store.getRun(b.id,queued.id)).state,'cancelled');assert.equal((await f.store.getRun(a.id,running.id)).state,'running');
});
test('queued_and_stopping_are_not_pruned_and_cannot_be_deleted',async t=>{
 const f=await fixture(t,{policy:'replace',historyLimit:1}),task=await f.task(),old=(await f.admit(task)).run;await f.store.claimRun(old.id,{now});const queued=(await f.admit(task)).run;
 assert.equal((await f.store.getRun(task.id,old.id)).state,'stopping');assert.equal((await f.store.getRun(task.id,queued.id)).state,'queued');
 await assert.rejects(f.store.deleteTask(task.id,task.expectedRevision),{code:'operation_busy'});await assert.rejects(f.store.deleteRun(task.id,old.id,task.expectedRevision),{code:'operation_busy'});
 const other=await f.task();await f.admit(other);assert.equal((await f.store.getRun(task.id,old.id)).state,'stopping');
});
test('queued_deadline_and_configuration_are_rechecked_before_claim',async t=>{
 const f=await fixture(t);const task=await f.task(),r=(await f.admit(task)).run;assert.equal(await f.store.claimRun(r.id,{now:deadlineAt}),null);assert.equal((await f.store.getRun(task.id,r.id)).state,'expired');
 const b=await f.task(),q=(await f.admit(b)).run;const changed=await f.store.updateTask(b.id,{name:b.name,targetId:b.targetId,config:{shareId:'share',source:'new'},expectedRevision:b.expectedRevision});assert.equal((await f.store.getRun(b.id,q.id)).state,'cancelled');assert.equal(changed.execution.overlapPolicy,'skip');
});
test('native_cannot_write_legacy_origin',async t=>{
 const f=await fixture(t),task=await f.task(),r=(await f.admit(task)).run;await assert.rejects(f.store.upsertRun({...r,recordOrigin:'legacy'}),{code:'invalid_run'});
});
test('concurrent_first_manual_admission_binds_once_and_stale_request_cannot_replace',async t=>{
 const f=await fixture(t,{uid:null,policy:'replace'}),task=await f.task();const results=await Promise.allSettled([f.admit(task,{triggeredByUid:0},{executionUid:0}),f.admit(task,{triggeredByUid:9},{executionUid:9})]);
 const accepted=results.filter(r=>r.status==='fulfilled'),rejected=results.filter(r=>r.status==='rejected');assert.equal(accepted.length,1);assert.equal(rejected.length,1);assert.equal(accepted[0].value.run.state,'queued');assert.equal(rejected[0].reason.code,'task_changed');
 assert.equal((await f.store.resolveTask(task.id,{canonical:true})).task.executionUid,accepted[0].value.run.executionUid);assert.equal((await f.store.claimRun(accepted[0].value.run.id,{now})).state,'running');
});
test('concurrent_first_enable_is_atomic_and_later_admin_preserves_bound_uid',async t=>{
 const f=await fixture(t,{uid:null}),task=await f.task();const results=await Promise.allSettled([f.store.saveSchedule(task.id,schedule,{executionUid:0,expectedRevision:task.expectedRevision}),f.store.saveSchedule(task.id,schedule,{executionUid:9,expectedRevision:task.expectedRevision})]);
 const accepted=results.filter(r=>r.status==='fulfilled'),rejected=results.filter(r=>r.status==='rejected');assert.equal(accepted.length,1);assert.equal(rejected.length,1);assert.equal(accepted[0].value.schedule.enabled,true);assert.equal(rejected[0].reason.code,'task_changed');
 const enabled=accepted[0].value;const later=await f.store.saveSchedule(task.id,{...schedule,enabled:false},{executionUid:9,expectedRevision:enabled.expectedRevision});assert.equal(later.executionUid,enabled.executionUid);
 const again=await f.store.saveSchedule(task.id,schedule,{executionUid:9,expectedRevision:later.expectedRevision});assert.equal(again.executionUid,enabled.executionUid);assert.equal(again.schedule.enabled,true);
});
test('invalid_and_expired_requests_do_not_bind_or_replace',async t=>{
 const f=await fixture(t,{uid:null,policy:'replace'}),task=await f.task();await assert.rejects(f.admit(task,{}, {configurationKey:'a'.repeat(64)}),{code:'task_changed'});assert.equal((await f.store.resolveTask(task.id,{canonical:true})).task.executionUid,null);
 const expired=await f.admit(task,{}, {now:deadlineAt});assert.equal(expired.run.state,'expired');assert.equal((await f.store.resolveTask(task.id,{canonical:true})).task.executionUid,null);
 const bound=await f.store.bindExecutionUid(task.id,0,task.expectedRevision),running=(await f.admit(bound)).run;await f.store.claimRun(running.id,{now});
 await assert.rejects(f.admit(bound,{}, {executionUid:8}),{code:'execution_uid_changed'});assert.equal((await f.admit(bound,{}, {now:deadlineAt})).run.state,'expired');assert.equal((await f.store.getRun(task.id,running.id)).state,'running');
});
test('cancel_queue_filters_are_precise_and_schedule_disable_keeps_manual_and_active',async t=>{
 const f=await fixture(t),a=await f.task(),b=await f.task(),c=await f.task();const enabled=await f.store.saveSchedule(a.id,schedule);const scheduled=(await f.admit(enabled,{trigger:'schedule',triggeredByUid:null,scheduleRevision:enabled.scheduleRevision,occurrence:occurrence()})).run;
 const manual=(await f.admit(b)).run,active=(await f.admit(c)).run;await f.store.claimRun(active.id,{now});
 assert.deepEqual(await f.store.cancelQueued({taskId:b.id,configurationKey:'a'.repeat(64),detail:'operation_interrupted'}),[]);
 await f.store.saveSchedule(a.id,{...schedule,enabled:false});assert.equal((await f.store.getRun(a.id,scheduled.id)).state,'cancelled');assert.equal((await f.store.getRun(b.id,manual.id)).state,'queued');assert.equal((await f.store.getRun(c.id,active.id)).state,'running');
 const cancelled=await f.store.cancelQueued({configurationKey:manual.configurationKey,detail:'operation_interrupted'});assert.deepEqual(cancelled.map(r=>r.id),[manual.id]);
});
test('stopping_scheduled_run_holds_quota_until_settled',async t=>{
 const f=await fixture(t,{policy:'replace'});await f.store.saveSettings({scheduledConcurrency:1});const a=await f.store.saveSchedule((await f.task()).id,schedule),b=await f.store.saveSchedule((await f.task()).id,schedule);
 const req={trigger:'schedule',triggeredByUid:null,occurrence:occurrence()};const old=(await f.admit(a,{...req,scheduleRevision:a.scheduleRevision})).run;await f.store.claimRun(old.id,{now});
 const waiting=(await f.admit(b,{...req,scheduleRevision:b.scheduleRevision})).run;await f.admit(a);assert.equal((await f.store.getRun(a.id,old.id)).state,'stopping');assert.equal(await f.store.claimRun(waiting.id,{now}),null);
 await f.store.settleRun(old.id,{expectedStates:['stopping'],patch:{state:'cancelled',finishedAt:now}});assert.equal((await f.store.claimRun(waiting.id,{now})).state,'running');
});
test('native_settlement_cannot_inject_identity_or_acceptance_facts',async t=>{
 const f=await fixture(t),task=await f.task(),r=(await f.admit(task)).run;await f.store.claimRun(r.id,{now});
 for(const field of ['executionUid','requestSeq','configurationKey','recordOrigin'])await assert.rejects(f.store.settleRun(r.id,{expectedStates:['running'],patch:{state:'succeeded',finishedAt:now,[field]:null}}),{code:'invalid_run'});
 assert.equal((await f.store.getRun(task.id,r.id)).state,'running');await assert.rejects(f.store.getRun((await f.task()).id,r.id),{code:'run_not_found'});
});
test('name_edits_preserve_execution_and_pending_work',async t=>{
 const f=await fixture(t),task=await f.task(),r=(await f.admit(task)).run;
 const renamed=await f.store.updateTask(task.id,{name:'Rename',targetId:task.targetId,config:{shareId:'share',source:'docs'},expectedRevision:task.expectedRevision});assert.equal(renamed.executionRevision,task.executionRevision);assert.equal((await f.store.claimRun(r.id,{now})).state,'running');
});
test('old_writer_pruning_retains_queued_running_and_stopping',async t=>{
 const f=await fixture(t,{historyLimit:1,policy:'replace'}),a=await f.task(),b=await f.task();const old=(await f.admit(a)).run;await f.store.claimRun(old.id,{now});const replacement=(await f.admit(a)).run;const running=(await f.admit(b)).run;await f.store.claimRun(running.id,{now});
 for(let i=0;i<3;i++){const c=await f.task(),r=(await f.admit(c)).run;await f.store.claimRun(r.id,{now});await f.store.upsertRun({...await f.store.getRun(c.id,r.id),state:'succeeded',finishedAt:now});}
 assert.equal((await f.store.getRun(a.id,old.id)).state,'stopping');assert.equal((await f.store.getRun(a.id,replacement.id)).state,'queued');assert.equal((await f.store.getRun(b.id,running.id)).state,'running');
});
test('sequence_settings_checkpoint_persist_and_repeated_local_time_is_not_replayed',async t=>{
 const f=await fixture(t);await f.store.saveSettings({scheduledConcurrency:3});const task=await f.store.saveSchedule((await f.task()).id,schedule);
 const request={taskId:task.id,trigger:'schedule',triggeredByUid:null,expectedRevision:task.expectedRevision,scheduleRevision:task.scheduleRevision,occurrence:occurrence()};const accepted=await f.admit(task,request);
 await f.store.close();const reopened=createStateStore({stateDir:f.stateDir});t.after(()=>reopened.close());assert.deepEqual(await reopened.getSettings(),{scheduledConcurrency:3});assert.equal((await reopened.getRun(task.id,accepted.run.id)).state,'cancelled');assert.deepEqual(await reopened.listQueuedScheduled(),[]);
 const resolved=await reopened.resolveTask(task.id,{canonical:true}),options={now,deadlineAt,configurationKey:resolved.configurationKey,executionUid:0};
 const duplicate=await reopened.admitRun(request,options);assert.equal(duplicate.duplicate,true);assert.equal(duplicate.run.id,accepted.run.id);
 await reopened.deleteRun(task.id,accepted.run.id,resolved.task.expectedRevision);await assert.rejects(reopened.admitRun(request,options),{code:'schedule_missed'});
 const next=await reopened.admitRun({...request,occurrence:occurrence(1)},options);assert.equal(next.run.requestSeq,accepted.run.requestSeq+1);
 const repeated={...occurrence(2),localKey:occurrence(1).localKey};await assert.rejects(reopened.admitRun({...request,occurrence:repeated},options),{code:'schedule_missed'});
});

test('new_settlement_enforces_history_limit_without_old_writer',async t=>{
 const f=await fixture(t,{historyLimit:1}),task=await f.task();let latest;
 for(let minute=0;minute<3;minute++){
  const at=`2030-01-01T00:0${minute}:00.000Z`,run=(await f.admit(task,{}, {now:at})).run;
  await f.store.claimRun(run.id,{now:at});latest=await f.store.settleRun(run.id,{expectedStates:['running'],patch:{state:'succeeded',finishedAt:at}});
  assert.equal(latest.id,run.id);assert.equal(latest.state,'succeeded');
 }
 const retained=await f.store.listRuns(task.id);assert.deepEqual(retained.map(r=>r.id),[latest.id]);
});

test('new_terminal_admission_is_bounded_and_returns_accepted_run',async t=>{
 for(const state of ['skipped','expired'])await t.test(state,async t=>{
  const f=await fixture(t,{historyLimit:1}),task=await f.task();let active,latest;
  if(state==='skipped'){active=(await f.admit(task)).run;await f.store.claimRun(active.id,{now});}
  for(let minute=1;minute<4;minute++){
   const at=`2030-01-01T00:0${minute}:00.000Z`;
   const admission=await f.admit(task,{}, {now:at,...(state==='expired'?{deadlineAt:at}:{})});
   latest=admission.run;assert.equal(latest.state,state);assert.equal(latest.requestedAt,at);assert.equal(latest.finishedAt,at);assert.equal(admission.duplicate,false);assert.deepEqual(admission.stopRunIds,[]);
  }
  const retained=await f.store.listRuns(task.id);assert.deepEqual(retained.filter(r=>r.state===state).map(r=>r.id),[latest.id]);
  assert.equal(retained.length,active?2:1);if(active)assert.equal((await f.store.getRun(task.id,active.id)).state,'running');
 });
});

test('batch_cancellation_is_bounded_but_returns_all_cancelled_runs_and_protects_activity',async t=>{
 const f=await fixture(t,{historyLimit:1,policy:'replace'}),a=await f.task(),b=await f.task(),c=await f.task();
 const stopping=(await f.admit(a)).run;await f.store.claimRun(stopping.id,{now});const queued=(await f.admit(a)).run;
 const running=(await f.admit(b)).run;await f.store.claimRun(running.id,{now});const pending=(await f.admit(c)).run;
 const tasks=[];const cancellations=[];
 for(let minute=1;minute<4;minute++){const task=await f.store.saveSchedule((await f.task()).id,schedule);tasks.push(task);cancellations.push((await f.admit(task,{trigger:'schedule',triggeredByUid:null,scheduleRevision:task.scheduleRevision,occurrence:occurrence()}, {now:`2030-01-01T00:0${minute}:00.000Z`})).run);}
 const cancelled=await f.store.cancelQueued({scheduledOnly:true,detail:'operation_interrupted'});
 assert.deepEqual(cancelled.map(r=>r.id).sort(),cancellations.map(r=>r.id).sort());assert(cancelled.every(r=>r.state==='cancelled'&&r.detail==='operation_interrupted'&&r.finishedAt));
 const all=(await Promise.all([a,b,c,...tasks].map(task=>f.store.listRuns(task.id)))).flat();assert.equal(all.filter(r=>r.state==='cancelled').length,1);
 assert.equal((await f.store.getRun(a.id,stopping.id)).state,'stopping');assert.equal((await f.store.getRun(b.id,running.id)).state,'running');assert.equal((await f.store.getRun(a.id,queued.id)).state,'queued');assert.equal((await f.store.getRun(c.id,pending.id)).state,'queued');
});

test('old_bridge_and_new_settlement_share_one_terminal_history_budget',async t=>{
 const f=await fixture(t,{historyLimit:1}),task=await f.task();let latest;
 for(let minute=0;minute<3;minute++){
  const at=`2030-01-01T00:0${minute}:00.000Z`,run=(await f.admit(task,{}, {now:at})).run;await f.store.claimRun(run.id,{now:at});
  latest=minute===1?await f.store.settleRun(run.id,{expectedStates:['running'],patch:{state:'succeeded',finishedAt:at}}):await f.store.upsertRun({id:run.id,taskId:task.id,kind:'backup',trigger:'manual',configurationKey:run.configurationKey,state:'succeeded',startedAt:at,finishedAt:at});
  assert.deepEqual((await f.store.listRuns(task.id)).map(r=>r.id),[latest.id]);
 }
});

test('automatic_terminal_pruning_does_not_replay_scheduled_checkpoint',async t=>{
 const f=await fixture(t,{historyLimit:1}),task=await f.store.saveSchedule((await f.task()).id,schedule);
 const req={trigger:'schedule',triggeredByUid:null,scheduleRevision:task.scheduleRevision};
 const first=await f.admit(task,{...req,occurrence:occurrence()},{now:'2030-01-01T00:31:00.000Z'});
 const second=await f.admit(task,{...req,occurrence:occurrence(1)},{now:'2030-01-01T00:32:00.000Z'});
 assert.equal(second.run.state,'expired');assert.equal(second.run.finishedAt,'2030-01-01T00:32:00.000Z');assert.deepEqual((await f.store.listRuns(task.id)).map(r=>r.id),[second.run.id]);
 await assert.rejects(f.store.getRun(task.id,first.run.id),{code:'run_not_found'});
 await assert.rejects(f.admit(task,{...req,occurrence:occurrence()},{now:'2030-01-01T00:32:00.000Z'}),{code:'schedule_missed'});
 const duplicate=await f.admit(task,{...req,occurrence:occurrence(1)},{now:'2030-01-01T00:32:00.000Z'});assert.equal(duplicate.duplicate,true);assert.equal(duplicate.run.id,second.run.id);
});
test('trusted_failure_admission_is_terminal_and_never_replaces',async t=>{
 const f=await fixture(t,{policy:'replace'}),a=await f.task();const old=await f.admit(a);await f.store.claimRun(old.run.id,{now});
 const failure=await f.admit(a,{}, {failureDetail:'credential_missing'});
 assert.equal(failure.run.state,'failed');assert.equal(failure.run.startedAt,null);assert.deepEqual(failure.stopRunIds,[]);assert.equal((await f.store.getRun(a.id,old.run.id)).state,'running');
 await assert.rejects(f.admit(a,{}, {failureDetail:'secret=bad'}),{code:'invalid_run'});
});
test('failed_first_manual_acceptance_binds_uid_but_stale_or_expired_does_not',async t=>{
 const f=await fixture(t,{uid:null}),a=await f.task();await assert.rejects(f.admit(a,{expectedRevision:'stale'},{failureDetail:'credential_missing'}),{code:'task_changed'});
 assert.equal((await f.store.resolveTask(a.id,{canonical:true})).task.executionUid,null);
 const expired=await f.admit(a,{}, {deadlineAt:now,failureDetail:'credential_missing'});assert.equal(expired.run.state,'expired');assert.equal((await f.store.resolveTask(a.id,{canonical:true})).task.executionUid,null);
 const r=await f.admit(a,{}, {failureDetail:'credential_missing'});assert.equal(r.run.state,'failed');assert.equal(r.run.executionUid,7);assert.equal((await f.store.resolveTask(a.id,{canonical:true})).task.executionUid,7);
});
test('deferred_native_recovery_keeps_claim_until_explicit_os_confirmation',async t=>{
 const f=await fixture(t);const a=await f.task(),r=await f.admit(a);await f.store.claimRun(r.run.id,{now});await f.store.close();
 const store=createStateStore({stateDir:f.stateDir,deferNativeRecovery:true});t.after(()=>store.close());
 assert.equal((await store.getRun(a.id,r.run.id)).state,'running');await store.recoverNativeRuns();assert.equal((await store.getRun(a.id,r.run.id)).state,'interrupted');
});
test('missing_unattended_uid_gets_real_failed_receipt_and_checkpoint_without_binding',async t=>{
 const f=await fixture(t),original=await f.task(),a=await f.store.saveSchedule(original.id,schedule);const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(join(f.stateDir,'workflow.sqlite'));db.prepare('UPDATE tasks SET execution_uid=NULL WHERE id=?').run(a.id);db.close();
 const request={trigger:'schedule',triggeredByUid:null,scheduleRevision:a.scheduleRevision,occurrence:occurrence()};
 const r=await f.admit(a,request,{executionUid:null,failureDetail:'authorization_required'});assert.equal(r.run.state,'failed');assert.equal(r.run.executionUid,null);assert.ok(r.run.requestSeq>0);assert.deepEqual(r.stopRunIds,[]);
 const duplicate=await f.admit(a,request,{executionUid:null,failureDetail:'authorization_required'});assert.equal(duplicate.duplicate,true);assert.equal(duplicate.run.id,r.run.id);const current=(await f.store.resolveTask(a.id,{canonical:true})).task;assert.equal(current.schedule.enabled,true);assert.equal(current.executionUid,null);assert.equal(current.scheduleCheckpoint.runId,r.run.id);
});
test('missing_credential_can_be_resolved_only_for_trusted_failure_admission',async t=>{
 const f=await fixture(t,{uid:null}),a=await f.task();const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(join(f.stateDir,'workflow.sqlite'));db.prepare('UPDATE targets SET secret=NULL WHERE id=?').run(f.target.id);db.close();await assert.rejects(f.store.resolveTask(a.id,{canonical:true}),{code:'credential_missing'});const resolved=await f.store.resolveTask(a.id,{canonical:true,allowMissingCredential:true});assert.equal(resolved.secret,null);
 const r=await f.store.admitRun({taskId:a.id,trigger:'manual',triggeredByUid:0,expectedRevision:a.expectedRevision},{now,deadlineAt,executionUid:0,configurationKey:resolved.configurationKey,failureDetail:'credential_missing'});assert.equal(r.run.state,'failed');assert.equal(r.run.executionUid,0);
});
test('trusted_monotonic_expiry_is_one_way_and_preserves_receipt_facts',async t=>{
 const f=await fixture(t,{uid:null}),a=await f.task();await assert.rejects(f.admit(a,{}, {expired:'true'}),{code:'invalid_run'});
 const forced=await f.admit(a,{}, {expired:true,requestedAt:'2029-12-31T23:59:00.000Z'});assert.equal(forced.run.state,'expired');assert.equal(forced.run.executionUid,null);assert.equal(forced.run.requestedAt,'2029-12-31T23:59:00.000Z');assert.equal(forced.run.deadlineAt,deadlineAt);
 const natural=await f.admit(a,{}, {expired:false,deadlineAt:now});assert.equal(natural.run.state,'expired');assert.equal((await f.store.resolveTask(a.id,{canonical:true})).task.executionUid,null);
});

test('admission_snapshots_nonsecret_target_history_for_backup_and_restore',async t=>{
 for(const type of ['backup','restore'])await t.test(type,async t=>{
  const f=await fixture(t);
  const source=await f.task();
  const task=type==='backup'?source:await f.store.createTask({name:'Restore',type:'restore',targetId:f.target.id,config:{snapshot:'host/'+source.config.backupId+'/2030-01-01T00:00:00Z',archive:'data.pxar',destinationShareId:'share',destination:'restored'}},{creatorUid:0});
  const run=(await f.admit(task)).run;
  const history={targetId:f.target.id,targetRevision:f.target.revision,targetName:'Target',targetSummary:'pbs.example.test:8007 · main / 根命名空间'};
  for(const [key,value] of Object.entries(history))assert.equal(run[key],value,key);
  await f.store.claimRun(run.id,{now});
  await f.store.updateTarget(f.target.id,{name:'Changed target',host:'changed.example.test',port:9000,datastore:'other',namespace:'new',authMethod:'token',tokenId:'fixture@pbs!desktop',fingerprint:'',secret:'changed-private-secret',expectedRevision:f.target.revision});
  const stored=await f.store.getRun(task.id,run.id);
  for(const [key,value] of Object.entries(history))assert.equal(stored[key],value,key);
  assert.equal(stored.kind,type);
  const publicDTO=JSON.stringify([stored,await f.store.listRuns(task.id),await f.store.listTasks()]);
  assert(!publicDTO.includes('private'));assert.equal(stored.credential,undefined);assert.equal(stored.secret,undefined);
 });
});
