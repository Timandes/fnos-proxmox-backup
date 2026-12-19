import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, rm,access,chmod,symlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {fixture} from './test-fixtures/workflow.mjs';
import {createTask,updateTask,publicState,seedRun,appRows,alterTasks} from './test-fixtures/state.mjs';
import {createWorkflow} from './proxmox-backup-workflow.mjs';
import fsDefault from 'node:fs/promises';

const connection = {host:'backup.example.com',port:8007,datastore:'example',namespace:'test',authMethod:'token',tokenId:'tester@pbs!gui',fingerprint:'AB:'.repeat(31)+'CD'};
const secret = 'synthetic-one-operation-secret';
const linux = {skip:process.platform !== 'linux' ? 'Descriptor-anchored workflow requires Linux.' : false};

test('stale task configuration is rejected before credentials, CLI calls, or metadata writes',async t=>{
  const f=await fixture(t);const body={name:'Original',shareId:'share-test',source:'',connection};
  const task=await createTask(f.workflow,body);
  const expectedRevision=task.expectedRevision;
  const fresh=await updateTask(f.workflow,task.id,{...body,connection:{...connection,host:'changed.example.com'}});
  for(const method of ['backup','snapshots','restore'])await assert.rejects(f.workflow[method](1000,task.id,{expectedRevision,...(method==='restore'?{snapshot:'host/'+task.backupId+'/2026-12-06T00:00:00Z',archive:'data.pxar',shareId:'share-test',destination:'new-copy'}:{})}),{code:'task_changed',status:409});
  await assert.rejects(updateTask(f.workflow,task.id,{...body,expectedRevision}),{code:'task_changed',status:409});
  await assert.rejects(f.workflow.configureSchedule(1000,task.id,{enabled:true,time:'02:00',timeZone:'UTC',secret,expectedRevision}),{code:'task_changed',status:409});
  assert.deepEqual(await f.workflow.list(),[fresh]);assert.deepEqual(await f.workflow.runs(task.id),[]);
  await assert.rejects(access(join(f.store,'last-argv.json')));
});


test('task persistence never stores credentials and missing workflow configuration fails closed',async(t)=>{
  const f=await fixture(t);
  const task=await createTask(f.workflow,{name:'Synthetic files',shareId:'share-test',source:'',connection});
  assert.equal(task.state,'idle'); assert.match(task.backupId,/^gui-/);
  const stored=await Promise.resolve(JSON.stringify(await publicState(f.stateDir)));
  assert(!stored.includes(secret)); assert(!stored.includes('"secret"'));
  await assert.rejects(f.workflow.create(1000,{name:'Bad',shareId:'share-test',source:'',targetId:task.targetId,secret}),{code:'invalid_task'});
  await assert.rejects(createWorkflow({cliPath:f.cliPath,shares:f.shares}).list(),{code:'workflow_unavailable'});
});

test('daily schedules default off and production refuses unsafe credential setup',async(t)=>{
  const f=await fixture(t);
  const task=await createTask(f.workflow,{name:'Off by default',shareId:'share-test',source:'',connection});
  assert.deepEqual(task.schedule,{enabled:false});
  assert.equal((await f.workflow.scheduling()).available,false);
  await assert.rejects(f.workflow.configureSchedule(1000,task.id,{enabled:true,time:'02:00',timeZone:'UTC',secret}),{code:'manual_backup_required'});
  assert.deepEqual(await f.workflow.runs(task.id),[]);
  await f.workflow.configureSchedule(1000,task.id,{enabled:false});
  assert.deepEqual((await f.workflow.list())[0].schedule,{enabled:false});
});

test('stored v2 metadata rejects nonboolean schedules, legacy extras, invalid identity and corrupt config',async(t)=>{
  const f=await fixture(t);
  await createTask(f.workflow,{name:'Stored data validation',shareId:'share-test',source:'',connection});
  const original=appRows(f.stateDir)[0][0];
  const {DatabaseSync}=await import('node:sqlite');
  for(const patch of [
    {schedule:JSON.stringify({enabled:'false',mode:'simple',timeZone:'UTC',simple:{frequency:'daily',time:'02:00'}})},
    {schedule:JSON.stringify({enabled:false,secret:'not allowed'})},
    {schedule:JSON.stringify({enabled:true,mode:'simple',timeZone:'UTC',simple:{frequency:'daily',time:'02:00'},ownerUid:1000,nextRunAt:2030})},
    {execution_uid:-1},
    {config:JSON.stringify({...JSON.parse(original.config),source:'../escape'})}
  ]){
    const db=new DatabaseSync(join(f.stateDir,'workflow.sqlite'));try{db.exec('PRAGMA ignore_check_constraints=ON');db.prepare('UPDATE tasks SET schedule=?,execution_uid=?,config=?').run(original.schedule,original.execution_uid,original.config);for(const [key,value] of Object.entries(patch))db.prepare('UPDATE tasks SET '+key+'=?').run(value);}finally{db.close();}
    const reopened=createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares});
    await assert.rejects(reopened.list(),{code:'storage_unavailable'});await reopened.close();
  }
});

