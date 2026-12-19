import test from 'node:test';
import assert from 'node:assert/strict';
import * as model from './proxmox-backup-model.mjs';
import {taskRevision,taskPrecondition} from './proxmox-backup-task-revision.mjs';

const backupId='11111111-1111-4111-8111-111111111111';
const restoreId='22222222-2222-4222-8222-222222222222';
const targetId='33333333-3333-4333-8333-333333333333';
const runId='44444444-4444-4444-8444-444444444444';
const time='2026-12-12T02:00:00Z';
const input=()=>({name:'Photos',type:'backup',targetId,config:{shareId:'photos',source:'Family'}});
const task=()=>({...input(),id:backupId,config:{...input().config,backupId:'gui-'+backupId,archive:'data.pxar'},execution:{timeoutSeconds:1800,overlapPolicy:'skip'},executionUid:0,revision:1,executionRevision:1,scheduleRevision:1,schedule:null,targetRevision:2});
const target={revision:2,executionRevision:3};
const run=(patch={})=>({id:runId,taskId:restoreId,kind:'restore',trigger:'manual',state:'queued',requestSeq:1,triggerKey:null,triggeredByUid:0,executionUid:0,requestedAt:time,scheduledAt:null,triggeredAt:time,nextScheduledAt:null,deadlineAt:'2026-12-12T02:30:00Z',startedAt:null,finishedAt:null,configurationKey:'a'.repeat(64),previousRunId:null,recordOrigin:'native',detail:null,snapshot:`host/gui-${backupId}/${time}`,archive:'data.pxar',destination:'Family-restored',shareId:'restore',...patch});
const invalid=code=>error=>error.code===code&&!String(error).includes('synthetic-secret');

test('typed_task_defaults',()=>{
  assert.equal(typeof model.validateExecution,'function');
  assert.deepEqual(model.validateExecution(undefined),{timeoutSeconds:1800,overlapPolicy:'skip'});
  assert.deepEqual(model.validateTask(input()),{...input(),execution:{timeoutSeconds:1800,overlapPolicy:'skip'}});
});

test('restore_run_owns_restore_task_but_snapshot_keeps_source_group',()=>{
  const restoreTask={id:restoreId,name:'Restore',type:'restore',targetId,config:{snapshot:`host/gui-${backupId}/${time}`,archive:'data.pxar',destinationShareId:'restore',destination:'Family-restored',sourceTaskId:backupId}};
  assert.deepEqual(model.validateTask(restoreTaskInput(restoreTask)).config,restoreTask.config);
  const restoredRun=model.validateStoredRun(run(),{taskType:'restore'});
  assert.equal(restoredRun.taskId,restoreTask.id);
  assert.notEqual(restoreTask.id,backupId);
  assert.equal(restoredRun.snapshot,restoreTask.config.snapshot);
  assert.throws(()=>model.validateStoredRun(run(),{taskType:'backup'}),invalid('invalid_run'));
});
function restoreTaskInput({id,...value}){return value;}

test('legacy_system_trigger_preserved',()=>{
  const old={id:runId,taskId:backupId,kind:'restore',trigger:'system',state:'succeeded',startedAt:time,finishedAt:time};
  assert.equal(model.validateStoredRun(old,{taskType:'backup',legacy:true}).trigger,'system');
  assert.throws(()=>model.validateStoredRun(old,{taskType:'backup'}),invalid('invalid_run'));
  assert.throws(()=>model.validateStoredRun({...run(),trigger:'system',recordOrigin:'legacy'},{taskType:'restore'}),invalid('invalid_run'));
});

test('unknown_legacy_identity_is_null_not_zero',()=>{
  const legacy=model.validateStoredRun({id:runId,taskId:backupId,kind:'restore',trigger:'manual',state:'succeeded',startedAt:time,finishedAt:time},{legacy:true});
  for(const key of ['executionUid','triggeredByUid','requestedAt','scheduledAt','triggeredAt','nextScheduledAt','deadlineAt','requestSeq','triggerKey','previousRunId'])assert.equal(legacy[key],null,key);
  assert.equal(legacy.recordOrigin,'legacy');
  assert.equal(model.validateStoredRun(run()).executionUid,0);
});

