import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {isAbsolute,join,normalize} from 'node:path';
import {fail,validateTarget,validateTask,validateStoredRun,executionKey,taskExpected} from './proxmox-backup-model.mjs';
import {parseSchedule} from './proxmox-backup-schedule.mjs';
import {readLegacyState} from './proxmox-backup-migration.mjs';

const schema=`
 CREATE TABLE targets(id TEXT PRIMARY KEY,name TEXT NOT NULL,connection TEXT NOT NULL,secret TEXT,revision INTEGER NOT NULL CHECK(revision>0),execution_revision INTEGER NOT NULL CHECK(execution_revision>0));
 CREATE TABLE metadata(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
 INSERT INTO metadata VALUES('migration_pending',1);
 CREATE TABLE tasks(id TEXT PRIMARY KEY,name TEXT NOT NULL,share_id TEXT NOT NULL,source TEXT NOT NULL,target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,backup_id TEXT NOT NULL,archive TEXT NOT NULL CHECK(archive='data.pxar'),revision INTEGER NOT NULL CHECK(revision>0),schedule TEXT NOT NULL,execution_revision INTEGER NOT NULL CHECK(execution_revision>0),manual_at TEXT,manual_for TEXT);
 CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,started_at TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed','interrupted','skipped')),configuration_key TEXT,body TEXT NOT NULL);
 CREATE INDEX runs_task_time ON runs(task_id,started_at DESC,id DESC);
 PRAGMA user_version=1;`;
const copy=x=>JSON.parse(JSON.stringify(x));

