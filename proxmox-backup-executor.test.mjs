import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutor} from './proxmox-backup-executor.mjs';
import {fixture,flush,until,deferred} from './test-fixtures/executor.mjs';
test('manual_bypasses_two_scheduled_slots', async t=>{
  const f=await fixture(t, createExecutor);
  for(let i=0; i<2; i++){
    const a=await f.task({
      scheduled:true
    });
    await f.executor.submit(f.request(a, 'schedule'));
    await flush();
  }
  const a=await f.task();
  await f.executor.submit(f.request(a));
  await flush();
  await until(()=>f.handles.length>=3);
  assert.equal(f.handles.length, 3);
  assert.equal(f.handles.filter(h=>h.plan.taskId!==a.id).length, 2);
});

test('queue_time_reduces_launch_budget', async t=>{
  const f=await fixture(t, createExecutor);
  await f.store.saveSettings({
    scheduledConcurrency:1
  });
  const a=await f.task({
    scheduled:true
  }), b=await f.task({
    scheduled:true
  });
  await f.executor.submit(f.request(a, 'schedule'));
  await flush();
  const run=await f.executor.submit(f.request(b, 'schedule'));
  await flush();
  await until(()=>f.handles.length>=1);
  assert.equal(f.handles.length, 1);
  assert.equal(run.state, 'queued');
  await f.advance(120000);
  f.handles[0].finish();
  await flush();
  await until(()=>f.handles.length===2);
  assert.equal(f.handles[1].plan.remainingMs, 480000);
});

test('replace_kills_now_then_waits_for_capacity', async t=>{
  const f=await fixture(t, createExecutor);
  await f.store.saveSettings({
    scheduledConcurrency:1
  });
  const slot=await f.task({
    scheduled:true
  }), a=await f.task({
    policy:'replace', scheduled:true
  });
  await f.executor.submit(f.request(slot, 'schedule'));
  await f.executor.submit(f.request(a));
  await flush();
  await until(()=>f.handles.length>=2);
  const old=f.handles[1];
  old.holdExit=true;
  const run=await f.executor.submit(f.request(a, 'schedule'));
  assert.equal(old.reason, 'operation_interrupted');
  assert.equal(run.state, 'queued');
  await until(()=>f.handles.length>=2);
  assert.equal(f.handles.length, 2);
  old.finish();
  await flush();
  await until(()=>f.handles.length>=2);
  assert.equal(f.handles.length, 2);
  assert.equal((await f.store.getRun(a.id, run.id)).state, 'queued');
});

test('skip_keeps_old_run', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task();
  const old=await f.executor.submit(f.request(a));
  await flush();
  const run=await f.executor.submit(f.request(a));
  assert.equal(run.state, 'skipped');
  assert.equal(f.handles[0].reason, undefined);
  assert.equal((await f.store.getRun(a.id, old.id)).state, 'running');
});

test('expired_before_start_does_not_kill_predecessor', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    scheduled:true, policy:'replace'
  });
  await f.executor.submit(f.request(a));
  await flush();
  const r=await f.executor.submit(f.request(a, 'schedule', f.now()-600000));
  assert.equal(r.state, 'expired');
  assert.equal(f.handles[0].reason, undefined);
});

test('clock_rollback_does_not_extend_budget', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    timeout:10
  });
  const r=await f.executor.submit(f.request(a));
  await until(()=>f.handles.length>=1);
  await flush();
  await f.advance(10000, {
    wall:-10000
  });
  assert.equal(f.handles[0].reason, 'cli_timeout');
  await until(async()=>(await f.store.getRun(a.id, r.id)).state==='timed_out');
  assert.equal((await f.store.getRun(a.id, r.id)).state, 'timed_out');
});

test('complete_vs_timeout_has_one_terminal_result', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    timeout:10
  });
  const r=await f.executor.submit(f.request(a));
  await until(()=>f.handles.length>=1);
  await flush();
  f.handles[0].finish();
  await until(()=>f.handles.length>=1);
  await flush();
  await f.advance(10000);
  await until(async()=>(await f.store.getRun(a.id, r.id)).state==='succeeded');
  assert.equal((await f.store.getRun(a.id, r.id)).state, 'succeeded');
  assert.equal(f.handles[0].reason, undefined);
});

