import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {isAbsolute,join,normalize} from 'node:path';
import {fail,validateTarget,validateTask,validateStoredRun,executionKey,taskExpected} from './proxmox-backup-model.mjs';
import {nextOccurrence,parseSchedule} from './proxmox-backup-schedule.mjs';
import {readLegacyState} from './proxmox-backup-migration.mjs';

import {createRunStore} from './proxmox-backup-run-store.mjs';
import {schema,writeRun} from './proxmox-backup-schema.mjs';
import {upgradeStore,insertTask,normalizeLegacyTask,recoverRun,checkIntegrity} from './proxmox-backup-store-upgrade.mjs';
const copy=x=>JSON.parse(JSON.stringify(x));

export function createStateStore({stateDir,clock=Date.now,historyLimit=500,deferNativeRecovery=false}={}){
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
  const legacyNext=new Map();
  function taskRow(id){const r=database.prepare('SELECT * FROM tasks WHERE id=?').get(id);if(!r)fail('task_not_found',404);
    const config=JSON.parse(r.config),execution=JSON.parse(r.execution),inputConfig={...config};
    if(r.type==='backup'){if(config.backupId!=='gui-'+r.id||config.archive!=='data.pxar')fail('storage_unavailable',503);delete inputConfig.backupId;delete inputConfig.archive;}
    validateTask({name:r.name,type:r.type,targetId:r.target_id,config:inputConfig,execution});
    if(r.execution_uid!==null&&(!Number.isSafeInteger(r.execution_uid)||r.execution_uid<0||r.execution_uid>0xfffffffe))fail('storage_unavailable',503);
    return {id:r.id,name:r.name,type:r.type,targetId:r.target_id,config,schedule:r.schedule===null?null:parseSchedule(JSON.parse(r.schedule)),execution,executionUid:r.execution_uid,revision:r.revision,executionRevision:r.execution_revision,scheduleRevision:r.schedule_revision,scheduleCheckpoint:r.schedule_checkpoint===null?null:JSON.parse(r.schedule_checkpoint)};}
  function runRows(id){return database.prepare('SELECT body,record_origin FROM runs WHERE task_id=? ORDER BY COALESCE(requested_at,started_at) DESC,id DESC').all(id).map(r=>validateStoredRun(JSON.parse(r.body),{taskType:taskRow(id).type,legacy:r.record_origin==='legacy'}));}
  function publicTask(t,{canonical=false}={}){const a=targetRow(t.targetId),key=executionKey(t,a),runs=runRows(t.id),last=runs.find(r=>r.configurationKey===key),manual=runs.find(r=>r.kind==='backup'&&r.trigger==='manual'&&r.state==='succeeded'&&r.configurationKey===key);
    // Transitional read aliases for the v1 workflow/UI, never persisted as a second source.
    const schedule=t.schedule&&{...t.schedule};
    if(!canonical&&t.type==='backup'&&schedule?.mode==='simple'&&schedule.simple.frequency==='daily')Object.assign(schedule,{time:schedule.simple.time,ownerUid:t.executionUid,nextRunAt:legacyNext.get(t.id)??nextOccurrence(schedule,clock())});
    return {...t,...(!canonical&&t.type==='backup'?t.config:{}),schedule:!canonical&&t.type==='backup'?(schedule??{enabled:false}):schedule,targetRevision:a.revision,expectedRevision:taskExpected({...t,schedule:!canonical&&t.type==='backup'?(schedule??{enabled:false}):schedule},a),state:last?.state??'idle',...(last?{lastRun:last}:{}),...(!canonical&&manual?{manualBackupAt:manual.finishedAt,manualBackupFor:key}:{})};}
  function putTarget(t){database.prepare('INSERT INTO targets VALUES(?,?,?,?,?,?)').run(t.id,t.name,JSON.stringify(t.connection),t.secret,t.revision,t.executionRevision);}
  function putTask(t){insertTask(database,t);}
  function pruneRuns(){database.prepare("DELETE FROM runs WHERE id IN (SELECT id FROM runs WHERE state NOT IN ('queued','running','stopping') ORDER BY COALESCE(requested_at,started_at) DESC,id DESC LIMIT -1 OFFSET ?)").run(historyLimit);}
  function putRun(value,{migration=false}={}){
    const task=taskRow(value.taskId),existing=database.prepare('SELECT task_id,record_origin,body FROM runs WHERE id=?').get(value.id);
    if(existing&&existing.task_id!==value.taskId)fail('invalid_run');
    if(!migration&&value.recordOrigin==='legacy')fail('invalid_run');
    let input=value;
    if(!migration&&!Object.hasOwn(value,'requestSeq')&&!Object.hasOwn(value,'recordOrigin')){
      // Old internal writer: facts describe this new acceptance, never migrated history.
      if(existing){const accepted=JSON.parse(existing.body);if(existing.record_origin!=='native')fail('invalid_run');input={...accepted,...value};}
      else{
        const seq=database.prepare("UPDATE metadata SET value=value+1 WHERE key='run_sequence' RETURNING value").get().value,now=new Date(clock()).toISOString();
        input={...value,recordOrigin:'native',requestSeq:seq,requestedAt:now,deadlineAt:new Date(Date.parse(now)+task.execution.timeoutSeconds*1000).toISOString(),executionUid:task.executionUid,triggeredByUid:null};
        if(input.trigger==='schedule'&&(!input.triggerKey||!input.scheduledAt||!input.triggeredAt||!input.nextScheduledAt))fail('invalid_run');
      }
      if(input.state==='skipped')input.startedAt=null;
    }
    const r=validateStoredRun(input,{taskType:task.type,legacy:migration});writeRun(database,r);
    if(!migration)database.prepare("UPDATE metadata SET value=max(value,?) WHERE key='run_sequence'").run(r.requestSeq);
    if(!migration)pruneRuns();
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
          transaction(()=>{for(const t of legacy.targets)putTarget(t);for(const t of legacy.tasks)putTask(t);for(const r of legacy.runs)putRun(r,{migration:true});checkIntegrity(database);database.exec('PRAGMA user_version=2');});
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
      await upgradeStore({database,stateDir:root,clock});
      if(database.prepare('PRAGMA user_version').get().user_version!==2||database.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||database.prepare('PRAGMA foreign_key_check').all().length)fail('storage_unavailable',503);
      if(database.prepare("SELECT value FROM metadata WHERE key='migration_pending'").get()?.value===1){
        for(const name of ['tasks.json','runs.json']){
          const source=join(root,name),backup=source+'.migrated',s=await fs.lstat(source).catch(e=>{if(e.code!=='ENOENT')throw e;});
          if(!s)continue;
          if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||![0o600,0o700].includes(s.mode&0o7777)||await fs.lstat(backup).catch(e=>{if(e.code!=='ENOENT')throw e;}))fail('storage_unavailable',503);
          await fs.rename(source,backup);
        }
        await directoryHandle.sync();database.prepare("UPDATE metadata SET value=0 WHERE key='migration_pending'").run();
      }
      transaction(()=>{for(const row of database.prepare("SELECT body,record_origin FROM runs WHERE state IN ('running','stopping','queued')").all()){
        if(deferNativeRecovery&&row.record_origin==='native')continue;
        const r=recoverRun(JSON.parse(row.body),clock);writeRun(database,validateStoredRun(r,{taskType:taskRow(r.taskId).type,legacy:row.record_origin==='legacy'}));
      }});
      for(const row of database.prepare('SELECT id FROM tasks').all()){const t=taskRow(row.id);if(t.schedule?.enabled)legacyNext.set(t.id,nextOccurrence(t.schedule,clock()));}

    })().catch(async e=>{database?.close();database=undefined;await directoryHandle?.close();directoryHandle=undefined;if(['workflow_unavailable','runtime_unsupported'].includes(e.code))throw e;fail('storage_unavailable',503);});
    return initializing;
  }
  async function access(fn){await init();try{await checkFiles();const result=fn();await checkFiles();return copy(result);}catch(e){if(e.code)throw e;fail('storage_unavailable',503);}}
  const targetVersion=(t,v)=>{if(v!==t.revision)fail('target_changed',409);};
  const taskVersion=(t,v)=>{if(v!==undefined&&v!==taskExpected(t,targetRow(t.targetId))&&v!==taskExpected({...t,schedule:t.type==='backup'?(t.schedule??{enabled:false}):t.schedule},targetRow(t.targetId)))fail('task_changed',409);};
  const runStore=createRunStore({db:()=>database,access,transaction,taskRow,targetRow,taskVersion,publicTask,clock,pruneRuns});
  return {
    ...runStore.methods,
    init,
    // Trusted caller must prove OS recovery before releasing native claims.
    recoverNativeRuns:()=>access(()=>transaction(()=>{for(const row of database.prepare("SELECT body FROM runs WHERE record_origin='native' AND state IN ('running','stopping','queued')").all()){const r=recoverRun(JSON.parse(row.body),clock);writeRun(database,validateStoredRun(r,{taskType:taskRow(r.taskId).type}));}return null;})),
    async close(){if(closed)return;closed=true;try{await initializing;}catch{}database?.close();database=undefined;await directoryHandle?.close();directoryHandle=undefined;},
    listTargets:()=>access(()=>database.prepare('SELECT id FROM targets ORDER BY rowid').all().map(r=>publicTarget(targetRow(r.id)))),
    createTarget:body=>access(()=>transaction(()=>{if(database.prepare('SELECT count(*) AS n FROM targets').get().n>=1000)fail('size_limit',413);const t={id:randomUUID(),...validateTarget(body),revision:1,executionRevision:1};putTarget(t);return publicTarget(t);})),
    updateTarget:(id,body)=>access(()=>transaction(()=>{targetVersion(targetRow(id),body.expectedRevision);const old=targetRow(id,true);const next=validateTarget(body,{old}),changed=JSON.stringify(next.connection)!==JSON.stringify(old.connection)||next.secret!==old.secret;
      database.prepare('UPDATE targets SET name=?,connection=?,secret=?,revision=revision+1,execution_revision=execution_revision+? WHERE id=?').run(next.name,JSON.stringify(next.connection),next.secret,changed?1:0,id);
      if(changed)for(const row of database.prepare('SELECT id FROM tasks WHERE target_id=?').all(id))runStore.cancelQueuedSync({taskId:row.id});
      return publicTarget(targetRow(id));})),
    deleteTarget:(id,revision)=>access(()=>transaction(()=>{const t=targetRow(id);targetVersion(t,revision);const refs=database.prepare('SELECT id,name FROM tasks WHERE target_id=?').all(id);if(refs.length)throw Object.assign(new Error('target_in_use'),{code:'target_in_use',status:409,tasks:refs});database.prepare('DELETE FROM targets WHERE id=?').run(id);return {deleted:true};})),
    resolveTarget:id=>access(()=>{const t=targetRow(id,true);if(typeof t.secret!=='string')fail('credential_missing',409);return {target:publicTarget(t),secret:t.secret};}),
    listTasks:(options)=>access(()=>database.prepare('SELECT id FROM tasks ORDER BY rowid').all().map(r=>publicTask(taskRow(r.id),options))),
    createTask:(body,{creatorUid=null}={})=>access(()=>transaction(()=>{if(database.prepare('SELECT count(*) AS n FROM tasks').get().n>=1000)fail('size_limit',413);
      if(creatorUid!==null&&(!Number.isSafeInteger(creatorUid)||creatorUid<0||creatorUid>0xfffffffe))fail('invalid_task');
      const input=validateTask(body),id=randomUUID(),typed=input.type?input:{name:input.name,type:'backup',targetId:input.targetId,config:{shareId:input.shareId,source:input.source},execution:{timeoutSeconds:1800,overlapPolicy:'skip'}};
      const t={id,...typed,config:{...typed.config,...(typed.type==='backup'?{backupId:'gui-'+id,archive:'data.pxar'}:{})},revision:1,executionRevision:1,scheduleRevision:1,schedule:null,executionUid:creatorUid,scheduleCheckpoint:null};targetRow(t.targetId);putTask(t);return publicTask(t);})),
    updateTask:(id,body)=>access(()=>transaction(()=>{const old=taskRow(id);taskVersion(old,body.expectedRevision);
      const flat=!('type' in body)&&!('config' in body)&&old.type==='backup';
      const input=flat?validateTask(body):validateTask(body,{old});const t=flat?{name:input.name,type:'backup',targetId:input.targetId,config:{shareId:input.shareId,source:input.source},execution:old.execution}:input;
      const config={...t.config,...(t.type==='backup'?{backupId:old.config.backupId,archive:old.config.archive}:{})};targetRow(t.targetId);
      const changed=JSON.stringify(config)!==JSON.stringify(old.config)||t.targetId!==old.targetId||JSON.stringify(t.execution)!==JSON.stringify(old.execution);
      database.prepare('UPDATE tasks SET name=?,config=?,target_id=?,execution=?,revision=revision+1,execution_revision=execution_revision+? WHERE id=?').run(t.name,JSON.stringify(config),t.targetId,JSON.stringify(t.execution),changed?1:0,id);
      if(changed)runStore.cancelQueuedSync({taskId:id});
      return publicTask(taskRow(id));})),
    resolveTask:(id,options)=>access(()=>{const t=taskRow(id),a=targetRow(t.targetId,true);if(typeof a.secret!=='string'&&!options?.allowMissingCredential)fail('credential_missing',409);return {task:publicTask(t,options),target:publicTarget(a),secret:a.secret??null,configurationKey:executionKey(t,a)};}),
    deleteTask:(id,revision)=>access(()=>transaction(()=>{const t=taskRow(id);taskVersion(t,revision);if(runRows(id).some(r=>['queued','running','stopping'].includes(r.state)))fail('operation_busy',409);database.prepare('DELETE FROM tasks WHERE id=?').run(id);return {deleted:true};})),
    listRuns:id=>access(()=>{taskRow(id);return runRows(id);}),
    upsertRun:run=>access(()=>transaction(()=>putRun(run))),
    deleteRun:(taskId,id,revision)=>access(()=>transaction(()=>{const t=taskRow(taskId);taskVersion(t,revision);const r=runRows(taskId).find(r=>r.id===id);if(!r)fail('run_not_found',404);if(['queued','running','stopping'].includes(r.state))fail('operation_busy',409);database.prepare('DELETE FROM runs WHERE id=? AND task_id=?').run(id,taskId);return {deleted:true};})),
    saveSchedule:(id,schedule,{executionUid,expectedRevision}={})=>access(()=>transaction(()=>{const old=taskRow(id);taskVersion(old,expectedRevision);if(old.type!=='backup')fail('invalid_schedule');
      if(schedule?.mode&&['time','ownerUid','nextRunAt'].some(k=>Object.hasOwn(schedule,k))){
        const {time,ownerUid,nextRunAt,...definition}=schedule;
        if(time!==undefined&&(definition.mode!=='simple'||definition.simple?.frequency!=='daily'||time!==definition.simple.time)||ownerUid!=null&&(!Number.isSafeInteger(ownerUid)||ownerUid<0||ownerUid>0xfffffffe)||nextRunAt!==undefined&&(typeof nextRunAt!=='string'||!Number.isFinite(Date.parse(nextRunAt))))fail('invalid_schedule');schedule=definition;
      }
      const legacy=schedule&&!schedule.mode;const canonical=legacy?normalizeLegacyTask({...old,...old.config,schedule}).schedule:parseSchedule(schedule);
      const changed=JSON.stringify(canonical)!==JSON.stringify(old.schedule);
      if(canonical?.enabled&&old.executionUid===null){if(executionUid===undefined)fail('authorization_required',409);runStore.bind(old,executionUid);}
      database.prepare('UPDATE tasks SET schedule=?,schedule_revision=schedule_revision+? WHERE id=?').run(canonical?JSON.stringify(canonical):null,changed?1:0,id);
      if(changed)runStore.cancelQueuedSync({taskId:id,scheduledOnly:true,detail:canonical?.enabled?'operation_interrupted':'schedule_disabled'});
      if(canonical?.enabled)legacyNext.set(id,nextOccurrence(canonical,clock()));else legacyNext.delete(id);return publicTask(taskRow(id));})),
  };
}