export function createStateStore({stateDir,clock=Date.now,historyLimit=500}={}){
  let database,initializing,directoryHandle,directoryIdentity,closed=false;
  const diskFile=typeof stateDir==='string'?join(stateDir,'workflow.sqlite'):undefined;
  let file,fileIdentity;
  const privateStat=(s,directory)=>s.uid===process.getuid()&&(s.mode&0o7777)===(directory?0o700:0o600)&&(directory?s.isDirectory():s.isFile()&&s.nlink===1);
  async function checkDirectory(){
    const s=await fs.lstat(stateDir);if(!privateStat(s,true)||directoryIdentity&&(s.dev!==directoryIdentity.dev||s.ino!==directoryIdentity.ino))fail('storage_unavailable',503);
    return s;
  }
  async function checkFiles(){
    await checkDirectory();
    for(const suffix of ['', '-journal','-wal','-shm']){
      const s=await fs.lstat(file+suffix).catch(e=>{if(e.code!=='ENOENT')throw e;});
      if(suffix===''&&(!s||fileIdentity&&(s.ino!==fileIdentity.ino||s.dev!==fileIdentity.dev)))fail('storage_unavailable',503);
      if(s&&!privateStat(s,false))fail('storage_unavailable',503);
      if(s&&['-wal','-shm'].includes(suffix))fail('storage_unavailable',503);
    }
  }
  function pragmas(db){db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=2500;');}
  function transaction(action){database.exec('BEGIN IMMEDIATE');try{const result=action();database.exec('COMMIT');return result;}catch(e){database.exec('ROLLBACK');throw e;}}
  function targetRow(id,includeSecret=false){const r=database.prepare('SELECT id,name,connection,revision,execution_revision,secret IS NOT NULL AS configured'+(includeSecret?',secret':'')+' FROM targets WHERE id=?').get(id);if(!r)fail('target_not_found',404);return {id:r.id,name:r.name,connection:JSON.parse(r.connection),...(includeSecret?{secret:r.secret}:{}),credentialConfigured:!!r.configured,revision:r.revision,executionRevision:r.execution_revision};}
  function publicTarget(t){return {id:t.id,name:t.name,...t.connection,revision:t.revision,executionRevision:t.executionRevision,credentialConfigured:t.credentialConfigured??typeof t.secret==='string',taskCount:database.prepare('SELECT count(*) AS n FROM tasks WHERE target_id=?').get(t.id).n};}
  function taskRow(id){const r=database.prepare('SELECT * FROM tasks WHERE id=?').get(id);if(!r)fail('task_not_found',404);
    const s=JSON.parse(r.schedule),keys=['enabled','time','timeZone','ownerUid','nextRunAt'];
    if(!s||typeof s.enabled!=='boolean'||Object.keys(s).some(k=>!keys.includes(k))||!s.enabled&&Object.keys(s).length!==1)fail('storage_unavailable',503);
    try{parseSchedule(s.enabled?{enabled:true,time:s.time,timeZone:s.timeZone}:s);}catch{fail('storage_unavailable',503);}
    if(s.enabled&&(!Number.isInteger(s.ownerUid)||s.ownerUid<0||s.ownerUid>0xfffffffe||typeof s.nextRunAt!=='string'||!Number.isFinite(Date.parse(s.nextRunAt))||new Date(s.nextRunAt).toISOString()!==s.nextRunAt||!r.manual_at||r.manual_for!==executionKey({id:r.id,shareId:r.share_id,source:r.source,targetId:r.target_id,executionRevision:r.execution_revision},targetRow(r.target_id))))fail('storage_unavailable',503);
    return {id:r.id,name:r.name,shareId:r.share_id,source:r.source,targetId:r.target_id,backupId:r.backup_id,archive:r.archive,revision:r.revision,executionRevision:r.execution_revision,schedule:JSON.parse(r.schedule),...(r.manual_at?{manualBackupAt:r.manual_at,manualBackupFor:r.manual_for}:{})};}
  function runRows(id){return database.prepare('SELECT body FROM runs WHERE task_id=? ORDER BY started_at DESC,id DESC').all(id).map(r=>JSON.parse(r.body));}
  function publicTask(t){const a=targetRow(t.targetId),key=executionKey(t,a),last=runRows(t.id).find(r=>r.configurationKey===key);return {...t,targetRevision:a.revision,expectedRevision:taskExpected(t,a),state:last?.state??'idle',...(last?{lastRun:last}:{}),...(t.manualBackupFor===key?{}:{manualBackupAt:undefined,manualBackupFor:undefined})};}
  function putTarget(t){database.prepare('INSERT INTO targets VALUES(?,?,?,?,?,?)').run(t.id,t.name,JSON.stringify(t.connection),t.secret,t.revision,t.executionRevision);}
  function putTask(t){database.prepare('INSERT INTO tasks(id,name,share_id,source,target_id,backup_id,archive,revision,schedule,execution_revision) VALUES(?,?,?,?,?,?,?,?,?,?)').run(t.id,t.name,t.shareId,t.source,t.targetId,t.backupId,t.archive,t.revision,JSON.stringify(t.schedule??{enabled:false}),t.executionRevision??1);}
  function putRun(value){
    const r=validateStoredRun(value),existing=database.prepare('SELECT task_id FROM runs WHERE id=?').get(r.id);
    if(existing&&existing.task_id!==r.taskId)fail('invalid_run');taskRow(r.taskId);
    database.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at,state=excluded.state,configuration_key=excluded.configuration_key,body=excluded.body').run(r.id,r.taskId,r.startedAt,r.state,r.configurationKey??null,JSON.stringify(r));
    database.prepare('DELETE FROM runs WHERE id IN (SELECT id FROM runs ORDER BY started_at DESC,id DESC LIMIT -1 OFFSET ?)').run(historyLimit);
    if(r.kind==='backup'&&r.trigger==='manual'&&r.state==='succeeded'&&r.configurationKey===executionKey(taskRow(r.taskId),targetRow(taskRow(r.taskId).targetId)))database.prepare('UPDATE tasks SET manual_at=?,manual_for=? WHERE id=?').run(r.finishedAt,r.configurationKey,r.taskId);
    return r;
  }
  async function init(){
    if(closed)fail('storage_unavailable',503);if(initializing)return initializing;
    initializing=(async()=>{
      if(typeof stateDir!=='string'||!isAbsolute(stateDir)||normalize(stateDir)!==stateDir)fail('workflow_unavailable',503);
      if(!Number.isInteger(historyLimit)||historyLimit<1||historyLimit>500)fail('storage_unavailable',503);
      let DatabaseSync;try{({DatabaseSync}=await import('node:sqlite'));}catch{fail('runtime_unsupported',503);}
      const created=await fs.mkdir(stateDir,{recursive:true,mode:0o700});if(created)await fs.chmod(stateDir,0o700);
      directoryIdentity=await checkDirectory();directoryHandle=await fs.open(stateDir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      const pinned=await directoryHandle.stat();if(pinned.ino!==directoryIdentity.ino||pinned.dev!==directoryIdentity.dev)fail('storage_unavailable',503);
      const root=process.platform==='linux'?'/proc/self/fd/'+directoryHandle.fd:stateDir;file=join(root,'workflow.sqlite');
      const present=await fs.lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
      if(!present){
        for(const name of ['tasks.json.migrated','runs.json.migrated'])if(await fs.lstat(join(root,name)).catch(e=>{if(e.code!=='ENOENT')throw e;}))fail('storage_unavailable',503);
        const legacy=await readLegacyState(root),temporary=join(root,'.migration-'+randomUUID()+'.sqlite');
        try{
          const handle=await fs.open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);await handle.chmod(0o600);await handle.close();
          database=new DatabaseSync(temporary);pragmas(database);database.exec(schema);
          transaction(()=>{for(const t of legacy.targets)putTarget(t);for(const t of legacy.tasks)putTask(t);for(const r of legacy.runs)putRun(r);});
          if(database.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||database.prepare('PRAGMA foreign_key_check').all().length)fail('storage_unavailable',503);
          database.close();database=undefined;
          const handle2=await fs.open(temporary,constants.O_RDONLY|constants.O_NOFOLLOW);await handle2.sync();await handle2.close();await checkDirectory();
          if(process.platform==='linux')await new Promise((resolve,reject)=>{
            const name=temporary.slice(temporary.lastIndexOf('/')+1),helper=fileURLToPath(new URL('./bin/pb-publish',import.meta.url));
            const child=spawn(helper,['--file',name,'workflow.sqlite'],{env:{LC_ALL:'C'},stdio:['ignore','ignore','ignore','ignore',directoryHandle.fd,directoryHandle.fd]});child.once('error',reject);child.once('close',code=>code===0?resolve():reject(Error()));
          });else await fs.rename(temporary,file);
          await directoryHandle.sync();
        }finally{database?.close();database=undefined;await fs.rm(temporary,{force:true});await fs.rm(temporary+'-journal',{force:true});}
      }
      fileIdentity=await fs.lstat(file);await checkFiles();database=new DatabaseSync(file);pragmas(database);
      if(database.prepare('PRAGMA user_version').get().user_version!==1||database.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||database.prepare('PRAGMA foreign_key_check').all().length)fail('storage_unavailable',503);
      if(database.prepare("SELECT value FROM metadata WHERE key='migration_pending'").get()?.value===1){
        for(const name of ['tasks.json','runs.json']){
          const source=join(root,name),backup=source+'.migrated',s=await fs.lstat(source).catch(e=>{if(e.code!=='ENOENT')throw e;});
          if(!s)continue;
          if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||![0o600,0o700].includes(s.mode&0o7777)||await fs.lstat(backup).catch(e=>{if(e.code!=='ENOENT')throw e;}))fail('storage_unavailable',503);
          await fs.rename(source,backup);
        }
        await directoryHandle.sync();database.prepare("UPDATE metadata SET value=0 WHERE key='migration_pending'").run();
      }
      transaction(()=>{for(const row of database.prepare("SELECT body FROM runs WHERE state='running'").all()){const r=JSON.parse(row.body);putRun({...r,state:'interrupted',detail:'operation_interrupted',finishedAt:new Date(Math.max(clock(),Date.parse(r.startedAt))).toISOString()});}});
    })().catch(async e=>{database?.close();database=undefined;await directoryHandle?.close();directoryHandle=undefined;if(['workflow_unavailable','runtime_unsupported'].includes(e.code))throw e;fail('storage_unavailable',503);});
    return initializing;
  }
  async function access(fn){await init();try{await checkFiles();const result=fn();await checkFiles();return copy(result);}catch(e){if(e.code)throw e;fail('storage_unavailable',503);}}
  const targetVersion=(t,v)=>{if(v!==t.revision)fail('target_changed',409);};
  const taskVersion=(t,v)=>{if(v!==undefined&&v!==taskExpected(t,targetRow(t.targetId)))fail('task_changed',409);};
  return {
    init,
    async close(){if(closed)return;closed=true;try{await initializing;}catch{}database?.close();database=undefined;await directoryHandle?.close();directoryHandle=undefined;},
    listTargets:()=>access(()=>database.prepare('SELECT id FROM targets ORDER BY rowid').all().map(r=>publicTarget(targetRow(r.id)))),
    createTarget:body=>access(()=>transaction(()=>{if(database.prepare('SELECT count(*) AS n FROM targets').get().n>=1000)fail('size_limit',413);const t={id:randomUUID(),...validateTarget(body),revision:1,executionRevision:1};putTarget(t);return publicTarget(t);})),
    updateTarget:(id,body)=>access(()=>transaction(()=>{targetVersion(targetRow(id),body.expectedRevision);const old=targetRow(id,true);const next=validateTarget(body,{old}),changed=JSON.stringify(next.connection)!==JSON.stringify(old.connection)||next.secret!==old.secret;
      database.prepare('UPDATE targets SET name=?,connection=?,secret=?,revision=revision+1,execution_revision=execution_revision+? WHERE id=?').run(next.name,JSON.stringify(next.connection),next.secret,changed?1:0,id);
      if(changed)database.prepare('UPDATE tasks SET manual_at=NULL,manual_for=NULL,schedule=? WHERE target_id=?').run('{"enabled":false}',id);return publicTarget(targetRow(id));})),
    deleteTarget:(id,revision)=>access(()=>transaction(()=>{const t=targetRow(id);targetVersion(t,revision);const refs=database.prepare('SELECT id,name FROM tasks WHERE target_id=?').all(id);if(refs.length)throw Object.assign(new Error('target_in_use'),{code:'target_in_use',status:409,tasks:refs});database.prepare('DELETE FROM targets WHERE id=?').run(id);return {deleted:true};})),
    resolveTarget:id=>access(()=>{const t=targetRow(id,true);if(typeof t.secret!=='string')fail('credential_missing',409);return {target:publicTarget(t),secret:t.secret};}),
    listTasks:()=>access(()=>database.prepare('SELECT id FROM tasks ORDER BY rowid').all().map(r=>publicTask(taskRow(r.id)))),
    createTask:body=>access(()=>transaction(()=>{if(database.prepare('SELECT count(*) AS n FROM tasks').get().n>=1000)fail('size_limit',413);const t={id:randomUUID(),...validateTask(body),archive:'data.pxar',revision:1,executionRevision:1,schedule:{enabled:false}};targetRow(t.targetId);t.backupId='gui-'+t.id;putTask(t);return publicTask(t);})),
    updateTask:(id,body)=>access(()=>transaction(()=>{const old=taskRow(id);taskVersion(old,body.expectedRevision);const t=validateTask(body);targetRow(t.targetId);const changed=t.source!==old.source||t.shareId!==old.shareId||t.targetId!==old.targetId;
      database.prepare('UPDATE tasks SET name=?,share_id=?,source=?,target_id=?,revision=revision+1,execution_revision=execution_revision+? WHERE id=?').run(t.name,t.shareId,t.source,t.targetId,changed?1:0,id);if(changed)database.prepare('UPDATE tasks SET manual_at=NULL,manual_for=NULL,schedule=? WHERE id=?').run('{"enabled":false}',id);return publicTask(taskRow(id));})),
    resolveTask:id=>access(()=>{const t=taskRow(id),a=targetRow(t.targetId,true);if(typeof a.secret!=='string')fail('credential_missing',409);return {task:publicTask(t),target:publicTarget(a),secret:a.secret,configurationKey:executionKey(t,a)};}),
    deleteTask:(id,revision)=>access(()=>transaction(()=>{const t=taskRow(id);taskVersion(t,revision);if(runRows(id).some(r=>r.state==='running'))fail('operation_busy',409);database.prepare('DELETE FROM tasks WHERE id=?').run(id);return {deleted:true};})),
    listRuns:id=>access(()=>{taskRow(id);return runRows(id);}),
    upsertRun:run=>access(()=>transaction(()=>putRun(run))),
    deleteRun:(taskId,id,revision)=>access(()=>transaction(()=>{const t=taskRow(taskId);taskVersion(t,revision);const r=runRows(taskId).find(r=>r.id===id);if(!r)fail('run_not_found',404);if(r.state==='running')fail('operation_busy',409);database.prepare('DELETE FROM runs WHERE id=? AND task_id=?').run(id,taskId);return {deleted:true};})),
    saveSchedule:(id,schedule)=>access(()=>transaction(()=>{taskRow(id);database.prepare('UPDATE tasks SET schedule=? WHERE id=?').run(JSON.stringify(schedule),id);return publicTask(taskRow(id));})),
  };
}