test('stop_failure_holds_lock_and_quota', async t=>{
  const f=await fixture(t, createExecutor);
  await f.store.saveSettings({
    scheduledConcurrency:1
  });
  const a=await f.task({
    scheduled:true, policy:'replace'
  }), b=await f.task({
    scheduled:true
  });
  const old=await f.executor.submit(f.request(a, 'schedule'));
  await until(()=>f.handles.length>=1);
  await flush();
  f.handles[0].stopFails=true;
  const newer=await f.executor.submit(f.request(a, 'schedule', f.now()+600000));
  await f.executor.submit(f.request(b, 'schedule'));
  await flush();
  await until(()=>f.handles.length>=1);
  assert.equal(f.handles.length, 1);
  await until(async()=>(await f.store.getRun(a.id, old.id)).state==='stopping');
  assert.equal((await f.store.getRun(a.id, old.id)).state, 'stopping');
  assert.equal((await f.store.getRun(a.id, newer.id)).state, 'queued');
});

test('limit_2_to_1_keeps_running', async t=>{
  const f=await fixture(t, createExecutor);
  for(let i=0; i<3; i++){
    const a=await f.task({
      scheduled:true
    });
    await f.executor.submit(f.request(a, 'schedule'));
    await flush();
  }
  await until(()=>f.handles.length>=2);
  assert.equal(f.handles.length, 2);
  await f.store.saveSettings({
    scheduledConcurrency:1
  });
  await f.executor.settingsChanged();
  f.handles[0].finish();
  await flush();
  await until(()=>f.handles.length>=2);
  assert.equal(f.handles.length, 2);
  f.handles[1].finish();
  await until(()=>f.handles.length===3);
  await until(()=>f.handles.length>=3);
  assert.equal(f.handles.length, 3);
});

test('manual_crosses_next_slot_then_uses_overlap_policy', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    scheduled:true
  });
  await f.advance(540000);
  const r=await f.executor.submit(f.request(a));
  await flush();
  assert.equal(Date.parse(r.deadlineAt)-Date.parse(r.requestedAt), 600000);
  await f.advance(60000);
  const auto=await f.executor.submit(f.request(a, 'schedule'));
  assert.equal(auto.state, 'skipped');
  assert.equal(f.handles[0].reason, undefined);
});

test('disable_cancels_only_unstarted_scheduled', async t=>{
  const f=await fixture(t, createExecutor);
  await f.store.saveSettings({
    scheduledConcurrency:1
  });
  const a=await f.task({
    scheduled:true
  }), b=await f.task({
    scheduled:true
  }), c=await f.task({
    scheduled:true
  });
  const active=await f.executor.submit(f.request(a, 'schedule'));
  const queued=await f.executor.submit(f.request(b, 'schedule'));
  const manual=await f.executor.submit(f.request(c));
  await flush();
  for(const task of [a, b, c])await f.executor.scheduleDisabled(task.id);
  assert.equal((await f.store.getRun(a.id, active.id)).state, 'running');
  await until(async()=>(await f.store.getRun(b.id, queued.id)).state==='cancelled');
  assert.equal((await f.store.getRun(b.id, queued.id)).state, 'cancelled');
  assert.equal((await f.store.getRun(c.id, manual.id)).state, 'running');
});

test('different_tasks_do_not_share_global_busy', async t=>{
  const f=await fixture(t, createExecutor);
  for(let i=0; i<5; i++){
    const a=await f.task();
    await f.executor.submit(f.request(a));
  }
  await flush();
  await until(()=>f.handles.length>=5);
  assert.equal(f.handles.length, 5);
});

test('long_timers_are_segmented_without_shortening_budget', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    timeout:3000000
  });
  await f.executor.submit(f.request(a));
  await until(()=>f.handles.length===1);
  assert.equal([...f.timers.values()][0].delay, 2147483647);
  await f.advance(2147483647);
  assert.equal(f.handles[0].reason, undefined);
  assert.equal([...f.timers.values()][0].delay, 3000000000-2147483647);
  await f.advance(3000000000-2147483647);
  assert.equal(f.handles[0].reason, 'cli_timeout');
});

