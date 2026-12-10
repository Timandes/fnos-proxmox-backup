import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute,join,normalize,relative,dirname} from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const keys=[['TRIM_PKGVAR','var'],['TRIM_PKGETC','etc'],['TRIM_PKGHOME','home'],['TRIM_PKGTMP','tmp']];
const within=(root,path)=>{const r=relative(root,path);return r===''||!r.startsWith('..')&&!isAbsolute(r);};
const valid=path=>typeof path==='string'&&isAbsolute(path)&&normalize(path)===path&&path!=='/'&&!/[\x00-\x1f\x7f]/.test(path);
export async function validateUninstallContext(env,{mappingBase='/var/apps'}={}){
 try{
  if(env.TRIM_APPNAME!=='proxmox-backup'||env.TRIM_APP_STATUS!=='UNINSTALL'||env.PB_UNINSTALL_CONFIRM!=='delete'||!valid(mappingBase))fail('uninstall_refused');
  const app=join(mappingBase,'proxmox-backup'),roots=[];
  for(const [key,name] of [...keys,['TRIM_APPDEST','target']]){
   const supplied=env[key];if(!valid(supplied))fail('uninstall_refused');
   const path=await fs.realpath(supplied),mapped=await fs.realpath(join(app,name));
   if(path!==mapped||!valid(path))fail('uninstall_refused');
   const stat=await fs.lstat(path);
   if(!stat.isDirectory()||stat.uid!==process.getuid())fail('uninstall_refused');
   roots.push({key,name,path,mapping:join(app,name),dev:stat.dev,ino:stat.ino});
  }
  for(let i=0;i<roots.length;i++)for(let j=i+1;j<roots.length;j++)if(within(roots[i].path,roots[j].path)||within(roots[j].path,roots[i].path))fail('uninstall_refused');
  return {roots:roots.slice(0,4),target:roots[4].path};
 }catch{fail('uninstall_refused');}
}
export async function uninstallApplication({env,stopService,mappingBase,helperPath=fileURLToPath(new URL('./bin/pb-cleanup',import.meta.url))}){
 const context=await validateUninstallContext(env,{mappingBase});
 if(process.platform!=='linux'||typeof stopService!=='function')fail('uninstall_failed');
 const handles=[],parents=[];
 try{
  for(const root of context.roots){
   const handle=await fs.open(root.path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);handles.push(handle);
   const st=await handle.stat();if(st.dev!==root.dev||st.ino!==root.ino||st.uid!==process.getuid())fail('uninstall_failed');
  }
  for(const root of context.roots)parents.push(await fs.open(dirname(root.path),0x200000|constants.O_DIRECTORY|constants.O_NOFOLLOW));
  const invoke=rootsOnly=>new Promise((resolve,reject)=>{
   const child=spawn(helperPath,[...(rootsOnly?['--roots']:[]),...context.roots.map(r=>`${r.dev}:${r.ino}`)],{shell:false,env:{LC_ALL:'C'},stdio:['ignore','ignore','ignore',...handles.map(h=>h.fd),...parents.map(h=>h.fd)]});
   child.once('error',reject);child.once('close',code=>code===0?resolve():reject(Error()));
  });
  await invoke(true);
  await stopService();
  const rechecked=await validateUninstallContext(env,{mappingBase});
  for(let i=0;i<handles.length;i++)if(rechecked.roots[i].dev!==context.roots[i].dev||rechecked.roots[i].ino!==context.roots[i].ino)fail('uninstall_failed');
  await invoke(false);
  for(let i=0;i<handles.length;i++){const root=context.roots[i],st=await fs.lstat(root.path);if(st.ino!==root.ino||st.dev!==root.dev||(await fs.readdir('/proc/self/fd/'+handles[i].fd)).length)fail('uninstall_failed');}
 }catch{fail('uninstall_failed');}finally{await Promise.all([...handles,...parents].map(h=>h.close()));}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  if(process.argv[2]!=='uninstall-init')fail('uninstall_refused');
  await uninstallApplication({env:process.env,stopService:()=>new Promise((resolve,reject)=>execFile(process.execPath,[fileURLToPath(new URL('./proxmox-backup-service.mjs',import.meta.url)),'stop'],{shell:false,env:process.env,timeout:20000,maxBuffer:1024},error=>error?reject(Error()):resolve()))});
 }catch(error){console.error(error.code==='uninstall_refused'?'Uninstall confirmation or application paths are invalid.':'Unable to stop the application or clear its private data.');process.exitCode=1;}
}