test('manual and simulated-time scheduled backups share history and recheck credentials and authorization',linux,async(t)=>{
  const {createCredentialVault}=await import('./proxmox-backup-credentials.mjs');
  let now=Date.UTC(2030,0,1),admin=true,scope=true;
  const f=await fixture(t);
  await writeFile(join(f.root,'file.txt'),'scheduled synthetic');
  const credentials=createCredentialVault({stateDir:join(f.dir,'vault'),keyProvider:async()=>Buffer.alloc(32,7),verifyTokenScope:async()=>scope});
  const make=()=>createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares,ensureCli:async()=>true,clock:()=>now,credentials,authorizeScheduled:async()=>admin});
  const workflow=make();
  const task=await createTask(workflow,{name:'Daily',shareId:'share-test',source:'',connection});
  await workflow.backup(1000,task.id,{});
  const enabled=await workflow.configureSchedule(1000,task.id,{enabled:true,time:'00:01',timeZone:'UTC',secret});
  assert.equal(enabled.schedule.nextRunAt,'2030-01-01T00:01:00.000Z');
  await workflow.tick();assert.equal((await workflow.runs(task.id)).length,1);
  now+=60000;await workflow.tick();
  const rows=await workflow.runs(task.id);
  assert.equal(rows.length,2);assert.equal(rows[0].trigger,'schedule');assert.equal(rows[0].state,'succeeded');
  assert.equal(rows[1].trigger,'manual');
  assert(!JSON.stringify(await workflow.list()).includes(secret));
  assert(!(await Promise.resolve(JSON.stringify(appRows(f.stateDir)[1]))).includes(secret));
  now+=86400000;admin=false;await workflow.tick();
  assert.equal((await workflow.runs(task.id))[0].detail,'authorization_required');
  assert.equal((await workflow.list())[0].schedule.enabled,false);
  admin=true;
  await workflow.configureSchedule(1000,task.id,{enabled:true,time:'00:02',timeZone:'UTC',secret});
  now+=5*60000;
  const restarted=make();await restarted.tick();
  assert.equal((await restarted.runs(task.id))[0].detail,'schedule_missed');
  assert.equal((await restarted.list())[0].schedule.nextRunAt,'2030-01-03T00:02:00.000Z');
  scope=false;
  now=Date.UTC(2030,0,3,0,2);await restarted.tick();
  assert.equal((await restarted.list())[0].schedule.enabled,false);
  assert.equal((await restarted.runs(task.id))[0].detail,'token_scope_unverified');
});

