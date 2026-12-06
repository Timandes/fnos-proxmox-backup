import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, rm,access,chmod,symlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createWorkflow} from './proxmox-backup-workflow.mjs';

const connection = {host:'backup.example.com',port:8007,datastore:'example',namespace:'test',authMethod:'token',tokenId:'tester@pbs!gui',fingerprint:'AB:'.repeat(31)+'CD'};
const secret = 'synthetic-one-operation-secret';
const linux = {skip:process.platform !== 'linux' ? 'Descriptor-anchored workflow requires Linux.' : false};

test('stale task configuration is rejected before credentials, CLI calls, or metadata writes',async t=>{
  const f=await fixture(t);const body={name:'Original',shareId:'share-test',source:'',connection};
  const task=await f.workflow.create(1000,body);
  const expectedRevision=createHash('sha256').update(JSON.stringify([task.id,task.name,task.shareId,task.source,connection.host,connection.port,connection.datastore,connection.namespace,connection.authMethod,connection.tokenId,undefined,connection.fingerprint])).digest('hex');
  const fresh=await f.workflow.update(1000,task.id,{...body,connection:{...connection,host:'changed.example.com'}});
  for(const method of ['backup','snapshots','restore'])await assert.rejects(f.workflow[method](1000,task.id,{secret,expectedRevision,...(method==='restore'?{snapshot:'host/'+task.backupId+'/2026-12-06T00:00:00Z',archive:'data.pxar',shareId:'share-test',destination:'new-copy'}:{})}),{code:'task_changed',status:409});
  await assert.rejects(f.workflow.update(1000,task.id,{...body,expectedRevision}),{code:'task_changed',status:409});
  await assert.rejects(f.workflow.configureSchedule(1000,task.id,{enabled:true,time:'02:00',timeZone:'UTC',secret,expectedRevision}),{code:'task_changed',status:409});
  assert.deepEqual(await f.workflow.list(),[fresh]);assert.deepEqual(await f.workflow.runs(task.id),[]);
  await assert.rejects(access(join(f.store,'last-argv.json')));
});

