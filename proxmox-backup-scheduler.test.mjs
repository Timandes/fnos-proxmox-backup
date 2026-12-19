import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
const subject = await import('./proxmox-backup-scheduler.mjs').catch(() => ({}));
const task = (id = 'task-a', revision = 1) => ({id,type:'backup',scheduleRevision:revision,
  execution:{timeoutSeconds:1800},schedule:{enabled:true,mode:'cron',expression:'* * * * * *',timeZone:'UTC'}});
const occurrence = (scheduledAt='2030-01-01T00:00:01.000Z',localKey=scheduledAt.slice(0,-1)) => ({scheduledAt,
  triggeredAt:scheduledAt,nextScheduledAt:new Date(Date.parse(scheduledAt)+1000).toISOString(),localKey,triggerKey:`UTC|${localKey}`});
function fixture() {
  assert.equal(typeof subject.createScheduler,'function');
  const registrations=[],messages=[],errors=[];
  const adapter={next:()=>Date.parse('2030-01-01T00:00:01Z'),register(schedule,callback){
    const registration={schedule,callback,destroyed:false,destroy(){this.destroyed=true;}};
    registrations.push(registration);return registration;
  }};
  const scheduler=subject.createScheduler({adapter,send:message=>{messages.push(message);return true;},onError:error=>errors.push(error.code),clock:()=>Date.parse('2030-01-01T00:00:00Z')});
  return {scheduler,registrations,messages,errors};
}
test('hot_update_destroys_old_registration and obsolete callbacks cannot dispatch',()=>{
  const f=fixture();f.scheduler.sync([task()]);const old=f.registrations[0];
  f.scheduler.sync([task('task-a',2)]);old.callback(occurrence());
  f.registrations[1].callback(occurrence());
  assert.equal(f.registrations.filter(r=>!r.destroyed).length,1);
  assert.equal(f.messages.length,1);assert.equal(f.messages[0].request.scheduleRevision,2);
  f.scheduler.sync([]);assert.ok(f.registrations.every(r=>r.destroyed));
});
test('restart_registers_only_future_occurrences and wall_clock_rollback_does_not_replay',()=>{
  const f=fixture();f.scheduler.sync([task()]);const callback=f.registrations[0].callback;
  callback(occurrence('2029-12-31T23:59:59.000Z'));
  callback(occurrence());callback(occurrence('2030-01-01T00:00:00.000Z'));
  callback(occurrence('2030-01-01T00:00:02.000Z'));
  assert.equal(f.messages.length,2);
});
test('fold_repeated_hour_each_minute_runs_once with UTC and local high water',()=>{
  const f=fixture();const t=task();t.checkpoint={scheduleRevision:1,scheduledAt:'2030-10-27T00:59:00.000Z',localKey:'2030-10-27T02:59:00.000'};
  f.scheduler.sync([t]);const callback=f.registrations[0].callback;
  for(let minute=0;minute<60;minute++)callback(occurrence(`2030-10-27T01:${String(minute).padStart(2,'0')}:00.000Z`,`2030-10-27T02:${String(minute).padStart(2,'0')}:00.000`));
  assert.equal(f.messages.length,0);
  f.scheduler.sync([task()]);f.registrations.at(-1).callback(occurrence('2030-10-27T00:58:00.000Z','2030-10-27T02:58:00.000'));
  assert.equal(f.messages.length,0);
});
function endpointFixture(onTrigger) {
  assert.equal(typeof subject.createSchedulerProcess,'function');
  const children=[],errors=[];
  const manager=subject.createSchedulerProcess({onTrigger,onError:e=>errors.push(e.code),spawn:(path,args,options)=>{
    const child=new EventEmitter();child.connected=true;child.messages=[];child.options=options;
    child.send=(m,cb)=>{child.messages.push(m);cb?.();return true;};
    child.disconnect=()=>{child.connected=false;};child.kill=()=>{};
    children.push(child);queueMicrotask(()=>child.emit('message',{type:'ready'}));return child;
  }});
  return {manager,children,errors};
}
const trigger=(id='task-a')=>({type:'trigger',request:{taskId:id,trigger:'schedule',triggeredByUid:null,scheduleRevision:1,occurrence:occurrence()}});
test('scheduler_fires_other_tasks_while_worker_is_blocked and scheduler_callback_does_not_await_execution_or_kill',async()=>{
  const submitted=[];const pending=new Promise(()=>{});let blockedExecutionSettled=false;
  pending.then(()=>{blockedExecutionSettled=true;});
  const f=endpointFixture(async request=>{submitted.push(request);return {id:request.taskId+'-run',result:pending,exited:pending};});
  await f.manager.start([task(),task('task-b')]);
  f.children[0].emit('message',trigger());f.children[0].emit('message',trigger('task-b'));
  await new Promise(setImmediate);
  assert.deepEqual(submitted.map(r=>r.taskId),['task-a','task-b']);
  assert.equal(blockedExecutionSettled,false);
  const acks=f.children[0].messages.filter(m=>m.type==='accepted');
  assert.deepEqual(acks.map(m=>[m.taskId,m.scheduleRevision,m.runId]),[['task-a',1,'task-a-run'],['task-b',1,'task-b-run']]);
  assert.equal(acks[0].triggerKey,acks[1].triggerKey);f.manager.stop();
});
test('parent validates actual endpoint requests, scrubs configuration and fork environment',async()=>{
  const submitted=[];const f=endpointFixture(async r=>{submitted.push(r);return {id:'run'};});
  process.env.TRIM_API_TOKEN='syntheticCredential';process.env.PBS_PASSWORD='syntheticCredential';
  try {await f.manager.start([{...task(),credential:'syntheticCredential',config:{source:'/secret'},schedule:{...task().schedule,credential:'syntheticCredential'}}]);}
  finally {delete process.env.TRIM_API_TOKEN;delete process.env.PBS_PASSWORD;}
  const child=f.children[0];assert.ok(!JSON.stringify(child.options).includes('syntheticCredential'));
  assert.ok(!JSON.stringify(child.messages).includes('syntheticCredential'));
  child.emit('message',{...trigger(),request:{...trigger().request,triggeredByUid:0}});
  child.emit('message',{...trigger(),request:{...trigger().request,credential:'secret'}});
  child.emit('message',trigger('unknown'));await new Promise(setImmediate);
  assert.equal(submitted.length,0);assert.ok(f.errors.length);f.manager.stop();
});
test('old child accepted admission survives restart and stale sync does not regress checkpoint',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let resolve;const f=endpointFixture(()=>new Promise(done=>{resolve=done;}));
  await f.manager.start([task()]);const old=f.children[0];old.emit('message',trigger());
  old.emit('exit',1,null);t.mock.timers.tick(100);await new Promise(setImmediate);resolve({id:'persisted'});await new Promise(setImmediate);
  f.manager.sync([task()]);const latest=f.children[1].messages.filter(m=>m.type==='replace-config').at(-1);
  assert.equal(latest.tasks[0].checkpoint.runId,'persisted');
  old.emit('message',trigger('task-b'));assert.equal(f.children.length,2);
  f.children[1].emit('exit',1,null);assert.equal(f.manager.status().state,'restarting');
  t.mock.timers.tick(200);await new Promise(setImmediate);assert.equal(f.children.length,3);
  assert.ok(f.errors.includes('scheduler_exited'));f.manager.stop();
});
test('unresolved admission has a bounded transport budget without retries',async()=>{
  let count=0;const f=endpointFixture(()=>{count++;return new Promise(()=>{});});
  await f.manager.start([task()]);for(let i=0;i<300;i++)f.children[0].emit('message',trigger());
  await new Promise(setImmediate);assert.ok(count>0&&count<=256);assert.ok(f.errors.includes('scheduler_backpressure'));f.manager.stop();
});

