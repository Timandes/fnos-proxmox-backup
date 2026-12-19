import test from 'node:test';
import assert from 'node:assert/strict';
import {watch} from 'node:fs';
import {access, mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createTask,updateTask,publicState,appRows} from './test-fixtures/state.mjs';
import {createWorkflow} from './proxmox-backup-workflow.mjs';
import {createCredentialVault} from './proxmox-backup-credentials.mjs';

const linux = {skip:process.platform !== 'linux' ? 'Descriptor-anchored scheduled operations require Linux.' : false, timeout:15_000};
const uid = 1000;
const secret = 'synthetic-scheduler-dedicated-token';
const connection = {host:'backup.example.com',port:8007,datastore:'synthetic',namespace:'dedicated',
  authMethod:'token',tokenId:'operator@pbs!dedicated',fingerprint:'AB:'.repeat(31)+'CD'};
const schedule = {enabled:true,time:'00:01',timeZone:'UTC',secret};
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise,resolve};
};
const denied = () => Object.assign(new Error('authorization_required'), {code:'authorization_required',status:403});

async function bounded(promise, message, timeout = 4000) {
  let timer;
  try {
    return await Promise.race([promise,new Promise((_,reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

async function waitForFile(file) {
  let watcher;
  try {
    await bounded(new Promise((resolve,reject) => {
      const check = () => access(file).then(resolve, error => { if (error.code !== 'ENOENT') reject(error); });
      watcher = watch(dirname(file), (_,name) => { if (name === null || String(name) === basename(file)) void check(); });
      watcher.once('error',reject);
      void check();
    }), 'Synthetic CLI did not reach its bounded hold point.');
  } finally { watcher?.close(); }
}

async function fixture(t, {production = false, authorization = true} = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(),'pb-scheduler-integration-')));
  const root = join(dir,'share'), store = join(dir,'synthetic-pbs'), stateDir = join(dir,'state');
  await mkdir(root); await mkdir(store);
  await writeFile(join(root,'alpha.txt'),'first synthetic scheduler file\n');
  await writeFile(join(root,'beta.bin'),Buffer.from([0,1,2,127,255]));
  const controls = {now:Date.UTC(2030,0,1),shared:true,deniedFile:'',scopeAllowed:true,scopeCalls:0,keyCalls:0,
    keyGate:null,scopeGate:null,authorized:[]};
  const gates = [], workflows = [], pending = new Set();
  const track = promise => {
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  const gate = kind => {
    const value = {entered:deferred(),release:deferred()};
    gates.push(value); controls[kind+'Gate'] = value;
    return value;
  };
  async function pause(kind) {
    const value = controls[kind+'Gate'];
    if (!value) return;
    controls[kind+'Gate'] = null;
    value.entered.resolve();
    await bounded(value.release.promise, 'Synthetic credential gate was not released.',6000);
  }
  const shares = {
    async resolve(user,id,mode) {
      assert.equal(user,uid);
      if (!controls.shared || id !== 'synthetic-share' || mode !== 'read') throw denied();
      return {id,path:root,label:'Synthetic share',readable:true,writable:true};
    },
    async authorize(user,path,mode) {
      assert.equal(user,uid);
      assert.ok(path === root || path.startsWith(root+'/'), 'Only synthetic authorized paths may be accessed.');
      controls.authorized.push({path,mode});
      if (!controls.shared || path === controls.deniedFile) throw denied();
    },
  };
  const credentials = createCredentialVault({stateDir:join(dir,'vault'),
    keyProvider:async () => { controls.keyCalls++; await pause('key'); return Buffer.alloc(32,71); },
    verifyTokenScope:async ({binding,secret:value}) => {
      controls.scopeCalls++;
      assert.ok(value === secret, 'Only the synthetic dedicated Token may reach scope verification.');
      assert.equal(binding.ownerUid,uid);
      assert.equal(binding.connection.authMethod,'token');
      assert.ok(binding.connection.namespace);
      await pause('scope');
      return controls.scopeAllowed;
    },
  });
  const cliPath = join(dir,'synthetic-cli.mjs');
  const digest = createHash('sha256').update(secret).digest('hex');
  await writeFile(cliPath,`#!${process.execPath}
import {appendFileSync,cpSync,existsSync,mkdirSync,readFileSync,watch,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const args=process.argv.slice(2),store=${JSON.stringify(store)};
const credential=readFileSync(3,'utf8').trim();
assert.ok(createHash('sha256').update(credential).digest('hex')===${JSON.stringify(digest)},'Synthetic FD credential mismatch.');
assert.ok(!args.some(arg=>arg.includes(credential)),'Credential must not enter argv.');
assert.ok(process.env.PBS_PASSWORD===undefined,'Plaintext password environment is forbidden.');
assert.equal(process.env.PBS_PASSWORD_FD,'3');
const flag=name=>args.includes(name)?args[args.indexOf(name)+1]:null;
const event={command:args[0],backupId:flag('--backup-id'),namespace:flag('--ns')};
appendFileSync(join(store,'events.jsonl'),JSON.stringify(event)+'\\n');
if(args[0]==='backup'){
 writeFileSync(join(store,'started'),'1');
 const hold=join(store,'hold');
 if(existsSync(hold))await new Promise(resolve=>{
  const timer=setTimeout(()=>process.exit(88),7000);
  const observer=watch(store,()=>{if(!existsSync(hold)){observer.close();clearTimeout(timer);resolve();}});
  if(!existsSync(hold)){observer.close();clearTimeout(timer);resolve();}
 });
 const id=flag('--backup-id'),time=Number(flag('--backup-time'));
 mkdirSync(join(store,id),{recursive:true});
 cpSync(args[1].slice('data.pxar:'.length),join(store,id,'files'),{recursive:true});
 writeFileSync(join(store,'snapshot.json'),JSON.stringify({'backup-type':'host','backup-id':id,'backup-time':time}));
 writeFileSync(join(store,'completed'),'1');
}else if(args[0]==='snapshot'&&args[1]==='list'){
 const row=JSON.parse(readFileSync(join(store,'snapshot.json'),'utf8'));
 assert.equal(args[2],'host/'+row['backup-id']);
 console.log(JSON.stringify([row]));
}else if(args[0]==='snapshot'&&args[1]==='files'){
 console.log(JSON.stringify([{filename:'data.pxar.didx'}]));
}else{process.exit(9);}
`,{mode:0o700});
  function reopen() {
    const workflow = createWorkflow({stateDir,cliPath,shares,ensureCli:async () => true,clock:() => controls.now,
      timeout:9000,...(!production ? {credentials} : {}),
      ...(authorization ? {authorizeScheduled:async user => user === uid} : {})});
    workflows.push(workflow);
    return workflow;
  }
  const workflow = reopen();
  t.after(async () => {
    for (const value of gates) value.release.resolve();
    for (const item of workflows) item.stop();
    await rm(join(store,'hold'),{force:true});
    await bounded(Promise.allSettled([...pending]),'Synthetic work did not settle during cleanup.');
    await rm(dir,{recursive:true,force:true});
  });
  const body = overrides => ({name:'Synthetic scheduled task',shareId:'synthetic-share',source:'',connection,...overrides});
  async function createReady(overrides) {
    const task = await createTask(workflow,body(overrides),secret);
    const run = await workflow.backup(uid,task.id,{});
    assert.equal(run.state,'succeeded');
    return (await workflow.list()).find(item => item.id === task.id);
  }
  async function enable(task) {
    return workflow.configureSchedule(uid,task.id,schedule);
  }
  async function events() {
    const data = await readFile(join(store,'events.jsonl'),'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    assert.ok(!data.includes(secret), 'Synthetic CLI event log must be credential-free.');
    return data.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  }
  async function assertPrivateState() {
    for (const name of ['tasks.json','runs.json']) {
      const data = JSON.stringify(appRows(stateDir));
      assert.ok(!data.includes(secret), 'Task and history persistence must be credential-free.');
    }
    assert.ok(!JSON.stringify(await workflow.list()).includes(secret));
    await events();
  }
  async function hold() {
    await rm(join(store,'started'),{force:true});
    await rm(join(store,'completed'),{force:true});
    await writeFile(join(store,'hold'),'1');
  }
  return {dir,root,store,stateDir,cliPath,workflow,reopen,controls,gate,body,createReady,enable,events,assertPrivateState,hold,track,
    entered:() => waitForFile(join(store,'started')),release:() => rm(join(store,'hold'),{force:true})};
}

async function syntheticCli(f,args) {
  const child = spawn(process.execPath,[f.cliPath,...args],{
    env:{PBS_PASSWORD_FD:'3'},stdio:['ignore','pipe','pipe','pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data',chunk => { stdout += chunk; });
  child.stderr.on('data',chunk => { stderr += chunk; });
  child.stdio[3].on('error',() => {});
  child.stdio[3].end(secret+'\n');
  try {
    const code = await bounded(new Promise((resolve,reject) => {
      child.once('error',reject); child.once('close',resolve);
    }), 'Synthetic CLI contract check did not finish.');
    assert.ok(!stderr.includes(secret), 'Synthetic CLI diagnostics must not contain credentials.');
    assert.equal(code,0,'Synthetic CLI contract check failed.');
    return stdout;
  } finally { child.kill('SIGKILL'); }
}

test('synthetic CLI fixture really reads an FD credential and writes parseable secret-free events',async t => {
  const f = await fixture(t);
  const task = await createTask(f.workflow,f.body(),secret);
  await syntheticCli(f,['backup','data.pxar:'+f.root,'--backup-id',task.backupId,'--backup-time','1893456000','--ns','dedicated']);
  const rows = JSON.parse(await syntheticCli(f,['snapshot','list','host/'+task.backupId]));
  assert.equal(rows.length,1);
  assert.equal(rows[0]['backup-id'],task.backupId);
  const events = await f.events();
  assert.equal(events.length,2);
  assert.equal(events[0].namespace,'dedicated');
  assert.equal(events[0].backupId,task.backupId);
});

test('production scheduling capability defaults closed and strict schedule validation runs before manual prerequisites',async t => {
  const f = await fixture(t,{production:true});
  const task = await createTask(f.workflow,f.body(),secret);
  assert.deepEqual(task.schedule,{enabled:false});
  assert.equal((await f.workflow.scheduling()).available,false);
  for (const body of [null,{}, {...schedule,enabled:'true'}, {...schedule,time:'24:00'},
    {...schedule,timeZone:'Mars/Olympus'}, {...schedule,plaintext:true}, {enabled:false,secret}]) {
    await assert.rejects(f.workflow.configureSchedule(uid,task.id,body),{code:'invalid_schedule'});
  }
  await assert.rejects(f.workflow.configureSchedule(uid,task.id,schedule),{code:'manual_backup_required'});
  assert.deepEqual((await f.workflow.list())[0].schedule,{enabled:false});
  assert.deepEqual(await f.workflow.runs(task.id),[]);
});

test('a protected synthetic key provider without a live administrator verifier cannot enable scheduling',async t => {
  const f = await fixture(t,{authorization:false});
  assert.equal((await f.workflow.scheduling()).available,false);
});

test('production still rejects scheduled credentials after a real synthetic manual backup succeeds',linux,async t => {
  const f = await fixture(t,{production:true});
  const task = await f.createReady();
  assert.ok(task.manualBackupAt);
  await assert.rejects(f.enable(task),{code:'credential_unavailable'});
  assert.equal((await f.workflow.scheduling()).available,false);
  assert.deepEqual((await f.workflow.list())[0].schedule,{enabled:false});
  assert.equal((await f.workflow.runs(task.id)).length,1);
  await f.assertPrivateState();
});

test('password authentication and root namespaces cannot enable daily execution after manual success',linux,async t => {
  const {tokenId,...passwordConnection} = connection;
  for (const current of [{...passwordConnection,authMethod:'password',username:'operator@pbs'}, {...connection,namespace:''}]) {
    const f = await fixture(t);
    const task = await f.createReady({connection:current});
    await assert.rejects(f.enable(task),{code:'token_scope_unverified'});
    assert.deepEqual((await f.workflow.list())[0].schedule,{enabled:false});
    await f.assertPrivateState();
  }
});

test('a Token label cannot replace authoritative verification of its dedicated minimum permissions',linux,async t => {
  const f = await fixture(t);
  const task = await f.createReady();
  f.controls.scopeAllowed = false;
  await assert.rejects(f.enable(task), error => {
    assert.equal(error.code,'token_scope_unverified');
    assert.ok(!String(error).includes(secret));
    return true;
  });
  assert.deepEqual((await f.workflow.list())[0].schedule,{enabled:false});
  await assert.rejects(access(join(f.dir,'vault',task.id+'.json')),{code:'ENOENT'});
  assert.equal((await f.events()).filter(event => event.command === 'backup').length,1);
  await f.assertPrivateState();
});

test('a scheduled Token cannot be reused by another task and edited scope needs a fresh manual backup',linux,async t => {
  const f = await fixture(t);
  const first = await f.createReady();
  await f.enable(first);
  const second = await f.createReady({name:'Second synthetic task',connection:{...connection,namespace:'another-dedicated'}});
  await assert.rejects(f.enable(second),{code:'token_scope_unverified'});
  const changed = await updateTask(f.workflow,first.id,f.body({source:'new-source'}));
  assert.deepEqual(changed.schedule,{enabled:false});
  assert.equal(changed.manualBackupAt,undefined);
  await assert.rejects(f.enable(changed),{code:'manual_backup_required'});
  await f.assertPrivateState();
});

test('a busy scheduled occurrence is recorded as blocked and never queued after manual work completes',linux,async t => {
  const f = await fixture(t);
  const task = await f.createReady();
  await f.enable(task);
  await f.hold();
  const manual = f.track(f.workflow.backup(uid,task.id,{}));
  await f.entered();
  f.controls.now = Date.UTC(2030,0,1,0,1);
  await bounded(f.workflow.tick(),'Busy schedule tick did not finish.');
  const skipped = (await f.workflow.runs(task.id)).filter(run => run.trigger === 'schedule');
  assert.equal(skipped.length,1);
  assert.equal(skipped[0].state,'skipped');
  assert.equal(skipped[0].detail,'schedule_blocked');
  await f.release();
  assert.equal((await bounded(manual,'Held manual backup did not finish.')).state,'succeeded');
  assert.equal((await f.workflow.list())[0].schedule.nextRunAt,'2030-01-02T00:01:00.000Z');
  await f.workflow.tick();
  assert.equal((await f.events()).filter(event => event.command === 'backup').length,2);
  assert.equal((await f.workflow.runs(task.id)).filter(run => run.trigger === 'schedule').length,1);
  await f.assertPrivateState();
});

test('an occurrence delayed by exactly sixty seconds or longer is missed without replay',linux,async t => {
  for (const late of [60_000,60_001]) {
    const f = await fixture(t);
    const task = await f.createReady();
    await f.enable(task);
    f.controls.now = Date.UTC(2030,0,1,0,1)+late;
    await f.workflow.tick();
    const rows = await f.workflow.runs(task.id);
    assert.equal(rows[0].trigger,'schedule');
    assert.equal(rows[0].state,'skipped');
    assert.equal(rows[0].detail,'schedule_missed');
    assert.equal((await f.workflow.list())[0].schedule.nextRunAt,'2030-01-02T00:01:00.000Z');
    await f.workflow.tick();
    assert.equal((await f.events()).filter(event => event.command === 'backup').length,1);
    assert.equal((await f.workflow.runs(task.id)).length,2);
    await f.assertPrivateState();
  }
});

for (const kind of ['key','scope']) {
  test(`editing cannot change a scheduled target while ${kind} verification is awaiting completion`,linux,async t => {
    const f = await fixture(t);
    const task = await f.createReady();
    await f.enable(task);
    const gate = f.gate(kind);
    f.controls.now = Date.UTC(2030,0,1,0,1);
    const tick = f.track(f.workflow.tick());
    await bounded(gate.entered.promise,'Scheduled credential check did not reach its gate.');
    try {
      await assert.rejects(updateTask(f.workflow,task.id,f.body({source:'different-source',
        connection:{...connection,namespace:'different-target'}})),{code:'operation_busy'});
      const current = (await f.workflow.list())[0];
      assert.equal(current.source,'');
      assert.equal((await f.workflow.targets()).find(a=>a.id===current.targetId).namespace,'dedicated');
    } finally { gate.release.resolve(); }
    await bounded(tick,'Scheduled tick did not complete after releasing credential gate.');
    const rows = await f.workflow.runs(task.id);
    assert.equal(rows[0].trigger,'schedule');
    assert.equal(rows[0].state,'succeeded');
    const backups = (await f.events()).filter(event => event.command === 'backup');
    assert.equal(backups.length,2);
    assert.ok(backups.every(event => event.backupId === task.backupId && event.namespace === 'dedicated'));
    await f.assertPrivateState();
  });
}

test('stopping an active scheduled CLI interrupts history and restarting never replays the occurrence',linux,async t => {
  const f = await fixture(t);
  const task = await f.createReady();
  await f.enable(task);
  await f.hold();
  f.controls.now = Date.UTC(2030,0,1,0,1);
  const tick = f.track(f.workflow.tick());
  await f.entered();
  const persisted = await publicState(f.stateDir);
  assert.equal(persisted[0].schedule.nextRunAt,'2030-01-02T00:01:00.000Z');
  f.workflow.stop();
  await bounded(tick,'Stopped scheduled CLI did not settle.');
  const rows = await f.workflow.runs(task.id);
  assert.equal(rows[0].trigger,'schedule');
  assert.ok(['interrupted','failed'].includes(rows[0].state));
  assert.equal(rows[0].detail,'operation_interrupted');
  await assert.rejects(access(join(f.store,'completed')),{code:'ENOENT'});
  await f.release();
  await f.workflow.tick();
  const restarted = f.reopen();
  await restarted.tick();
  assert.deepEqual(await restarted.runs(task.id),rows);
  assert.equal((await f.events()).filter(event => event.command === 'backup').length,2);
  assert.deepEqual((await restarted.list())[0].schedule,{enabled:false});
  await f.assertPrivateState();
});

for (const level of ['share','file']) {
  test(`scheduled execution rechecks revoked ${level} authorization before starting backup CLI`,linux,async t => {
    const f = await fixture(t);
    const task = await f.createReady();
    await f.enable(task);
    f.controls.authorized.length = 0;
    if (level === 'share') f.controls.shared = false;
    else f.controls.deniedFile = join(f.root,'alpha.txt');
    f.controls.now = Date.UTC(2030,0,1,0,1);
    await f.workflow.tick();
    const rows = await f.workflow.runs(task.id);
    assert.equal(rows[0].trigger,'schedule');
    assert.equal(rows[0].state,'failed');
    assert.equal(rows[0].detail,'authorization_required');
    assert.deepEqual((await f.workflow.list())[0].schedule,{enabled:false});
    assert.equal((await f.events()).filter(event => event.command === 'backup').length,1);
    if (level === 'file') assert.ok(f.controls.authorized.some(item => item.path === f.controls.deniedFile && item.mode === 'read'));
    await f.assertPrivateState();
  });
}

test('isolated real cron fork dispatches two tasks and future occurrences while admission and results are blocked', {timeout:10000}, async t => {
  const {createSchedulerProcess}=await import('./proxmox-backup-scheduler.mjs');
  const {fork}=await import('node:child_process');
  const children=[],requests=[],errors=[];
  const result=new Promise(()=>{}),predecessorExited=new Promise(()=>{});
  let firstAt,resolveReady;
  const ready=new Promise(resolve=>{resolveReady=resolve;});
  const scheduler=createSchedulerProcess({spawn:(file,args,options)=>{
    const child=fork(file,args,options);children.push(child);return child;
  },onError:error=>errors.push(error.code),onTrigger:async request=>{
    requests.push(request);firstAt??=request.occurrence.scheduledAt;
    if(requests.some(r=>r.taskId==='fork-b')&&requests.some(r=>r.occurrence.scheduledAt!==firstAt))resolveReady();
    if(request.taskId==='fork-a')return new Promise(()=>{});
    return {id:'run-'+requests.length,result,exited:predecessorExited};
  }});
  t.after(async()=>{scheduler.stop();await Promise.all(children.map(child=>child.exitCode!==null||child.signalCode!==null?null:new Promise(resolve=>child.once('exit',resolve))));});
  const tasks=['fork-a','fork-b'].map(id=>({id,type:'backup',scheduleRevision:1,execution:{timeoutSeconds:1800},
    schedule:{enabled:true,mode:'cron',expression:'* * * * * *',timeZone:'UTC'},credential:secret,config:{source:'/never-pass'}}));
  await scheduler.start(tasks);await bounded(ready,'Independent real runner dispatch was blocked.',5000);
  assert.ok(requests.filter(r=>r.taskId==='fork-a').length>=1);
  assert.ok(requests.filter(r=>r.taskId==='fork-b').length>=1);
  assert.ok(!JSON.stringify(requests).includes(secret));assert.deepEqual(errors,[]);
  const before=requests.length;
  children[0].kill('SIGKILL');
  await bounded(new Promise(resolve=>{const poll=()=>{if(children.length>1&&scheduler.status().state==='running')resolve();else setTimeout(poll,20);};poll();}),'Child did not recover future registrations.');
  assert.equal(children.length,2);
  scheduler.sync(tasks.map(task=>({...task,schedule:{...task.schedule,enabled:false}})));
  await new Promise(resolve=>setTimeout(resolve,1200));
  assert.ok(requests.length<=before+2,'Disabled registrations must stop future dispatch.');
  assert.ok(errors.includes('scheduler_exited'));
});

test('replayed_trigger_does_not_replace_itself across scheduler IPC and real executor/store',async t=>{
  const {createSchedulerProcess}=await import('./proxmox-backup-scheduler.mjs');
  const {createExecutor}=await import('./proxmox-backup-executor.mjs');
  const {fixture,flush,until}=await import('./test-fixtures/executor.mjs');
  const {EventEmitter}=await import('node:events');
  const f=await fixture(t,createExecutor),task=await f.task({scheduled:true,policy:'replace'});
  const child=new EventEmitter();child.connected=true;const messages=[];
  child.send=(message,cb)=>{messages.push(message);cb?.();return true;};child.disconnect=()=>{};child.kill=()=>{};
  const scheduler=createSchedulerProcess({spawn:()=>{queueMicrotask(()=>child.emit('message',{type:'ready'}));return child;},
    onTrigger:request=>f.executor.submit(request),onError:e=>assert.fail(e.code)});
  t.after(()=>scheduler.stop());await scheduler.start([task]);
  const request=f.request(task,'schedule');request.occurrence.triggerKey=`UTC|${request.occurrence.localKey}`;
  child.emit('message',{type:'trigger',request});
  await until(()=>messages.some(m=>m.type==='accepted'));await until(()=>f.handles.length===1);
  child.emit('message',{type:'trigger',request});await until(()=>messages.filter(m=>m.type==='accepted').length===2);await flush();
  const accepted=messages.filter(m=>m.type==='accepted');
  assert.equal(accepted[0].runId,accepted[1].runId);assert.equal(f.handles.length,1);
  assert.equal(f.handles[0].reason,undefined);
  assert.equal((await f.store.resolveTask(task.id,{canonical:true})).task.scheduleCheckpoint.runId,accepted[0].runId);
});

test('real child IPC backpressure reports occurrence identity and exits without buffering retries',{timeout:7000},async t=>{
  const {createSchedulerProcess}=await import('./proxmox-backup-scheduler.mjs');
  const {fork}=await import('node:child_process');
  let resolveFault;const fault=new Promise(resolve=>{resolveFault=resolve;});const children=[];
  const preload=`const original=process.send.bind(process);process.send=(message,...args)=>{const result=original(message,...args);return message?.type==='trigger'?false:result;};`;
  const scheduler=createSchedulerProcess({spawn:(file,args,options)=>{
    const child=fork(file,args,{...options,execArgv:['--import','data:text/javascript,'+encodeURIComponent(preload)]});children.push(child);return child;
  },onTrigger:async()=>({id:'accepted-before-channel-loss'}),onError:error=>{if(error.code==='scheduler_backpressure')resolveFault(error);}});
  t.after(async()=>{scheduler.stop();await Promise.all(children.map(c=>c.exitCode!==null||c.signalCode!==null?null:new Promise(resolve=>c.once('exit',resolve))));});
  await scheduler.start([{id:'pressure-task',type:'backup',scheduleRevision:3,execution:{timeoutSeconds:1800},
    schedule:{enabled:true,mode:'cron',expression:'* * * * * *',timeZone:'UTC'}}]);
  const error=await bounded(fault,'Backpressure occurrence diagnostic was lost.');
  assert.equal(error.taskId,'pressure-task');assert.equal(error.scheduleRevision,3);
  assert.ok(Number.isFinite(Date.parse(error.occurrence.scheduledAt)));
});

test('rapid stop/start keeps a real retiring fork owned until its actual exit',{timeout:7000},async t=>{
  const {createSchedulerProcess}=await import('./proxmox-backup-scheduler.mjs');
  const {fork}=await import('node:child_process');
  const children=[];let live=0,maxLive=0,release;
  const scheduler=createSchedulerProcess({onTrigger:async()=>({id:'unused'}),spawn:(file,args,options)=>{
    const child=fork(file,args,options),kill=child.kill.bind(child),disconnect=child.disconnect.bind(child);
    live++;maxLive=Math.max(maxLive,live);child.once('exit',()=>{live--;});
    children.push({child,kill});
    if(children.length===1){
      // Hold only the test's termination delivery; the actual fork/IPC stay live.
      child.disconnect=()=>{};child.kill=()=>true;
      release=()=>{disconnect();kill('SIGTERM');};
    }
    return child;
  }});
  t.after(async()=>{scheduler.stop();await Promise.all(children.map(({child,kill})=>{
    if(child.exitCode!==null||child.signalCode!==null)return;
    return new Promise(resolve=>{child.once('exit',resolve);kill('SIGKILL');});
  }));});
  await scheduler.start([]);scheduler.stop();let restarted=false;
  const next=scheduler.start([]).then(()=>{restarted=true;});
  await new Promise(setImmediate);
  assert.equal(children.length,1,'Real retiring fork must block a replacement');assert.equal(restarted,false);
  release();await bounded(next,'Queued restart did not finish after actual exit.');
  assert.equal(children.length,2);assert.equal(maxLive,1);
});
