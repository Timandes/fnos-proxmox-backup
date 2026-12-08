import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,readFile,access,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fixture,connection,secret,linux} from './test-fixtures/workflow.mjs';
const targetBody={name:'Saved repository',...connection,secret};

test('optional target and task names use the endpoint and authorized share label on create and edit',async t=>{
 const f=await fixture(t),w=f.workflow;
 const {name,...body}=targetBody;
 let target=await w.createTarget(1000,body);
 assert.equal(target.name,'backup.example.com:8007');
 target=await w.updateTarget(1000,target.id,{...body,name:'  ',host:'2001:db8::1',expectedRevision:target.revision});
 assert.equal(target.name,'[2001:db8::1]:8007');
 let task=await w.create(1000,{shareId:'share-test',source:'',targetId:target.id});
 assert.equal(task.name,'备份Synthetic share');
 task=await w.update(1000,task.id,{name:'  ',shareId:'share-test',source:'',targetId:target.id,expectedRevision:task.expectedRevision});
 assert.equal(task.name,'备份Synthetic share');
 f.revoke();
 await assert.rejects(w.create(1000,{shareId:'share-test',source:'',targetId:target.id}),{code:'authorization_required'});
 assert.equal((await w.list()).length,1);
});

test('generated long endpoint names survive persistence and run validation without truncation',async t=>{
 const f=await fixture(t),w=f.workflow,host='a'.repeat(63)+'.example.com';
 const target=await w.createTarget(1000,{...targetBody,name:'',host});
 assert.equal(target.name,host+':8007');
 const {validateStoredRun}=await import('./proxmox-backup-model.mjs');
 const {createWorkflow}=await import('./proxmox-backup-workflow.mjs');
 await w.close();
 const reopened=createWorkflow({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares});
 t.after(()=>reopened.close());
 assert.equal((await reopened.targets())[0].name,host+':8007');
 for(const name of [null,42,'bad\nname'])await assert.rejects(reopened.createTarget(1000,{...targetBody,name}),{code:'invalid_task'});
 const row={id:'b9280ffa-47c8-404d-bfac-236d39b74c65',taskId:'17e206be-680c-41fa-9370-60cabff9f104',kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2030-01-01T00:00:00.000Z',finishedAt:'2030-01-01T00:00:01.000Z',targetName:host+':8007'};
 assert.equal(validateStoredRun(row).targetName,host+':8007');
});

test('two tasks reference one saved target, reject stale operations and cascade only application records',async t=>{
 const f=await fixture(t),w=f.workflow;
 const target=await w.createTarget(1000,targetBody);
 const body={name:'Files',shareId:'share-test',source:'',targetId:target.id};
 const a=await w.create(1000,body),b=await w.create(1000,{...body,name:'Other'});
 assert.equal(a.connection,undefined);assert(!JSON.stringify(await w.targets()).includes(secret));
 await assert.rejects(w.deleteTarget(1000,target.id,{expectedRevision:target.revision}),e=>e.code==='target_in_use'&&e.tasks.length===2);
 const updated=await w.updateTarget(1000,target.id,{...targetBody,host:'changed.example.com',expectedRevision:target.revision});
 await assert.rejects(w.backup(1000,a.id,{expectedRevision:a.expectedRevision}),{code:'task_changed'});
 await assert.rejects(access(join(f.store,'last-argv.json')));
 for(const task of await w.list())assert.equal(task.targetRevision,updated.revision);
 await assert.rejects(w.snapshots(1000,a.id,{secret}),{code:'invalid_task'});
 await w.deleteTask(1000,a.id,{expectedRevision:(await w.list())[0].expectedRevision});
 assert.equal((await w.list()).length,1);assert.equal((await w.targets()).length,1);
 await assert.rejects(w.runs(a.id),{code:'task_not_found'});
 assert.equal(b.targetId,updated.id);
});

test('saved target credentials drive backup, snapshots and restore without operation secrets',linux,async t=>{
 const f=await fixture(t),w=f.workflow;
 await writeFile(join(f.root,'a.txt'),'synthetic A');await writeFile(join(f.root,'b.txt'),'synthetic B');
 const target=await w.createTarget(1000,targetBody),task=await w.create(1000,{name:'Roundtrip',shareId:'share-test',source:'',targetId:target.id}),body={expectedRevision:task.expectedRevision};
 const backup=await w.backup(1000,task.id,body);
 assert.equal(backup.targetName,target.name);assert.equal(backup.state,'succeeded');
 const snapshots=await w.snapshots(1000,task.id,body);
 await w.restore(1000,task.id,{...body,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'});
 for(const n of ['a.txt','b.txt'])assert.deepEqual(await readFile(join(f.root,n)),await readFile(join(f.root,'restored',n)));
 const runs=await w.runs(task.id),last=runs[0];
 await w.deleteRun(1000,task.id,last.id,body);assert.equal((await w.list())[0].lastRun.id,backup.id);
 await w.deleteTask(1000,task.id,body);
 await access(join(f.store,task.backupId,'files','a.txt'));
 assert.equal((await w.targets())[0].credentialConfigured,true);
});

test('active execution blocks target mutation and all deletion actions',linux,async t=>{
 const f=await fixture(t),w=f.workflow;await writeFile(join(f.root,'a'),'a');
 const target=await w.createTarget(1000,targetBody),task=await w.create(1000,{name:'Busy',shareId:'share-test',source:'',targetId:target.id});
 await writeFile(join(f.store,'hold'),'1');const pending=w.backup(1000,task.id,{expectedRevision:task.expectedRevision});
 while((await w.list())[0].state!=='running')await delay(5);
 for(const action of [()=>w.updateTarget(1000,target.id,{...targetBody,expectedRevision:target.revision}),()=>w.deleteTask(1000,task.id,{expectedRevision:task.expectedRevision}),()=>w.deleteRun(1000,task.id,'unused',{expectedRevision:task.expectedRevision})])await assert.rejects(action(),{code:'operation_busy'});
 await rm(join(f.store,'hold'));await pending;
});

test('independent vault cleanup failure leaves task metadata and cascade records unchanged',async t=>{
 const f=await fixture(t,{credentials:{capabilities:async()=>({available:false}),remove:async()=>{throw Error('synthetic removal fault');}}}),w=f.workflow,a=await w.createTarget(1000,targetBody),task=await w.create(1000,{name:'Keep',shareId:'share-test',source:'',targetId:a.id});
 await assert.rejects(w.deleteTask(1000,task.id,{expectedRevision:task.expectedRevision}));assert.equal((await w.list()).length,1);
 await assert.rejects(w.update(1000,task.id,{name:'Unsaved',shareId:task.shareId,source:'',targetId:a.id,expectedRevision:task.expectedRevision}));assert.equal((await w.list())[0].name,'Keep');
});
test('a normal platform temporary parent can host a private managed child',async t=>{
 const f=await fixture(t);const {mkdir,chmod,stat}=await import('node:fs/promises');const temp=join(f.dir,'platform-tmp');await mkdir(temp,{mode:0o755});await chmod(temp,0o755);
 const {createWorkflow}=await import('./proxmox-backup-workflow.mjs');const w=createWorkflow({stateDir:join(f.dir,'other-state'),tempDir:temp,shares:f.shares});assert.deepEqual(await w.list(),[]);assert.equal((await stat(join(temp,'proxmox-backup-private'))).mode&0o777,0o700);
});