test('two synthetic files complete backup, scoped snapshot and new-directory restore with equal SHA-256',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha.txt'),'alpha\n'); await writeFile(join(f.root,'beta.bin'),Buffer.from([0,1,2,255]));
  const task=await createTask(f.workflow,{name:'Synthetic files',shareId:'share-test',source:'',connection});
  const backup=await f.workflow.backup(1000,task.id,{}); assert.equal(backup.state,'succeeded');
  const snapshots=await f.workflow.snapshots(1000,task.id,{});
  assert.equal(snapshots.length,1); assert.deepEqual(snapshots[0].archives,['data.pxar']);
  const restored=await f.workflow.restore(1000,task.id,{snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'});
  assert.equal(restored.state,'succeeded');
  for(const name of ['alpha.txt','beta.bin']){
    const hash=b=>createHash('sha256').update(b).digest('hex');
    assert.equal(hash(await readFile(join(f.root,'restored',name))),hash(await readFile(join(f.root,name))));
  }
  const stored=await Promise.resolve(JSON.stringify(await publicState(f.stateDir)));
  assert(!stored.includes(secret)); assert(!JSON.stringify(await f.workflow.list()).includes(secret));
  assert(!String(await readFile(join(f.store,'last-argv.json'))).includes(secret));
  await assert.rejects(f.workflow.restore(1000,task.id,{snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'}),{code:'target_exists'});
});

test('existing saved tasks can be edited and reloaded without changing identity or persisting credentials',async(t)=>{
  const f=await fixture(t);
  const original=await createTask(f.workflow,{name:'Original',shareId:'share-test',source:'',connection});
  await seedRun(f.stateDir,original.id,{id:'11111111-1111-4111-8111-111111111111',kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2026-01-01T00:00:00.000Z',finishedAt:'2026-01-01T00:00:01.000Z'});
  const loaded=createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares,ensureCli:async()=>true});
  const body={name:'Renamed',shareId:'share-test',source:'',connection};
  const renamed=await updateTask(loaded,original.id,body);
  assert.equal(renamed.id,original.id);assert.equal(renamed.backupId,original.backupId);
  assert.equal(renamed.state,'succeeded');assert.equal(renamed.lastRun.id,'11111111-1111-4111-8111-111111111111');
  const changed=await updateTask(loaded,original.id,{...body,source:'new-source',connection:{...connection,namespace:'new/scope'}});
  assert.equal(changed.state,'idle');assert.equal(changed.lastRun,undefined);
  assert.equal(changed.source,'new-source');assert.equal((await loaded.targets()).find(a=>a.id===changed.targetId).namespace,'new/scope');
  assert.equal(changed.backupId,original.backupId);
  const restarted=createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares,ensureCli:async()=>true});
  assert.deepEqual(await restarted.list(),[changed]);
  const stored=await Promise.resolve(JSON.stringify(await publicState(f.stateDir)));
  assert(!stored.includes(secret));assert(!stored.includes('"secret"'));
});

test('invalid, unauthorized and secret-bearing edits leave saved task unchanged',async(t)=>{
  const f=await fixture(t);
  const body={name:'Original',shareId:'share-test',source:'',connection};
  const original=await createTask(f.workflow,body);
  for(const fields of [{id:'injected'},{backupId:'other'},{state:'succeeded'},{lastRun:{}},{secret},{connection:{...connection,secret}},{name:'\n'},{source:'../escape'},{source:'/etc'},{source:'a\\b'},{connection:{...connection,namespace:'../other'}},{shareId:'ungranted'}]){
    await assert.rejects(f.workflow.update(1000,original.id,{name:body.name,shareId:body.shareId,source:body.source,targetId:original.targetId,...fields}));
    assert.deepEqual(await f.workflow.list(),[original]);
  }
  await assert.rejects(updateTask(f.workflow,'00000000-0000-4000-8000-000000000000',body),{code:'task_not_found'});
  f.revoke();
  await assert.rejects(f.workflow.update(1000,original.id,{name:'Denied',shareId:body.shareId,source:body.source,targetId:original.targetId}),{code:'authorization_required'});
  assert.deepEqual(await f.workflow.list(),[original]);
  assert.deepEqual(JSON.parse(await Promise.resolve(JSON.stringify(await publicState(f.stateDir)))),[original]);
});

test('failed edit persistence leaves both the current task and disk state unchanged',{skip:process.getuid?.()===0},async(t)=>{
  const f=await fixture(t);
  const body={name:'Original',shareId:'share-test',source:'',connection};
  const original=await createTask(f.workflow,body);
  await chmod(f.stateDir,0o500);
  try{
    await assert.rejects(updateTask(f.workflow,original.id,{...body,name:'Unsaved'}),{code:'storage_unavailable'});
    await chmod(f.stateDir,0o700);
    assert.deepEqual(await f.workflow.list(),[original]);
    assert.deepEqual(JSON.parse(await Promise.resolve(JSON.stringify(await publicState(f.stateDir)))),[original]);
  }finally{await chmod(f.stateDir,0o700);}
});

test('old and edited tasks run with the saved source and scope and recheck file boundaries',linux,async(t)=>{
  const f=await fixture(t);
  await mkdir(join(f.root,'old'));await mkdir(join(f.root,'new'));
  await writeFile(join(f.root,'old','file.txt'),'old source');
  await writeFile(join(f.root,'new','file.txt'),'new source');
  const body={name:'Existing saved task',shareId:'share-test',source:'old',connection};
  const task=await createTask(f.workflow,body);
  const reopen=()=>createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares,ensureCli:async()=>true});
  const old=reopen();
  assert.equal((await old.backup(1000,task.id,{})).state,'succeeded');
  assert.equal(await readFile(join(f.store,task.backupId,'files','file.txt'),'utf8'),'old source');
  await updateTask(old,task.id,{...body,source:'new',connection:{...connection,namespace:'edited/scope'}});
  const edited=reopen();
  await assert.rejects(edited.backup(1000,task.id,{namespace:'injected'}),{code:'invalid_task'});
  assert.equal((await edited.backup(1000,task.id,{})).state,'succeeded');
  assert.equal(await readFile(join(f.store,task.backupId,'files','file.txt'),'utf8'),'new source');
  const args=JSON.parse(await readFile(join(f.store,'last-argv.json'),'utf8'));
  assert.equal(args[args.indexOf('--ns')+1],'edited/scope');
  await symlink(f.dir,join(f.root,'escape'));
  await updateTask(edited,task.id,{...body,source:'escape'});
  await assert.rejects(edited.backup(1000,task.id,{}),{code:'unsafe_path'});
  assert.equal((await edited.list())[0].state,'failed');
});

