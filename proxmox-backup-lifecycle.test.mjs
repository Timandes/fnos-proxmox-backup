import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile),linux={skip:process.platform!=='linux'?'Descriptor-anchored uninstall requires Linux':false};
async function fixture(t){
 const dir=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'pb-uninstall-')));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const base=join(dir,'apps'),app=join(base,'proxmox-backup');await fs.mkdir(app,{recursive:true});
 const env={TRIM_APPNAME:'proxmox-backup',TRIM_APP_STATUS:'UNINSTALL',PB_UNINSTALL_CONFIRM:'delete'};
 for(const [key,name] of [['TRIM_PKGVAR','var'],['TRIM_PKGETC','etc'],['TRIM_PKGHOME','home'],['TRIM_PKGTMP','tmp'],['TRIM_APPDEST','target']]){const path=join(dir,'owned-'+name);await fs.mkdir(path,{mode:0o700});await fs.symlink(path,join(app,name));env[key]=path;await fs.writeFile(join(path,'data'),'synthetic app data',{mode:0o600});}
 const outside=join(dir,'user-files');await fs.mkdir(outside);for(const n of ['source','restored','pbs'])await fs.writeFile(join(outside,n),'preserve '+n);
 return {dir,base,app,env,outside};
}
test('uninstall requires explicit confirmation, exact lifecycle and verified per-app roots',async t=>{
 const f=await fixture(t),{validateUninstallContext}=await import('./proxmox-backup-lifecycle.mjs');
 for(const patch of [{PB_UNINSTALL_CONFIRM:undefined},{PB_UNINSTALL_CONFIRM:'cancel'},{TRIM_APP_STATUS:'UPGRADE'},{TRIM_APPNAME:'another'},{TRIM_PKGVAR:'/'},{TRIM_PKGVAR:''},{TRIM_PKGVAR:'relative'},{TRIM_PKGVAR:f.outside}])await assert.rejects(validateUninstallContext({...f.env,...patch},{mappingBase:f.base}),{code:'uninstall_refused'});
 const context=await validateUninstallContext(f.env,{mappingBase:f.base});assert.equal(context.roots.length,4);assert.equal(await fs.readFile(join(f.env.TRIM_PKGVAR,'data'),'utf8'),'synthetic app data');
});
test('confirmed uninstall clears only app contents after successful stop and reinstallation starts empty',linux,async t=>{
 const f=await fixture(t),{uninstallApplication}=await import('./proxmox-backup-lifecycle.mjs');
 const workflow=join(f.env.TRIM_PKGVAR,'workflow');await fs.mkdir(workflow,{mode:0o700});
 for(const n of ['workflow.sqlite','workflow.sqlite-journal','tasks.json.migrated','cache','private.log'])await fs.writeFile(join(workflow,n),'synthetic',{mode:0o600});
 await fs.symlink(f.outside,join(f.env.TRIM_PKGVAR,'outside-link'));let stopped=false;
 await uninstallApplication({env:f.env,mappingBase:f.base,helperPath:resolve('bin/pb-cleanup'),stopService:async()=>{stopped=true;}});assert(stopped);
 for(const key of ['TRIM_PKGVAR','TRIM_PKGETC','TRIM_PKGHOME','TRIM_PKGTMP'])assert.deepEqual(await fs.readdir(f.env[key]),[]);
 for(const n of ['source','restored','pbs'])assert.equal(await fs.readFile(join(f.outside,n),'utf8'),'preserve '+n);
 assert.equal(await fs.readFile(join(f.env.TRIM_APPDEST,'data'),'utf8'),'synthetic app data');
 const {createStateStore}=await import('./proxmox-backup-store.mjs'),store=createStateStore({stateDir:workflow});try{assert.deepEqual(await store.listTargets(),[]);assert.deepEqual(await store.listTasks(),[]);}finally{await store.close();}
});
test('stop failure or root replacement prevents deletion',linux,async t=>{
 const f=await fixture(t),{uninstallApplication}=await import('./proxmox-backup-lifecycle.mjs');
 const options={env:f.env,mappingBase:f.base,helperPath:resolve('bin/pb-cleanup')};
 await assert.rejects(uninstallApplication({...options,stopService:async()=>{throw Error('synthetic stop failure');}}),{code:'uninstall_failed'});
 assert.equal(await fs.readFile(join(f.env.TRIM_PKGVAR,'data'),'utf8'),'synthetic app data');
 await assert.rejects(uninstallApplication({...options,stopService:async()=>{await fs.rename(f.env.TRIM_PKGVAR,f.env.TRIM_PKGVAR+'-old');await fs.mkdir(f.env.TRIM_PKGVAR);}}),{code:'uninstall_failed'});
 assert.equal(await fs.readFile(join(f.env.TRIM_PKGVAR+'-old','data'),'utf8'),'synthetic app data');
});
test('actual packaged init and callback honor cancellation, stop and retained-var verification',linux,async t=>{
 const f=await fixture(t),target=f.env.TRIM_APPDEST;await fs.mkdir(join(target,'server/bin'),{recursive:true});const metadata=join(f.dir,'metadata/cmd');await fs.mkdir(metadata,{recursive:true});
 // Relocate only dependency/mapping constants inside the isolated fixture copy;
 // production has no test path or environment bypass.
 let module=await fs.readFile('proxmox-backup-lifecycle.mjs','utf8');module=module.replace("mappingBase='/var/apps'",'mappingBase='+JSON.stringify(f.base));await fs.writeFile(join(target,'server/proxmox-backup-lifecycle.mjs'),module);
 await fs.copyFile('proxmox-backup-service.mjs',join(target,'server/proxmox-backup-service.mjs'));
 await fs.copyFile('bin/pb-cleanup',join(target,'server/bin/pb-cleanup'));
 for(const name of ['main','uninstall_init','uninstall_callback']){let script=await fs.readFile('packages/proxmox-backup/cmd/'+name,'utf8');script=script.replaceAll('/var/apps/nodejs_v22/target/bin/node',process.execPath).replaceAll('/var/apps/proxmox-backup/var',join(f.app,'var'));await fs.writeFile(join(metadata,name),script,{mode:0o700});}
 const env={PATH:process.env.PATH,...f.env};
 await assert.rejects(exec('/bin/bash',[join(metadata,'uninstall_init')],{env:{...env,PB_UNINSTALL_CONFIRM:'cancel'}}));assert.equal(await fs.readFile(join(f.env.TRIM_PKGVAR,'data'),'utf8'),'synthetic app data');
 await exec('/bin/bash',[join(metadata,'uninstall_init')],{env});
 const callback=join(f.dir,'uninstall_callback');await fs.copyFile(join(metadata,'uninstall_callback'),callback);
 await fs.rm(target,{recursive:true});for(const key of ['TRIM_PKGETC','TRIM_PKGHOME','TRIM_PKGTMP'])await fs.rm(f.env[key],{recursive:true});
 await exec('/bin/bash',[callback],{env});await fs.writeFile(join(f.env.TRIM_PKGVAR,'retained-secret'),'synthetic');await assert.rejects(exec('/bin/bash',[callback],{env}));
 for(const n of ['source','restored','pbs'])await fs.access(join(f.outside,n));
});
test('uninstall wizard requires an explicit delete choice and offers no retention default',async()=>{
 const wizard=JSON.parse(await fs.readFile('packages/proxmox-backup/wizard/uninstall','utf8'));
 const item=wizard.flatMap(s=>s.items).find(i=>i.field==='PB_UNINSTALL_CONFIRM');assert.equal(item.type,'radio');assert.equal(item.initValue,undefined);assert.deepEqual(item.options.map(o=>o.value),['delete']);assert(item.rules.some(r=>r.required===true));
});