test('transport faults include non-secret occurrence identity and unavailable rule preserves other tasks',()=>{
  const f=fixture();f.scheduler.sync([task()]);
  // A registration failure cannot destroy another enabled task.
  const errors=[],messages=[];
  const s=subject.createScheduler({clock:()=>0,send:m=>{messages.push(m);return false;},onError:e=>errors.push(e),adapter:{
    next:s=>{if(s.expression==='unavailable')throw Error('private diagnostic');return 1000;},
    register:(s,callback)=>{callbackLater=callback;return {destroy(){}};},
  }});
  let callbackLater;
  s.sync([{...task('bad'),schedule:{...task().schedule,expression:'unavailable'}},task()]);
  callbackLater(occurrence());
  assert.deepEqual(errors.map(e=>e.code),['schedule_unavailable','scheduler_backpressure']);
  assert.equal(errors[1].taskId,'task-a');assert.equal(errors[1].scheduleRevision,1);
  assert.equal(errors[1].occurrence.scheduledAt,'2030-01-01T00:00:01.000Z');
  assert.equal(messages.length,1);assert.ok(!JSON.stringify(errors).includes('private diagnostic'));s.stop();f.scheduler.stop();
});
test('stop cancels pending restart and ignores obsolete endpoint messages',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let count=0;
  const f=endpointFixture(async()=>{count++;return {id:'run'};});
  await f.manager.start([task()]);f.children[0].emit('exit',1,null);f.manager.stop();
  t.mock.timers.tick(60000);f.children[0].emit('message',trigger());await new Promise(setImmediate);
  assert.equal(f.children.length,1);assert.equal(count,0);assert.equal(f.manager.status().state,'stopped');
});

test('duplicate admission checkpoint uses persisted occurrence time rather than replay envelope time',async()=>{
  const f=endpointFixture(async()=>({id:'original-run',scheduledAt:'2030-01-01T00:00:01.000Z'}));
  await f.manager.start([task()]);const message=trigger();
  message.request.occurrence=occurrence('2030-01-01T01:00:01.000Z','2030-01-01T00:00:01.000');
  f.children[0].emit('message',message);await new Promise(setImmediate);f.manager.sync([task()]);
  const config=f.children[0].messages.filter(m=>m.type==='replace-config').at(-1);
  assert.equal(config.tasks[0].checkpoint.scheduledAt,'2030-01-01T00:00:01.000Z');f.manager.stop();
});

