import test from 'node:test';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,chmod,lstat,symlink,readdir,realpath,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRunHistory,validateRun} from './proxmox-backup-history.mjs';

const taskA='11111111-1111-4111-8111-111111111111';
const taskB='22222222-2222-4222-8222-222222222222';
const id=n=>'aaaaaaaa-aaaa-4aaa-8aaa-'+String(n).padStart(12,'0');
const record=(n=1,extra={})=>({taskId:taskA,id:id(n),kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2026-12-06T01:00:00.000Z',finishedAt:'2026-12-06T01:01:00.000Z',...extra});
const unavailable=error=>error.code==='storage_unavailable'&&error.status===503&&error.message==='storage_unavailable';
const invalid=error=>error.code==='invalid_run'&&error.status===400&&!String(error).includes('synthetic-secret');
async function fixture(t){
  const base=await realpath(await mkdtemp(join(tmpdir(),'pb-history-test-')));t.after(()=>rm(base,{force:true,recursive:true}));
  const stateDir=join(base,'workflow');return {base,stateDir,file:join(stateDir,'runs.json')};
}

test('persists private history, filters by task, orders newest first and returns copies',async t=>{
  const {stateDir,file}=await fixture(t),history=createRunHistory({stateDir});
  assert.deepEqual(await history.list(taskA),[]);
  await history.upsert(record());
  await history.upsert(record(2,{startedAt:'2026-12-06T02:00:00.000Z',finishedAt:'2026-12-06T02:01:00.000Z'}));
  await history.upsert(record(3,{taskId:taskB}));
  const rows=await history.list(taskA);assert.deepEqual(rows.map(x=>x.id),[id(2),id(1)]);
  rows[0].state='failed';assert.equal((await history.list(taskA))[0].state,'succeeded');
  assert.equal((await lstat(stateDir)).mode&0o777,0o700);assert.equal((await lstat(file)).mode&0o777,0o600);
  assert.deepEqual((await createRunHistory({stateDir}).list(taskA)).map(x=>x.id),[id(2),id(1)]);
});

test('startup removes only owner execute from valid private history retained by reinstall without changing content',async t=>{
  const {stateDir,file}=await fixture(t);await mkdir(stateDir,{mode:0o700});
  const contents=JSON.stringify([record()]);await writeFile(file,contents,{mode:0o600});await chmod(file,0o700);
  const before=await lstat(file);
  const history=createRunHistory({stateDir});assert.deepEqual(await history.list(taskA),[record()]);
  const after=await lstat(file);assert.equal(after.mode&0o7777,0o600);assert.equal(after.ino,before.ino);
  assert.equal(await readFile(file,'utf8'),contents);
  await history.upsert(record(2));assert.equal((await history.list(taskA)).length,2);
});

test('reinstall compatibility never repairs group access, special mode bits or invalid history content',async t=>{
  const {stateDir,file}=await fixture(t);await mkdir(stateDir,{mode:0o700});
  for(const mode of [0o710,0o740,0o770,0o701,0o755,0o1700]){
    await writeFile(file,JSON.stringify([record()]),{mode:0o600});await chmod(file,mode);
    await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);
    assert.equal((await lstat(file)).mode&0o7777,mode);
  }
  for(const contents of ['{',JSON.stringify([record(1,{secret:'synthetic-secret'})])]){
    await chmod(file,0o600);await writeFile(file,contents);await chmod(file,0o700);
    await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);
    assert.equal((await lstat(file)).mode&0o7777,0o700);assert.equal(await readFile(file,'utf8'),contents);
  }
});

test('reinstall compatibility does not change linked targets',async t=>{
  const {base,stateDir,file}=await fixture(t);await mkdir(stateDir,{mode:0o700});
  const outside=join(base,'outside.json');const contents=JSON.stringify([record()]);
  await writeFile(outside,contents,{mode:0o600});await chmod(outside,0o700);await symlink(outside,file);
  await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);
  assert.equal((await lstat(outside)).mode&0o7777,0o700);
  await rm(file);await fs.link(outside,file);
  await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);
  assert.equal((await lstat(outside)).mode&0o7777,0o700);assert.equal(await readFile(outside,'utf8'),contents);
});

