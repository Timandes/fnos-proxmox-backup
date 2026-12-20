import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {isAbsolute,join,normalize} from 'node:path';
import {RUN_DETAILS} from './proxmox-backup-errors.mjs';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const v2Fields=['requestSeq','triggerKey','triggeredByUid','executionUid','requestedAt','scheduledAt','triggeredAt','nextScheduledAt','deadlineAt','previousRunId','recordOrigin'];
const keys=new Set(['taskId','id','kind','trigger','state','startedAt','finishedAt','detail','snapshot','archive','destination','shareId',...v2Fields]);
const states=new Set(['queued','running','stopping','succeeded','failed','interrupted','skipped','cancelled','timed_out','expired']);
const active=new Set(['queued','running','stopping']);
const fail=(code='storage_unavailable',status=503)=>{throw Object.assign(new Error(code),{code,status});};
const copy=value=>JSON.parse(JSON.stringify(value));
const timestamp=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().replace('.000Z','Z')===value.replace('.000Z','Z');
const relativePath=value=>typeof value==='string'&&value.length>0&&value.length<=1024&&!/^[\/]|[\\\x00-\x1f\x7f]/.test(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');
const newest=(a,b)=>Date.parse(b.requestedAt??b.startedAt)-Date.parse(a.requestedAt??a.startedAt)||b.id.localeCompare(a.id);
const maxBytes=1024*1024;

export function validSnapshot(value){
  if(typeof value!=='string')return false;
  const match=/^host\/gui-([a-f0-9-]+)\/(.+)$/.exec(value);
  return !!match&&uuid.test(match[1])&&timestamp(match[2]);
}
const uid=value=>Number.isSafeInteger(value)&&value>=0&&value<=0xfffffffe;
const nullable=(value,check)=>value==null||check(value);
const textKey=value=>typeof value==='string'&&value.length>0&&value.length<=1024&&!/[\x00-\x1f\x7f]/.test(value);

/**
 * No options preserves the v1 JSON-history reader contract (including system).
 * Unified callers pass legacy:false (the model default); only migration passes
 * legacy:true, normalizing unknown v2 facts to null without inferring them.
 */
export function validateRun(run,{taskType,legacy}={}){
  if(!run||typeof run!=='object'||Array.isArray(run)||Reflect.ownKeys(run).some(key=>!keys.has(key))||
      typeof run.taskId!=='string'||typeof run.id!=='string'||!uuid.test(run.taskId)||!uuid.test(run.id)||!['backup','restore'].includes(run.kind)||
      !['manual','schedule',...(legacy===false?[]:['system'])].includes(run.trigger)||!states.has(run.state)||
      taskType!==undefined&&!['backup','restore'].includes(taskType)||
      legacy!==true&&taskType!==undefined&&run.kind!==taskType||
      run.detail!=null&&!RUN_DETAILS.has(run.detail)||
      run.archive!==undefined&&run.archive!=='data.pxar'||
      run.destination!==undefined&&!relativePath(run.destination)||
      run.shareId!==undefined&&(typeof run.shareId!=='string'||!/^[-a-zA-Z0-9_]{1,100}$/.test(run.shareId)))fail('invalid_run',400);
  if(run.snapshot!==undefined&&(!validSnapshot(run.snapshot)||run.kind==='backup'&&!run.snapshot.startsWith('host/gui-'+run.taskId+'/')))fail('invalid_run',400);
  const v2=v2Fields.some(key=>Object.hasOwn(run,key));
  if(v2&&legacy!==true&&run.trigger==='system')fail('invalid_run',400);
  if(!v2){
    // The old writer has no queued requests and always recorded an actual start.
    if(!['running','succeeded','failed','interrupted','skipped'].includes(run.state)||!timestamp(run.startedAt)||
        run.state==='running'&&run.finishedAt!==undefined||run.state!=='running'&&!timestamp(run.finishedAt)||
        run.finishedAt!==undefined&&Date.parse(run.finishedAt)<Date.parse(run.startedAt))fail('invalid_run',400);
  }else{
    if(run.recordOrigin!==undefined&&run.recordOrigin!==(legacy===true?'legacy':'native')||
        !nullable(run.requestSeq,value=>Number.isSafeInteger(value)&&value>0)||
        !nullable(run.triggerKey,textKey)||!nullable(run.previousRunId,value=>typeof value==='string'&&uuid.test(value))||
        !nullable(run.executionUid,uid)||!nullable(run.triggeredByUid,uid)||
        ['requestedAt','scheduledAt','triggeredAt','nextScheduledAt','deadlineAt','startedAt','finishedAt'].some(key=>!nullable(run[key],timestamp))||
        active.has(run.state)&&run.finishedAt!=null||!active.has(run.state)&&!timestamp(run.finishedAt)||
        ['running','stopping','succeeded','timed_out'].includes(run.state)&&!timestamp(run.startedAt)||
        (run.state==='queued'||legacy!==true&&['skipped','expired'].includes(run.state))&&run.startedAt!=null||
        run.startedAt!=null&&run.finishedAt!=null&&Date.parse(run.finishedAt)<Date.parse(run.startedAt))fail('invalid_run',400);
    if(legacy!==true&&(!Number.isSafeInteger(run.requestSeq)||!timestamp(run.requestedAt)||!timestamp(run.deadlineAt)||
        run.trigger==='schedule'&&(!textKey(run.triggerKey)||!timestamp(run.scheduledAt)||!timestamp(run.triggeredAt)||!timestamp(run.nextScheduledAt)||Date.parse(run.nextScheduledAt)<=Date.parse(run.scheduledAt))))fail('invalid_run',400);
  }
  const result=Object.fromEntries(Object.entries(run).filter(([,value])=>value!==undefined));
  if(legacy===true){
    for(const key of v2Fields)result[key]=key==='recordOrigin'?'legacy':result[key]??null;
  }
  return result;
}

/** One store instance per workflow. Calls are serialized, including lazy initialization. */
export function createRunHistory({stateDir,limit=500}={}){
  let directoryIdentity,initialized=false,queue=Promise.resolve();
  const file=typeof stateDir==='string'?join(stateDir,'runs.json'):undefined;
  const privateStat=(stat,mode)=>stat.uid===(process.getuid?.()??stat.uid)&&(stat.mode&0o7777)===mode;
  async function directory(){
    const stat=await fs.lstat(stateDir);
    if(!stat.isDirectory()||!privateStat(stat,0o700))fail();
    if(directoryIdentity&&(stat.dev!==directoryIdentity.dev||stat.ino!==directoryIdentity.ino))fail();
    directoryIdentity??={dev:stat.dev,ino:stat.ino};
  }
  async function read({restoreOwnerMode=false}={}){
    await directory();
    let handle;
    try{
      const entry=await fs.lstat(file);
      const acceptable=stat=>privateStat(stat,0o600)||restoreOwnerMode&&privateStat(stat,0o700);
      if(!entry.isFile()||entry.nlink!==1||!acceptable(entry)||entry.size>maxBytes)fail();
      handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const stat=await handle.stat();
      if(!stat.isFile()||stat.nlink!==1||!acceptable(stat)||stat.size>maxBytes||stat.dev!==entry.dev||stat.ino!==entry.ino)fail();
      const data=await handle.readFile('utf8');
      if(Buffer.byteLength(data)>maxBytes)fail();
      const rows=JSON.parse(data);
      if(!Array.isArray(rows)||rows.length>500)fail();
      const unique=new Set();
      for(const row of rows){
        validateRun(row);if(unique.has(row.id))fail();unique.add(row.id);
      }
      await directory();
      // fnOS may add owner execute to retained files during reinstall. Only
      // tighten a validated, owned, unlinked history inode at startup; never
      // repair exposed modes, linked targets or malformed persisted content.
      if(restoreOwnerMode&&privateStat(stat,0o700)){
        await handle.chmod(0o600);
        if(!privateStat(await handle.stat(),0o600))fail();
      }
      return rows;
    }catch(error){if(error.code==='ENOENT')return [];throw error;}
    finally{await handle?.close();}
  }
  async function save(rows){
    const temporary=join(stateDir,'runs-'+randomUUID()+'.tmp');
    let handle;
    try{
      await directory();
      // Verify an existing destination before replacing it, including after init.
      const existing=await fs.lstat(file).catch(error=>{if(error.code!=='ENOENT')throw error;});
      if(existing&&(!existing.isFile()||existing.nlink!==1||!privateStat(existing,0o600)))fail();
      const data=JSON.stringify(rows);
      if(Buffer.byteLength(data)>maxBytes)fail();
      handle=await fs.open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      await handle.writeFile(data);await handle.sync();await handle.close();handle=undefined;
      await directory();await fs.rename(temporary,file);
      const parent=await fs.open(stateDir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      try{await parent.sync();}finally{await parent.close();}
    }finally{
      await handle?.close().catch(()=>{});await fs.rm(temporary,{force:true}).catch(()=>{});
    }
  }
  async function init(){
    if(typeof stateDir!=='string'||!isAbsolute(stateDir)||normalize(stateDir)!==stateDir||!Number.isInteger(limit)||limit<1||limit>500)fail();
    if(initialized)return;
    const created=await fs.mkdir(stateDir,{recursive:true,mode:0o700});
    if(created){
      const handle=await fs.open(stateDir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      try{await handle.chmod(0o700);}finally{await handle.close();}
    }
    await directory();
    const rows=await read({restoreOwnerMode:true});let changed=false;
    for(const row of rows)if(row.state==='running'){
      row.state='interrupted';row.detail='operation_interrupted';row.finishedAt=new Date(Math.max(Date.now(),Date.parse(row.startedAt))).toISOString();changed=true;
    }
    if(changed||rows.length>limit)await save(rows.sort(newest).slice(0,limit));
    initialized=true;
  }
  function serial(action){
    const next=queue.then(async()=>{
      try{await init();return await action();}catch{fail();}
    });
    queue=next.catch(()=>{});return next;
  }
  return {
    async upsert(run){
      const validated=validateRun(run);
      return serial(async()=>{
        const rows=await read();
        const existing=rows.find(row=>row.id===validated.id);
        if(existing&&existing.taskId!==validated.taskId)fail();
        const next=[...rows.filter(row=>row.id!==validated.id),validated].sort(newest).slice(0,limit);
        await save(next);return copy(validated);
      });
    },
    async list(taskId){
      if(typeof taskId!=='string'||!uuid.test(taskId))fail('invalid_run',400);
      return serial(async()=>copy((await read()).filter(row=>row.taskId===taskId).sort(newest)));
    },
  };
}