async function fixture(t,options={}) {
  const dir = await mkdtemp(join(tmpdir(),'pb-workflow-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'share'), store=join(dir,'synthetic-pbs'), stateDir=join(dir,'state');
  await mkdir(root); await mkdir(store);
  let allowed=true, writable=true;
  const shares={
    async list(){return allowed?[{id:'share-test',label:'Synthetic share',path:root,readable:true,writable}]:[];},
    async resolve(uid,id,access){
      assert.equal(uid,1000);
      if(!allowed||id!=='share-test'||access==='write'&&!writable)throw Object.assign(new Error('denied'),{code:'authorization_required',status:403});
      return (await this.list())[0];
    },
    async authorize(uid,path,access){
      assert.equal(uid,1000); assert.ok(path===root||path.startsWith(root+'/'));
      if(!allowed||access==='write'&&!writable)throw Object.assign(new Error('denied'),{code:'authorization_required',status:403});
    },
  };
  const cliPath=join(dir,'synthetic-cli.mjs');
  await writeFile(cliPath,`#!${process.execPath}
import {readFileSync,writeFileSync,existsSync,cpSync,mkdirSync,openSync,closeSync,constants} from 'node:fs';
import assert from 'node:assert/strict';
import {join,isAbsolute} from 'node:path';
const a=process.argv.slice(2),store=${JSON.stringify(store)};
assert.equal(readFileSync(3,'utf8').trim(),${JSON.stringify(secret)});
assert(!a.join(' ').includes(${JSON.stringify(secret)}));
assert.equal(process.env.PBS_PASSWORD,undefined);
assert.equal(process.env.PBS_PASSWORD_FD,'3');
assert.equal(process.env.PBS_FINGERPRINT,${JSON.stringify(connection.fingerprint.toLowerCase())});
writeFileSync(join(store,'last-argv.json'),JSON.stringify(a));
if(existsSync(join(store,'fail'))) {console.error(${JSON.stringify(secret)}+' private CLI error');process.exit(7);}
const flag=n=>a[a.indexOf(n)+1];
if(a[0]==='backup')while(existsSync(join(store,'hold')))await new Promise(resolve=>setTimeout(resolve,20));
if(a[0]==='backup'){
 assert.equal(flag('--crypt-mode'),'none');
 const id=flag('--backup-id'),time=Number(flag('--backup-time'));
 mkdirSync(join(store,id),{recursive:true});
 cpSync(a[1].slice('data.pxar:'.length),join(store,id,'files'),{recursive:true});
 writeFileSync(join(store,'snapshot.json'),JSON.stringify({'backup-type':'host','backup-id':id,'backup-time':time}));
} else if(a[0]==='snapshot'&&a[1]==='list'){
 const row=existsSync(join(store,'snapshot.json'))?JSON.parse(readFileSync(join(store,'snapshot.json'))):null;
 assert(!row||a[2]==='host/'+row['backup-id']);
 console.log(JSON.stringify(row?[row]:[]));
} else if(a[0]==='snapshot'&&a[1]==='files'){
 console.log(JSON.stringify([{filename:'data.pxar.didx',size:17,'crypt-mode':'none'}]));
} else if(a[0]==='restore'){
 assert.equal(a[2],'data.pxar'); assert(!a.includes('--overwrite'));assert(!a.includes('--allow-existing-dirs'));
 // Model the real CLI's restore target traversal, which opens every supplied
 // ancestor for reading even when the kernel only needs search permission.
 if(existsSync(join(store,'strict-target-ancestors'))){
  let parent=isAbsolute(a[3])?'/':'.';
  for(const part of a[3].split('/').slice(0,-1).filter(Boolean)){
   parent=join(parent,part);closeSync(openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY));
  }
 }
 assert(!existsSync(a[3]));
 if(existsSync(join(store,'oversize-restore'))){mkdirSync(a[3]);writeFileSync(join(a[3],'oversize'),Buffer.alloc(67108865));await new Promise(resolve=>setTimeout(resolve,1000));writeFileSync(join(store,'oversize-completed'),'1');process.exit(0);}
 const row=JSON.parse(readFileSync(join(store,'snapshot.json')));
 cpSync(join(store,row['backup-id'],'files'),a[3],{recursive:true});
} else {process.exit(9);}
`,{mode:0o700});
  const workflow=createWorkflow({stateDir,cliPath,shares,ensureCli:async()=>true,timeout:5000,...options});
  return {dir,root,store,stateDir,workflow,shares,cliPath,revoke:()=>{allowed=false;},denyWrite:()=>{writable=false;}};
}

test('task persistence never stores credentials and missing workflow configuration fails closed',async(t)=>{
  const f=await fixture(t);
  const task=await f.workflow.create(1000,{name:'Synthetic files',shareId:'share-test',source:'',connection});
  assert.equal(task.state,'idle'); assert.match(task.backupId,/^gui-/);
  const stored=await readFile(join(f.stateDir,'tasks.json'),'utf8');
  assert(!stored.includes(secret)); assert(!stored.includes('"secret"'));
  await assert.rejects(f.workflow.create(1000,{name:'Bad',shareId:'share-test',source:'',connection:{...connection,secret}}),{code:'invalid_connection'});
  await assert.rejects(createWorkflow({cliPath:f.cliPath,shares:f.shares}).list(),{code:'workflow_unavailable'});
});

test('daily schedules default off and production refuses unsafe credential setup',async(t)=>{
  const f=await fixture(t);
  const task=await f.workflow.create(1000,{name:'Off by default',shareId:'share-test',source:'',connection});
  assert.deepEqual(task.schedule,{enabled:false});
  assert.equal((await f.workflow.scheduling()).available,false);
  await assert.rejects(f.workflow.configureSchedule(1000,task.id,{enabled:true,time:'02:00',timeZone:'UTC',secret}),{code:'manual_backup_required'});
  assert.deepEqual(await f.workflow.runs(task.id),[]);
  await f.workflow.configureSchedule(1000,task.id,{enabled:false});
  assert.deepEqual((await f.workflow.list())[0].schedule,{enabled:false});
});

test('stored schedule metadata cannot coerce nonbooleans or bypass the manual-success binding',async(t)=>{
  const f=await fixture(t);
  await f.workflow.create(1000,{name:'Stored data validation',shareId:'share-test',source:'',connection});
  const file=join(f.stateDir,'tasks.json'),original=JSON.parse(await readFile(file,'utf8'));
  for(const schedule of [{enabled:'false',time:'02:00',timeZone:'UTC',ownerUid:1000,nextRunAt:'2030-01-01T02:00:00.000Z'},{enabled:false,secret:'not allowed'},{enabled:true,time:'02:00',timeZone:'UTC',ownerUid:1000,nextRunAt:2030},{enabled:true,time:'02:00',timeZone:'UTC',ownerUid:1000,nextRunAt:'2030-01-01T02:00:00.000Z'}]){
    await writeFile(file,JSON.stringify([{...original[0],schedule}]));
    const reopened=createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares});
    await assert.rejects(reopened.list(),{code:'storage_unavailable'});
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
  const task=await workflow.create(1000,{name:'Daily',shareId:'share-test',source:'',connection});
  await workflow.backup(1000,task.id,{secret});
  const enabled=await workflow.configureSchedule(1000,task.id,{enabled:true,time:'00:01',timeZone:'UTC',secret});
  assert.equal(enabled.schedule.nextRunAt,'2030-01-01T00:01:00.000Z');
  await workflow.tick();assert.equal((await workflow.runs(task.id)).length,1);
  now+=60000;await workflow.tick();
  const rows=await workflow.runs(task.id);
  assert.equal(rows.length,2);assert.equal(rows[0].trigger,'schedule');assert.equal(rows[0].state,'succeeded');
  assert.equal(rows[1].trigger,'manual');
  assert(!JSON.stringify(await workflow.list()).includes(secret));
  assert(!(await readFile(join(f.stateDir,'runs.json'),'utf8')).includes(secret));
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
  const task=await f.workflow.create(1000,{name:'Synthetic files',shareId:'share-test',source:'',connection});
  const backup=await f.workflow.backup(1000,task.id,{secret}); assert.equal(backup.state,'succeeded');
  const snapshots=await f.workflow.snapshots(1000,task.id,{secret});
  assert.equal(snapshots.length,1); assert.deepEqual(snapshots[0].archives,['data.pxar']);
  const restored=await f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'});
  assert.equal(restored.state,'succeeded');
  for(const name of ['alpha.txt','beta.bin']){
    const hash=b=>createHash('sha256').update(b).digest('hex');
    assert.equal(hash(await readFile(join(f.root,'restored',name))),hash(await readFile(join(f.root,name))));
  }
  const stored=await readFile(join(f.stateDir,'tasks.json'),'utf8');
  assert(!stored.includes(secret)); assert(!JSON.stringify(await f.workflow.list()).includes(secret));
  assert(!String(await readFile(join(f.store,'last-argv.json'))).includes(secret));
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'}),{code:'target_exists'});
});

test('existing saved tasks can be edited and reloaded without changing identity or persisting credentials',async(t)=>{
  const f=await fixture(t);
  const original=await f.workflow.create(1000,{name:'Original',shareId:'share-test',source:'',connection});
  const legacy=JSON.parse(await readFile(join(f.stateDir,'tasks.json'),'utf8'));
  legacy[0].state='succeeded';legacy[0].lastRun={id:'11111111-1111-4111-8111-111111111111',kind:'backup',state:'succeeded',startedAt:'2026-01-01T00:00:00Z',finishedAt:'2026-01-01T00:00:01Z'};
  await writeFile(join(f.stateDir,'tasks.json'),JSON.stringify(legacy));
  const loaded=createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares,ensureCli:async()=>true});
  const body={name:'Renamed',shareId:'share-test',source:'',connection};
  const renamed=await loaded.update(1000,original.id,body);
  assert.equal(renamed.id,original.id);assert.equal(renamed.backupId,original.backupId);
  assert.equal(renamed.state,'succeeded');assert.equal(renamed.lastRun.id,'11111111-1111-4111-8111-111111111111');
  const changed=await loaded.update(1000,original.id,{...body,source:'new-source',connection:{...connection,namespace:'new/scope'}});
  assert.equal(changed.state,'idle');assert.equal(changed.lastRun,undefined);
  assert.equal(changed.source,'new-source');assert.equal(changed.connection.namespace,'new/scope');
  assert.equal(changed.backupId,original.backupId);
  const restarted=createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares,ensureCli:async()=>true});
  assert.deepEqual(await restarted.list(),[changed]);
  const stored=await readFile(join(f.stateDir,'tasks.json'),'utf8');
  assert(!stored.includes(secret));assert(!stored.includes('"secret"'));
});