test('raw_detail_and_credentials_are_rejected',()=>{
  for(const patch of [{detail:'synthetic-secret'},{secret:'synthetic-secret'},{credential:'synthetic-secret'},{result:{secret:'synthetic-secret'}},{executionUid:-1},{triggeredByUid:4294967295},{requestSeq:0},{startedAt:time},{deadlineAt:'yesterday'}])
    assert.throws(()=>model.validateStoredRun(run(patch)),invalid('invalid_run'));
  for(const patch of [{executionUid:0},{recordOrigin:'legacy'},{checkpoint:{}},{secret:'synthetic-secret'},{type:'legacy'}])assert.throws(()=>model.validateTask({...input(),...patch}),invalid('invalid_task'));
  for(const config of [{...input().config,secret:'synthetic-secret'},{...input().config,backupId:'gui-other'},{...input().config,archive:'data.pxar'}])assert.throws(()=>model.validateTask({...input(),config}),invalid('invalid_task'));
});

test('execution_configuration_limits_and_task_type_are_enforced',()=>{
  assert.equal(typeof model.validateExecution,'function');
  assert.deepEqual(model.validateExecution({timeoutSeconds:1,overlapPolicy:'replace'}),{timeoutSeconds:1,overlapPolicy:'replace'});
  for(const value of [null,{}, {timeoutSeconds:0,overlapPolicy:'skip'}, {timeoutSeconds:1.5,overlapPolicy:'skip'},{timeoutSeconds:Number.MAX_SAFE_INTEGER+1,overlapPolicy:'skip'},{timeoutSeconds:1,overlapPolicy:'other'},{timeoutSeconds:1,overlapPolicy:'skip',secret:'synthetic-secret'}])assert.throws(()=>model.validateExecution(value),invalid('invalid_execution'));
  assert.throws(()=>model.validateTask({...input(),type:'restore',config:{snapshot:`host/gui-${backupId}/${time}`,archive:'data.pxar',destinationShareId:'restore',destination:'new'}},{old:task()}),invalid('invalid_task'));
});

test('task_input_rejects_schedule_and_edit_inherits_immutable_type',()=>{
  assert.throws(()=>model.validateTask({...input(),schedule:null}),invalid('invalid_task'));
  const old={type:'restore'},body={name:'Restore',targetId,config:{snapshot:`host/gui-${backupId}/${time}`,archive:'data.pxar',destinationShareId:'restore',destination:'new'}};
  assert.equal(model.validateTask(body,{old}).type,'restore');
  assert.throws(()=>model.validateTask({...body,type:'backup'},{old}),invalid('invalid_task'));
  assert.throws(()=>model.validateTask({...body,type:null},{old}),invalid('invalid_task'));
});

test('unstarted_terminal_runs_keep_null_start_and_expired_deadline_can_precede_request',()=>{
  for(const state of ['queued','skipped','expired']) {
    const row=run({state,finishedAt:state==='queued'?null:time,deadlineAt:'2026-12-12T01:30:00Z'});
    assert.equal(model.validateStoredRun(row).startedAt,null);
  }
  for(const patch of [{state:'running',startedAt:null},{state:'succeeded',startedAt:null,finishedAt:time},{state:'succeeded',startedAt:time,finishedAt:'2026-12-12T01:30:00Z'}])assert.throws(()=>model.validateStoredRun(run(patch)),invalid('invalid_run'));
});

test('checkpoint_and_name_do_not_change_execution_key',()=>{
  const original=task(),key=model.executionKey(original,target);
  assert.equal(model.executionKey({...original,name:'Renamed',revision:2,scheduleRevision:2,schedule:{enabled:false},scheduleCheckpoint:{localKey:'anything'},state:'running'},target),key);
  for(const patch of [{type:'restore'},{config:{...original.config,source:'Other'}},{execution:{timeoutSeconds:60,overlapPolicy:'skip'}},{execution:{timeoutSeconds:1800,overlapPolicy:'replace'}},{executionUid:null},{executionUid:123},{executionRevision:2}])assert.notEqual(model.executionKey({...original,...patch},target),key);
  assert.notEqual(model.executionKey(original,{...target,executionRevision:4}),key);
});

test('browser_and_backend_share_canonical_task_revision',async()=>{
  const original=task();
  assert.equal(await taskPrecondition(original),model.taskExpected(original,target));
  const reordered={...original,config:{archive:'data.pxar',backupId:'gui-'+backupId,source:'Family',shareId:'photos'},execution:{overlapPolicy:'skip',timeoutSeconds:1800}};
  assert.equal(taskRevision(reordered),taskRevision(original));
  for(const patch of [{name:'Renamed'},{config:{...original.config,source:'Other'}},{executionUid:1},{execution:{timeoutSeconds:1,overlapPolicy:'replace'}},{schedule:{enabled:true,mode:'cron',timeZone:'UTC',expression:'* * * * *'}},{revision:2}])assert.notEqual(taskRevision({...original,...patch}),taskRevision(original));
});