test('owner execute added after initialization still fails closed without silently repairing live history',async t=>{
  const {stateDir,file}=await fixture(t),history=createRunHistory({stateDir});await history.upsert(record());
  await chmod(file,0o700);await assert.rejects(history.list(taskA),unavailable);
  assert.equal((await lstat(file)).mode&0o7777,0o700);
});

test('startup never changes a history inode replaced between inspection and opening',async t=>{
  const {base,stateDir,file}=await fixture(t);await mkdir(stateDir,{mode:0o700});
  const replacement=join(base,'replacement.json');await writeFile(file,JSON.stringify([record()]),{mode:0o600});await chmod(file,0o700);
  const contents=JSON.stringify([record(2)]);await writeFile(replacement,contents,{mode:0o600});await chmod(replacement,0o700);
  const originalOpen=fs.open.bind(fs);let replaced=false;
  t.mock.method(fs,'open',async(...args)=>{
    if(args[0]===file&&!replaced){replaced=true;await rename(file,join(base,'original.json'));await rename(replacement,file);}
    return originalOpen(...args);
  });
  await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);
  assert.equal((await lstat(file)).mode&0o7777,0o700);assert.equal(await readFile(file,'utf8'),contents);
});

test('upsert replaces a run and restart marks unfinished runs interrupted persistently',async t=>{
  const {stateDir,file}=await fixture(t),history=createRunHistory({stateDir});
  await history.upsert(record(1,{state:'running',finishedAt:undefined}));
  const restarted=createRunHistory({stateDir}),rows=await restarted.list(taskA);
  assert.equal(rows[0].state,'interrupted');assert.equal(rows[0].detail,'operation_interrupted');assert.ok(rows[0].finishedAt);
  assert.equal(JSON.parse(await readFile(file,'utf8'))[0].state,'interrupted');
  await restarted.upsert(record(1,{state:'failed',detail:'cli_auth_failed'}));
  assert.equal((await restarted.list(taskA)).length,1);assert.equal((await restarted.list(taskA))[0].detail,'cli_auth_failed');
});

test('history preserves the full relative restore path accepted by the 1024-character form',async t=>{
  const {stateDir}=await fixture(t),history=createRunHistory({stateDir});
  const destination=Array.from({length:20},()=> 'a'.repeat(30)).join('/');
  await history.upsert(record(1,{kind:'restore',destination}));
  assert.equal((await history.list(taskA))[0].destination,destination);
});

test('global limit removes oldest records across tasks and serializes concurrent updates',async t=>{
  const {stateDir}=await fixture(t),history=createRunHistory({stateDir,limit:3});
  await Promise.all(Array.from({length:20},(_,n)=>history.upsert(record(n+1,{taskId:n%2?taskB:taskA,startedAt:`2026-12-06T01:00:${String(n).padStart(2,'0')}.000Z`}))));
  assert.deepEqual((await history.list(taskA)).map(x=>x.id),[id(19)]);
  assert.deepEqual((await history.list(taskB)).map(x=>x.id),[id(20),id(18)]);
});