test('restore succeeds under search-only state ancestors without widening their permissions',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha.txt'),'search-only restore\n');
  const task=await createTask(f.workflow,{name:'Search-only state',shareId:'share-test',source:'',connection});
  await f.workflow.backup(1000,task.id,{});
  const snapshots=await f.workflow.snapshots(1000,task.id,{});
  await writeFile(join(f.store,'strict-target-ancestors'),'1');
  await chmod(f.dir,0o111);
  try{
    const run=await f.workflow.restore(1000,task.id,{snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'});
    assert.equal(run.state,'succeeded');
    assert.equal(await readFile(join(f.root,'restored','alpha.txt'),'utf8'),'search-only restore\n');
    const {stat}=await import('node:fs/promises');
    assert.equal((await stat(f.dir)).mode&0o777,0o111);
  }finally{await chmod(f.dir,0o700);}
});

test('revoked grants, traversal and caller-supplied task fields are rejected',async(t)=>{
  const f=await fixture(t);
  for(const source of ['../escape','/etc','a/../b','a\\b']) await assert.rejects(createTask(f.workflow,{name:'Bad',shareId:'share-test',source,connection}));
  await assert.rejects(createTask(f.workflow,{name:'Bad',shareId:'share-test',source:'',connection,id:'injected'}),{code:'invalid_task'});
  const task=await createTask(f.workflow,{name:'Synthetic',shareId:'share-test',source:'',connection});
  f.revoke();
  await assert.rejects(f.workflow.backup(1000,task.id,{}),{code:'authorization_required'});
  assert.equal((await f.workflow.list())[0].state,'failed');
});

test('CLI failure is recorded safely; forged snapshots and archives cannot be restored',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha.txt'),'alpha');
  const task=await createTask(f.workflow,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await writeFile(join(f.store,'fail'),'1');
  await assert.rejects(f.workflow.backup(1000,task.id,{}),error=>error.code==='cli_failed'&&!String(error).includes(secret));
  assert.equal((await f.workflow.list())[0].state,'failed');
  await rm(join(f.store,'fail')); await f.workflow.backup(1000,task.id,{});
  const snapshots=await f.workflow.snapshots(1000,task.id,{});
  await assert.rejects(f.workflow.restore(1000,task.id,{snapshot:'host/other/2026-01-01T00:00:00Z',archive:'data.pxar',shareId:'share-test',destination:'bad'}),{code:'snapshot_not_allowed'});
  await assert.rejects(f.workflow.restore(1000,task.id,{snapshot:snapshots[0].snapshot,archive:'etc.pxar',shareId:'share-test',destination:'bad'}),{code:'archive_not_allowed'});
  f.denyWrite();
  await assert.rejects(f.workflow.restore(1000,task.id,{snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'denied'}),{code:'authorization_required'});
});

test('restart marks a persisted running operation interrupted instead of succeeded',async(t)=>{
  const f=await fixture(t);
  const task=await createTask(f.workflow,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await seedRun(f.stateDir,task.id,{id:'11111111-1111-4111-8111-111111111111',kind:'backup',trigger:'manual',state:'running',startedAt:'2026-01-01T00:00:00.000Z'});
  const fresh=createWorkflow({stateDir:f.stateDir,shares:f.shares,cliPath:f.cliPath,ensureCli:async()=>true});
  assert.equal((await fresh.list())[0].state,'interrupted');
  assert.equal((await fresh.list())[0].lastRun.detail,'operation_interrupted');
});

test('concurrent operations are rejected and an aborted operation is never recorded as success',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha'),'alpha');
  const task=await createTask(f.workflow,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await writeFile(join(f.store,'hold'),'1');
  const pending=f.workflow.backup(1000,task.id,{});
  while((await f.workflow.list())[0].state!=='running')await delay(5);
  await assert.rejects(f.workflow.snapshots(1000,task.id,{}),{code:'operation_busy'});
  await assert.rejects(updateTask(f.workflow,task.id,{name:'Busy edit',shareId:'share-test',source:'',connection}),{code:'operation_busy'});
  await rm(join(f.store,'hold'));await pending;
  const controller=new AbortController();controller.abort();
  await assert.rejects(f.workflow.backup(1000,task.id,{},controller.signal),{code:'operation_interrupted'});
  assert.equal((await f.workflow.list())[0].state,'interrupted');
});

test('CLI restore larger than 64 MiB completes and publishes safely',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha'),'alpha');
  const task=await createTask(f.workflow,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await f.workflow.backup(1000,task.id,{});
  const snapshots=await f.workflow.snapshots(1000,task.id,{});
  await writeFile(join(f.store,'oversize-restore'),'1');
  await f.workflow.restore(1000,task.id,{snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'oversize'});
  const {stat}=await import('node:fs/promises');assert.equal((await stat(join(f.root,'oversize/oversize'))).size,67108865);
  await access(join(f.store,'oversize-completed'));
});

test('CLI restore is stopped on exhausted staging space and records a redacted failure',linux,async t=>{
 const f=await fixture(t);await writeFile(join(f.root,'alpha'),'alpha');
 const task=await createTask(f.workflow,{name:'Space monitor',shareId:'share-test',source:'',connection});
 await f.workflow.backup(1000,task.id,{});const snapshots=await f.workflow.snapshots(1000,task.id,{});
 await writeFile(join(f.store,'oversize-restore'),'1');
 const original=fsDefault.statfs;
 t.mock.method(fsDefault,'statfs',async(p,o)=>{
  const info=await original(p,o);
  const used=await fsDefault.stat(join(p,'payload/oversize')).catch(()=>({size:0}));
  return used.size>0?{...info,bavail:0n}:info;
 });
 await assert.rejects(f.workflow.restore(1000,task.id,{snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'no-space'}),{code:'insufficient_space',status:507});
 await assert.rejects(access(join(f.root,'no-space')),{code:'ENOENT'});
 await assert.rejects(access(join(f.store,'oversize-completed')),{code:'ENOENT'});
 assert.deepEqual((await fsDefault.readdir(f.stateDir)).filter(n=>n.startsWith('pb-work-')),[]);
 const runs=await f.workflow.runs(task.id);assert.equal(runs[0].detail,'insufficient_space');assert(!JSON.stringify(runs).includes(secret));
});

test('cancelling after large source copying begins promptly cleans staging and records interruption',linux,async t=>{
 const f=await fixture(t),controller=new AbortController();await writeFile(join(f.root,'large'),Buffer.alloc(3*1024*1024,7));
 const task=await createTask(f.workflow,{name:'Cancel copy',shareId:'share-test',source:'',connection}),original=fsDefault.statfs;
 let afterCancelChecks=0;
 t.mock.method(fsDefault,'statfs',async(p,o)=>{
  const info=await original(p,o),written=await fsDefault.stat(join(p,'large')).catch(()=>({size:0}));
  if(written.size>0){if(controller.signal.aborted)afterCancelChecks++;controller.abort();}return info;
 });
 await assert.rejects(f.workflow.backup(1000,task.id,{},controller.signal),{code:'operation_interrupted'});
 assert.equal(afterCancelChecks,0,'copying must stop at the next chunk, before another space-check budget');
 assert.equal((await f.workflow.runs(task.id))[0].state,'interrupted');
 assert.deepEqual((await fsDefault.readdir(f.stateDir)).filter(n=>n.startsWith('pb-work-')),[]);
 await assert.rejects(access(join(f.store,'snapshot.json')),{code:'ENOENT'});
});
