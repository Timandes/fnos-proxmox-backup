import {spawnCli} from './proxmox-backup-process.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,realpath,rename,rm,writeFile,lstat,opendir,statfs,open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative} from 'node:path';
import {parseConnection} from './proxmox-backup-connection.mjs';
import {assertRelative,stageSource,publishRestore} from './proxmox-backup-files.mjs';
import {createRunHistory,validateRun} from './proxmox-backup-history.mjs';
import {classifyCliError,RUN_DETAILS,safeDetail} from './proxmox-backup-errors.mjs';
import {parseSchedule,nextOccurrence,dueDecision} from './proxmox-backup-schedule.mjs';
import {createCredentialVault} from './proxmox-backup-credentials.mjs';
import {taskRevision} from './proxmox-backup-task-revision.mjs';

const fail=(code,status=400)=>{throw Object.assign(new Error(code),{code,status});};
const uuid=/^[a-f0-9-]{36}$/;
const states=new Set(['idle','running','succeeded','failed','interrupted']);
const safeErrors=RUN_DETAILS;
const configurationHash=task=>createHash('sha256').update(JSON.stringify([task.shareId,task.source,task.connection])).digest('hex');
const binding=(task,ownerUid)=>({taskId:task.id,ownerUid,shareId:task.shareId,source:task.source,backupId:task.backupId,connection:task.connection});
const calendarOf=schedule=>({enabled:schedule.enabled,time:schedule.time,timeZone:schedule.timeZone});
const inputKeys=(body,keys)=>body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).every(key=>keys.includes(key));
const requireRevision=(task,body)=>{if(body&&Object.hasOwn(body,'expectedRevision')&&(typeof body.expectedRevision!=='string'||body.expectedRevision!==createHash('sha256').update(taskRevision(task)).digest('hex')))fail('task_changed',409);};
const inside=(root,path)=>{const p=relative(root,path);return p===''||!p.startsWith('..')&&!isAbsolute(p);};

function connectionMetadata(value){
  if(!inputKeys(value,['host','port','datastore','namespace','authMethod','tokenId','username','fingerprint'])||
      !parseConnection({...value,secret:'validation-only'}))fail('invalid_connection');
  const {host,port,datastore,namespace='',authMethod='token',tokenId,username,fingerprint=''}=value;
  return {host,port,datastore,namespace,authMethod,...(authMethod==='token'?{tokenId}:{username}),fingerprint};
}

async function privateDirectory(parent){
  const path=await mkdtemp(join(parent,'pb-work-'));
  try {await chmod(path,0o700);return await realpath(path);}
  catch(error){await rm(path,{recursive:true,force:true});throw error;}
}

async function checkRestoreSize(path){
  let bytes=0,entries=0;
  async function visit(path){
    const stat=await lstat(path);
    if(stat.isSymbolicLink()||!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1))fail('unsafe_path');
    if(++entries>4097||(bytes+=stat.isFile()?stat.size:0)>64*1024*1024)fail('size_limit',413);
    if(stat.isDirectory())for await(const entry of await opendir(path))await visit(join(path,entry.name));
  }
  try{await visit(path);}catch(error){if(error.code!=='ENOENT')throw error;}
}