test('accepts only necessary metadata and rejects secret-bearing or invalid records',async t=>{
  const {stateDir,file}=await fixture(t),history=createRunHistory({stateDir});
  const restore=record(1,{kind:'restore',trigger:'schedule',snapshot:`host/gui-${taskA}/2026-12-06T01:00:00Z`,archive:'data.pxar',destination:'restore/new',shareId:'share-1'});
  await history.upsert(restore);assert.deepEqual((await history.list(taskA))[0],restore);
  for(const patch of [
    {secret:'synthetic-secret'},{connection:{secret:'synthetic-secret'}},{detail:'synthetic-secret'},
    {id:'synthetic-secret'},{taskId:'synthetic-secret'},{kind:'synthetic-secret'},{trigger:'synthetic-secret'},
    {state:'synthetic-secret'},{startedAt:'synthetic-secret'},{finishedAt:'synthetic-secret'},
    {snapshot:'host/other/synthetic-secret'},{archive:'synthetic-secret'},{destination:'/private/synthetic-secret'},
    {destination:'../synthetic-secret'},{destination:'a/../synthetic-secret'},{destination:'a\\synthetic-secret'},
    {shareId:'/private/synthetic-secret'},{finishedAt:'2025-01-01T00:00:00.000Z'},
  ]) await assert.rejects(history.upsert({...restore,...patch}),invalid);
  assert.equal((await readFile(file,'utf8')).includes('synthetic-secret'),false);
});

test('fails closed on corrupt, oversized, unsafe or unexpected persisted records',async t=>{
  const {stateDir,file}=await fixture(t);await mkdir(stateDir,{mode:0o700});
  for(const contents of ['{', '{}',JSON.stringify([record(1,{secret:'synthetic-secret'})]),JSON.stringify([record(),record()]),' '.repeat(1024*1024+1)]) {
    await writeFile(file,contents,{mode:0o600});await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);
  }
});

test('rejects nonprivate directories/files and symlinks without changing their permissions',async t=>{
  const {base,stateDir,file}=await fixture(t);await mkdir(stateDir,{mode:0o700});
  await chmod(stateDir,0o755);await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);assert.equal((await lstat(stateDir)).mode&0o777,0o755);
  await chmod(stateDir,0o700);await writeFile(file,'[]',{mode:0o600});await chmod(file,0o644);await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);
  await rm(file);const outside=join(base,'outside.json');await writeFile(outside,'[]',{mode:0o600});await symlink(outside,file);
  await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);assert.equal(await readFile(outside,'utf8'),'[]');
  await rm(stateDir,{recursive:true});const target=join(base,'other');await mkdir(target,{mode:0o700});await symlink(target,stateDir);
  await assert.rejects(createRunHistory({stateDir}).list(taskA),unavailable);
});

test('rechecks file and directory security after initialization and does not overwrite replaced storage',async t=>{
  const {base,stateDir,file}=await fixture(t),history=createRunHistory({stateDir});await history.upsert(record());
  await chmod(file,0o644);await assert.rejects(history.list(taskA),unavailable);await chmod(file,0o600);
  await rename(stateDir,join(base,'moved'));await mkdir(stateDir,{mode:0o700});
  await assert.rejects(history.upsert(record(2)),unavailable);assert.deepEqual(await readdir(stateDir),[]);
});

test('failed atomic replacement preserves existing data and leaks no temporary records',async t=>{
  const {stateDir,file}=await fixture(t),history=createRunHistory({stateDir});await history.upsert(record());
  const saved=await readFile(file,'utf8');await rm(file);await mkdir(file,{mode:0o700});
  await assert.rejects(history.upsert(record(2)),unavailable);assert.deepEqual(await readdir(stateDir),['runs.json']);
  await rm(file,{recursive:true});await writeFile(file,saved,{mode:0o600});
  assert.deepEqual((await createRunHistory({stateDir}).list(taskA)).map(x=>x.id),[id(1)]);
});

test('rejects invalid paths, limits and task selectors with fixed codes',async t=>{
  const {stateDir}=await fixture(t);
  for(const options of [{},{stateDir:'relative'},{stateDir,limit:0},{stateDir,limit:501},{stateDir,limit:1.5}])
    await assert.rejects(createRunHistory(options).list(taskA),unavailable);
  await assert.rejects(createRunHistory({stateDir}).list('synthetic-secret'),invalid);
});

