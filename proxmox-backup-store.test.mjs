import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,stat,readFile,chmod,symlink,link,mkdir,writeFile,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

const metadata={name:'Synthetic target',host:'backup.example.test',port:8007,datastore:'main',namespace:'files',authMethod:'token',tokenId:'fixture@pbs!desktop',fingerprint:''};
const secret='synthetic-private-target-secret';
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'pb-sqlite-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {createStateStore}=await import('./proxmox-backup-store.mjs');
  let now=Date.now();const store=createStateStore({stateDir:join(dir,'state'),clock:()=>now++});await store.init();
  t.after(()=>store.close());
  return {dir,store,createStateStore};
}
const taskBody=targetId=>({name:'Synthetic files',shareId:'fixture',source:'docs',targetId});
const run=(taskId,configurationKey,overrides={})=>({id:randomUUID(),taskId,kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2030-01-01T00:00:00.000Z',finishedAt:'2030-01-01T00:00:01.000Z',configurationKey,...overrides});

test('private target credential persists across reopen but never appears in public projections',async t=>{
  const {store,dir,createStateStore}=await fixture(t);
  const target=await store.createTarget({...metadata,secret});
  const task=await store.createTask(taskBody(target.id));
  assert.equal(target.credentialConfigured,true);assert.equal(task.targetId,target.id);
  assert.equal(Object.hasOwn(task,'connection'),false);
  assert.equal(JSON.stringify([target,task,await store.listTargets(),await store.listTasks()]).includes(secret),false);
  assert.equal((await store.resolveTask(task.id)).secret,secret);
  await store.close();
  const reopened=createStateStore({stateDir:join(dir,'state')});t.after(()=>reopened.close());
  assert.equal((await reopened.resolveTarget(target.id)).secret,secret);
  for(const path of ['state','state/workflow.sqlite'])assert.equal((await stat(join(dir,path))).mode&0o777,path==='state'?0o700:0o600);
});

test('referenced targets cannot be deleted and deleting a task cascades only its runs',async t=>{
  const {store}=await fixture(t),a=await store.createTarget({...metadata,secret}),b=await store.createTarget({...metadata,name:'Other',secret});
  const x=await store.createTask(taskBody(a.id)),y=await store.createTask({...taskBody(b.id),name:'Other task'});
  await store.upsertRun(run(x.id,(await store.resolveTask(x.id)).configurationKey));
  await store.upsertRun(run(y.id,(await store.resolveTask(y.id)).configurationKey));
  await assert.rejects(store.deleteTarget(a.id,a.revision),{code:'target_in_use'});
  await store.deleteTask(x.id,x.expectedRevision);
  assert.equal((await store.listTasks()).length,1);assert.equal((await store.listRuns(y.id)).length,1);
  assert.equal((await store.listTargets()).length,2);
  await store.deleteTarget(a.id,a.revision);assert.equal((await store.listTargets()).length,1);
});

test('target rename keeps current success, execution changes invalidate it and stale versions fail',async t=>{
  const {store}=await fixture(t),a=await store.createTarget({...metadata,secret}),task=await store.createTask(taskBody(a.id));
  const resolved=await store.resolveTask(task.id),r=run(task.id,resolved.configurationKey,{targetId:a.id,targetRevision:a.revision,targetName:a.name,targetSummary:'backup.example.test:8007 · main / files'});
  await store.upsertRun(r);
  const renamed=await store.updateTarget(a.id,{...metadata,name:'Renamed',expectedRevision:a.revision});
  assert.equal((await store.listTasks())[0].state,'succeeded');assert.equal(renamed.executionRevision,a.executionRevision);
  await assert.rejects(store.deleteTarget(a.id,a.revision),{code:'target_changed'});
  const changed=await store.updateTarget(a.id,{...metadata,name:'Renamed',host:'other.example.test',expectedRevision:renamed.revision});
  assert.equal((await store.listTasks())[0].state,'idle');assert(changed.executionRevision>renamed.executionRevision);
  assert.equal((await store.listRuns(task.id))[0].targetName,'Synthetic target');
  assert.equal((await store.resolveTask(task.id)).secret,secret);
});

test('deleting the latest matching run recomputes the task result and preserves target credentials',async t=>{
  const {store}=await fixture(t),a=await store.createTarget({...metadata,secret}),task=await store.createTask(taskBody(a.id));
  const key=(await store.resolveTask(task.id)).configurationKey,first=run(task.id,key),second=run(task.id,key,{state:'failed',detail:'cli_failed',startedAt:'2030-01-02T00:00:00.000Z',finishedAt:'2030-01-02T00:00:01.000Z'});
  await store.upsertRun(first);await store.upsertRun(second);assert.equal((await store.listTasks())[0].state,'failed');
  await store.deleteRun(task.id,second.id,(await store.listTasks())[0].expectedRevision);
  assert.equal((await store.listTasks())[0].lastRun.id,first.id);
  await store.deleteRun(task.id,first.id,(await store.listTasks())[0].expectedRevision);
  assert.equal((await store.listTasks())[0].state,'idle');assert.equal((await store.resolveTarget(a.id)).secret,secret);
});

test('validation and missing references roll back without changing the store',async t=>{
  const {store}=await fixture(t),a=await store.createTarget({...metadata,name:"x'); DELETE FROM targets;--",secret});
  await assert.rejects(store.createTask(taskBody(randomUUID())),{code:'target_not_found'});
  await assert.rejects(store.updateTarget(a.id,{...metadata,authMethod:'password',tokenId:undefined,username:'fixture@pbs',expectedRevision:a.revision}),{code:'credential_missing'});
  assert.equal((await store.listTargets())[0].name,"x'); DELETE FROM targets;--");assert.equal((await store.resolveTarget(a.id)).secret,secret);
});

test('private database refuses exposed modes and symbolic or hard links',async t=>{
  const {store,dir,createStateStore}=await fixture(t);await store.close();
  const file=join(dir,'state/workflow.sqlite');await chmod(file,0o644);
  await assert.rejects(createStateStore({stateDir:join(dir,'state')}).init(),{code:'storage_unavailable'});
  await chmod(file,0o600);await link(file,join(dir,'db-copy'));
  await assert.rejects(createStateStore({stateDir:join(dir,'state')}).init(),{code:'storage_unavailable'});
  await rm(join(dir,'db-copy'));await rm(file);await symlink(join(dir,'outside'),file);
  await assert.rejects(createStateStore({stateDir:join(dir,'state')}).init(),{code:'storage_unavailable'});
});


test('database replacement, disappearance and exposed rollback journals fail closed',async t=>{
  const {store,dir}=await fixture(t),file=join(dir,'state/workflow.sqlite');
  await writeFile(file+'-journal','synthetic',{mode:0o644});await chmod(file+'-journal',0o644);
  await assert.rejects(store.listTargets(),{code:'storage_unavailable'});
  await rm(file+'-journal');
  await rename(file,file+'.original');
  await assert.rejects(store.listTargets(),{code:'storage_unavailable'});
  await writeFile(file,await readFile(file+'.original'),{mode:0o600});
  await assert.rejects(store.listTargets(),{code:'storage_unavailable'});
});

test('unsupported SQLite schema is rejected without resetting data',async t=>{
  const {store,dir,createStateStore}=await fixture(t),file=join(dir,'state/workflow.sqlite');await store.close();
  const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(file);db.exec('PRAGMA user_version=99');db.close();
  const before=await readFile(file);
  await assert.rejects(createStateStore({stateDir:join(dir,'state')}).init(),{code:'storage_unavailable'});
  assert.deepEqual(await readFile(file),before);
});

test('directory identity replacement cannot redirect writes',async t=>{
  const {store,dir}=await fixture(t);await rename(join(dir,'state'),join(dir,'original'));
  await mkdir(join(dir,'state'),{mode:0o700});
  await assert.rejects(store.createTarget({...metadata,secret}),{code:'storage_unavailable'});
});

test('private SQLite denies an independent uid', {skip:process.platform!=='linux'?'Independent uid permission probe requires isolated Linux':process.getuid()!==0?'Independent UID probe requires an isolated root test runner; sudo is not used':false},async t=>{
  const {store,dir}=await fixture(t);await store.createTarget({...metadata,secret});
  await chmod(dir,0o755);
  const {spawnSync}=await import('node:child_process');
  const args=['-e','require("fs").readFileSync(process.argv[1])',join(dir,'state/workflow.sqlite')];
  const probe=spawnSync(process.execPath,args,{uid:65534,gid:65534,encoding:'utf8'});
  if(probe.error&&['EPERM','EACCES'].includes(probe.error.code))return t.skip('Independent UID child cannot be launched in this test runner: '+probe.error.code);
  assert.ifError(probe.error);assert.equal(probe.signal,null);assert.notEqual(probe.status,0);assert.match(probe.stderr,/EACCES/);
});

test('returning to a previous source does not revive a historical successful configuration',async t=>{
 const {store}=await fixture(t),a=await store.createTarget({...metadata,secret}),task=await store.createTask(taskBody(a.id));
 await store.upsertRun(run(task.id,(await store.resolveTask(task.id)).configurationKey));
 let changed=await store.updateTask(task.id,{...taskBody(a.id),source:'other',expectedRevision:task.expectedRevision});
 changed=await store.updateTask(task.id,{...taskBody(a.id),expectedRevision:changed.expectedRevision});assert.equal(changed.state,'idle');assert.equal(changed.lastRun,undefined);
});
test('public list and stale metadata queries do not select stored plaintext secrets',async t=>{
 const {store}=await fixture(t),a=await store.createTarget({...metadata,secret});await store.createTask(taskBody(a.id));
 const {DatabaseSync}=await import('node:sqlite'),prepare=DatabaseSync.prototype.prepare,queries=[];
 DatabaseSync.prototype.prepare=function(sql){queries.push(sql);return prepare.call(this,sql);};
 try{await store.listTasks();await store.listTargets();}finally{DatabaseSync.prototype.prepare=prepare;}
 for(const q of queries.filter(q=>/FROM targets/i.test(q))){assert(!/SELECT\s+\*/i.test(q));assert(!/[, ]secret[, ]/i.test(q.replace(/secret IS NOT NULL/g,'')));}
});

test('typed tasks persist canonical config and trusted creator without accepting identity from body',async t=>{
 const {store,dir,createStateStore}=await fixture(t),a=await store.createTarget({...metadata,secret});
 const backup=await store.createTask({name:'Typed',type:'backup',targetId:a.id,config:{shareId:'fixture',source:'docs'},execution:{timeoutSeconds:60,overlapPolicy:'replace'}},{creatorUid:0});
 assert.equal(backup.type,'backup');assert.equal(backup.executionUid,0);assert.equal(backup.config.backupId,'gui-'+backup.id);
 const updated=await store.updateTask(backup.id,{name:'Renamed',targetId:a.id,config:{shareId:'fixture',source:'docs'},expectedRevision:backup.expectedRevision});assert.deepEqual(updated.execution,{timeoutSeconds:60,overlapPolicy:'replace'});assert.equal(updated.config.backupId,backup.config.backupId);
 await assert.rejects(store.createTask({name:'Bad',type:'backup',targetId:a.id,config:{shareId:'fixture',source:''},executionUid:1000}),{code:'invalid_task'});
 const restore=await store.createTask({name:'Restore',type:'restore',targetId:a.id,config:{snapshot:'host/gui-'+backup.id+'/2030-01-01T00:00:00Z',archive:'data.pxar',destinationShareId:'fixture',destination:'restore'}});assert.equal(restore.schedule,null);assert.equal(restore.executionUid,null);
 await assert.rejects(store.upsertRun(run(backup.id,null,{kind:'restore'})),{code:'invalid_run'});
 await store.close();const db=new (await import('node:sqlite')).DatabaseSync(join(dir,'state/workflow.sqlite'));assert.equal(db.prepare('PRAGMA user_version').get().user_version,2);const cols=db.prepare('PRAGMA table_info(tasks)').all().map(x=>x.name);assert(!cols.includes('source'));assert(!cols.includes('manual_at'));db.close();
 const reopened=createStateStore({stateDir:join(dir,'state')});t.after(()=>reopened.close());assert.equal((await reopened.listTasks()).find(x=>x.id===backup.id).executionUid,0);
});

test('bridge updates preserve original acceptance sequence and deadline and reject forged legacy',async t=>{
 const {store}=await fixture(t),a=await store.createTarget({...metadata,secret}),task=await store.createTask(taskBody(a.id)),key=(await store.resolveTask(task.id)).configurationKey;
 const input=run(task.id,key,{state:'running',finishedAt:undefined});const first=await store.upsertRun(input),last=await store.upsertRun({...input,state:'succeeded',finishedAt:'2030-01-01T00:00:01.000Z'});
 assert.equal(last.requestSeq,first.requestSeq);assert.equal(last.requestedAt,first.requestedAt);assert.equal(last.deadlineAt,first.deadlineAt);
 await assert.rejects(store.upsertRun({...last,recordOrigin:'legacy'}),{code:'invalid_run'});
});

test('canonical schedule enables without a manual success and rejects invalid stored metadata',async t=>{
 const {store,dir,createStateStore}=await fixture(t),a=await store.createTarget({...metadata,secret}),task=await store.createTask({type:'backup',name:'Typed',targetId:a.id,config:{shareId:'fixture',source:''}});
 const schedule={enabled:true,mode:'cron',timeZone:'UTC',expression:'0 2 * * *'};const saved=await store.saveSchedule(task.id,schedule,{executionUid:0});assert.equal(saved.schedule.enabled,true);assert.equal(saved.executionUid,0);
 await store.close();const db=new (await import('node:sqlite')).DatabaseSync(join(dir,'state/workflow.sqlite'));db.prepare('UPDATE tasks SET schedule=?').run('{"enabled":true,"mode":"cron","timeZone":"invalid","expression":"0 2 * * *"}');db.close();
 const reopened=createStateStore({stateDir:join(dir,'state')});t.after(()=>reopened.close());await assert.rejects(reopened.init(),{code:'storage_unavailable'});
});

test('native queued and running requests recover once on reopen without identity inference',async t=>{
 const {store,dir,createStateStore}=await fixture(t),a=await store.createTarget({...metadata,secret}),task=await store.createTask(taskBody(a.id));
 const base={taskId:task.id,kind:'backup',trigger:'manual',requestSeq:10,recordOrigin:'native',requestedAt:'2030-01-01T00:00:00.000Z',deadlineAt:'2030-01-01T00:30:00.000Z',executionUid:null,triggeredByUid:null};
 const queued=await store.upsertRun({...base,id:randomUUID(),state:'queued',startedAt:null});const running=await store.upsertRun({...base,id:randomUUID(),requestSeq:11,state:'running',startedAt:'2030-01-01T00:00:00.000Z'});await store.close();
 const reopened=createStateStore({stateDir:join(dir,'state'),clock:()=>Date.parse('2030-01-01T01:00:00Z')});await reopened.init();const runs=await reopened.listRuns(task.id);assert.equal(runs.find(x=>x.id===queued.id).state,'cancelled');assert.equal(runs.find(x=>x.id===running.id).state,'interrupted');assert.equal(runs.find(x=>x.id===queued.id).startedAt,null);assert.equal(runs[0].executionUid,null);await reopened.close();
 const again=createStateStore({stateDir:join(dir,'state')});t.after(()=>again.close());assert.deepEqual(await again.listRuns(task.id),runs);
});

test('corrupt canonical config cannot expose hidden credentials through read projections',async t=>{
 const {store,dir,createStateStore}=await fixture(t),a=await store.createTarget({...metadata,secret}),task=await store.createTask(taskBody(a.id));await store.close();
 const db=new (await import('node:sqlite')).DatabaseSync(join(dir,'state/workflow.sqlite'));db.prepare('UPDATE tasks SET config=? WHERE id=?').run(JSON.stringify({...task.config,secret:'synthetic-hidden-secret'}),task.id);db.close();
 const reopened=createStateStore({stateDir:join(dir,'state')});t.after(()=>reopened.close());await assert.rejects(reopened.init(),{code:'storage_unavailable'});
});

test('editing enabled task and target execution settings preserves the schedule and advances execution versions',async t=>{
 const {store}=await fixture(t),a=await store.createTarget({...metadata,secret});
 const task=await store.createTask({name:'Enabled',type:'backup',targetId:a.id,config:{shareId:'fixture',source:'docs'}});
 const schedule={enabled:true,mode:'simple',timeZone:'Asia/Shanghai',simple:{frequency:'weekly',time:'02:30',weekDays:[1,5]}};
 await store.saveSchedule(task.id,schedule,{executionUid:0});let current=(await store.listTasks({canonical:true}))[0],key=(await store.resolveTask(task.id)).configurationKey;
 const scheduleRevision=current.scheduleRevision;
 for(const patch of [{config:{shareId:'fixture',source:'changed'}},{execution:{timeoutSeconds:60,overlapPolicy:'replace'}}]){
  const before=current;await store.updateTask(task.id,{name:current.name,targetId:current.targetId,config:{shareId:current.config.shareId,source:current.config.source},...patch,expectedRevision:current.expectedRevision});current=(await store.listTasks({canonical:true}))[0];
  assert.deepEqual(current.schedule,schedule);assert.equal(current.scheduleRevision,scheduleRevision);assert.equal(current.revision,before.revision+1);assert.equal(current.executionRevision,before.executionRevision+1);
  const next=(await store.resolveTask(task.id)).configurationKey;assert.notEqual(next,key);key=next;
 }
 let target=a;
 for(const patch of [{host:'changed.example.test'},{secret:'synthetic-rotated-secret'}]){
  const before=target;target=await store.updateTarget(a.id,{...metadata,host:target.host,...patch,expectedRevision:target.revision});current=(await store.listTasks({canonical:true}))[0];
  assert.deepEqual(current.schedule,schedule);assert.equal(current.scheduleRevision,scheduleRevision);assert.equal(target.revision,before.revision+1);assert.equal(target.executionRevision,before.executionRevision+1);
  const next=(await store.resolveTask(task.id)).configurationKey;assert.notEqual(next,key);key=next;
 }
});

test('target connection and credential edits keep referenced enabled schedules',async t=>{
 for(const patch of [{host:'changed.example.test'},{secret:'synthetic-rotated-secret'}])await t.test(Object.keys(patch)[0],async t=>{
  const {store}=await fixture(t),target=await store.createTarget({...metadata,secret}),task=await store.createTask(taskBody(target.id));const schedule={enabled:true,mode:'cron',timeZone:'UTC',expression:'0 2 * * *'};
  await store.saveSchedule(task.id,schedule,{executionUid:0});const before=(await store.listTasks({canonical:true}))[0];const updated=await store.updateTarget(target.id,{...metadata,...patch,expectedRevision:target.revision}),after=(await store.listTasks({canonical:true}))[0];
  assert.deepEqual(after.schedule,schedule);assert.equal(after.scheduleRevision,before.scheduleRevision);assert.equal(updated.executionRevision,target.executionRevision+1);assert.notEqual(after.expectedRevision,before.expectedRevision);
 });
});

test('public activeRuns retains earlier and old-configuration active runs independently of latest skipped and revision',async t=>{
 const {store}=await fixture(t),target=await store.createTarget({...metadata,secret});
 const task=await store.createTask(taskBody(target.id)),key=(await store.resolveTask(task.id)).configurationKey;
 const active=run(task.id,key,{state:'running',finishedAt:null});await store.upsertRun(active);
 await store.upsertRun(run(task.id,key,{state:'skipped',startedAt:null,requestedAt:'2030-01-02T00:00:00.000Z'}));
 let view=(await store.listTasks())[0];assert.equal(view.lastRun.state,'skipped');assert.deepEqual(view.activeRuns.map(r=>r.id),[active.id]);assert.equal(view.expectedRevision,task.expectedRevision);assert.equal((await store.resolveTask(task.id)).configurationKey,key);assert(!JSON.stringify(view).includes(secret));
 const updated=await store.updateTask(task.id,{...taskBody(target.id),source:'changed',expectedRevision:view.expectedRevision});
 const updatedKey=(await store.resolveTask(task.id)).configurationKey;view=(await store.listTasks())[0];assert.equal(view.activeRuns[0].configurationKey,key);assert.equal(view.expectedRevision,updated.expectedRevision);
 await store.upsertRun({...active,state:'succeeded',finishedAt:'2030-01-01T00:00:02.000Z'});
 view=(await store.listTasks())[0];assert.deepEqual(view.activeRuns,[]);assert.equal(view.expectedRevision,updated.expectedRevision);assert.equal((await store.resolveTask(task.id)).configurationKey,updatedKey);
});
