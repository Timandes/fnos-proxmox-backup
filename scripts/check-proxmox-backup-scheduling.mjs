/** Linux acceptance. Only synthetic fixtures are imported; all production imports resolve in SERVER_DIR. */
import assert from 'node:assert/strict';
import {writeFile,readFile,rm,chmod,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
const server=resolve(process.argv[2]);
assert.equal(process.platform,'linux');assert.notEqual(process.getuid(),0);
const {fixture,connection,secret,completed}=await import(pathToFileURL(join(server,'test-fixtures/workflow.mjs')));
if(process.argv.includes('--gateway')){
 const options=JSON.parse(process.env.PB_SYNTHETIC_OPTIONS);
 const {createGatewayApp}=await import(pathToFileURL(join(server,'proxmox-backup-gateway.mjs')));
 const shares={resolve:async()=>({path:options.root,label:'Synthetic',readable:true,writable:true}),list:async()=>[],authorize:async()=>{}};
 const app=createGatewayApp({stateDir:options.stateDir,cliPath:options.cliPath,shares,getRuntime:async()=>options.runtime});
 const w=app.locals.workflow;await w.init();
 process.on('message',async m=>{try{const result=await w[m.method](...m.args);process.send({id:m.id,result});if(m.method==='close')process.exit(0);}catch(e){process.send({id:m.id,error:e.code??e.message});}});
 process.send({ready:true});
 await new Promise(()=>{});
}
const cleanups=[],t={after:fn=>cleanups.push(fn)};
const wait=async(fn,label,ms=12000)=>{const end=Date.now()+ms;while(Date.now()<end){const v=await fn();if(v)return v;await new Promise(r=>setTimeout(r,20));}throw Error('Timed out: '+label);};
const hash=b=>createHash('sha256').update(b).digest('hex');
try{
 const f=await fixture(t),w=f.workflow;
 // v1 is intentionally built before the lazy workflow initialization.
 const {mkdir}=await import('node:fs/promises');await mkdir(f.stateDir,{mode:0o700});
 const file=join(f.stateDir,'workflow.sqlite');await writeFile(file,'',{mode:0o600});
 const db=new DatabaseSync(file);
 db.exec("CREATE TABLE targets(id TEXT PRIMARY KEY,name TEXT NOT NULL,connection TEXT NOT NULL,secret TEXT,revision INTEGER NOT NULL,execution_revision INTEGER NOT NULL);\nCREATE TABLE metadata(key TEXT PRIMARY KEY,value INTEGER NOT NULL); INSERT INTO metadata VALUES('migration_pending',0);\nCREATE TABLE tasks(id TEXT PRIMARY KEY,name TEXT NOT NULL,share_id TEXT NOT NULL,source TEXT NOT NULL,target_id TEXT NOT NULL REFERENCES targets(id),backup_id TEXT NOT NULL,archive TEXT NOT NULL,revision INTEGER NOT NULL,schedule TEXT NOT NULL,execution_revision INTEGER NOT NULL,manual_at TEXT,manual_for TEXT);\nCREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id),started_at TEXT NOT NULL,state TEXT NOT NULL,configuration_key TEXT,body TEXT NOT NULL); CREATE INDEX runs_task_time ON runs(task_id,started_at DESC,id DESC); PRAGMA user_version=1;");
 const targetId=randomUUID(),taskId=randomUUID(),legacyId=randomUUID();
 db.prepare('INSERT INTO targets VALUES(?,?,?,?,?,?)').run(targetId,'Synthetic',JSON.stringify(connection),secret,1,1);
 db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(taskId,'Upgraded',f.shareId,'',targetId,'gui-'+taskId,'data.pxar',1,JSON.stringify({enabled:false}),1,null,null);
 const legacy={id:legacyId,taskId,kind:'restore',trigger:'manual',state:'failed',startedAt:'2030-01-01T00:00:00.000Z',finishedAt:'2030-01-01T00:00:01.000Z'};
 db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?)').run(legacyId,taskId,legacy.startedAt,legacy.state,null,JSON.stringify(legacy));db.close();
 await writeFile(join(f.root,'alpha'),'Synthetic schedule\n');await writeFile(join(f.root,'beta'),Buffer.from([0,255,17]));
 let task=(await w.list())[0];assert.equal(task.id,taskId);assert.equal(task.config.backupId,'gui-'+taskId);assert.equal((await w.runs(taskId))[0].id,legacyId);assert.equal((await w.runs(taskId))[0].kind,'restore');assert.equal((await w.runs(taskId))[0].taskId,taskId);assert.equal((await w.runs(taskId))[0].recordOrigin,'legacy');assert.equal((await w.list()).length,1);
 const backups=(await readdir(f.stateDir)).filter(n=>n.includes('v1'));assert.equal(backups.length,1,'migration consistency backup');const rollback=new DatabaseSync(join(f.stateDir,backups[0]));assert.equal(rollback.prepare('PRAGMA user_version').get().user_version,1);assert.equal(rollback.prepare('SELECT count(*) n FROM tasks').get().n,1);assert.equal(rollback.prepare('SELECT count(*) n FROM runs').get().n,1);assert.equal(rollback.prepare('SELECT secret FROM targets WHERE id=?').get(targetId).secret,secret);rollback.close();console.log('Migration IDs preserved',JSON.stringify({taskId,legacyId,backups}));
 task=await w.configureSchedule(1000,taskId,{expectedRevision:task.expectedRevision,schedule:{enabled:true,mode:'cron',expression:'*/3 * * * * *',timeZone:'UTC'}});
 const scheduled=await wait(async()=>{const r=(await w.runs(taskId)).find(r=>r.trigger==='schedule'&&r.state==='succeeded');return r;},'real node-cron backup');
 assert.equal(scheduled.executionUid,1000);assert(scheduled.triggerKey);assert(scheduled.deadlineAt);
 task=await w.configureSchedule(1000,taskId,{expectedRevision:task.expectedRevision,schedule:{...task.schedule,enabled:false}});
 const snapshots=await w.snapshots(1000,taskId,{});assert.equal(snapshots.length,1);
 const receipt=await w.restore(1000,taskId,{snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:f.shareId,destination:'restored'});
 assert.notEqual(receipt.task.id,taskId);assert.equal(receipt.run.taskId,receipt.task.id);assert.equal((await completed(w,receipt.run)).state,'succeeded');
 for(const name of ['alpha','beta'])assert.equal(hash(await readFile(join(f.root,name))),hash(await readFile(join(f.root,'restored',name))));
 console.log('upgrade_then_schedule_backup_and_manual_restore PASS',scheduled.id,receipt.run.id);
 // Real CLI descendants exercise the same native group ownership used by operations.
 const original=await readFile(f.cliPath,'utf8');
 const injected=`if(a[0]==='backup'){const {spawn}=await import('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});writeFileSync(join(store,'owned.json'),JSON.stringify([process.pid,child.pid]));}`;
 await writeFile(f.cliPath,original.replace("if(a[0]==='backup')while",injected+"if(a[0]==='backup')while"));
 task=await w.update(1000,taskId,{name:task.name,targetId,config:{shareId:f.shareId,source:''},execution:{timeoutSeconds:1,overlapPolicy:'skip'},expectedRevision:task.expectedRevision});
 await writeFile(join(f.store,'hold'),'1');const run=await w.run(1000,taskId,{});
 const ids=await wait(async()=>{try{return JSON.parse(await readFile(join(f.store,'owned.json'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}},'CLI descendants');
 assert.equal((await completed(w,run)).state,'timed_out');
 const remainingOwnedProcesses=ids.filter(pid=>{try{process.kill(pid,0);return true;}catch(e){if(e.code!=='ESRCH')throw e;return false;}});
 assert.deepEqual(remainingOwnedProcesses,[]);
 console.log('whole_group_deadline PASS',JSON.stringify(ids));
 // Scheduled cap/FIFO are observed through real cron submissions, while manual work remains outside.
 await writeFile(f.cliPath,original.replaceAll("join(store,'snapshot.json')","join(store,(a[0]==='backup'?flag('--backup-id'):(a[0]==='restore'?a[1]:a[2]).split('/')[1])+'-snapshot.json')"));
 await w.updateSettings({scheduledConcurrency:2});
 const make=async name=>w.create(1000,{name,type:'backup',targetId,config:{shareId:f.shareId,source:''},execution:{timeoutSeconds:30,overlapPolicy:'skip'}});
 const a=await make('capacity-a'),b=await make('capacity-b'),c=await make('capacity-c'),manual=await make('manual-outside');
 const scheduledTasks=[];
 for(const item of [a,b,c])scheduledTasks.push(await w.configureSchedule(1000,item.id,{expectedRevision:item.expectedRevision,schedule:{enabled:true,mode:'cron',expression:'*/10 * * * * *',timeZone:'UTC'}}));
 const active=await wait(async()=>{const rows=(await Promise.all([a,b,c].map(t=>w.runs(t.id)))).flat().filter(r=>['queued','running'].includes(r.state));return rows.filter(r=>r.state==='running').length===2&&rows.filter(r=>r.state==='queued').length===1?rows:null;},'cap two plus FIFO',15000);
 const queued=active.find(r=>r.state==='queued');
 await w.updateSettings({scheduledConcurrency:1});
 assert.equal((await Promise.all(active.filter(r=>r.state==='running').map(r=>w.getRun(r.taskId,r.id)))).filter(r=>r.state==='running').length,2);
 const m=await w.run(2000,manual.id,{});await wait(async()=>(await w.getRun(manual.id,m.id)).state==='running','manual outside quota');assert.equal(m.executionUid,1000);
 for(const item of scheduledTasks)await w.configureSchedule(1000,item.id,{expectedRevision:item.expectedRevision,schedule:{...item.schedule,enabled:false}});
 assert.equal((await w.getRun(queued.taskId,queued.id)).state,'cancelled');
 await rm(join(f.store,'hold'));
 for(const r of [...active.filter(r=>r.state==='running'),m]){const done=await completed(w,r);assert.equal(done.state,'succeeded',JSON.stringify(done));}
 console.log('manual_outside_cap_and_lowering_cap PASS',JSON.stringify(active.map(r=>({id:r.id,requestSeq:r.requestSeq,state:r.state}))));
 await writeFile(join(f.store,'hold'),'1');
 let replacement=await make('replace');replacement=await w.update(1000,replacement.id,{name:replacement.name,targetId,config:{shareId:f.shareId,source:''},execution:{timeoutSeconds:5,overlapPolicy:'replace'},expectedRevision:replacement.expectedRevision});
 const old=await w.run(1000,replacement.id,{});await wait(async()=>(await w.getRun(replacement.id,old.id)).state==='running','replace old start');
 const next=await w.run(1000,replacement.id,{});await wait(async()=>(await w.getRun(replacement.id,old.id)).state==='cancelled','replace old exit');
 await rm(join(f.store,'hold'));assert.equal((await completed(w,next)).state,'succeeded');
 console.log('real_process_replace PASS',old.id,next.id);
 // A queued scheduled request spends its original budget without ever launching.
 await w.updateSettings({scheduledConcurrency:1});await writeFile(join(f.store,'hold'),'1');
 const blocker=await make('budget-blocker');let short=await make('budget-short');
 short=await w.update(1000,short.id,{name:short.name,targetId,config:{shareId:f.shareId,source:''},execution:{timeoutSeconds:1,overlapPolicy:'skip'},expectedRevision:short.expectedRevision});
 const second=(new Date().getUTCSeconds()+2)%60,expression=String(second)+' * * * * *';
 const configure=async item=>w.configureSchedule(1000,item.id,{expectedRevision:item.expectedRevision,schedule:{enabled:true,mode:'cron',expression,timeZone:'UTC'}});
 const bs=await configure(blocker);
 await wait(async()=>(await w.runs(blocker.id)).find(r=>r.state==='running'),'budget blocker');
 const blockedOld=await w.run(1000,replacement.id,{});await wait(async()=>(await w.getRun(replacement.id,blockedOld.id)).state==='running','manual replacement predecessor');
 const rs=await w.configureSchedule(1000,replacement.id,{expectedRevision:replacement.expectedRevision,schedule:{enabled:true,mode:'cron',expression:String((new Date().getUTCSeconds()+2)%60)+' * * * * *',timeZone:'UTC'}});
 await wait(async()=>(await w.getRun(replacement.id,blockedOld.id)).state==='cancelled','replace kills before quota');
 assert((await w.runs(replacement.id)).some(r=>r.trigger==='schedule'&&r.state==='queued'));
 assert((await w.runs(blocker.id)).some(r=>r.state==='running'));
 console.log('replace_immediately_kills_before_scheduled_quota PASS',blockedOld.id);
 // Register the short request at the next second, after capacity is already owned.
 const ss=await w.configureSchedule(1000,short.id,{expectedRevision:short.expectedRevision,schedule:{enabled:true,mode:'cron',expression:String((new Date().getUTCSeconds()+2)%60)+' * * * * *',timeZone:'UTC'}});
 const expired=await wait(async()=>(await w.runs(short.id)).find(r=>r.state==='expired'),'waiting deadline');assert.equal(expired.startedAt,null);assert.equal(Date.parse(expired.deadlineAt)-Date.parse(expired.scheduledAt),1000);
 assert((await w.runs(blocker.id)).some(r=>r.state==='running'));
 for(const item of [bs,ss,rs])await w.configureSchedule(1000,item.id,{expectedRevision:item.expectedRevision,schedule:{...item.schedule,enabled:false}});
 await rm(join(f.store,'hold'));for(const r of await w.runs(blocker.id))if(r.state==='running')assert.equal((await completed(w,r)).state,'succeeded');
 console.log('queued_original_budget_without_launch PASS',expired.id);
 await writeFile(join(f.store,'hold'),'1');
 const fifoTasks=[];
 for(const name of ['fifo-first','fifo-second','fifo-third']){
  const item=await make(name);const configured=await w.configureSchedule(1000,item.id,{expectedRevision:item.expectedRevision,schedule:{enabled:true,mode:'cron',expression:String((new Date().getUTCSeconds()+2)%60)+' * * * * *',timeZone:'UTC'}});fifoTasks.push(configured);
  await wait(async()=>(await w.runs(item.id)).some(r=>r.state=== (fifoTasks.length===1?'running':'queued')),'FIFO admission');
 }
 const fifoRows=(await Promise.all(fifoTasks.map(t=>w.runs(t.id)))).flat().sort((a,b)=>a.requestSeq-b.requestSeq);assert.equal(fifoRows.length,3);
 await rm(join(f.store,'hold'));const finished=[];for(const row of fifoRows){const done=await completed(w,row);assert.equal(done.state,'succeeded',JSON.stringify(done));finished.push(done);}
 assert(Date.parse(finished[1].startedAt)>=Date.parse(finished[0].finishedAt));assert(Date.parse(finished[2].startedAt)>=Date.parse(finished[1].finishedAt));
 for(const item of fifoTasks)await w.configureSchedule(1000,item.id,{expectedRevision:item.expectedRevision,schedule:{...item.schedule,enabled:false}});
 console.log('real_scheduled_FIFO PASS',JSON.stringify(finished.map(r=>({requestSeq:r.requestSeq,startedAt:r.startedAt,finishedAt:r.finishedAt}))));
 // Crash the real gateway owner. Its native supervisors must reap every CLI descendant.
 await w.close();await writeFile(f.cliPath,original.replace("if(a[0]==='backup')while",injected+"if(a[0]==='backup')while"));
 const options={stateDir:f.stateDir,root:f.root,cliPath:f.cliPath,runtime:await f.getRuntime()};
 const boot=async()=>{
  const child=spawn(process.execPath,[process.argv[1],server,'--gateway'],{env:{...process.env,PB_SYNTHETIC_OPTIONS:JSON.stringify(options)},stdio:['ignore','inherit','inherit','ipc']});
  cleanups.push(async()=>{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await new Promise(r=>child.once('exit',r));}});
  await new Promise((r,j)=>{child.once('message',m=>m.ready?r():j(Error('not ready')));child.once('error',j);});
  let seq=0;return {child,call:(method,...args)=>new Promise((r,j)=>{const id=++seq;const listener=m=>{if(m.id===id){child.off('message',listener);m.error?j(Error(m.error)):r(m.result);}};child.on('message',listener);child.send({id,method,args});})};
 };
 await writeFile(join(f.store,'hold'),'1');await rm(join(f.store,'owned.json'),{force:true});
 const owner=await boot();const current=(await owner.call('list')).find(t=>t.id===manual.id);await owner.call('configureSchedule',1000,manual.id,{expectedRevision:current.expectedRevision,schedule:{enabled:true,mode:'cron',expression:String((new Date().getUTCSeconds()+4)%60)+' * * * * *',timeZone:'UTC'}});const beforeCrash=await owner.call('runs',manual.id);const crashed=await owner.call('run',1000,manual.id,{});
 const crashIds=await wait(async()=>{try{return JSON.parse(await readFile(join(f.store,'owned.json'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}},'crash descendants');
 owner.child.kill('SIGKILL');await new Promise(r=>owner.child.once('exit',r));
 await wait(()=>crashIds.every(pid=>{try{process.kill(pid,0);return false;}catch(e){if(e.code!=='ESRCH')throw e;return true;}}),'gateway death reaps all');
 await new Promise(r=>setTimeout(r,5000));
 const restarted=await boot();const after=await restarted.call('runs',manual.id);assert.equal(after.length,beforeCrash.length+1);assert.equal(after.find(r=>r.id===crashed.id).state,'interrupted');
 await new Promise(r=>setTimeout(r,1200));assert.equal((await restarted.call('runs',manual.id)).length,beforeCrash.length+1);
 await rm(join(f.store,'owned.json'),{force:true});await restarted.call('run',1000,manual.id,{});const stoppedIds=await wait(async()=>{try{return JSON.parse(await readFile(join(f.store,'owned.json'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}},'stop descendants');await restarted.call('close');assert(stoppedIds.every(pid=>{try{process.kill(pid,0);return false;}catch(e){if(e.code!=='ESRCH')throw e;return true;}}));console.log('stop_or_crash_reaps_all_owned_processes PASS',JSON.stringify(crashIds));
 const {createQueryManager}=await import(pathToFileURL(join(server,'proxmox-backup-query.mjs')));
 const uncertainRoot=join(f.dir,'synthetic-incomplete-query');await mkdir(join(uncertainRoot,'runs'),{recursive:true,mode:0o700});
 const uncertain={runId:'incomplete-query',bootId:'11111111-1111-4111-8111-111111111111',pid:process.pid,startTime:'1',pgid:process.pid,supervisorPgid:process.pid};
 const metadata=join(uncertainRoot,'runs','incomplete-query.json');await writeFile(metadata,JSON.stringify(uncertain),{mode:0o600});
 const queries=createQueryManager({stateDir:uncertainRoot,getRuntime:f.getRuntime});try{await assert.rejects(queries.recover(),{code:'workflow_unavailable'});assert.equal(await readFile(metadata,'utf8'),JSON.stringify(uncertain));process.kill(process.pid,0);}finally{await queries.close();}
 console.log('conditional_incomplete_query_lease_failclosed PASS; synthetic metadata retained until owned-fixture cleanup');
 await rm(join(f.store,'hold'),{force:true});await chmod(f.cliPath,0o700);
}finally{for(const cleanup of cleanups.reverse())await cleanup();}
console.log('Scheduling source/package acceptance PASS',process.version,server);
