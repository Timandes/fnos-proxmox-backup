import {spawnCli} from './proxmox-backup-process.mjs';
import {randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,realpath,rename,rm,writeFile,lstat,opendir,statfs} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative} from 'node:path';
import {parseConnection} from './proxmox-backup-connection.mjs';
import {assertRelative,stageSource,publishRestore} from './proxmox-backup-files.mjs';

const fail=(code,status=400)=>{throw Object.assign(new Error(code),{code,status});};
const uuid=/^[a-f0-9-]{36}$/;
const states=new Set(['idle','running','succeeded','failed','interrupted']);
const safeErrors=new Set(['invalid_task','invalid_connection','invalid_path','unsafe_path','snapshot_not_allowed','archive_not_allowed','task_not_found','authorization_required','authorization_unavailable','workflow_unavailable','platform_unsupported','cli_unavailable','cli_failed','cli_timeout','operation_busy','target_exists','filesystem_denied','size_limit','operation_interrupted','storage_unavailable','cross_filesystem']);
const inputKeys=(body,keys)=>body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).every(key=>keys.includes(key));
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
      let errBytes=0;child.stderr.on('data',data=>{errBytes+=data.length;if(errBytes>1024*1024)stop('cli_failed');});
      child.stdio[3].on('error',()=>{});child.stdio[3].end(settings.secret+'\n');
      child.once('close',async exit=>{
        clearTimeout(deadline);clearInterval(monitor);signal?.removeEventListener('abort',abort);
        await checking;
        if(!code&&exit===0&&monitorPath)try{await checkRestoreSize(monitorPath);}catch(error){code=safeErrors.has(error.code)?error.code:'cli_failed';}
        if(code||exit!==0)return reject(Object.assign(new Error(code??'cli_failed'),{code:code??'cli_failed',status:code==='cli_timeout'?504:code==='size_limit'?413:code==='unsafe_path'?400:code==='operation_interrupted'?409:502}));
        if(!json)return resolve();
        try{const value=JSON.parse(Buffer.concat(chunks));if(!Array.isArray(value))throw Error();resolve(value);}
        catch{reject(Object.assign(new Error('cli_failed'),{code:'cli_failed',status:502}));}
      });
    });
  }finally{await rm(home,{recursive:true,force:true});}
}