test('disconnected endpoint must exit before a replacement child is created',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const f=endpointFixture(async()=>({id:'run'}));
  await f.manager.start([task()]);f.children[0].emit('disconnect');t.mock.timers.tick(60000);
  assert.equal(f.children.length,1);assert.ok(f.errors.includes('scheduler_disconnected'));
  f.children[0].emit('exit',1,null);t.mock.timers.tick(100);await new Promise(setImmediate);
  assert.equal(f.children.length,2);f.manager.stop();
});

test('rapid stop/start waits for retiring child exit and preserves late accepted checkpoint',async()=>{
  let resolveAdmission;let calls=0;
  const f=endpointFixture(()=>{calls++;return new Promise(resolve=>{resolveAdmission=resolve;});});
  await f.manager.start([task()]);const old=f.children[0];old.emit('message',trigger());
  await new Promise(setImmediate);
  f.manager.stop();let started=false;
  const next=f.manager.start([task()]).then(()=>{started=true;});
  await new Promise(setImmediate);
  assert.equal(f.children.length,1,'A signalled child is still owned until exit');assert.equal(started,false);
  old.emit('message',trigger());resolveAdmission({id:'admitted-during-retirement'});await new Promise(setImmediate);
  assert.equal(calls,1,'Retiring endpoint cannot admit new requests');
  old.emit('exit',0,null);await next;
  assert.equal(f.children.length,2);assert.equal(started,true);
  const config=f.children[1].messages.find(m=>m.type==='replace-config');
  assert.equal(config.tasks[0].checkpoint.runId,'admitted-during-retirement');f.manager.stop();
});
test('stop/start/stop cancels queued launch and later start still waits for same retirement',async()=>{
  const f=endpointFixture(async()=>({id:'run'}));await f.manager.start([task()]);const old=f.children[0];
  f.manager.stop();const cancelled=f.manager.start([task()]);f.manager.stop();
  await new Promise(setImmediate);
  assert.equal(f.children.length,1,'Cancelled start cannot fork before old exit');
  old.emit('exit',0,null);await cancelled;await new Promise(setImmediate);
  assert.equal(f.children.length,1,'Retired exit cannot revive cancelled start');assert.equal(f.manager.status().state,'stopped');
  await f.manager.start([task()]);assert.equal(f.children.length,2);f.manager.stop();
});
test('multiple starts during retirement coalesce and use latest configuration',async()=>{
  const f=endpointFixture(async()=>({id:'run'}));await f.manager.start([task()]);const old=f.children[0];
  f.manager.stop();const first=f.manager.start([task('task-a',2)]),second=f.manager.start([task('task-b',3)]);
  await new Promise(setImmediate);assert.equal(f.children.length,1);
  old.emit('exit',0,null);await Promise.all([first,second]);assert.equal(f.children.length,2);
  const config=f.children[1].messages.find(m=>m.type==='replace-config');
  assert.deepEqual(config.tasks.map(t=>[t.id,t.scheduleRevision]),[['task-b',3]]);f.manager.stop();
});

test('stop/start/stop/start before first ready honours only the latest start after exit',async()=>{
  const f=endpointFixture(async()=>({id:'run'}));
  const original=f.manager.start([task()]);const old=f.children[0];
  f.manager.stop();let cancelledSettled=false;
  const cancelled=f.manager.start([task('cancelled')]).then(()=>{cancelledSettled=true;});
  f.manager.stop();let latestSettled=false;
  const latest=f.manager.start([task('latest')]).then(()=>{latestSettled=true;});
  await new Promise(setImmediate);
  assert.equal(cancelledSettled,true);assert.equal(latestSettled,false);assert.equal(f.children.length,1);
  old.emit('exit',0,null);await Promise.all([original,cancelled,latest]);
  assert.equal(f.children.length,2);
  const config=f.children[1].messages.find(m=>m.type==='replace-config');
  assert.deepEqual(config.tasks.map(t=>t.id),['latest']);assert.equal(f.manager.status().state,'running');f.manager.stop();
});

test('stop waits for actual child exit and repeated stop shares ownership promise',async()=>{
 const {EventEmitter}=await import('node:events');const child=new EventEmitter();child.connected=true;child.send=()=>true;child.disconnect=()=>{};child.kill=()=>true;
 const scheduler=subject.createSchedulerProcess({spawn:()=>{queueMicrotask(()=>child.emit('message',{type:'ready'}));return child;},onTrigger:async()=>({id:'unused'})});await scheduler.start([]);
 let settled=false;const stopped=scheduler.stop();assert.equal(typeof stopped?.then,'function');stopped.then(()=>{settled=true;});assert.equal(scheduler.stop(),stopped);await new Promise(setImmediate);assert.equal(settled,false);child.emit('exit',0);await stopped;assert.equal(settled,true);
});