test('packaged uninstall hooks are non-destructive no-ops during an application upgrade',async t=>{
 const f=await fixture(t),metadata=join(f.dir,'cmd');await fs.mkdir(metadata);
 await fs.mkdir(join(f.env.TRIM_APPDEST,'server'));await fs.copyFile('proxmox-backup-lifecycle.mjs',join(f.env.TRIM_APPDEST,'server/proxmox-backup-lifecycle.mjs'));
 for(const name of ['uninstall_init','uninstall_callback']){
  let script=await fs.readFile('packages/proxmox-backup/cmd/'+name,'utf8');script=script.replaceAll('/var/apps/nodejs_v22/target/bin/node',process.execPath);
  const file=join(metadata,name);await fs.writeFile(file,script,{mode:0o700});
  const env={PATH:process.env.PATH,...f.env,TRIM_APP_STATUS:'UPGRADE'};delete env.PB_UNINSTALL_CONFIRM;
  await exec('/bin/bash',[file],{env});
  for(const key of ['TRIM_PKGVAR','TRIM_PKGETC','TRIM_PKGHOME','TRIM_PKGTMP','TRIM_APPDEST'])assert.equal(await fs.readFile(join(f.env[key],'data'),'utf8'),'synthetic app data');
  for(const patch of [{TRIM_APPNAME:'another'},{TRIM_APPNAME:undefined},{TRIM_APP_STATUS:undefined},{TRIM_APP_STATUS:'INSTALL'},{TRIM_APP_STATUS:'CONFIG'},{TRIM_APP_STATUS:'UNINSTALL'}])await assert.rejects(exec('/bin/bash',[file],{env:{...env,...patch}}));
 }
 for(const n of ['source','restored','pbs'])assert.equal(await fs.readFile(join(f.outside,n),'utf8'),'preserve '+n);
});