test('legacy_unknown_target_summary_is_null_and_historical_facts_are_not_inferred',()=>{
  const old={id:runId,taskId:backupId,kind:'restore',trigger:'system',state:'succeeded',startedAt:time,finishedAt:time};
  const row=model.validateStoredRun({...old,targetId:null,targetRevision:null,targetName:null,targetSummary:null,configurationKey:null},{legacy:true});
  assert.equal(row.targetId,null);assert.equal(row.targetRevision,null);
  assert.equal(row.snapshot,undefined);assert.equal(row.archive,undefined);
  const missing=model.validateStoredRun(old,{legacy:true});
  for(const key of ['configurationKey','targetId','targetRevision','targetName','targetSummary'])assert.equal(missing[key],null,key);
});

test('native_schedule_records_require_occurrence_facts_and_future_next_occurrence',()=>{
  const scheduled=run({trigger:'schedule',triggerKey:'task:1:occurrence',scheduledAt:time,triggeredAt:time,nextScheduledAt:'2026-12-13T02:00:00Z'});
  assert.equal(model.validateStoredRun(scheduled).scheduledAt,time);
  for(const patch of [{requestSeq:null},{requestedAt:null},{deadlineAt:null},{triggerKey:null},{scheduledAt:null},{triggeredAt:null},{nextScheduledAt:null},{nextScheduledAt:time},{nextScheduledAt:'2026-12-11T02:00:00Z'}])assert.throws(()=>model.validateStoredRun({...scheduled,...patch}),invalid('invalid_run'));
});

test('typed_task_rejects_invalid_shapes_and_hidden_fields_with_stable_codes',()=>{
  for(const value of [null,[],1,'task'])assert.throws(()=>model.validateTask(value),invalid('invalid_task'));
  const body=input();Object.defineProperty(body,'secret',{value:'synthetic-secret'});
  assert.throws(()=>model.validateTask(body),invalid('invalid_task'));
  assert.throws(()=>model.validateTask({...input(),config:{...input().config,[Symbol('secret')]:'synthetic-secret'}}),invalid('invalid_task'));
});

test('migrated_legacy_skipped_records_round_trip_without_rewriting_their_actual_start',()=>{
  const old={id:runId,taskId:backupId,kind:'restore',trigger:'system',state:'skipped',startedAt:time,finishedAt:time};
  const migrated=model.validateStoredRun(old,{taskType:'backup',legacy:true});
  assert.deepEqual(model.validateStoredRun(migrated,{taskType:'backup',legacy:true}),migrated);
  assert.equal(migrated.startedAt,time);
});

test('run_validator_rejects_hidden_secret_fields_before_copying_the_record',()=>{
  for(const key of ['secret',Symbol('secret')]){
    const value=run();Object.defineProperty(value,key,{value:'synthetic-secret'});
    assert.throws(()=>model.validateStoredRun(value),invalid('invalid_run'));
  }
});

test('name_only_typed_edit_preserves_custom_execution_and_execution_key',()=>{
  const old={...task(),execution:{timeoutSeconds:60,overlapPolicy:'replace'}};
  const validated=model.validateTask({name:'Renamed',targetId,config:{shareId:'photos',source:'Family'}},{old});
  assert.deepEqual(validated.execution,{timeoutSeconds:60,overlapPolicy:'replace'});
  const saved={...old,...validated,config:{...old.config,...validated.config},revision:old.revision+1};
  assert.equal(saved.name,'Renamed');
  assert.equal(model.executionKey(saved,target),model.executionKey(old,target));
});

test('creation_uses_execution_defaults_and_edit_can_explicitly_reset_to_them',()=>{
  assert.deepEqual(model.validateTask(input()).execution,{timeoutSeconds:1800,overlapPolicy:'skip'});
  const old={...task(),execution:{timeoutSeconds:60,overlapPolicy:'replace'}};
  const validated=model.validateTask({...input(),execution:{timeoutSeconds:1800,overlapPolicy:'skip'}},{old});
  assert.deepEqual(validated.execution,{timeoutSeconds:1800,overlapPolicy:'skip'});
  const saved={...old,...validated,config:{...old.config,...validated.config}};
  assert.notEqual(model.executionKey(saved,target),model.executionKey(old,target));
});
