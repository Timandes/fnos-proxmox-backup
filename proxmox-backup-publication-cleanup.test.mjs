import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {publishRestore,cleanupPublication} from './proxmox-backup-files.mjs';
import {createRunProcessManager} from './proxmox-backup-run-process.mjs';
import {fixture as workflowFixture} from './test-fixtures/workflow.mjs';

const linux={skip:process.platform!=='linux'};
const identity=s=>({dev:String(s.dev),ino:String(s.ino)});
async function fixture(t){
 const base=await fs.mkdtemp(join(tmpdir(),'pb-publication-'));
 const share=await fs.mkdtemp('/dev/shm/pb-publication-');
 t.after(()=>Promise.all([fs.rm(base,{recursive:true,force:true}),fs.rm(share,{recursive:true,force:true})]));
 const restored=join(base,'restored'),work=join(base,'work');
 await fs.mkdir(restored,{mode:0o700});await fs.mkdir(work,{mode:0o700});
 await fs.writeFile(join(restored,'data'),'synthetic restore');
 assert.notEqual((await fs.stat(base)).dev,(await fs.stat(share)).dev);
 return {base,share,restored,work};
}
async function manifest({share,work},options={}){
 const runId='cleanup-run',workspaceName=options.workspaceName??'.proxmox-backup-restore-AbC123';
 const workspace=join(share,options.actualName??workspaceName),payload=join(workspace,'.pb-publish-'+runId);
 await fs.mkdir(workspace,{mode:0o700});await fs.chmod(workspace,0o700);
 await fs.mkdir(payload,{mode:0o700});await fs.chmod(payload,0o700);
 await fs.writeFile(join(payload,'partial'),'unfinished restore');
 const record={version:2,workspaceName,runId,shareId:'synthetic-share',executionUid:1000,parent:'',ancestors:[],root:identity(await fs.stat(share)),parentIdentity:identity(await fs.stat(share)),workspace:identity(await fs.stat(workspace)),payload:identity(await fs.stat(payload))};
 await fs.writeFile(join(work,'publication.json'),JSON.stringify(record),{mode:0o600});
 const shares={resolve:async()=>({path:share}),authorize:async()=>{}};
 return {record,runId,workspace,payload,shares};
}

test('random_workspace_never_reuses_or_changes_an_existing_fixed_workspace',linux,async t=>{
 const f=await fixture(t),legacy=join(f.share,'.proxmox-backup-restore');
 await fs.mkdir(legacy,{mode:0o750});await fs.chmod(legacy,0o750);await fs.writeFile(join(legacy,'keep'),'older content');
 const names=[];
 for(const target of ['first','second']){
  const observed=new Set();
  await publishRestore(f.share,target,f.restored,async()=>{
   for(const name of await fs.readdir(f.share))if(name.startsWith('.proxmox-backup-restore-'))observed.add(name);
  });
  assert.equal(observed.size,1);names.push([...observed][0]);
  assert.equal(await fs.readFile(join(f.share,target,'data'),'utf8'),'synthetic restore');
 }
 assert.notEqual(names[0],names[1]);
 assert.equal((await fs.stat(legacy)).mode&0o777,0o750);
 assert.equal(await fs.readFile(join(legacy,'keep'),'utf8'),'older content');
 assert.deepEqual((await fs.readdir(f.share)).sort(),['.proxmox-backup-restore','first','second']);
});

test('random_workspace_journal_records_the_actual_name_and_normal_completion_removes_it',linux,async t=>{
 const f=await fixture(t);
 await publishRestore(f.share,'restored',f.restored,async()=>{},{publication:{runId:'journal-run',shareId:'synthetic-share',executionUid:1000,workRoot:f.work}});
 const record=JSON.parse(await fs.readFile(join(f.work,'publication.json'),'utf8'));
 assert.equal(record.version,2);assert.match(record.workspaceName,/^\.proxmox-backup-restore-[A-Za-z0-9]{6}$/);
 assert.equal(record.runId,'journal-run');assert.equal(record.executionUid,1000);
 assert.deepEqual(await fs.readdir(f.share),['restored']);
 assert.equal(await cleanupPublication(f.work,'journal-run',{resolve:async()=>({path:f.share}),authorize:async()=>{}}),true);
});

