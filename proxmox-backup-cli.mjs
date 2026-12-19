import {execFile} from 'node:child_process';
import {spawnCli} from './proxmox-backup-process.mjs';
import {chmod,mkdir,mkdtemp,realpath,rm,lstat,opendir} from 'node:fs/promises';
import {join} from 'node:path';
import {ensureSpace} from './proxmox-backup-space.mjs';
import {classifyCliError,RUN_DETAILS} from './proxmox-backup-errors.mjs';
import {fail} from './proxmox-backup-model.mjs';
const safeErrors=RUN_DETAILS;
async function privateDirectory(parent){
  const path=await mkdtemp(join(parent,'pb-work-'));
  try {await chmod(path,0o700);return await realpath(path);}
  catch(error){await rm(path,{recursive:true,force:true});throw error;}
}

async function checkRestoredTree(path){
  async function visit(path){
    const stat=await lstat(path);
    if(stat.isSymbolicLink()||!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1))fail('unsafe_path');
    if(stat.isDirectory())for await(const entry of await opendir(path))await visit(join(path,entry.name));
  }
  try{await visit(path);}catch(error){if(error.code!=='ENOENT')throw error;}
}

// Recheck the shared deadline after each Node-safe timer segment.
export function startBudgetTimer(remainingMs,onExpired) {
  let timer,cancelled=false;
  const arm=()=>{
    if(cancelled)return;
    const left=remainingMs();
    if(!(left>0)){onExpired();return;}
    timer=setTimeout(arm,Math.max(1,Math.min(left,2147483647)));
  };
  arm();return ()=>{cancelled=true;clearTimeout(timer);};
}

// Used only inside an owned worker group. Return a bounded public category,
// never arbitrary CLI output, while the group's supervisor proves OS exit.
export function readCliVersion(cliPath,{signal,remainingMs}={}) {
  if(signal?.aborted)return Promise.resolve({state:'failed'});
  if(!(remainingMs()>0))return Promise.resolve({state:'timeout'});
  return new Promise(resolve=>{
    let stopped;
    const child=execFile(cliPath,['version','--output-format','json'],{
      env:{LC_ALL:'C'},killSignal:'SIGKILL',maxBuffer:16*1024,
    },(error,stdout)=>{
      cancelDeadline();
      signal?.removeEventListener('abort',abort);
      if(stopped)return resolve({state:stopped});
      if(error)return resolve({state:error.code==='ENOENT'?'missing':error.code==='EACCES'?'not-executable':'failed'});
      try{
        const {version,release}=JSON.parse(stdout).client;
        if(typeof version!=='string'||!/^\d{1,4}\.\d{1,4}$/.test(version)||typeof release!=='string'||!/^\d{1,8}$/.test(release))throw Error();
        const value=version+'.'+release;
        resolve({state:value==='4.0.11'?'ready':'unsupported',version:value});
      }catch{resolve({state:'failed'});}
    });
    const stop=state=>{
      stopped??=state;
      child.kill('SIGKILL');
      // Descendants may inherit the CLI's pipes. Release only our read ends so
      // execFile can observe direct-child close without waiting for those
      // writers. The enclosing supervisor still reaps every descendant before
      // its group exit proof can settle the Run.
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const abort=()=>stop('failed');
    signal?.addEventListener('abort',abort,{once:true});
    const cancelDeadline=startBudgetTimer(remainingMs,()=>stop('timeout'));
    if(signal?.aborted)abort();
  });
}

export async function runCli(cliPath,args,connection,{credential,signal,remainingMs,json=false,monitorPath,cwd,tempDir}={}){
  const settings={...connection,secret:credential};
  const timeout=remainingMs();
  if(!(timeout>0))fail('cli_timeout',504);
  const home=await privateDirectory(tempDir);
  try {
    const config=join(home,'config'),cache=join(home,'cache');
    for(const path of [config,cache]){await mkdir(path,{mode:0o700});await chmod(path,0o700);}
    if(signal?.aborted)fail('operation_interrupted',409);
    const env={LC_ALL:'C',HOME:home,XDG_CONFIG_HOME:config,XDG_CACHE_HOME:cache,PBS_PASSWORD_FD:'3'};
    if(settings.fingerprint)env.PBS_FINGERPRINT=settings.fingerprint.toLowerCase();
    return await new Promise((resolve,reject)=>{
      if(signal?.aborted)fail('operation_interrupted',409);
      const budget=remainingMs();if(!(budget>0))fail('cli_timeout',504);
      const child=spawnCli(cliPath,args,{shell:false,env,cwd,stdio:['ignore','pipe','pipe','pipe']});
      const chunks=[];let bytes=0,code;
      const stop=reason=>{code??=reason;child.kill('SIGKILL');};
      const abort=()=>stop('operation_interrupted');
      signal?.addEventListener('abort',abort,{once:true});
      const cancelDeadline=startBudgetTimer(remainingMs,()=>stop('cli_timeout'));
      let checking;
      const monitor=monitorPath&&setInterval(()=>{
        if(!checking)checking=ensureSpace(cwd).catch(error=>stop(safeErrors.has(error.code)?error.code:'cli_failed')).finally(()=>{checking=undefined;});
      },25);
      child.once('error',()=>{code??='cli_failed';});
      child.stdout.on('data',data=>{bytes+=data.length;if(bytes>4*1024*1024)stop('size_limit');else if(json)chunks.push(data);});
      // Drain bounded diagnostics without retaining or returning arbitrary subprocess text.
      let errBytes=0,diagnostic='';child.stderr.on('data',data=>{errBytes+=data.length;if(diagnostic.length<16384)diagnostic+=data.toString().slice(0,16384-diagnostic.length);if(errBytes>1024*1024)stop('cli_failed');});
      child.stdio[3].on('error',()=>{});child.stdio[3].end(settings.secret+'\n');
      child.once('close',async exit=>{
        cancelDeadline();clearInterval(monitor);signal?.removeEventListener('abort',abort);
        await checking;
        if(!code&&exit===0&&monitorPath)try{await ensureSpace(cwd);await checkRestoredTree(monitorPath);}catch(error){code=safeErrors.has(error.code)?error.code:'cli_failed';}
        if(!code&&exit!==0)code=classifyCliError(diagnostic);
        diagnostic='';
        if(code||exit!==0)return reject(Object.assign(new Error(code??'cli_failed'),{code:code??'cli_failed',status:code==='cli_timeout'?504:code==='insufficient_space'?507:code==='size_limit'?413:code==='unsafe_path'?400:code==='operation_interrupted'?409:502}));
        if(!json)return resolve();
        try{const value=JSON.parse(Buffer.concat(chunks));if(!Array.isArray(value))throw Error();resolve(value);}
        catch{reject(Object.assign(new Error('cli_failed'),{code:'cli_failed',status:502}));}
      });
    });
  }finally{await rm(home,{recursive:true,force:true});}
}

