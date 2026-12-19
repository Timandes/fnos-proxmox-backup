import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
const v1=`CREATE TABLE targets(id TEXT PRIMARY KEY,name TEXT NOT NULL,connection TEXT NOT NULL,secret TEXT,revision INTEGER NOT NULL,execution_revision INTEGER NOT NULL);
CREATE TABLE metadata(key TEXT PRIMARY KEY,value INTEGER NOT NULL); INSERT INTO metadata VALUES('migration_pending',0);
CREATE TABLE tasks(id TEXT PRIMARY KEY,name TEXT NOT NULL,share_id TEXT NOT NULL,source TEXT NOT NULL,target_id TEXT NOT NULL REFERENCES targets(id),backup_id TEXT NOT NULL,archive TEXT NOT NULL,revision INTEGER NOT NULL,schedule TEXT NOT NULL,execution_revision INTEGER NOT NULL,manual_at TEXT,manual_for TEXT);
CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id),started_at TEXT NOT NULL,state TEXT NOT NULL,configuration_key TEXT,body TEXT NOT NULL); CREATE INDEX runs_task_time ON runs(task_id,started_at DESC,id DESC); PRAGMA user_version=1;`;
async function fixture(t){
 const stateDir=await fs.mkdtemp(join(tmpdir(),'pb-upgrade-'));await fs.chmod(stateDir,0o700);t.after(()=>fs.rm(stateDir,{recursive:true,force:true}));
 const file=join(stateDir,'workflow.sqlite');await fs.writeFile(file,'',{mode:0o600});const database=new DatabaseSync(file);t.after(()=>database.close());database.exec(v1);
 const targetId=randomUUID(),taskId=randomUUID();database.prepare('INSERT INTO targets VALUES(?,?,?,?,?,?)').run(targetId,'Synthetic','{"host":"fixture.invalid"}','synthetic-secret',3,2);
 database.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(taskId,'Synthetic','share','original/path',targetId,'gui-'+taskId,'data.pxar',4,JSON.stringify({enabled:true,time:'02:30',timeZone:'Asia/Shanghai',ownerUid:0,nextRunAt:'2030-01-02T00:00:00.000Z'}),2,null,null);
 const runs=['restore','backup','restore'].map((kind,i)=>({id:randomUUID(),taskId,kind,trigger:i===1?'system':'manual',state:i===2?'running':'failed',startedAt:'2030-01-01T00:00:00.000Z',...(i===2?{}:{finishedAt:'2030-01-01T00:00:01.000Z'}),...(i===0?{snapshot:'host/gui-'+randomUUID()+'/2030-01-01T00:00:00Z',archive:'data.pxar',targetId:randomUUID(),targetName:'Deleted target',targetSummary:'old target'}:{})}));
 for(const r of runs)database.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?)').run(r.id,taskId,r.startedAt,r.state,null,JSON.stringify(r));
 return {database,stateDir,targetId,taskId,runs};
}
const upgrade=async args=>{const mod=await import('./proxmox-backup-store-upgrade.mjs').catch(()=>({}));assert.equal(typeof mod.upgradeStore,'function','upgradeStore must implement atomic v2 migration');return mod.upgradeStore(args);};
test('upgrade_preserves_ids_secrets_groups_and_legacy_restore_owner',async t=>{
 const f=await fixture(t),before=f.database.prepare('SELECT * FROM targets').all();
 const result=await upgrade({...f,clock:()=>Date.parse('2030-01-02T00:00:00Z')});assert.equal(result.fromVersion,1);assert.equal(result.toVersion,2);
 assert.deepEqual(f.database.prepare('SELECT * FROM targets').all(),before);
 const task=f.database.prepare('SELECT * FROM tasks').get();assert.equal(task.id,f.taskId);assert.equal(task.execution_uid,0);assert.equal(task.type,'backup');
 assert.deepEqual(JSON.parse(task.config),{shareId:'share',source:'original/path',backupId:'gui-'+f.taskId,archive:'data.pxar'});assert.equal(JSON.parse(task.schedule).simple.time,'02:30');assert.equal(JSON.parse(task.schedule).enabled,true);
 const after=f.database.prepare('SELECT body FROM runs ORDER BY rowid').all().map(x=>JSON.parse(x.body));assert.deepEqual(after.map(x=>x.id),f.runs.map(x=>x.id));
 for(let i=0;i<after.length;i++){assert.equal(after[i].taskId,f.runs[i].taskId);assert.equal(after[i].kind,f.runs[i].kind);assert.equal(after[i].recordOrigin,'legacy');assert.equal(after[i].requestSeq,null);assert.equal(after[i].executionUid,null);}
 assert.equal(after[0].snapshot,f.runs[0].snapshot);assert.equal(after[0].targetId,f.runs[0].targetId);assert.equal(after[1].trigger,'system');assert.equal(after[2].state,'interrupted');
 assert.equal((await fs.stat(result.backupPath)).mode&0o777,0o600);const backup=new DatabaseSync(result.backupPath);assert.equal(backup.prepare('PRAGMA user_version').get().user_version,1);assert.deepEqual(backup.prepare('SELECT * FROM targets').all(),before);backup.close();
});
for(const stage of ['after_tables','after_copy','before_version'])test('upgrade_failure_rolls_back_v1 '+stage,async t=>{
 const f=await fixture(t),before=['targets','tasks','runs','metadata'].map(table=>f.database.prepare('SELECT * FROM '+table).all());
 let reached=false;await assert.rejects(upgrade({...f,failpoint:point=>{if(point===stage){reached=true;throw Error('synthetic fault');}}}));assert.equal(reached,true,'failure must reach the injected migration stage');
 assert.equal(f.database.prepare('PRAGMA user_version').get().user_version,1);assert.deepEqual(['targets','tasks','runs','metadata'].map(table=>f.database.prepare('SELECT * FROM '+table).all()),before);
});
test('upgrade_reopen_is_idempotent and unknown_uid_stays_unbound',async t=>{const f=await fixture(t);f.database.prepare('UPDATE tasks SET schedule=?').run('{"enabled":false}');await upgrade(f);assert.equal(f.database.prepare('SELECT execution_uid FROM tasks').get().execution_uid,null);const again=await upgrade(f);assert.equal(again.fromVersion,2);assert.equal(again.backupPath,null);});