async function runCli(cliPath,args,settings,signal,timeout,json=false,monitorPath,cwd){
  const home=await privateDirectory(tmpdir());
  try {
    const config=join(home,'config'),cache=join(home,'cache');
    for(const path of [config,cache]){await mkdir(path,{mode:0o700});await chmod(path,0o700);}
    if(signal?.aborted)fail('operation_interrupted',409);
    const env={LC_ALL:'C',HOME:home,XDG_CONFIG_HOME:config,XDG_CACHE_HOME:cache,PBS_PASSWORD_FD:'3'};
    if(settings.fingerprint)env.PBS_FINGERPRINT=settings.fingerprint.toLowerCase();
    return await new Promise((resolve,reject)=>{
      const child=spawnCli(cliPath,args,{shell:false,env,cwd,stdio:['ignore','pipe','pipe','pipe']});
      const chunks=[];let bytes=0,code;
      const stop=reason=>{code??=reason;child.kill('SIGKILL');};
      const abort=()=>stop('operation_interrupted');
      signal?.addEventListener('abort',abort,{once:true});
      const deadline=setTimeout(()=>stop('cli_timeout'),timeout);
      let checking;
      const monitor=monitorPath&&setInterval(()=>{
        if(!checking)checking=checkRestoreSize(monitorPath).catch(error=>stop(safeErrors.has(error.code)?error.code:'cli_failed')).finally(()=>{checking=undefined;});
      },25);
      child.once('error',()=>{code??='cli_failed';});
      child.stdout.on('data',data=>{bytes+=data.length;if(bytes>4*1024*1024)stop('size_limit');else if(json)chunks.push(data);});
      // Drain bounded diagnostics without retaining or returning arbitrary subprocess text.
      let errBytes=0,diagnostic='';child.stderr.on('data',data=>{errBytes+=data.length;if(diagnostic.length<16384)diagnostic+=data.toString().slice(0,16384-diagnostic.length);if(errBytes>1024*1024)stop('cli_failed');});
      child.stdio[3].on('error',()=>{});child.stdio[3].end(settings.secret+'\n');
      child.once('close',async exit=>{
        clearTimeout(deadline);clearInterval(monitor);signal?.removeEventListener('abort',abort);
        await checking;
        if(!code&&exit===0&&monitorPath)try{await checkRestoreSize(monitorPath);}catch(error){code=safeErrors.has(error.code)?error.code:'cli_failed';}
        if(!code&&exit!==0)code=classifyCliError(diagnostic);
        diagnostic='';
        if(code||exit!==0)return reject(Object.assign(new Error(code??'cli_failed'),{code:code??'cli_failed',status:code==='cli_timeout'?504:code==='size_limit'?413:code==='unsafe_path'?400:code==='operation_interrupted'?409:502}));
        if(!json)return resolve();
        try{const value=JSON.parse(Buffer.concat(chunks));if(!Array.isArray(value))throw Error();resolve(value);}
        catch{reject(Object.assign(new Error('cli_failed'),{code:'cli_failed',status:502}));}
      });
    });
  }finally{await rm(home,{recursive:true,force:true});}
}

