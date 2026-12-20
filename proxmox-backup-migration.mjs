import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {connectionOf,connectionFields,nameOf,relativePath,uuid,fail,only} from './proxmox-backup-model.mjs';
import {parseSchedule} from './proxmox-backup-schedule.mjs';
import {normalizeLegacyTask} from './proxmox-backup-store-upgrade.mjs';
import {validateStoredRun} from './proxmox-backup-model.mjs';
import {validateRun} from './proxmox-backup-history.mjs';

async function readPrivate(file){
  let handle;
  try{
    const before=await fs.lstat(file);
    if(!before.isFile()||before.nlink!==1||before.uid!==process.getuid()||![0o600,0o700].includes(before.mode&0o7777)||before.size>1024*1024)fail('storage_unavailable',503);
    handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const after=await handle.stat();if(after.dev!==before.dev||after.ino!==before.ino)fail('storage_unavailable',503);
    const bytes=await handle.readFile();if(bytes.length>1024*1024)fail('storage_unavailable',503);
    return JSON.parse(bytes.toString());
  }catch(error){if(error.code==='ENOENT')return [];throw error;}
  finally{await handle?.close();}
}
export async function readLegacyState(stateDir){
  const tasks=await readPrivate(join(stateDir,'tasks.json')),runs=await readPrivate(join(stateDir,'runs.json'));
  if(!Array.isArray(tasks)||tasks.length>1000||!Array.isArray(runs)||runs.length>500)fail('storage_unavailable',503);
  const targets=[],byConnection=new Map(),ids=new Set(),history=new Map();
  const result=tasks.map(t=>{
    if(!only(t,['id','name','shareId','source','connection','archive','backupId','state','schedule','lastRun','manualBackupAt','manualBackupFor'])||!uuid(t.id)||ids.has(t.id)||t.backupId!=='gui-'+t.id||t.archive!=='data.pxar'||!['idle','running','succeeded','failed','interrupted'].includes(t.state)||typeof t.shareId!=='string'||!/^[-a-zA-Z0-9_]{1,100}$/.test(t.shareId)||!only(t.connection,connectionFields))fail('storage_unavailable',503);
    const stored=t.schedule??{enabled:false};
    if(!only(stored,['enabled','time','timeZone','ownerUid','nextRunAt'])||typeof stored.enabled!=='boolean'||!stored.enabled&&Object.keys(stored).some(k=>k!=='enabled'))fail('storage_unavailable',503);
    const calendar=parseSchedule(stored.enabled?{enabled:true,time:stored.time,timeZone:stored.timeZone}:{enabled:false});
    if(calendar.enabled&&(!Number.isInteger(stored.ownerUid)||stored.ownerUid<0||stored.ownerUid>0xfffffffe||typeof stored.nextRunAt!=='string'||!Number.isFinite(Date.parse(stored.nextRunAt))||new Date(stored.nextRunAt).toISOString()!==stored.nextRunAt))fail('storage_unavailable',503);
    ids.add(t.id);const connection=connectionOf(t.connection),key=JSON.stringify(connection);
    let targetId=byConnection.get(key);
    if(!targetId){targetId=randomUUID();byConnection.set(key,targetId);targets.push({id:targetId,name:'备份目标 '+(targets.length+1),connection,secret:null,revision:1,executionRevision:1});}
    if(t.lastRun){const r=validateRun({...t.lastRun,taskId:t.id,trigger:t.lastRun.trigger??'manual'});if(history.has(r.id))fail('storage_unavailable',503);history.set(r.id,r);}
    return normalizeLegacyTask({id:t.id,name:nameOf(t.name),shareId:t.shareId,source:relativePath(t.source,{empty:true}),targetId,backupId:t.backupId,archive:t.archive,revision:1,executionRevision:1,schedule:stored});
  });
  const runIds=new Set();
  for(const r of runs){validateRun(r);if(runIds.has(r.id)||history.has(r.id)&&!isDeepStrictEqual(history.get(r.id),r))fail('storage_unavailable',503);runIds.add(r.id);history.set(r.id,r);}
  for(const r of history.values()){
    if(!ids.has(r.taskId))fail('storage_unavailable',503);
    if(r.state==='running'){r.state='interrupted';r.detail='operation_interrupted';r.finishedAt=new Date(Math.max(Date.now(),Date.parse(r.startedAt))).toISOString();}
  }
  return {targets,tasks:result,runs:[...history.values()].map(r=>validateStoredRun(r,{legacy:true}))};
}