test('invalid, unauthorized and secret-bearing edits leave saved task unchanged',async(t)=>{
  const f=await fixture(t);
  const body={name:'Original',shareId:'share-test',source:'',connection};
  const original=await f.workflow.create(1000,body);
  for(const fields of [{id:'injected'},{backupId:'other'},{state:'succeeded'},{lastRun:{}},{secret},{connection:{...connection,secret}},{name:'\n'},{source:'../escape'},{source:'/etc'},{source:'a\\b'},{connection:{...connection,namespace:'../other'}},{shareId:'ungranted'}]){
    await assert.rejects(f.workflow.update(1000,original.id,{...body,...fields}));
    assert.deepEqual(await f.workflow.list(),[original]);
  }
  await assert.rejects(f.workflow.update(1000,'00000000-0000-4000-8000-000000000000',body),{code:'task_not_found'});
  f.revoke();
  await assert.rejects(f.workflow.update(1000,original.id,{...body,name:'Denied'}),{code:'authorization_required'});
  assert.deepEqual(await f.workflow.list(),[original]);
  assert.deepEqual(JSON.parse(await readFile(join(f.stateDir,'tasks.json'),'utf8')),[original]);
});

test('failed edit persistence leaves both the current task and disk state unchanged',{skip:process.getuid?.()===0},async(t)=>{
  const f=await fixture(t);
  const body={name:'Original',shareId:'share-test',source:'',connection};
  const original=await f.workflow.create(1000,body);
  await chmod(f.stateDir,0o500);
  try{
    await assert.rejects(f.workflow.update(1000,original.id,{...body,name:'Unsaved'}),{code:'storage_unavailable'});
    assert.deepEqual(await f.workflow.list(),[original]);
    assert.deepEqual(JSON.parse(await readFile(join(f.stateDir,'tasks.json'),'utf8')),[original]);
  }finally{await chmod(f.stateDir,0o700);}
});