test('wrong_modes_links_and_sidecars_fail_closed',async t=>{
 for(const mode of ['directory','file','symlink','hardlink','journal','wal','shm'])await t.test(mode,async t=>{
  const f=await fixture(t),file=join(f.stateDir,'workflow.sqlite');
  if(mode==='directory')await fs.chmod(f.stateDir,0o755);
  if(mode==='file')await fs.chmod(file,0o644);
  if(mode==='hardlink')await fs.link(file,join(f.stateDir,'linked'));
  if(mode==='symlink'){await fs.rename(file,file+'.original');await fs.symlink(file+'.original',file);}
  if(['journal','wal','shm'].includes(mode))await fs.writeFile(file+'-'+mode,'synthetic',{mode:mode==='journal'?0o644:0o600});
  if(mode==='journal')await fs.chmod(file+'-journal',0o644);
  if(mode==='journal')assert.equal((await fs.stat(file+'-journal')).mode&0o777,0o644,'fixture must expose the rollback journal before testing the guard');
  await assert.rejects(upgrade(f),{code:'storage_unavailable'});assert.equal(f.database.prepare('PRAGMA user_version').get().user_version,1);
 });
});
test('invalid v1 schema fails without creating an upgrade copy',async t=>{const f=await fixture(t);f.database.exec('ALTER TABLE tasks ADD COLUMN surprise TEXT');await assert.rejects(upgrade(f),{code:'storage_unavailable'});assert.deepEqual((await fs.readdir(f.stateDir)).filter(x=>x.startsWith('.workflow')),[]);});

test('descriptor anchored Linux store path remains private',{skip:process.platform!=='linux'?'Linux /proc descriptor path':false},async t=>{
 const f=await fixture(t),handle=await fs.open(f.stateDir,'r');try{const result=await upgrade({...f,stateDir:'/proc/self/fd/'+handle.fd});assert.equal(result.toVersion,2);assert(!result.backupPath.startsWith('/proc/'));}finally{await handle.close();}
});

test('invalid legacy schedules roll back without coercing or discarding source facts',async t=>{
 const valid={enabled:true,time:'02:30',timeZone:'Asia/Shanghai',ownerUid:0,nextRunAt:'2030-01-02T00:00:00.000Z'};
 const invalid=[null,0,'',[],{},...[0,null,'',1,'false'].map(enabled=>({enabled})),{enabled:false,time:'02:30'},{enabled:false,ownerUid:0},{enabled:false,extra:'unknown'},{...valid,extra:'unknown'},{...valid,mode:null},{...valid,ownerUid:null},{...valid,ownerUid:-1},{...valid,ownerUid:undefined},{...valid,nextRunAt:undefined},{...valid,nextRunAt:2030},{...valid,time:'24:00'},{...valid,timeZone:'invalid'}];
 for(const [index,schedule] of invalid.entries())await t.test('shape '+index,async t=>{
  const f=await fixture(t);f.database.prepare('UPDATE tasks SET schedule=?').run(JSON.stringify(schedule));
  const before=['targets','tasks','runs','metadata'].map(table=>f.database.prepare('SELECT * FROM '+table).all());
  await assert.rejects(upgrade(f));assert.equal(f.database.prepare('PRAGMA user_version').get().user_version,1);
  assert.deepEqual(['targets','tasks','runs','metadata'].map(table=>f.database.prepare('SELECT * FROM '+table).all()),before);
 });
});
