import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, rm,access,chmod} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createWorkflow} from './proxmox-backup-workflow.mjs';

const connection = {host:'backup.example.com',port:8007,datastore:'example',namespace:'test',authMethod:'token',tokenId:'tester@pbs!gui',fingerprint:'AB:'.repeat(31)+'CD'};
const secret = 'synthetic-one-operation-secret';
const linux = {skip:process.platform !== 'linux' ? 'Descriptor-anchored workflow requires Linux.' : false};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'pb-workflow-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'share'), store=join(dir,'synthetic-pbs'), stateDir=join(dir,'state');
  await mkdir(root); await mkdir(store);
  let allowed=true, writable=true;
  const shares={
    async list(){return allowed?[{id:'share-test',label:'Synthetic share',path:root,readable:true,writable}]:[];},
    async resolve(uid,id,access){
      assert.equal(uid,1000);
      if(!allowed||id!=='share-test'||access==='write'&&!writable)throw Object.assign(new Error('denied'),{code:'authorization_required',status:403});
      return (await this.list())[0];
    },
    async authorize(uid,path,access){
      assert.equal(uid,1000); assert.ok(path===root||path.startsWith(root+'/'));
      if(!allowed||access==='write'&&!writable)throw Object.assign(new Error('denied'),{code:'authorization_required',status:403});
    },
  };
  const cliPath=join(dir,'synthetic-cli.mjs');
  await writeFile(cliPath,`#!${process.execPath}
import {readFileSync,writeFileSync,existsSync,cpSync,mkdirSync,openSync,closeSync,constants} from 'node:fs';
import assert from 'node:assert/strict';
import {join,isAbsolute} from 'node:path';
const a=process.argv.slice(2),store=${JSON.stringify(store)};
assert.equal(readFileSync(3,'utf8').trim(),${JSON.stringify(secret)});
assert(!a.join(' ').includes(${JSON.stringify(secret)}));
assert.equal(process.env.PBS_PASSWORD,undefined);
assert.equal(process.env.PBS_PASSWORD_FD,'3');
assert.equal(process.env.PBS_FINGERPRINT,${JSON.stringify(connection.fingerprint.toLowerCase())});
writeFileSync(join(store,'last-argv.json'),JSON.stringify(a));
if(existsSync(join(store,'fail'))) {console.error(${JSON.stringify(secret)}+' private CLI error');process.exit(7);}
const flag=n=>a[a.indexOf(n)+1];
if(a[0]==='backup')while(existsSync(join(store,'hold')))await new Promise(resolve=>setTimeout(resolve,20));
if(a[0]==='backup'){
 assert.equal(flag('--crypt-mode'),'none');
 const id=flag('--backup-id'),time=Number(flag('--backup-time'));
 mkdirSync(join(store,id),{recursive:true});
 cpSync(a[1].slice('data.pxar:'.length),join(store,id,'files'),{recursive:true});
 writeFileSync(join(store,'snapshot.json'),JSON.stringify({'backup-type':'host','backup-id':id,'backup-time':time}));
} else if(a[0]==='snapshot'&&a[1]==='list'){
 const row=existsSync(join(store,'snapshot.json'))?JSON.parse(readFileSync(join(store,'snapshot.json'))):null;
 assert(!row||a[2]==='host/'+row['backup-id']);
 console.log(JSON.stringify(row?[row]:[]));
} else if(a[0]==='snapshot'&&a[1]==='files'){
 console.log(JSON.stringify([{filename:'data.pxar.didx',size:17,'crypt-mode':'none'}]));
} else if(a[0]==='restore'){
 assert.equal(a[2],'data.pxar'); assert(!a.includes('--overwrite'));assert(!a.includes('--allow-existing-dirs'));
 // Model the real CLI's restore target traversal, which opens every supplied
 // ancestor for reading even when the kernel only needs search permission.
 if(existsSync(join(store,'strict-target-ancestors'))){
  let parent=isAbsolute(a[3])?'/':'.';
  for(const part of a[3].split('/').slice(0,-1).filter(Boolean)){
   parent=join(parent,part);closeSync(openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY));
  }
 }
 assert(!existsSync(a[3]));
 if(existsSync(join(store,'oversize-restore'))){mkdirSync(a[3]);writeFileSync(join(a[3],'oversize'),Buffer.alloc(67108865));await new Promise(resolve=>setTimeout(resolve,1000));writeFileSync(join(store,'oversize-completed'),'1');process.exit(0);}
 const row=JSON.parse(readFileSync(join(store,'snapshot.json')));
 cpSync(join(store,row['backup-id'],'files'),a[3],{recursive:true});
} else {process.exit(9);}
`,{mode:0o700});
  const workflow=createWorkflow({stateDir,cliPath,shares,ensureCli:async()=>true,timeout:5000});
  return {dir,root,store,stateDir,workflow,shares,cliPath,revoke:()=>{allowed=false;},denyWrite:()=>{writable=false;}};
}