test('does not coerce objects into identifier strings or persist hidden secret fields',async t=>{
  const {stateDir}=await fixture(t),history=createRunHistory({stateDir});
  for(const key of ['id','taskId']) await assert.rejects(history.upsert(record(1,{[key]:{toString:()=>taskA,secret:'synthetic-secret'}})),invalid);
});

test('rename I/O failure leaves prior durable history intact and cleans staging files',async t=>{
  const {stateDir,file}=await fixture(t),history=createRunHistory({stateDir});await history.upsert(record());
  const prior=await readFile(file,'utf8');
  const renameFailure=t.mock.method(fs,'rename',async()=>{throw Object.assign(new Error('synthetic-secret'),{code:'EIO'});});
  await assert.rejects(history.upsert(record(2)),unavailable);
  assert.equal(await readFile(file,'utf8'),prior);assert.deepEqual(await readdir(stateDir),['runs.json']);
  renameFailure.mock.restore();assert.deepEqual((await history.list(taskA)).map(row=>row.id),[id(1)]);
});

test('creates usable private directories even under a restrictive process umask',async t=>{
  const {stateDir}=await fixture(t),prior=process.umask(0o177);
  try{const history=createRunHistory({stateDir});await history.upsert(record());assert.equal((await lstat(stateDir)).mode&0o777,0o700);}
  finally{process.umask(prior);}
});

test('applies the configured global limit when loading an existing history',async t=>{
  const {stateDir}=await fixture(t),history=createRunHistory({stateDir});
  await history.upsert(record(1));await history.upsert(record(2));await history.upsert(record(3));
  assert.deepEqual((await createRunHistory({stateDir,limit:2}).list(taskA)).map(row=>row.id),[id(3),id(2)]);
});

test('a FIFO history fails closed promptly rather than blocking while opening storage',async t=>{
  const {stateDir,file}=await fixture(t);await mkdir(stateDir,{mode:0o700});execFileSync('mkfifo',[file]);await chmod(file,0o600);
  const reading=createRunHistory({stateDir}).list(taskA).then(()=>'accepted',error=>error.code);
  let timer;const result=await Promise.race([reading,new Promise(resolve=>{timer=setTimeout(()=>resolve('blocked'),150);})]);clearTimeout(timer);
  if(result==='blocked'){const writer=await fs.open(file,constants.O_WRONLY|constants.O_NONBLOCK);await writer.close();await reading;}
  assert.equal(result,'storage_unavailable');
});

test('restore history keeps the source backup group when owned by a restore task',async t=>{
  const {stateDir}=await fixture(t),history=createRunHistory({stateDir});
  const restored=record(1,{taskId:taskB,kind:'restore',snapshot:`host/gui-${taskA}/2026-12-06T01:00:00Z`,archive:'data.pxar',destination:'new'});
  await history.upsert(restored);
  assert.equal((await createRunHistory({stateDir}).list(taskB))[0].snapshot,restored.snapshot);
});

test('queued history sorts by real request time and preserves a null start on reload',async t=>{
  const {stateDir}=await fixture(t),history=createRunHistory({stateDir});
  await history.upsert(record());
  const queued=record(2,{state:'queued',requestedAt:'2026-12-07T01:00:00Z',startedAt:null,finishedAt:null,requestSeq:1,deadlineAt:'2026-12-07T01:30:00Z',recordOrigin:'native'});
  await history.upsert(queued);
  const rows=await createRunHistory({stateDir}).list(taskA);
  assert.deepEqual(rows.map(row=>row.id),[id(2),id(1)]);
  assert.equal(rows[0].startedAt,null);assert.equal(rows[0].state,'queued');
});


test('the v1 history bridge does not permit a native v2 system trigger',()=>{
  assert.equal(validateRun(record(1,{trigger:'system'})).trigger,'system');
  assert.throws(()=>validateRun(record(1,{trigger:'system',requestSeq:1,recordOrigin:'native',requestedAt:'2026-12-06T01:00:00Z',deadlineAt:'2026-12-06T01:30:00Z'})),invalid);
});