test('first_manual_binding_uses_postbind_launch_key_and_uid_zero', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    uid:null
  });
  const r=await f.executor.submit({
    ...f.request(a), triggeredByUid:0
  });
  await flush();
  assert.equal(r.executionUid, 0);
  await until(()=>f.handles.length>=1);
  assert.equal(f.handles.length, 1);
  assert.equal(f.handles[0].plan.configurationKey, r.configurationKey);
  assert.equal(f.handles[0].plan.executionUid, 0);
  assert.equal(f.handles[0].plan.targetConnection.name, undefined);
});

test('preflight_failure_is_atomic_and_does_not_replace', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    type:'restore', policy:'replace'
  });
  const r=await f.executor.submit(f.request(a));
  await flush();
  f.shares.resolve=async()=>{
    throw Object.assign(Error(), {
      code:'filesystem_denied'
    });
  };
  const failed=await f.executor.submit(f.request(a));
  assert.equal(failed.state, 'failed');
  assert.equal(failed.detail, 'filesystem_denied');
  assert.equal(f.handles[0].reason, undefined);
  assert.ok(failed.requestSeq>r.requestSeq);
});

test('recover_false_prevents_even_first_store_access', async()=>{
  let access=false;
  const executor=createExecutor({
    store:{
      recoverNativeRuns(){
        access=true;
      }
    }, processes:{
      async recover(){
        return [{
          runId:'old', exited:false
        }];
      }
    }
  });
  await assert.rejects(executor.submit({
  }), {
    code:'workflow_unavailable'
  });
  assert.equal(access, false);
});

test('cleanup_pending_after_proven_exit_does_not_hold_recovery', async()=>{
  let recovered=false;
  const executor=createExecutor({
    store:{
      async recoverNativeRuns(){
        recovered=true;
      }
    }, processes:{
      async recover(){
        return [{
          runId:'old', exited:true, cleanupPending:true
        }];
      }
    }
  });
  await executor.recover();
  assert.equal(recovered, true);
});

test('known_launch_failure_releases_quota_but_unknown_failure_holds_it', async t=>{
  for(const proven of [true, false]){
    const f=await fixture(t, createExecutor);
    await f.store.saveSettings({
      scheduledConcurrency:1
    });
    f.processes.launch=async()=>{
      throw Object.assign(Error(), {
        code:'cli_unavailable', ...(proven?{
          exited:true
        }
        :{
        })
      });
    };
    const a=await f.task({
      scheduled:true
    }), r=await f.executor.submit(f.request(a, 'schedule'));
    await flush();
    await until(async()=>(await f.store.getRun(a.id, r.id)).state===(proven?'failed':'stopping'));
    assert.equal((await f.store.getRun(a.id, r.id)).state, proven?'failed':'stopping');
    if(!proven){
      const stop=f.executor.stop;
      f.executor.stop=()=>assert.rejects(stop(), {
        code:'workflow_unavailable'
      });
    }
  }
});

test('queued_timeout_consumes_budget_without_a_process', async t=>{
  const f=await fixture(t, createExecutor);
  await f.store.saveSettings({
    scheduledConcurrency:1
  });
  const a=await f.task({
    scheduled:true
  }), b=await f.task({
    scheduled:true, timeout:10
  });
  await f.executor.submit(f.request(a, 'schedule'));
  const queued=await f.executor.submit(f.request(b, 'schedule'));
  await until(()=>f.handles.length>=1);
  await flush();
  await f.advance(10000);
  await until(async()=>(await f.store.getRun(b.id, queued.id)).state==='expired');
  assert.equal((await f.store.getRun(b.id, queued.id)).state, 'expired');
  await until(()=>f.handles.length>=1);
  assert.equal(f.handles.length, 1);
  assert.equal(f.handles[0].reason, undefined);
});

test('same_real_restore_destination_is_busy_across_tasks', async t=>{
  const f=await fixture(t, createExecutor);
  const releaseWrite=deferred(), settleRun=f.store.settleRun;
  let busyWrite=false;
  f.store.settleRun=async(id,options)=>{
    if(options.patch.detail==='operation_busy'){
      busyWrite=true;
      await releaseWrite.promise;
    }
    return settleRun(id,options);
  };
  const a=await f.task({
    type:'restore'
  }), b=await f.task({
    type:'restore'
  });
  await f.executor.submit(f.request(a));
  await until(()=>f.handles.length===1);
  const r=await f.executor.submit(f.request(b));
  try{
    // A receipt precedes background persistence, including on a busy disk.
    await until(()=>busyWrite);
    assert.equal((await f.store.getRun(b.id,r.id)).state,'queued');
  }finally{releaseWrite.resolve();}
  await until(async()=>(await f.store.getRun(b.id,r.id)).state==='failed');
  assert.equal((await f.store.getRun(b.id, r.id)).detail, 'operation_busy');
  await until(()=>f.handles.length>=1);
  assert.equal(f.handles.length, 1);
});

