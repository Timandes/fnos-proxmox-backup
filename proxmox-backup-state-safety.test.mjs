import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createWorkflow} from './proxmox-backup-workflow.mjs';
import {createTask,alterTasks,publicState} from './test-fixtures/state.mjs';
import {createStateStore} from './proxmox-backup-store.mjs';
const now=Date.UTC(2030,0,1);
const metadata={name:'Synthetic state safety',shareId:'fixture',source:'',connection:{host:'backup.example.test',port:8007,datastore:'store',namespace:'dedicated',authMethod:'token',tokenId:'fixture@pbs!scheduled',fingerprint:''}};
async function fixture(t){
 const stateDir=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'pb-state-safety-')));await fs.chmod(stateDir,0o700);t.after(()=>fs.rm(stateDir,{recursive:true,force:true}));
 const credentials={capabilities:async()=>({available:true}),put:async()=>{},remove:async()=>{},get:async()=>{throw new Error('Blocked occurrence must never acquire a credential.');}};
 const options={stateDir,clock:()=>now,shares:{resolve:async()=>({path:'/synthetic'})},credentials,authorizeScheduled:async()=>true};
 const workflow=createWorkflow(options),task=await createTask(workflow,metadata);
 return {stateDir,options,workflow,task};
}
async function ready(stateDir,ids){
 const store=createStateStore({stateDir});try{for(const id of ids){const {configurationKey}=await store.resolveTask(id);
  alterTasks(stateDir,row=>row.id!==id?row:{...row,manual_at:new Date(now-60000).toISOString(),manual_for:configurationKey,schedule:JSON.stringify({enabled:true,time:'00:00',timeZone:'UTC',ownerUid:1000,nextRunAt:new Date(now).toISOString()})});
 }}finally{await store.close();}
}
test('a busy scheduled occurrence cannot restore enabled disk state after the administrator disables it',{timeout:10000},async t=>{
 const {stateDir,options,task}=await fixture(t);await ready(stateDir,[task.id]);
 let entered,release;const atRemove=new Promise(r=>entered=r),hold=new Promise(r=>release=r);
 const workflow=createWorkflow({...options,credentials:{...options.credentials,remove:async()=>{entered();await hold;}}});await workflow.list();
 const disabling=workflow.configureSchedule(1000,task.id,{enabled:false});await atRemove;
 try{await workflow.tick();}finally{release();}await disabling;
 assert.equal((await workflow.list())[0].schedule.enabled,false);assert.equal((await publicState(stateDir))[0].schedule.enabled,false);
});
test('one due batch claims the executor once and skips other simultaneous occurrences',async t=>{
 const {stateDir,options,workflow:setup,task}=await fixture(t);
 const second=await createTask(setup,{...metadata,name:'Second daily',connection:{...metadata.connection,tokenId:'fixture@pbs!second'}});
 await ready(stateDir,[task.id,second.id]);let reads=0;
 const workflow=createWorkflow({...options,credentials:{...options.credentials,get:async()=>{reads++;throw Object.assign(new Error('credential_unavailable'),{code:'credential_unavailable'});}}});
 await workflow.tick();assert.equal(reads,1);assert.equal((await workflow.runs(task.id))[0].state,'failed');assert.equal((await workflow.runs(second.id))[0].detail,'schedule_blocked');
});
async function malformed(t,id){
 const stateDir=await fs.mkdtemp(join(tmpdir(),'pb-legacy-bad-'));await fs.chmod(stateDir,0o700);t.after(()=>fs.rm(stateDir,{recursive:true,force:true}));
 const taskId=randomUUID(),marker='synthetic-raw-diagnostic-never-public';
 const row={...metadata,id:taskId,backupId:'gui-'+taskId,archive:'data.pxar',state:'failed',schedule:{enabled:false},lastRun:{id,kind:'backup',trigger:'manual',state:'failed',startedAt:new Date(now-1000).toISOString(),finishedAt:new Date(now).toISOString(),detail:marker,snapshot:'/synthetic/internal-path'}};
 const bytes=JSON.stringify([row]);await fs.writeFile(join(stateDir,'tasks.json'),bytes,{mode:0o600});
 await assert.rejects(createWorkflow({stateDir}).list(),e=>e.code==='storage_unavailable'&&e.message==='storage_unavailable');
 assert.equal(await fs.readFile(join(stateDir,'tasks.json'),'utf8'),bytes);
}
test('legacy lastRun without a valid run id cannot publish arbitrary diagnostic or absolute path fields',async t=>malformed(t,'legacy-invalid-id'));
test('legacy lastRun with a valid UUID still rejects raw diagnostics using a fixed storage error',async t=>malformed(t,randomUUID()));
