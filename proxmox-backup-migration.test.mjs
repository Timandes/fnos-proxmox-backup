import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
const connection={host:'backup.example.test',port:8007,datastore:'main',namespace:'files',authMethod:'token',tokenId:'fixture@pbs!desktop',fingerprint:''};
async function fixture(t){const dir=await mkdtemp(join(tmpdir(),'pb-migrate-'));await mkdir(join(dir,'state'),{mode:0o700});t.after(()=>rm(dir,{recursive:true,force:true}));return join(dir,'state');}
const legacy=id=>({id,name:'Legacy task',shareId:'fixture',source:'',connection,backupId:'gui-'+id,archive:'data.pxar',state:'idle',schedule:{enabled:false}});
test('legacy JSON deduplicates targets, preserves IDs, lacks credentials and is imported only once',async t=>{
  const path=await fixture(t),ids=[randomUUID(),randomUUID()],rid=randomUUID(),tasks=ids.map(legacy);
  const history=[{id:rid,taskId:ids[0],kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2030-01-01T00:00:00.000Z',finishedAt:'2030-01-01T00:00:01.000Z'}];
  await writeFile(join(path,'tasks.json'),JSON.stringify(tasks),{mode:0o600});await writeFile(join(path,'runs.json'),JSON.stringify(history),{mode:0o600});
  const {createStateStore}=await import('./proxmox-backup-store.mjs');let store=createStateStore({stateDir:path});
  assert.equal((await store.listTargets()).length,1);assert.equal((await store.listTargets())[0].credentialConfigured,false);
  assert.deepEqual((await store.listTasks()).map(x=>x.id),ids);
  const imported=(await store.listRuns(ids[0]))[0];assert.equal(imported.id,rid);assert.equal(imported.targetSummary,null);
  await assert.rejects(store.resolveTask(ids[0]),{code:'credential_missing'});await store.close();
  await writeFile(join(path,'tasks.json'),'invalid old data',{mode:0o600});store=createStateStore({stateDir:path});t.after(()=>store.close());
  assert.equal((await store.listTasks()).length,2);
});
test('invalid and orphan legacy history leaves original bytes untouched and publishes no database',async t=>{
  const path=await fixture(t),original=JSON.stringify([legacy(randomUUID())]);await writeFile(join(path,'tasks.json'),original,{mode:0o600});
  await writeFile(join(path,'runs.json'),JSON.stringify([{id:randomUUID(),taskId:randomUUID(),kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2030-01-01T00:00:00.000Z',finishedAt:'2030-01-01T00:00:01.000Z'}]),{mode:0o600});
  const {createStateStore}=await import('./proxmox-backup-store.mjs');await assert.rejects(createStateStore({stateDir:path}).init(),{code:'storage_unavailable'});
  assert.equal(await readFile(join(path,'tasks.json'),'utf8'),original);await assert.rejects(readFile(join(path,'workflow.sqlite')),{code:'ENOENT'});
});

test('equivalent default fields deduplicate and duplicate source run identities are refused',async t=>{
 const path=await fixture(t),ids=[randomUUID(),randomUUID()],rows=ids.map(legacy);delete rows[0].connection;
 rows[0].connection={host:connection.host,port:8007,datastore:'main',tokenId:connection.tokenId,fingerprint:''};rows[1].connection={...connection,namespace:''};
 await writeFile(join(path,'tasks.json'),JSON.stringify(rows),{mode:0o600});const {createStateStore}=await import('./proxmox-backup-store.mjs'),store=createStateStore({stateDir:path});t.after(()=>store.close());assert.equal((await store.listTargets()).length,1);
 const other=await fixture(t),id=randomUUID(),r={id:randomUUID(),taskId:id,kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2030-01-01T00:00:00.000Z',finishedAt:'2030-01-01T00:00:01.000Z'};
 await writeFile(join(other,'tasks.json'),JSON.stringify([legacy(id)]),{mode:0o600});await writeFile(join(other,'runs.json'),JSON.stringify([r,r]),{mode:0o600});await assert.rejects(createStateStore({stateDir:other}).init(),{code:'storage_unavailable'});
});
test('missing database with retained migration backups cannot silently create an empty store',async t=>{
 const path=await fixture(t);await writeFile(join(path,'tasks.json.migrated'),'[]',{mode:0o600});const {createStateStore}=await import('./proxmox-backup-store.mjs');await assert.rejects(createStateStore({stateDir:path}).init(),{code:'storage_unavailable'});
});

test('an interrupted legacy archive step resumes without reimporting or losing records',async t=>{
 const path=await fixture(t),id=randomUUID(),bytes=JSON.stringify([legacy(id)]);await writeFile(join(path,'tasks.json'),bytes,{mode:0o600});
 const {createStateStore}=await import('./proxmox-backup-store.mjs'),fs=await import('node:fs/promises');const rename=fs.default.rename;
 fs.default.rename=async(from,to)=>{if(from.endsWith('/tasks.json'))throw Object.assign(new Error('synthetic archive fault'),{code:'EIO'});return rename(from,to);};
 try{await assert.rejects(createStateStore({stateDir:path}).init(),{code:'storage_unavailable'});}finally{fs.default.rename=rename;}
 assert.equal(await readFile(join(path,'tasks.json'),'utf8'),bytes);const store=createStateStore({stateDir:path});t.after(()=>store.close());assert.equal((await store.listTasks())[0].id,id);assert.equal(await readFile(join(path,'tasks.json.migrated'),'utf8'),bytes);
});

test('legacy_json_preserves_schedule_before_normalization',async t=>{
 const path=await fixture(t),id=randomUUID(),row=legacy(id);row.schedule={enabled:true,time:'02:30',timeZone:'Asia/Shanghai',ownerUid:0,nextRunAt:'2030-01-01T18:30:00.000Z'};
 await writeFile(join(path,'tasks.json'),JSON.stringify([row]),{mode:0o600});const {readLegacyState}=await import('./proxmox-backup-migration.mjs');const state=await readLegacyState(path);
 assert.equal(state.tasks[0].type,'backup');assert.equal(state.tasks[0].executionUid,0);assert.deepEqual(state.tasks[0].schedule,{enabled:true,mode:'simple',timeZone:'Asia/Shanghai',simple:{frequency:'daily',time:'02:30'}});
});

test('sqlite_authoritative_over_migrated_json',async t=>{
 const path=await fixture(t),id=randomUUID(),row=legacy(id);row.schedule={enabled:true,time:'02:30',timeZone:'Asia/Shanghai',ownerUid:0,nextRunAt:'2030-01-01T18:30:00.000Z'};
 await writeFile(join(path,'tasks.json'),JSON.stringify([row]),{mode:0o600});const {createStateStore}=await import('./proxmox-backup-store.mjs');let store=createStateStore({stateDir:path});await store.init();await store.saveSchedule(id,{enabled:false});await store.close();
 await writeFile(join(path,'tasks.json'),JSON.stringify([row]),{mode:0o600});store=createStateStore({stateDir:path});t.after(()=>store.close());assert.equal((await store.listTasks())[0].schedule.enabled,false);
});

test('first import preserves the union of lastRun and the maximum JSON history',async t=>{
 const path=await fixture(t),id=randomUUID(),row=legacy(id);const make=()=>({id:randomUUID(),taskId:id,kind:'backup',trigger:'manual',state:'failed',startedAt:'2030-01-01T00:00:00Z',finishedAt:'2030-01-01T00:00:01Z'});row.lastRun=make();const history=Array.from({length:500},make);
 await writeFile(join(path,'tasks.json'),JSON.stringify([row]),{mode:0o600});await writeFile(join(path,'runs.json'),JSON.stringify(history),{mode:0o600});const {createStateStore}=await import('./proxmox-backup-store.mjs'),store=createStateStore({stateDir:path});t.after(()=>store.close());const runs=await store.listRuns(id);assert.equal(runs.length,501);assert.deepEqual(new Set(runs.map(x=>x.id)),new Set([...history,row.lastRun].map(x=>x.id)));
});