test('configuration_changes_cancel_queued_but_name_change_preserves_key', async t=>{
  const f=await fixture(t, createExecutor);
  await f.store.saveSettings({
    scheduledConcurrency:1
  });
  const a=await f.task({
    scheduled:true
  }), b=await f.task({
    scheduled:true
  });
  await f.executor.submit(f.request(a, 'schedule'));
  const r=await f.executor.submit(f.request(b, 'schedule'));
  await flush();
  const named=await f.store.updateTask(b.id, {
    name:'Renamed', expectedRevision:b.expectedRevision, type:b.type, targetId:b.targetId, config:{
      shareId:'share', source:'docs'
    }
  });
  await f.executor.configurationChanged({
    taskId:b.id
  });
  assert.equal((await f.store.getRun(b.id, r.id)).state, 'queued');
  await f.store.updateTask(b.id, {
    name:'Renamed', expectedRevision:named.expectedRevision, type:b.type, targetId:b.targetId, config:{
      shareId:'share', source:'other'
    }
  });
  await f.executor.configurationChanged({
    targetId:b.targetId
  });
  await until(async()=>(await f.store.getRun(b.id, r.id)).state==='cancelled');
  assert.equal((await f.store.getRun(b.id, r.id)).state, 'cancelled');
});

test('completed_exit_while_replacement_is_being_admitted_stays_successful', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    policy:'replace'
  });
  const old=await f.executor.submit(f.request(a));
  await until(()=>f.handles.length>=1);
  await flush();
  let release, entered;
  const gate=new Promise(r=>{
    release=r;
  }), ready=new Promise(r=>{
    entered=r;
  });
  f.shares.resolve=async()=>{
    entered();
    await gate;
    return {
      path:'/synthetic/share'
    };
  };
  const receipt=f.executor.submit(f.request(a));
  await ready;
  f.handles[0].finish();
  await flush();
  release();
  await receipt;
  await flush();
  await until(async()=>(await f.store.getRun(a.id, old.id)).state==='succeeded');
  assert.equal((await f.store.getRun(a.id, old.id)).state, 'succeeded');
  assert.equal(f.handles[0].reason, undefined);
});

test('preflight_wait_consumes_budget_before_replacement_side_effects', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    scheduled:true, policy:'replace'
  });
  await f.executor.submit(f.request(a));
  await until(()=>f.handles.length>=1);
  await flush();
  let release, entered;
  const gate=new Promise(r=>{
    release=r;
  }), ready=new Promise(r=>{
    entered=r;
  });
  f.shares.resolve=async()=>{
    entered();
    await gate;
    return {
      path:'/synthetic/share'
    };
  };
  const receipt=f.executor.submit(f.request(a, 'schedule', f.now()-599000));
  await ready;
  await f.advance(1000);
  release();
  const r=await receipt;
  await flush();
  assert.equal(r.state, 'expired');
  assert.equal(f.handles[0].reason, undefined);
});

test('timeout_kills_without_waiting_for_another_admission_preflight', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    timeout:1
  }), b=await f.task();
  await f.executor.submit(f.request(a));
  await until(()=>f.handles.length>=1);
  await flush();
  let release, entered;
  const gate=new Promise(r=>{
    release=r;
  }), ready=new Promise(r=>{
    entered=r;
  });
  f.shares.resolve=async()=>{
    entered();
    await gate;
    return {
      path:'/synthetic/share'
    };
  };
  const receipt=f.executor.submit(f.request(b));
  await ready;
  await f.advance(1000);
  const reason=f.handles[0].reason;
  release();
  await receipt;
  assert.equal(reason, 'cli_timeout');
});