export function createWorkflow({stateDir,cliPath,shares,ensureCli=async()=>false,timeout=600000}={}){
  let tasks,initializing,busy=false;
  const stateFile=stateDir&&join(stateDir,'tasks.json');
  const boundedSignal=signal=>AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(timeout)]);
  const authorized=(uid,signal)=>(path,access)=>{
    if(signal.aborted)fail('operation_interrupted',409);
    return shares.authorize(uid,path,access);
  };
  async function save(nextTasks=tasks){
    const path=join(stateDir,'tasks-'+randomUUID()+'.tmp');
    try{await writeFile(path,JSON.stringify(nextTasks),{mode:0o600,flag:'wx'});await chmod(path,0o600);await rename(path,stateFile);}
    catch{await rm(path,{force:true}).catch(()=>{});fail('storage_unavailable',503);}
  }
  async function init(){
    if(!stateDir||!isAbsolute(stateDir))fail('workflow_unavailable',503);
    if(initializing)return initializing;
    initializing=(async()=>{
      await mkdir(stateDir,{recursive:true,mode:0o700});await chmod(stateDir,0o700);
      try{tasks=JSON.parse(await readFile(stateFile,'utf8'));}
      catch(error){if(error.code==='ENOENT')tasks=[];else fail('storage_unavailable',503);}
      if(!Array.isArray(tasks)||tasks.length>1000)fail('storage_unavailable',503);
      tasks=tasks.map(task=>{
        if(!uuid.test(task.id)||task.backupId!=='gui-'+task.id||task.archive!=='data.pxar'||!states.has(task.state))fail('storage_unavailable',503);
        const source=assertRelative(task.source,{allowEmpty:true});
        const connection=connectionMetadata(task.connection);
        const lastRun=task.lastRun&&Object.fromEntries(Object.entries(task.lastRun).filter(([key])=>['id','kind','state','startedAt','finishedAt','detail','snapshot','archive','destination','shareId'].includes(key)));
        return {id:task.id,name:task.name,shareId:task.shareId,source,connection,archive:'data.pxar',backupId:task.backupId,state:task.state,...(lastRun?{lastRun}:{})};
      });
      for(const task of tasks)if(task.state==='running'){
        task.state='interrupted';
        task.lastRun={...task.lastRun,state:'interrupted',detail:'operation_interrupted',finishedAt:new Date().toISOString()};
      }
      await save();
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
    await init();if(busy)fail('operation_busy',409);busy=true;
    try{return await fn();}finally{busy=false;}
  }
  async function perform(uid,id,kind,body,signal,action){
    return exclusive(async()=>{
      const task=find(id),credential=settings(task,body);
      const run={id:randomUUID(),kind,state:'running',startedAt:new Date().toISOString()};
      task.state='running';task.lastRun=run;await save();
      try{
        // Re-query authorization before reading any share or contacting the repository.
        await shares.resolve(uid,task.shareId,'read');
        if(!await ensureCli())fail('cli_unavailable',503);
        Object.assign(run,await action(task,credential));run.state='succeeded';task.state='succeeded';
      }catch(error){
        run.state=error.code==='operation_interrupted'?'interrupted':'failed';task.state=run.state;
        run.detail=safeErrors.has(error.code)?error.code:'cli_failed';run.finishedAt=new Date().toISOString();await save();
        throw Object.assign(new Error(run.detail),{code:run.detail,status:error.status??502});
      }
      run.finishedAt=new Date().toISOString();await save();return publicCopy(run);
    });
  }
  return {
    async list(){await init();return publicCopy(tasks);},
    async create(uid,body){return exclusive(async()=>{
      const config=await configuration(uid,body);
      if(tasks.length>=1000)fail('size_limit',413);
      const id=randomUUID(),task={id,...config,archive:'data.pxar',backupId:'gui-'+id,state:'idle'};
      const nextTasks=[...tasks,task];await save(nextTasks);tasks=nextTasks;return publicCopy(task);
    });},
    async update(uid,id,body){return exclusive(async()=>{
      const previous=find(id),config=await configuration(uid,body);
      const changed=previous.shareId!==config.shareId||previous.source!==config.source||JSON.stringify(previous.connection)!==JSON.stringify(config.connection);
      const task={...previous,...config};
      if(changed){task.state='idle';delete task.lastRun;}
      const nextTasks=tasks.map(item=>item.id===id?task:item);
      await save(nextTasks);tasks=nextTasks;return publicCopy(task);
    });},
    async backup(uid,id,body,signal){
      if(!inputKeys(body,['secret']))fail('invalid_task');
      signal=boundedSignal(signal);
      return perform(uid,id,'backup',body,signal,async(task,credential)=>{
        const grant=await shares.resolve(uid,task.shareId,'read');
        const stage=await privateDirectory(tmpdir());
        try{
          const source=await stageSource(grant.path,task.source,stage,authorized(uid,signal));
          const time=Math.floor(Date.now()/1000);
          await runCli(cliPath,['backup','data.pxar:'+source.sourcePath,...argumentsFor(task),'--backup-type','host','--backup-id',task.backupId,'--backup-time',String(time),'--crypt-mode','none'],credential,signal,timeout);
          const snapshot='host/'+task.backupId+'/'+new Date(time*1000).toISOString().replace('.000Z','Z');
          if(!(await snapshotsFor(task,credential,signal)).some(row=>row.snapshot===snapshot))fail('cli_failed',502);
          return {snapshot,archive:'data.pxar'};
        }finally{await rm(stage,{recursive:true,force:true});}
      });
    },
    async snapshots(uid,id,body,signal){
      if(!inputKeys(body,['secret']))fail('invalid_task');
      signal=boundedSignal(signal);
      return exclusive(async()=>{
        const task=find(id),credential=settings(task,body);
        await shares.resolve(uid,task.shareId,'read');
        if(!await ensureCli())fail('cli_unavailable',503);
        return snapshotsFor(task,credential,signal);
      });
    },
    async restore(uid,id,body,signal){
      if(!inputKeys(body,['secret','snapshot','archive','shareId','destination']))fail('invalid_task');
      signal=boundedSignal(signal);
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
}
