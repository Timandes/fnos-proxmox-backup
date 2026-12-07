import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
const linux={skip:process.platform!=='linux'?'Service process identity requires isolated Linux':false};
async function fixture(t){const dir=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'pb-service-')));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const target=join(dir,'target'),data=join(dir,'var');await fs.mkdir(join(target,'server'),{recursive:true});await fs.mkdir(data,{mode:0o700});return {dir,target,data,env:{TRIM_APPNAME:'proxmox-backup',TRIM_APPDEST:target,TRIM_PKGVAR:data}};}
test('service control rejects linked control state without changing the outside sentinel',linux,async t=>{
 const f=await fixture(t),sentinel=join(f.dir,'sentinel');await fs.writeFile(sentinel,'preserve',{mode:0o600});await fs.mkdir(join(f.data,'service'),{mode:0o700});await fs.symlink(sentinel,join(f.data,'service/control.sqlite'));
 const {serviceCommand}=await import('./proxmox-backup-service.mjs');await assert.rejects(serviceCommand({action:'stop',env:f.env}));assert.equal(await fs.readFile(sentinel,'utf8'),'preserve');
});
test('stop discovers an active exact gateway identity even when its PID file is missing',linux,async t=>{
 const f=await fixture(t),entry=join(f.target,'server/proxmox-backup-gateway.mjs');await fs.writeFile(entry,'setInterval(()=>{},1000);');const child=spawn(process.execPath,[entry],{stdio:'ignore'});t.after(()=>child.kill('SIGKILL'));
 await new Promise(r=>child.once('spawn',r));const closed=new Promise(r=>child.once('close',r));
 const {serviceCommand}=await import('./proxmox-backup-service.mjs');assert.equal(await serviceCommand({action:'stop',env:f.env}),0);await closed;assert.notEqual(child.signalCode,null);
});
test('production service entry is included in the installed payload layout',async()=>{
 const {serviceCommand}=await import('./proxmox-backup-service.mjs');assert.equal(typeof serviceCommand,'function');
 const lifecycle=await fs.readFile('proxmox-backup-lifecycle.mjs','utf8');assert(!lifecycle.includes("join(process.env.TRIM_APPDEST,'cmd/main')"));
});

test('actual package service entry starts, reports and stops the installed payload without a PID file',linux,async t=>{
 const f=await fixture(t),{spawnSync}=await import('node:child_process');await fs.copyFile('proxmox-backup-service.mjs',join(f.target,'server/proxmox-backup-service.mjs'));
 const entry=join(f.target,'server/proxmox-backup-gateway.mjs');await fs.writeFile(entry,`import {createServer} from 'node:http';process.umask(0o177);const server=createServer();server.listen(process.env.TRIM_APPDEST+'/proxmox-backup.sock');process.once('SIGTERM',()=>server.close());`);
 const main=join(f.dir,'main');await fs.writeFile(main,(await fs.readFile('packages/proxmox-backup/cmd/main','utf8')).replaceAll('/var/apps/nodejs_v22/target/bin/node',process.execPath),{mode:0o700});
 const call=action=>spawnSync('/bin/sh',[main,action],{env:f.env,encoding:'utf8',timeout:12000});let pid;
 try{
  const start=call('start');assert.equal(start.status,0,start.stderr);pid=Number(await fs.readFile(join(f.data,'proxmox-backup.pid'),'utf8'));assert.equal(call('status').status,0);assert.equal((await fs.stat(join(f.target,'proxmox-backup.sock'))).mode&0o777,0o600);
  await fs.rm(join(f.data,'proxmox-backup.pid'));const stop=call('stop');assert.equal(stop.status,0,stop.stderr);assert.equal(call('status').status,3);
 }finally{if(pid)try{process.kill(pid,'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}}
});