test('preflight_rollback_monotonic_expiry_keeps_original_receipt_and_deadline', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    scheduled:true, policy:'replace'
  });
  await f.executor.submit(f.request(a));
  await until(()=>f.handles.length>=1);
  await flush();
  let release, entered;
  const gate=new Promise(r=>{
    release=r;
  }), ready=new Promise(r=>{
    entered=r;
  });
  f.shares.resolve=async()=>{
    entered();
    await gate;
    return {
      path:'/synthetic/share'
    };
  };
  const received=f.now();
  const receipt=f.executor.submit(f.request(a, 'schedule', received-599000));
  await ready;
  await f.advance(1000, {
    wall:-10000
  });
  release();
  const r=await receipt;
  await flush();
  assert.equal(r.state, 'expired');
  assert.equal(Date.parse(r.requestedAt), received);
  assert.equal(Date.parse(r.deadlineAt), received+1000);
  assert.equal(f.handles[0].reason, undefined);
});

test('unrelated_manual_admission_does_not_wait_for_pending_preflight', async t=>{
  const f=await fixture(t, createExecutor), slow=await f.task({
    config:{
      shareId:'slow', source:'docs'
    }
  }), fast=await f.task();
  let release, entered;
  const gate=new Promise(r=>{
    release=r;
  }), ready=new Promise(r=>{
    entered=r;
  });
  f.shares.resolve=async(uid, id)=>{
    if(id==='slow'){
      entered();
      await gate;
    }
    return {
      path:'/synthetic/'+id
    };
  };
  const pending=f.executor.submit(f.request(slow));
  await ready;
  let received=false;
  const other=f.executor.submit(f.request(fast)).then(r=>{
    received=true;
    return r;
  });
  try{
    await until(()=>received&&f.handles.some(h=>h.plan.taskId===fast.id));
  }
  finally{
    release();
    await pending;
    await other;
  }
});

test('pending_preflight_does_not_hold_completed_run_quota', async t=>{
  const f=await fixture(t, createExecutor);
  await f.store.saveSettings({
    scheduledConcurrency:1
  });
  const active=await f.task({
    scheduled:true
  }), queued=await f.task({
    scheduled:true
  }), slow=await f.task({
    config:{
      shareId:'slow', source:'docs'
    }
  });
  await f.executor.submit(f.request(active, 'schedule'));
  await flush();
  await f.executor.submit(f.request(queued, 'schedule'));
  let release, entered;
  const gate=new Promise(r=>{
    release=r;
  }), ready=new Promise(r=>{
    entered=r;
  });
  f.shares.resolve=async(uid, id)=>{
    if(id==='slow'){
      entered();
      await gate;
    }
    return {
      path:'/synthetic/'+id
    };
  };
  const pending=f.executor.submit(f.request(slow));
  await ready;
  f.handles[0].finish();
  try{
    await until(()=>f.handles.some(h=>h.plan.taskId===queued.id));
  }
  finally{
    release();
    await pending;
  }
});

test('recovery_wait_counts_from_original_submit_receipt', async t=>{
  const f=await fixture(t, createExecutor), a=await f.task({
    timeout:1
  });
  let release, entered;
  const gate=new Promise(r=>{
    release=r;
  }), ready=new Promise(r=>{
    entered=r;
  });
  f.processes.recover=async()=>{
    entered();
    await gate;
    return [];
  };
  const received=f.now(), pending=f.executor.submit(f.request(a));
  await ready;
  await f.advance(1000);
  release();
  const r=await pending;
  assert.equal(r.state, 'expired');
  assert.equal(Date.parse(r.requestedAt), received);
  assert.equal(Date.parse(r.deadlineAt), received+1000);
  assert.equal(f.handles.length, 0);
});

test('claim_committed_before_timeout_never_launches_or_writes_invalid_expired', async t => {
 const f = await fixture(t, createExecutor);
 const task = await f.task({timeout: 1});
 let release, committed;
 const gate = new Promise(resolve => { release = resolve; });
 const ready = new Promise(resolve => { committed = resolve; });
 const claimRun = f.store.claimRun;
 f.store.claimRun = async (...args) => {
  const claimed = await claimRun(...args);
  committed();
  await gate;
  return claimed;
 };
 const run = await f.executor.submit(f.request(task));
 await ready;
 assert.equal((await f.store.getRun(task.id, run.id)).state, 'running');
 await f.advance(1000);
 release();
 await until(async () => (await f.store.getRun(task.id, run.id)).state !== 'running');
 await flush();
 assert.equal(f.handles.length, 0);
 const ended = await f.store.getRun(task.id, run.id);
 assert.equal(ended.state, 'timed_out');
 assert.ok(ended.startedAt);
});