test('task persistence never stores credentials and missing workflow configuration fails closed',async(t)=>{
  const f=await fixture(t);
  const task=await f.workflow.create(1000,{name:'Synthetic files',shareId:'share-test',source:'',connection});
  assert.equal(task.state,'idle'); assert.match(task.backupId,/^gui-/);
  const stored=await readFile(join(f.stateDir,'tasks.json'),'utf8');
  assert(!stored.includes(secret)); assert(!stored.includes('"secret"'));
  await assert.rejects(f.workflow.create(1000,{name:'Bad',shareId:'share-test',source:'',connection:{...connection,secret}}),{code:'invalid_connection'});
  await assert.rejects(createWorkflow({cliPath:f.cliPath,shares:f.shares}).list(),{code:'workflow_unavailable'});
});

test('two synthetic files complete backup, scoped snapshot and new-directory restore with equal SHA-256',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha.txt'),'alpha\n'); await writeFile(join(f.root,'beta.bin'),Buffer.from([0,1,2,255]));
  const task=await f.workflow.create(1000,{name:'Synthetic files',shareId:'share-test',source:'',connection});
  const backup=await f.workflow.backup(1000,task.id,{secret}); assert.equal(backup.state,'succeeded');
  const snapshots=await f.workflow.snapshots(1000,task.id,{secret});
  assert.equal(snapshots.length,1); assert.deepEqual(snapshots[0].archives,['data.pxar']);
  const restored=await f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'});
  assert.equal(restored.state,'succeeded');
  for(const name of ['alpha.txt','beta.bin']){
    const hash=b=>createHash('sha256').update(b).digest('hex');
    assert.equal(hash(await readFile(join(f.root,'restored',name))),hash(await readFile(join(f.root,name))));
  }
  const stored=await readFile(join(f.stateDir,'tasks.json'),'utf8');
  assert(!stored.includes(secret)); assert(!JSON.stringify(await f.workflow.list()).includes(secret));
  assert(!String(await readFile(join(f.store,'last-argv.json'))).includes(secret));
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'}),{code:'target_exists'});
});

test('restore succeeds under search-only state ancestors without widening their permissions',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha.txt'),'search-only restore\n');
  const task=await f.workflow.create(1000,{name:'Search-only state',shareId:'share-test',source:'',connection});
  await f.workflow.backup(1000,task.id,{secret});
  const snapshots=await f.workflow.snapshots(1000,task.id,{secret});
  await writeFile(join(f.store,'strict-target-ancestors'),'1');
  await chmod(f.dir,0o111);
  try{
    const run=await f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'restored'});
    assert.equal(run.state,'succeeded');
    assert.equal(await readFile(join(f.root,'restored','alpha.txt'),'utf8'),'search-only restore\n');
    const {stat}=await import('node:fs/promises');
    assert.equal((await stat(f.dir)).mode&0o777,0o111);
  }finally{await chmod(f.dir,0o700);}
});