test('random_workspace_restart_cleanup_removes_only_the_recorded_payload_and_empty_container',linux,async t=>{
 const f=await fixture(t),m=await manifest(f);
 const other=join(f.share,'.proxmox-backup-restore-ZzZ999');await fs.mkdir(other,{mode:0o700});await fs.writeFile(join(other,'keep'),'unrelated');
 assert.equal(await cleanupPublication(f.work,m.runId,m.shares),true);
 await assert.rejects(fs.stat(m.workspace),{code:'ENOENT'});
 assert.equal(await fs.readFile(join(other,'keep'),'utf8'),'unrelated');
 assert.equal(await cleanupPublication(f.work,m.runId,m.shares),true);
});

test('random_workspace_cleanup_refuses_replaced_names_and_retains_the_replacement',linux,async t=>{
 const f=await fixture(t),m=await manifest(f),parked=join(f.share,'parked');
 await fs.rename(m.workspace,parked);await fs.mkdir(m.workspace,{mode:0o700});await fs.writeFile(join(m.workspace,'keep'),'replacement');
 assert.equal(await cleanupPublication(f.work,m.runId,m.shares),false);
 assert.equal(await fs.readFile(join(m.workspace,'keep'),'utf8'),'replacement');
 assert.equal(await fs.readFile(join(parked,'.pb-publish-'+m.runId,'partial'),'utf8'),'unfinished restore');
});

test('random_workspace_cleanup_rejects_an_invalid_recorded_name_without_touching_legacy_content',linux,async t=>{
 const f=await fixture(t),m=await manifest(f,{workspaceName:'../outside',actualName:'.proxmox-backup-restore'});
 assert.equal(await cleanupPublication(f.work,m.runId,m.shares),false);
 assert.equal(await fs.readFile(join(m.payload,'partial'),'utf8'),'unfinished restore');
});

test('random_workspace_cleanup_keeps_unrecognized_content_and_revoked_authorization',linux,async t=>{
 const f=await fixture(t),m=await manifest(f);await fs.writeFile(join(m.workspace,'keep'),'not this payload');
 assert.equal(await cleanupPublication(f.work,m.runId,{...m.shares,authorize:async()=>{throw Error('revoked');}}),false);
 assert.equal(await fs.readFile(join(m.payload,'partial'),'utf8'),'unfinished restore');
 assert.equal(await cleanupPublication(f.work,m.runId,m.shares),false);
 assert.equal(await fs.readFile(join(m.workspace,'keep'),'utf8'),'not this payload');
});

test('legacy_publication_cleanup_preserves_the_fixed_container_and_other_content',linux,async t=>{
 const f=await fixture(t),m=await manifest(f,{workspaceName:'.proxmox-backup-restore'});
 delete m.record.version;delete m.record.workspaceName;
 await fs.writeFile(join(f.work,'publication.json'),JSON.stringify(m.record));await fs.writeFile(join(m.workspace,'keep'),'older private content');
 assert.equal(await cleanupPublication(f.work,m.runId,m.shares),true);
 assert.deepEqual(await fs.readdir(m.workspace),['keep']);
 assert.equal(await fs.readFile(join(m.workspace,'keep'),'utf8'),'older private content');
});

test('random_workspace_new_manager_recovers_the_recorded_workspace_after_restart',linux,async t=>{
 const f=await workflowFixture(t),runId='cleanup-run',work=join(f.stateDir,'runs',runId+'.work');
 await fs.mkdir(work,{recursive:true,mode:0o700});await fs.chmod(work,0o700);
 const m=await manifest({share:f.root,work});m.record.shareId=f.shareId;
 await fs.writeFile(join(work,'publication.json'),JSON.stringify(m.record));
 const bootId=(await fs.readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
 const oldBoot=bootId==='11111111-1111-4111-8111-111111111111'?'22222222-2222-4222-8222-222222222222':'11111111-1111-4111-8111-111111111111';
 await fs.writeFile(join(f.stateDir,'runs',runId+'.json'),JSON.stringify({runId,bootId:oldBoot,pid:process.pid,pgid:process.pid,supervisorPgid:process.pid,startTime:'1',workerStartTime:'1'}),{mode:0o600});
 const manager=createRunProcessManager({stateDir:f.stateDir,getRuntime:f.getRuntime});f.addCleanup(()=>manager.close());
 assert.deepEqual(await manager.recover(),[{runId,exited:true,cleanupPending:true}]);
 let cleaned=false;
 for(let i=0;i<100;i++){
  if(!(await fs.readdir(join(f.stateDir,'runs'))).length){cleaned=true;break;}await delay(20);
 }
 assert.equal(cleaned,true,'new manager must finish journal-based housekeeping');
 await assert.rejects(fs.stat(m.workspace),{code:'ENOENT'});
});