test('cleanup refuses a nested bind mount, including one on the same filesystem',linux,async t=>{
 const f=await fixture(t),mount=join(f.env.TRIM_PKGVAR,'mounted');await fs.mkdir(mount);
 if(process.getuid()!==0){t.skip('Requires an isolated root runner for mount capability');return;}
 const prefix=[];
 try{await exec(prefix[0]??'mount',[...prefix.slice(1),...(prefix.length?['mount']:[]),'--bind',f.outside,mount]);}
 catch{t.skip('Isolated runner does not permit a synthetic bind mount');return;}
 try{
  const {uninstallApplication}=await import('./proxmox-backup-lifecycle.mjs');
  await assert.rejects(uninstallApplication({env:f.env,mappingBase:f.base,helperPath:resolve('bin/pb-cleanup'),stopService:async()=>{}}),{code:'uninstall_failed'});
  assert.equal(await fs.readFile(join(f.env.TRIM_PKGVAR,'data'),'utf8'),'synthetic app data');
  for(const n of ['source','restored','pbs'])await fs.access(join(f.outside,n));
 }finally{await exec(prefix[0]??'umount',[...prefix.slice(1),...(prefix.length?['umount']:[]),mount]);}
});


test('cleanup refuses a bind mount on an application root before touching any sentinels',linux,async t=>{
 if(process.getuid()!==0){t.skip('Requires an isolated root runner for mount capability');return;}
 const f=await fixture(t),prefix=[];
 try{await exec(prefix[0]??'mount',[...prefix.slice(1),...(prefix.length?['mount']:[]),'--bind',f.outside,f.env.TRIM_PKGVAR]);}catch{t.skip('Isolated runner does not permit synthetic root bind mount');return;}
 try{let stopped=false;const {uninstallApplication}=await import('./proxmox-backup-lifecycle.mjs');await assert.rejects(uninstallApplication({env:f.env,mappingBase:f.base,helperPath:resolve('bin/pb-cleanup'),stopService:async()=>{stopped=true;}}),{code:'uninstall_failed'});assert.equal(stopped,false);for(const n of ['source','restored','pbs'])assert.equal(await fs.readFile(join(f.outside,n),'utf8'),'preserve '+n);}
 finally{await exec(prefix[0]??'umount',[...prefix.slice(1),...(prefix.length?['umount']:[]),f.env.TRIM_PKGVAR]);}
});