test('revoked grants, traversal and caller-supplied task fields are rejected',async(t)=>{
  const f=await fixture(t);
  for(const source of ['../escape','/etc','a/../b','a\\b']) await assert.rejects(f.workflow.create(1000,{name:'Bad',shareId:'share-test',source,connection}));
  await assert.rejects(f.workflow.create(1000,{name:'Bad',shareId:'share-test',source:'',connection,id:'injected'}),{code:'invalid_task'});
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  f.revoke();
  await assert.rejects(f.workflow.backup(1000,task.id,{secret}),{code:'authorization_required'});
  assert.equal((await f.workflow.list())[0].state,'failed');
});

test('CLI failure is recorded safely; forged snapshots and archives cannot be restored',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha.txt'),'alpha');
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await writeFile(join(f.store,'fail'),'1');
  await assert.rejects(f.workflow.backup(1000,task.id,{secret}),error=>error.code==='cli_failed'&&!String(error).includes(secret));
  assert.equal((await f.workflow.list())[0].state,'failed');
  await rm(join(f.store,'fail')); await f.workflow.backup(1000,task.id,{secret});
  const snapshots=await f.workflow.snapshots(1000,task.id,{secret});
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:'host/other/2026-01-01T00:00:00Z',archive:'data.pxar',shareId:'share-test',destination:'bad'}),{code:'snapshot_not_allowed'});
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'etc.pxar',shareId:'share-test',destination:'bad'}),{code:'archive_not_allowed'});
  f.denyWrite();
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'denied'}),{code:'authorization_required'});
});

test('restart marks a persisted running operation interrupted instead of succeeded',async(t)=>{
  const f=await fixture(t);
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  const path=join(f.stateDir,'tasks.json'); const state=JSON.parse(await readFile(path,'utf8'));
  state[0].state='running';state[0].lastRun={id:'interrupted-run',kind:'backup',state:'running',startedAt:'2026-01-01T00:00:00Z'};
  await writeFile(path,JSON.stringify(state));
  const fresh=createWorkflow({stateDir:f.stateDir,shares:f.shares,cliPath:f.cliPath,ensureCli:async()=>true});
  assert.equal((await fresh.list())[0].state,'interrupted');
  assert.equal((await fresh.list())[0].lastRun.detail,'operation_interrupted');
});

test('concurrent operations are rejected and an aborted operation is never recorded as success',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha'),'alpha');
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await writeFile(join(f.store,'hold'),'1');
  const pending=f.workflow.backup(1000,task.id,{secret});
  while((await f.workflow.list())[0].state!=='running')await delay(5);
  await assert.rejects(f.workflow.snapshots(1000,task.id,{secret}),{code:'operation_busy'});
  await rm(join(f.store,'hold'));await pending;
  const controller=new AbortController();controller.abort();
  await assert.rejects(f.workflow.backup(1000,task.id,{secret},controller.signal),{code:'operation_interrupted'});
  assert.equal((await f.workflow.list())[0].state,'interrupted');
});

test('oversized CLI restore staging is terminated and never published to a share',linux,async(t)=>{
  const f=await fixture(t);
  await writeFile(join(f.root,'alpha'),'alpha');
  const task=await f.workflow.create(1000,{name:'Synthetic',shareId:'share-test',source:'',connection});
  await f.workflow.backup(1000,task.id,{secret});
  const snapshots=await f.workflow.snapshots(1000,task.id,{secret});
  await writeFile(join(f.store,'oversize-restore'),'1');
  await assert.rejects(f.workflow.restore(1000,task.id,{secret,snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:'share-test',destination:'oversize'}),{code:'size_limit'});
  await assert.rejects(access(join(f.root,'oversize')),{code:'ENOENT'});
  await assert.rejects(access(join(f.store,'oversize-completed')),{code:'ENOENT'});
});
