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
  const imported=(await store.listRuns(ids[0]))[0];assert.equal(imported.id,rid);assert.equal(imported.targetSummary,undefined);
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