test('launch_in_progress_receives_cancellation_and_live_remaining_budget', async t => {
 const f = await fixture(t, createExecutor);
 const task = await f.task({timeout:1});
 let options, entered;
 const ready = new Promise(resolve=>{entered=resolve;});
 f.processes.launch = async (plan, launchOptions) => {
  options=launchOptions;
  entered();
  await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
  assert.equal(options.remainingMs(), 0);
  throw Object.assign(new Error('cancelled'),{code:'cli_timeout',exited:true});
 };
 const run = await f.executor.submit(f.request(task));
 await ready;
 assert.equal(options.remainingMs(), 1000);
 await f.advance(1000);
 assert.equal(options.signal.aborted, true);
 await until(async()=>(await f.store.getRun(task.id,run.id)).state==='timed_out');
 assert.equal(f.handles.length, 0);
});

test('executor_stop_cancels_launch_before_handle_is_available', async t => {
 const f = await fixture(t, createExecutor);
 const task = await f.task();
 let entered, signal;
 const ready = new Promise(resolve=>{entered=resolve;});
 f.processes.launch = async (plan, options) => {
  signal=options.signal;
  entered();
  await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  throw Object.assign(new Error('cancelled'),{code:'operation_interrupted',exited:true});
 };
 const run = await f.executor.submit(f.request(task));
 await ready;
 await f.executor.stop();
 assert.equal(signal.aborted,true);
 await until(async()=>(await f.store.getRun(task.id,run.id)).state==='interrupted');
 assert.equal(f.handles.length,0);
});

test('background_settlement_failure_is_contained_and_blocks_new_admission', async t => {
 const f = await fixture(t, createExecutor);
 const task = await f.task();
 const run = await f.executor.submit(f.request(task));
 await until(()=>f.handles.length===1);
 let failed;
 const observed = new Promise(resolve=>{failed=resolve;});
 const realSettle=f.store.settleRun;
 f.store.settleRun = async () => {
  failed();
  throw Object.assign(new Error('synthetic private diagnostic'),{code:'storage_unavailable'});
 };
 f.handles[0].finish();
 await observed;
 await flush();
 await assert.rejects(f.executor.submit(f.request(task)),{code:'storage_unavailable'});
 assert.equal((await f.store.getRun(task.id,run.id)).state,'running');
 f.store.settleRun=realSettle;
});

test("stop drains accepted work through process exit and persisted settlement before clearing timers", async (t) => {
  const f = await fixture(t, createExecutor), task = await f.task(), run = await f.executor.submit(f.request(task));
  await until(() => f.handles.length === 1);
  const settle = f.store.settleRun;
  let release, entered;
  const gate = new Promise((r) => {
    release = r;
  }), atSettle = new Promise((r) => {
    entered = r;
  });
  f.store.settleRun = async (...args) => {
    if (args[1].patch.finishedAt) {
      entered();
      await gate;
    }
    return settle(...args);
  };
  f.handles[0].finish();
  await atSettle;
  let stopped = false;
  const pending = f.executor.stop().then(() => {
    stopped = true;
  });
  await flush();
  assert.equal(stopped, false);
  release();
  await pending;
  assert.equal((await f.store.getRun(task.id, run.id)).state, "succeeded");
  assert.equal(f.timers.size, 0);
});
test("stop drains a launch pending before process reservation without leaving a timer", async (t) => {
  const f = await fixture(t, createExecutor), task = await f.task();
  let release, entered;
  const gate = new Promise((r) => {
    release = r;
  }), atLaunch = new Promise((r) => {
    entered = r;
  }), realLaunch = f.processes.launch;
  let closed = false;
  f.processes.launch = async (...args) => {
    entered();
    await gate;
    if (closed) throw Error("manager closed before reservation");
    return realLaunch(...args);
  };
  f.processes.close = async () => {
    closed = true;
    for (const handle of f.handles) await handle.terminate();
  };
  const run = await f.executor.submit(f.request(task));
  await atLaunch;
  let stopped = false;
  const pending = f.executor.stop().then(() => {
    stopped = true;
  });
  await flush();
  assert.equal(stopped, false);
  release();
  await pending;
  assert.equal(f.timers.size, 0);
  assert.equal((await f.store.getRun(task.id, run.id)).state, "interrupted");
});