test('old and edited tasks run with the saved source and scope and recheck file boundaries',linux,async(t)=>{
  const f=await fixture(t);
  await mkdir(join(f.root,'old'));await mkdir(join(f.root,'new'));
  await writeFile(join(f.root,'old','file.txt'),'old source');
  await writeFile(join(f.root,'new','file.txt'),'new source');
  const body={name:'Existing saved task',shareId:'share-test',source:'old',connection};
  const task=await f.workflow.create(1000,body);
  const reopen=()=>createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares,ensureCli:async()=>true});
  const old=reopen();
  assert.equal((await old.backup(1000,task.id,{secret})).state,'succeeded');
  assert.equal(await readFile(join(f.store,task.backupId,'files','file.txt'),'utf8'),'old source');
  await old.update(1000,task.id,{...body,source:'new',connection:{...connection,namespace:'edited/scope'}});
  const edited=reopen();
  await assert.rejects(edited.backup(1000,task.id,{secret,namespace:'injected'}),{code:'invalid_task'});
  assert.equal((await edited.backup(1000,task.id,{secret})).state,'succeeded');
  assert.equal(await readFile(join(f.store,task.backupId,'files','file.txt'),'utf8'),'new source');
  const args=JSON.parse(await readFile(join(f.store,'last-argv.json'),'utf8'));
  assert.equal(args[args.indexOf('--ns')+1],'edited/scope');
  await symlink(f.dir,join(f.root,'escape'));
  await edited.update(1000,task.id,{...body,source:'escape'});
  await assert.rejects(edited.backup(1000,task.id,{secret}),{code:'unsafe_path'});
  assert.equal((await edited.list())[0].state,'failed');
});

