import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {taskRunSchema,writeRun} from './proxmox-backup-schema.mjs';
import {fail,validateStoredRun,validateTask} from './proxmox-backup-model.mjs';
import {parseSchedule} from './proxmox-backup-schedule.mjs';

const validUid=v=>Number.isSafeInteger(v)&&v>=0&&v<=0xfffffffe;
export function normalizeLegacyTask(t){
 validateTask({name:t.name,type:'backup',targetId:t.targetId,config:{shareId:t.shareId,source:t.source}});
 if(t.backupId!=='gui-'+t.id||t.archive!=='data.pxar')fail('storage_unavailable',503);
 const s=t.schedule??{enabled:false};let schedule;
 if(!s.mode&&(Object.keys(s).some(k=>!['enabled','time','timeZone','ownerUid','nextRunAt'].includes(k))||!s.enabled&&Object.keys(s).length!==1))fail('storage_unavailable',503);
 if(s.nextRunAt!==undefined&&(typeof s.nextRunAt!=='string'||!Number.isFinite(Date.parse(s.nextRunAt))||new Date(s.nextRunAt).toISOString()!==s.nextRunAt))fail('storage_unavailable',503);
 if(s.mode||s===null)schedule=parseSchedule(s);
 else{parseSchedule(s.enabled?{enabled:true,time:s.time,timeZone:s.timeZone}:{enabled:false});schedule=s.time?parseSchedule({enabled:s.enabled,mode:'simple',timeZone:s.timeZone,simple:{frequency:'daily',time:s.time}}):null;}
 if(s.ownerUid!==undefined&&!validUid(s.ownerUid))fail('storage_unavailable',503);
 return {id:t.id,name:t.name,type:'backup',targetId:t.targetId,config:{shareId:t.shareId,source:t.source,backupId:t.backupId,archive:t.archive},schedule,execution:{timeoutSeconds:1800,overlapPolicy:'skip'},executionUid:s.ownerUid??null,revision:t.revision??1,executionRevision:t.executionRevision??1,scheduleRevision:1,scheduleCheckpoint:null};
}
export function insertTask(db,t){db.prepare('INSERT INTO tasks(id,name,type,target_id,execution_uid,config,schedule,execution,revision,execution_revision,schedule_revision,schedule_checkpoint) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(t.id,t.name,t.type,t.targetId,t.executionUid??null,JSON.stringify(t.config),t.schedule?JSON.stringify(t.schedule):null,JSON.stringify(t.execution),t.revision,t.executionRevision,t.scheduleRevision, t.scheduleCheckpoint?JSON.stringify(t.scheduleCheckpoint):null);}
export function recoverRun(r,clock){
 if(['running','stopping','queued'].includes(r.state))return {...r,state:r.state==='queued'?'cancelled':'interrupted',detail:'operation_interrupted',finishedAt:new Date(Math.max(clock(),Date.parse(r.startedAt??r.requestedAt??0))).toISOString()};
 return r;
}
export function checkIntegrity(db){if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)fail('storage_unavailable',503);}
const privateStat=(s,dir)=>s.uid===process.getuid()&&(s.mode&0o7777)===(dir?0o700:0o600)&&(dir?s.isDirectory():s.isFile()&&s.nlink===1);
const pinnedPath=path=>process.platform==='linux'&&/^\/proc\/self\/fd\/\d+$/.test(path);
async function checkPrivate(stateDir){
 // Linux store pins this directory descriptor before opening the database.
 const pinned=pinnedPath(stateDir);
 if(!privateStat(await (pinned?fs.stat(stateDir):fs.lstat(stateDir)),true))fail('storage_unavailable',503);
 for(const suffix of ['','-journal','-wal','-shm']){const s=await fs.lstat(join(stateDir,'workflow.sqlite')+suffix).catch(e=>{if(e.code!=='ENOENT')throw e;});if(!suffix&&!s||s&&(!privateStat(s,false)||['-wal','-shm'].includes(suffix)))fail('storage_unavailable',503);}
}
function checkV1(db){
 const expected={targets:'id,name,connection,secret,revision,execution_revision',metadata:'key,value',tasks:'id,name,share_id,source,target_id,backup_id,archive,revision,schedule,execution_revision,manual_at,manual_for',runs:'id,task_id,started_at,state,configuration_key,body'};
 for(const [table,columns] of Object.entries(expected))if(db.prepare('PRAGMA table_info('+table+')').all().map(r=>r.name).join(',')!==columns)fail('storage_unavailable',503);
}
/** Caller owns the sole writer and awaits this before starting workers. */
export async function upgradeStore({database,stateDir,clock=Date.now,failpoint=()=>{}}){
 await checkPrivate(stateDir);const version=database.prepare('PRAGMA user_version').get().user_version;
 if(version===2){checkIntegrity(database);return {fromVersion:2,toVersion:2,backupPath:null};}
 if(version!==1)fail('storage_unavailable',503);checkV1(database);checkIntegrity(database);
 const backupName='.workflow-v1-'+randomUUID()+'.sqlite',backupPath=join(stateDir,backupName);
 const durableBackupPath=join(await fs.realpath(stateDir),backupName);
 let handle;
 try{
  handle=await fs.open(backupPath,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|constants.O_NOFOLLOW,0o600);await handle.chmod(0o600);const identity=await handle.stat();
  // VACUUM INTO is supported by the minimum Node 22.13 runtime. Restrict creation mode synchronously.
  const mask=process.umask(0o077);try{database.prepare('VACUUM INTO ?').run(backupPath);}finally{process.umask(mask);}
  const s=await fs.lstat(backupPath);if(!privateStat(s,false)||s.ino!==identity.ino||s.dev!==identity.dev)fail('storage_unavailable',503);
  const {DatabaseSync}=await import('node:sqlite');const backup=new DatabaseSync(backupPath,{readOnly:true});try{checkIntegrity(backup);checkV1(backup);if(backup.prepare('PRAGMA user_version').get().user_version!==1)fail('storage_unavailable',503);}finally{backup.close();}
  await handle.sync();await handle.close();handle=undefined;const dir=await fs.open(stateDir,constants.O_RDONLY|constants.O_DIRECTORY|(pinnedPath(stateDir)?0:constants.O_NOFOLLOW));try{await dir.sync();}finally{await dir.close();}
 }catch(e){await handle?.close();await fs.rm(backupPath,{force:true});throw e;}
 await checkPrivate(stateDir);
 database.exec('BEGIN IMMEDIATE');
 try{
  const tasks=database.prepare('SELECT * FROM tasks ORDER BY rowid').all().map(r=>normalizeLegacyTask({id:r.id,name:r.name,shareId:r.share_id,source:r.source,targetId:r.target_id,backupId:r.backup_id,archive:r.archive,revision:r.revision,executionRevision:r.execution_revision,schedule:JSON.parse(r.schedule)}));
  const runs=database.prepare('SELECT * FROM runs ORDER BY rowid').all().map(row=>{const r=JSON.parse(row.body);if(r.id!==row.id||r.taskId!==row.task_id||r.state!==row.state||r.startedAt!==row.started_at||(r.configurationKey??null)!==row.configuration_key)fail('storage_unavailable',503);return validateStoredRun(recoverRun(r,clock),{legacy:true});});
  database.exec('DROP TABLE runs; DROP TABLE tasks;');database.exec(taskRunSchema);failpoint('after_tables');
  for(const t of tasks)insertTask(database,t);for(const r of runs)writeRun(database,r);failpoint('after_copy');
  database.exec("INSERT OR IGNORE INTO metadata VALUES('scheduled_concurrency',2); INSERT OR IGNORE INTO metadata VALUES('run_sequence',0);");
  if(database.prepare('SELECT count(*) AS n FROM tasks').get().n!==tasks.length||database.prepare('SELECT count(*) AS n FROM runs').get().n!==runs.length)fail('storage_unavailable',503);
  checkIntegrity(database);failpoint('before_version');database.exec('PRAGMA user_version=2; COMMIT');
 }catch(e){database.exec('ROLLBACK');throw e;}
 await checkPrivate(stateDir);return {fromVersion:1,toVersion:2,backupPath:durableBackupPath};
}
