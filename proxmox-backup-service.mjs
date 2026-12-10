import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,isAbsolute,normalize} from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
const fail=()=>{throw Object.assign(new Error('service_unavailable'),{code:'service_unavailable'});};
const privateFile=s=>s.isFile()&&s.uid===process.getuid()&&s.nlink===1&&(s.mode&0o7777)===0o600;
async function openPrivate(file,flags,legacyOwnerExecutable=false){
 const h=await fs.open(file,flags|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
 try{
  const st=await h.stat();
  if(legacyOwnerExecutable&&st.isFile()&&st.uid===process.getuid()&&st.nlink===1&&(st.mode&0o7777)===0o700)await h.chmod(0o600);
  if(!privateFile(await h.stat()))fail();return h;
 }catch(e){await h.close();throw e;}
}
export async function serviceCommand({action,env,timeout=6000}){
 if(process.platform!=='linux'||process.getuid()===0||!['start','stop','status'].includes(action))fail();
 for(const key of ['TRIM_APPDEST','TRIM_PKGVAR'])if(typeof env[key]!=='string'||!isAbsolute(env[key])||normalize(env[key])!==env[key]||env[key]==='/')fail();
 const root=await fs.realpath(env.TRIM_PKGVAR),target=await fs.realpath(env.TRIM_APPDEST),entry=join(target,'server/proxmox-backup-gateway.mjs'),socket=join(target,'proxmox-backup.sock');
 const rootHandle=await fs.open(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);let lockDir,db;
 try{
  if((await rootHandle.stat()).uid!==process.getuid())fail();
  const pinned='/proc/self/fd/'+rootHandle.fd,service=join(pinned,'service');
  const created=await fs.mkdir(service,{mode:0o700}).then(()=>true,e=>{if(e.code!=='EEXIST')throw e;return false;});if(created)await fs.chmod(service,0o700);
  lockDir=await fs.open(service,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);const st=await lockDir.stat();if(st.uid!==process.getuid()||(st.mode&0o7777)!==0o700)fail();
  const file='/proc/self/fd/'+lockDir.fd+'/control.sqlite',lock=await openPrivate(file,constants.O_RDWR|constants.O_CREAT);const identity=await lock.stat();await lock.close();
  for(const suffix of ['-journal','-wal','-shm']){const sidecar=await fs.lstat(file+suffix).catch(e=>{if(e.code!=='ENOENT')throw e;});if(sidecar&&(!privateFile(sidecar)||suffix!=='-journal'))fail();}
  db=new DatabaseSync(file);const after=await fs.lstat(file);if(!privateFile(after)||after.ino!==identity.ino||after.dev!==identity.dev)fail();
  db.exec('PRAGMA busy_timeout=15000; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS control(id INTEGER); BEGIN EXCLUSIVE;');
  const pidfile=join(pinned,'proxmox-backup.pid'),logfile=join(pinned,'proxmox-backup.log');
  const saved=await fs.lstat(pidfile).catch(e=>{if(e.code!=='ENOENT')throw e;});if(saved){const h=await openPrivate(pidfile,constants.O_RDONLY,true);try{if((await h.stat()).size>16||!/^\d+\n?$/.test(await h.readFile('utf8')))fail();}finally{await h.close();}}
  async function processes(){
   const result={gateways:[],clients:[]};
   for(const name of await fs.readdir('/proc')){
    if(!/^[1-9][0-9]*$/.test(name))continue;
    try{const p='/proc/'+name,st=await fs.lstat(p);if(st.uid!==process.getuid())continue;
     const data=await fs.readFile(p+'/cmdline');if(data.length>131072)fail();const a=data.toString().split('\0');
     if(a[0]===process.execPath&&a[1]===entry)result.gateways.push(Number(name));
     if(a[0]==='/var/apps/cn.timandes.fnos.pbs-cli/target/bin/proxmox-backup-client')result.clients.push(Number(name));
    }catch(e){if(!['ENOENT','ESRCH'].includes(e.code))throw e;}
   }return result;
  }
  const socketReady=async()=>{const s=await fs.lstat(socket).catch(e=>{if(e.code!=='ENOENT')throw e;});return !!s&&s.isSocket()&&s.uid===process.getuid()&&(s.mode&0o7777)===0o600;};
  const running=await processes();
  if(action==='status')return running.gateways.length===1&&await socketReady()?0:3;
  if(action==='stop'){
   for(const pid of [...running.gateways,...running.clients])try{process.kill(pid,'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}
   const end=Date.now()+timeout;
   for(;;){const p=await processes();if(!p.gateways.length&&!p.clients.length)break;if(Date.now()>=end)fail();await delay(100);}
   if(saved)await fs.unlink(pidfile);return 0;
  }
  if(running.gateways.length){if(running.gateways.length===1&&await socketReady())return 0;fail();}
  if(await fs.lstat(socket).catch(e=>{if(e.code!=='ENOENT')throw e;}))fail();
  const log=await openPrivate(logfile,constants.O_WRONLY|constants.O_CREAT|constants.O_APPEND,true);let child,error;
  try{child=spawn(process.execPath,[entry],{env,stdio:['ignore',log.fd,log.fd]});child.once('error',()=>{error=true;});}finally{await log.close();}
  try{
   if(saved)await fs.unlink(pidfile);const h=await openPrivate(pidfile,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL);try{await h.writeFile(String(child.pid)+'\n');await h.sync();}finally{await h.close();}
   const end=Date.now()+timeout;while(Date.now()<end){if(error||child.exitCode!==null)fail();if(await socketReady()){child.unref();return 0;}await delay(100);}fail();
  }catch(e){child?.kill('SIGTERM');throw e;}
 }finally{if(db){try{db.exec('ROLLBACK');}catch{}db.close();}await lockDir?.close();await rootHandle.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{process.exitCode=await serviceCommand({action:process.argv[2],env:process.env});}catch{console.error('Unable to safely control the application service.');process.exitCode=1;}}