export function createWorkflow({stateDir,cliPath,shares,ensureCli=async()=>false,timeout=600000,clock=()=>Date.now(),credentials,authorizeScheduled}={}){
  let tasks,initializing,busy=false,ticking=false,stopped=false;
  const history=createRunHistory({stateDir});
  const controllers=new Set();
  const pendingOccurrences=new Map();
  const lifetime=new AbortController();
  const stamp=()=>new Date(clock()).toISOString();
  const stateFile=stateDir&&join(stateDir,'tasks.json');
  const boundedSignal=signal=>AbortSignal.any([lifetime.signal,...(signal?[signal]:[]),AbortSignal.timeout(timeout)]);
  const authorized=(uid,signal)=>(path,access)=>{
    if(signal.aborted)fail('operation_interrupted',409);
    return shares.authorize(uid,path,access);
  };
  async function save(nextTasks=tasks){
    const path=join(stateDir,'tasks-'+randomUUID()+'.tmp');
    let handle;
    try{
      handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      await handle.chmod(0o600);await handle.writeFile(JSON.stringify(nextTasks));await handle.sync();await handle.close();handle=undefined;
      await rename(path,stateFile);
      const parent=await open(stateDir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      try{await parent.sync();}finally{await parent.close();}
    }
    catch{await rm(path,{force:true}).catch(()=>{});fail('storage_unavailable',503);}
    finally{await handle?.close().catch(()=>{});}
  }
  async function init(){
    if(!stateDir||!isAbsolute(stateDir))fail('workflow_unavailable',503);
    if(initializing)return initializing;
    initializing=(async()=>{
      await mkdir(stateDir,{recursive:true,mode:0o700});await chmod(stateDir,0o700);
      credentials??=createCredentialVault({stateDir:join(await realpath(stateDir),'credentials')});
      try{tasks=JSON.parse(await readFile(stateFile,'utf8'));}
      catch(error){if(error.code==='ENOENT')tasks=[];else fail('storage_unavailable',503);}
      if(!Array.isArray(tasks)||tasks.length>1000)fail('storage_unavailable',503);
      tasks=tasks.map(task=>{
        if(!uuid.test(task.id)||task.backupId!=='gui-'+task.id||task.archive!=='data.pxar'||!states.has(task.state))fail('storage_unavailable',503);
        const source=assertRelative(task.source,{allowEmpty:true});
        const connection=connectionMetadata(task.connection);
        let lastRun;
        if(task.lastRun&&typeof task.lastRun.id==='string'&&uuid.test(task.lastRun.id)){
          try{
            const projected=Object.fromEntries(Object.entries(task.lastRun).filter(([key])=>['id','kind','trigger','state','startedAt','finishedAt','detail','snapshot','archive','destination','shareId'].includes(key)));
            const {taskId:ignored,...safe}=validateRun({...projected,taskId:task.id,trigger:projected.trigger??'manual'});lastRun=safe;
          }catch{fail('storage_unavailable',503);}
        }
        const stored=task.schedule??{enabled:false};
        if(!inputKeys(stored,['enabled','time','timeZone','ownerUid','nextRunAt'])||typeof stored.enabled!=='boolean'||!stored.enabled&&Object.keys(stored).some(key=>key!=='enabled'))fail('storage_unavailable',503);
        let calendar;try{calendar=parseSchedule(stored.enabled?{enabled:true,time:stored.time,timeZone:stored.timeZone}:{enabled:false});}catch{fail('storage_unavailable',503);}
        const schedule=calendar.enabled?{...calendar,ownerUid:task.schedule.ownerUid,nextRunAt:task.schedule.nextRunAt}:calendar;
        if(calendar.enabled&&(!Number.isInteger(schedule.ownerUid)||schedule.ownerUid<0||schedule.ownerUid>0xfffffffe||typeof schedule.nextRunAt!=='string'||!Number.isFinite(Date.parse(schedule.nextRunAt))||new Date(schedule.nextRunAt).toISOString()!==schedule.nextRunAt))fail('storage_unavailable',503);
        const result={id:task.id,name:task.name,shareId:task.shareId,source,connection,archive:'data.pxar',backupId:task.backupId,state:task.state,schedule,...(lastRun?{lastRun}:{})};
        if(typeof task.manualBackupAt==='string'&&Number.isFinite(Date.parse(task.manualBackupAt))&&task.manualBackupFor===configurationHash(result))Object.assign(result,{manualBackupAt:task.manualBackupAt,manualBackupFor:task.manualBackupFor});
        if(schedule.enabled&&!result.manualBackupAt)fail('storage_unavailable',503);
        return result;
      });
      for(const task of tasks)if(task.state==='running'){
        task.state='interrupted';
        task.lastRun={id:randomUUID(),kind:'backup',trigger:'manual',startedAt:stamp(),...task.lastRun,state:'interrupted',detail:'operation_interrupted',finishedAt:new Date(Math.max(clock(),Date.parse(task.lastRun?.startedAt)||0)).toISOString()};
      }
      await save();
      for(const task of tasks){
        if(task.lastRun&&uuid.test(task.lastRun.id))await history.upsert({...task.lastRun,taskId:task.id,trigger:task.lastRun.trigger??'manual'});
        if(task.schedule.enabled&&(!(await credentials.capabilities()).available||typeof authorizeScheduled!=='function')){
          await skipped(task,'credential_unavailable');task.schedule={enabled:false};await save();await credentials.remove(task.id).catch(()=>{});continue;
        }
        if(task.schedule.enabled&&Date.parse(task.schedule.nextRunAt)<clock()){
          await skipped(task,'schedule_missed');task.schedule.nextRunAt=nextOccurrence(calendarOf(task.schedule),clock());await save();
        }
      }
    })();
    return initializing;
  }
  const publicCopy=value=>JSON.parse(JSON.stringify(value));
  const find=id=>{const task=tasks.find(task=>task.id===id);if(!task)fail('task_not_found',404);return task;};
  async function configuration(uid,body){
    if(!inputKeys(body,['name','shareId','source','connection'])||typeof body.name!=='string'||!body.name.trim()||body.name.length>60||/[\x00-\x1f\x7f]/.test(body.name)||typeof body.shareId!=='string')fail('invalid_task');
    const connection=connectionMetadata(body.connection),source=assertRelative(body.source,{allowEmpty:true});
    await shares.resolve(uid,body.shareId,'read');
    return {name:body.name.trim(),shareId:body.shareId,source,connection};
  }
  const settings=(task,body)=>{
    requireRevision(task,body);
    if(typeof body.secret!=='string'||!parseConnection({...task.connection,secret:body.secret}))fail('invalid_connection');
    return parseConnection({...task.connection,secret:body.secret});
  };
  const argumentsFor=task=>['--repository',parseConnection({...task.connection,secret:'validation-only'}).repository,...(task.connection.namespace?['--ns',task.connection.namespace]:[])];
  async function snapshotsFor(task,credential,signal){
    const rows=await runCli(cliPath,['snapshot','list','host/'+task.backupId,...argumentsFor(task),'--output-format','json'],credential,signal,timeout,true);
    const result=[];
    for(const row of rows){
      if(row['backup-type']!=='host'||row['backup-id']!==task.backupId||!Number.isSafeInteger(row['backup-time'])||row['backup-time']<1)continue;
      const date=new Date(row['backup-time']*1000);
      if(!Number.isFinite(date.getTime()))continue;
      const snapshot='host/'+task.backupId+'/'+date.toISOString().replace('.000Z','Z');
      const files=await runCli(cliPath,['snapshot','files',snapshot,...argumentsFor(task),'--output-format','json'],credential,signal,timeout,true);
      const archives=files.some(file=>file.filename==='data.pxar.didx')?['data.pxar']:[];
      if(archives.length)result.push({snapshot,archives});
      if(result.length>=1000)break;
    }
    return result;
  }
  async function exclusive(fn){
    await init();if(stopped)fail('operation_interrupted',409);if(busy)fail('operation_busy',409);busy=true;
    try{return await fn();}finally{
      try{
        let changed=false;
        for(const [id,expected] of pendingOccurrences){
          const task=tasks.find(item=>item.id===id);
          if(task?.schedule.enabled&&task.schedule.nextRunAt===expected){task.schedule.nextRunAt=nextOccurrence(calendarOf(task.schedule),clock());changed=true;}
          pendingOccurrences.delete(id);
        }
        if(changed)await save();
      }finally{busy=false;}
    }
  }
  async function perform(uid,id,kind,body,signal,action,trigger='manual',locked=false){
    const execute=async()=>{
      const task=find(id),credential=settings(task,body);
      const run={id:randomUUID(),kind,trigger,state:'running',startedAt:stamp()};
      await history.upsert({...run,taskId:task.id});
      task.state='running';task.lastRun=run;await save();
      try{
        // Re-query authorization before reading any share or contacting the repository.
        await shares.resolve(uid,task.shareId,'read');
        if(!await ensureCli())fail('cli_unavailable',503);
        Object.assign(run,await action(task,credential));run.state='succeeded';task.state='succeeded';
        if(kind==='backup'&&trigger==='manual'){task.manualBackupAt=stamp();task.manualBackupFor=configurationHash(task);}
      }catch(error){
        run.state=error.code==='operation_interrupted'?'interrupted':'failed';task.state=run.state;
        run.detail=safeDetail(error.code);run.finishedAt=stamp();await save();await history.upsert({...run,taskId:task.id});
        throw Object.assign(new Error(run.detail),{code:run.detail,status:error.status??502});
      }
      run.finishedAt=stamp();await save();await history.upsert({...run,taskId:task.id});return publicCopy(run);
    };
    return locked?execute():exclusive(execute);
  }
  async function skipped(task,detail){
    await history.upsert({taskId:task.id,id:randomUUID(),kind:'backup',trigger:'schedule',state:'skipped',detail,startedAt:stamp(),finishedAt:stamp()});
  }
  const api={
    async list(){await init();return publicCopy(tasks);},
    async runs(id){await init();find(id);return history.list(id);},
    async scheduling(){await init();const ready=(await credentials.capabilities()).available&&typeof authorizeScheduled==='function';return {available:ready,reason:ready?undefined:'credential_unavailable'};},
    async configureSchedule(uid,id,body){return exclusive(async()=>{
      if(!inputKeys(body,['enabled','time','timeZone','secret','expectedRevision']))fail('invalid_schedule');
      const task=find(id);
      requireRevision(task,body);
      const schedule=parseSchedule(body.enabled?{enabled:body.enabled,time:body.time,timeZone:body.timeZone}:{enabled:body.enabled});
      if(!schedule.enabled){
        if(Object.keys(body).some(key=>!['enabled','expectedRevision'].includes(key)))fail('invalid_schedule');
        const next={...task,schedule:{enabled:false}};
        const nextTasks=tasks.map(item=>item.id===id?next:item);await save(nextTasks);tasks=nextTasks;
        await credentials.remove(id);return publicCopy(next);
      }
      if(task.manualBackupFor!==configurationHash(task)||!task.manualBackupAt)fail('manual_backup_required',409);
      if(!(await api.scheduling()).available)fail('credential_unavailable',503);
      if(await authorizeScheduled(uid,publicCopy(task))!==true)fail('authorization_required',403);
      await shares.resolve(uid,task.shareId,'read');
      if(task.connection.authMethod!=='token'||!task.connection.namespace||tasks.some(other=>other.id!==id&&other.connection.host===task.connection.host&&other.connection.port===task.connection.port&&other.connection.tokenId===task.connection.tokenId))fail('token_scope_unverified',403);
      settings(task,body);
      await credentials.put(binding(task,uid),body.secret);
      const next={...task,schedule:{...schedule,ownerUid:uid,nextRunAt:nextOccurrence(schedule,clock())}};
      const nextTasks=tasks.map(item=>item.id===id?next:item);
      try{await save(nextTasks);tasks=nextTasks;return publicCopy(next);}catch(error){await credentials.remove(id).catch(()=>{});throw error;}
    });},
    async tick(){
      if(ticking||stopped)return;
      ticking=true;
      try{
        await init();
        let reserved=busy;
        const occurrences=tasks.filter(item=>item.schedule.enabled).map(task=>{
          const decision=dueDecision({nextRunAt:task.schedule.nextRunAt,now:clock(),busy:reserved});
          if(decision==='run')reserved=true;
          return {task,decision};
        });
        for(const {task,decision} of occurrences){
          if(decision==='wait')continue;
          if(busy){
            if(!pendingOccurrences.has(task.id)){pendingOccurrences.set(task.id,task.schedule.nextRunAt);await skipped(task,decision==='missed'?'schedule_missed':'schedule_blocked');}
            continue;
          }
          let secret='';const previousRun=task.lastRun?.id;
          try{
            await exclusive(async()=>{
              if(find(task.id)!==task||!task.schedule.enabled)return;
              try{
              // All task metadata writes share the executor lock. Commit and
              // sync advancement before any credential access or CLI work.
              task.schedule.nextRunAt=nextOccurrence(calendarOf(task.schedule),clock());await save();
              if(decision!=='run'){await skipped(task,decision==='blocked'?'schedule_blocked':'schedule_missed');return;}
              if(!(await api.scheduling()).available)fail('credential_unavailable',503);
              if(await authorizeScheduled(task.schedule.ownerUid,publicCopy(task))!==true)fail('authorization_required',403);
              await shares.resolve(task.schedule.ownerUid,task.shareId,'read');
              secret=await credentials.get(binding(task,task.schedule.ownerUid));
              if(stopped)fail('operation_interrupted',409);
              const controller=new AbortController();controllers.add(controller);
              try{await api.backup(task.schedule.ownerUid,task.id,{secret},controller.signal,'schedule',true);}
              finally{controllers.delete(controller);}
              }catch(error){
            const detail=safeDetail(error.code);
            const last=task.lastRun;
            if(last?.id===previousRun||last?.trigger!=='schedule'){
              const run={id:randomUUID(),kind:'backup',trigger:'schedule',state:'failed',startedAt:stamp(),finishedAt:stamp(),detail};
              task.state='failed';task.lastRun=run;await history.upsert({...run,taskId:task.id});
            }
            // No retry with stale authority or broken credentials. An explicit
            // new setup is required after any scheduled failure.
            task.schedule={enabled:false};await save();await credentials.remove(task.id).catch(()=>{});
              }
            });
          }catch(error){
            if(error.code!=='operation_busy')throw error;
            if(!pendingOccurrences.has(task.id)){pendingOccurrences.set(task.id,task.schedule.nextRunAt);await skipped(task,'schedule_blocked');}
          }finally{secret='';}
        }
      }finally{ticking=false;}
    },
    stop(){stopped=true;lifetime.abort();for(const controller of controllers)controller.abort();},
    async create(uid,body){return exclusive(async()=>{
      const config=await configuration(uid,body);
      if(tasks.length>=1000)fail('size_limit',413);
      const id=randomUUID(),task={id,...config,archive:'data.pxar',backupId:'gui-'+id,state:'idle',schedule:{enabled:false}};
      const nextTasks=[...tasks,task];await save(nextTasks);tasks=nextTasks;return publicCopy(task);
    });},
    async update(uid,id,body){return exclusive(async()=>{
      const previous=find(id);requireRevision(previous,body);
      if(!inputKeys(body,['name','shareId','source','connection','expectedRevision']))fail('invalid_task');
      const {expectedRevision,...metadata}=body,config=await configuration(uid,metadata);
      const changed=previous.shareId!==config.shareId||previous.source!==config.source||JSON.stringify(previous.connection)!==JSON.stringify(config.connection);
      const task={...previous,...config};
      if(changed){task.state='idle';delete task.lastRun;delete task.manualBackupAt;delete task.manualBackupFor;task.schedule={enabled:false};await credentials.remove(id);}
      const nextTasks=tasks.map(item=>item.id===id?task:item);
      await save(nextTasks);tasks=nextTasks;return publicCopy(task);
    });},
    async backup(uid,id,body,signal,trigger='manual',locked=false){
      if(!inputKeys(body,['secret','expectedRevision']))fail('invalid_task');
      signal=boundedSignal(signal);
      return perform(uid,id,'backup',body,signal,async(task,credential)=>{
        const grant=await shares.resolve(uid,task.shareId,'read');
        const stage=await privateDirectory(tmpdir());
        try{
          const source=await stageSource(grant.path,task.source,stage,authorized(uid,signal));
          const time=Math.floor(clock()/1000);
          await runCli(cliPath,['backup','data.pxar:'+source.sourcePath,...argumentsFor(task),'--backup-type','host','--backup-id',task.backupId,'--backup-time',String(time),'--crypt-mode','none'],credential,signal,timeout);
          const snapshot='host/'+task.backupId+'/'+new Date(time*1000).toISOString().replace('.000Z','Z');
          if(!(await snapshotsFor(task,credential,signal)).some(row=>row.snapshot===snapshot))fail('cli_failed',502);
          return {snapshot,archive:'data.pxar'};
        }finally{await rm(stage,{recursive:true,force:true});}
      },trigger,locked);
    },
    async snapshots(uid,id,body,signal){
      if(!inputKeys(body,['secret','expectedRevision']))fail('invalid_task');
      signal=boundedSignal(signal);
      return exclusive(async()=>{
        const task=find(id),credential=settings(task,body);
        await shares.resolve(uid,task.shareId,'read');
        if(!await ensureCli())fail('cli_unavailable',503);
        return snapshotsFor(task,credential,signal);
      });
    },
    async restore(uid,id,body,signal){
      if(!inputKeys(body,['secret','snapshot','archive','shareId','destination','expectedRevision']))fail('invalid_task');
      signal=boundedSignal(signal);
      if(typeof body.destination!=='string'||body.destination.length>1024)fail('invalid_path');
      assertRelative(body.destination);
      return perform(uid,id,'restore',body,signal,async(task,credential)=>{
        if(typeof body.snapshot!=='string'||!body.snapshot.startsWith('host/'+task.backupId+'/'))fail('snapshot_not_allowed');
        if(body.archive!=='data.pxar')fail('archive_not_allowed');
        const snapshots=await snapshotsFor(task,credential,signal);
        const match=snapshots.find(row=>row.snapshot===body.snapshot);
        if(!match)fail('snapshot_not_allowed');
        if(!match.archives.includes(body.archive))fail('archive_not_allowed');
        const grant=await shares.resolve(uid,body.shareId,'write');
        const stage=await privateDirectory(stateDir);
        try{
          const space=await statfs(stage);
          if(space.bavail*space.bsize<256*1024*1024)fail('size_limit',413);
          const payload=join(stage,'payload');
          // The real CLI opens every supplied target ancestor for reading.
          // Start in our private stage so protected fnOS ancestors only need
          // kernel traversal permission; never widen their permissions.
          await runCli(cliPath,['restore',body.snapshot,'data.pxar','payload',...argumentsFor(task),'--crypt-mode','none','--ignore-ownership','true'],credential,signal,timeout,false,payload,stage);
          await publishRestore(grant.path,body.destination,payload,(path,access)=>{
            if(signal.aborted)fail('operation_interrupted',409);
            return access==='read'&&inside(stage,path)?Promise.resolve():shares.authorize(uid,path,access);
          });
          return {snapshot:body.snapshot,archive:body.archive,shareId:body.shareId,destination:body.destination};
        }finally{await rm(stage,{recursive:true,force:true});}
      });
    },
  };
  return api;
}
