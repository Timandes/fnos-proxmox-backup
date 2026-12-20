// Execute this script from the extracted server, without a source node_modules fallback.
import assert from 'node:assert/strict';
import {readFile,readdir,lstat,mkdtemp,mkdir,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';

assert.equal(process.platform,'linux');
assert.notEqual(process.getuid(),0,'Use an ordinary isolated test user');
const server=resolve(process.argv[2]);
assert.equal(resolve(dirname(fileURLToPath(import.meta.url))),server,'Copy this checker into the extracted server');
await assert.rejects(lstat(join(server,'package.json')),{code:'ENOENT'});
const require=createRequire(pathToFileURL(join(server,'packaged-check.mjs')));
for(const dependency of ['express','node-cron']){
 const actual=require.resolve(dependency);assert(actual.startsWith(server+sep+'node_modules'+sep),actual);
 console.log('packaged dependency',dependency,actual);
}
for(const dependency of ['happy-dom','vite'])await assert.rejects(lstat(join(server,'node_modules',dependency)),{code:'ENOENT'});
const cron=JSON.parse(await readFile(join(server,'node_modules/node-cron/package.json'),'utf8'));
assert.equal(cron.version,'4.6.0');assert.equal(cron.license,'ISC');
assert.equal(await readFile(join(server,'licenses/node-cron-ISC.txt'),'utf8'),await readFile(join(server,'node_modules/node-cron/LICENSE.md'),'utf8'));
for(const name of await readdir(server))if(/^proxmox-backup-.*\.mjs$/.test(name)&&!name.endsWith('.test.mjs')&&!['proxmox-backup-run-worker.mjs','proxmox-backup-query-worker.mjs'].includes(name)){
 await import(pathToFileURL(join(server,name)));console.log('packaged import',name);
}
const {createCronAdapter}=await import(pathToFileURL(join(server,'proxmox-backup-cron-adapter.mjs')));
const adapter=createCronAdapter();
try{
 const schedule={enabled:true,mode:'cron',expression:'*/7 * * * * *',timeZone:'UTC'};
 assert.equal(new Date(adapter.next(schedule,Date.UTC(2031,0,1,0,0,14))).toISOString(),'2031-01-01T00:00:21.000Z');
 assert.equal(adapter.interval(schedule,Date.UTC(2031,0,1,0,0,14)).intervalMs,7000);
}finally{adapter.close();}
const helper=await readFile(join(server,'bin/pb-run'));
assert.equal(helper.subarray(0,6).toString('hex'),'7f454c460201');assert.equal(helper.readUInt16LE(18),62);
assert.equal((await lstat(join(server,'bin/pb-run'))).mode&0o777,0o700);
const state=await mkdtemp(join(tmpdir(),'pb-packaged-service-'));
const env={TRIM_APPDEST:dirname(server),TRIM_PKGVAR:state,TRIM_PKGTMP:join(state,'tmp')};
const {serviceCommand}=await import(pathToFileURL(join(server,'proxmox-backup-service.mjs')));
await mkdir(env.TRIM_PKGTMP,{mode:0o700});
try{
 assert.equal(await serviceCommand({action:'start',env}),0);
 assert.equal(await serviceCommand({action:'status',env}),0);
 assert.equal((await lstat(join(state,'workflow'))).mode&0o777,0o700);
 assert.equal(await serviceCommand({action:'stop',env}),0);
 assert.equal(await serviceCommand({action:'status',env}),3);
 console.log('packaged actual gateway/scheduler lifecycle PASS');
}finally{
 await serviceCommand({action:'stop',env});
 await rm(state,{recursive:true,force:true});
}
console.log('Extracted production runtime PASS',process.version,process.platform,process.arch);