test('restore succeeds under search-only state ancestors without widening their permissions',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha.txt'),'search-only restore\n');
  const task=await f.workflow.create(1000,{name:'Search-only state',shareId:'share-test',source:'',connection});
  await f.workflow.backup(1000,task.id,{secret});
  const snapshots=await f.workflow.snapshots(1000,task.id,{secret});
  await writeFile(join(f.store,'strict-target-ancestors'),'1');
  await chmod(f.dir,0o111);
  try{
    const run=await f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'});
    assert.equal(run.state,'succeeded');
    assert.equal(await readFile(join(f.root,'restored','alpha.txt'),'utf8'),'search-only restore\n');
    const {stat}=await import('node:fs/promises');
    assert.equal((await stat(f.dir)).mode&0o777,0o111);
  }finally{await chmod(f.dir,0o700);}
});

test('revoked grants, traversal and caller-supplied task fields are rejected',async(t)=>{
  const f=await fixture(t);
  for(const source of ['../escape','/etc','a/../b','a\\b']) await assert.rejects(f.workflow.create(1000,{name:'Bad',shareId:'share-test',source,connection}));
  await assert.rejects(f.workflow.create(1000,{name:'Bad',shareId:'share-test',source:'',connection,id:'injected'}),{code:'invalid_task'});
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  f.revoke();
  await assert.rejects(f.workflow.backup(1000,task.id,{secret}),{code:'authorization_required'});
  assert.equal((await f.workflow.list())[0].state,'failed');
});

test('CLI failure is recorded safely; forged snapshots and archives cannot be restored',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha.txt'),'alpha');
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await writeFile(join(f.store,'fail'),'1');
  await assert.rejects(f.workflow.backup(1000,task.id,{secret}),error=>error.code==='cli_failed'&&!String(error).includes(secret));
  assert.equal((await f.workflow.list())[0].state,'failed');
  await rm(join(f.store,'fail')); await f.workflow.backup(1000,task.id,{secret});
  const snapshots=await f.workflow.snapshots(1000,task.id,{secret});
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:'host/other/2026-01-01T00:00:00Z',archive:'data.pxar',shareId:'share-test',destination:'bad'}),{code:'snapshot_not_allowed'});
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'etc.pxar',shareId:'share-test',destination:'bad'}),{code:'archive_not_allowed'});
  f.denyWrite();
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'denied'}),{code:'authorization_required'});
});

test('restart marks a persisted running operation interrupted instead of succeeded',async(t)=>{
  const f=await fixture(t);
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  const path=join(f.stateDir,'tasks.json'); const state=JSON.parse(await readFile(path,'utf8'));
  state[0].state='running';state[0].lastRun={id:'interrupted-run',kind:'backup',state:'running',startedAt:'2026-01-01T00:00:00Z'};
  await writeFile(path,JSON.stringify(state));
  const fresh=createWorkflow({stateDir:f.stateDir,shares:f.shares,cliPath:f.cliPath,ensureCli:async()=>true});
  assert.equal((await fresh.list())[0].state,'interrupted');
  assert.equal((await fresh.list())[0].lastRun.detail,'operation_interrupted');
});

test('concurrent operations are rejected and an aborted operation is never recorded as success',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha'),'alpha');
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await writeFile(join(f.store,'hold'),'1');
  const pending=f.workflow.backup(1000,task.id,{secret});
  while((await f.workflow.list())[0].state!=='running')await delay(5);
  await assert.rejects(f.workflow.snapshots(1000,task.id,{secret}),{code:'operation_busy'});
  await assert.rejects(f.workflow.update(1000,task.id,{name:'Busy edit',shareId:'share-test',source:'',connection}),{code:'operation_busy'});
  await rm(join(f.store,'hold'));await pending;
  const controller=new AbortController();controller.abort();
  await assert.rejects(f.workflow.backup(1000,task.id,{secret},controller.signal),{code:'operation_interrupted'});
  assert.equal((await f.workflow.list())[0].state,'interrupted');
});

test('oversized CLI restore staging is terminated and never published to a share',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha'),'alpha');
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await f.workflow.backup(1000,task.id,{secret});
  const snapshots=await f.workflow.snapshots(1000,task.id,{secret});
  await writeFile(join(f.store,'oversize-restore'),'1');
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'oversize'}),{code:'size_limit'});
  await assert.rejects(access(join(f.root,'oversize')),{code:'ENOENT'});
  await assert.rejects(access(join(f.store,'oversize-completed')),{code:'ENOENT'});
});
