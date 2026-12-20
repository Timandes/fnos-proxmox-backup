import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,readdir,rm,stat,chmod,link,symlink} from 'node:fs/promises';
import {spawn,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const linux={skip:process.platform!=='linux'?'Run supervisor requires Linux':false};
test('native_stop_rejects_invalid_pid_before_process_lookup',linux,()=>{
 for(const pid of ['', '0', '1', '-2', '+2', '2suffix', '2147483648', '999999999999999999999999999']){
  const child=spawnSync(fileURLToPath(new URL('./bin/pb-run',import.meta.url)),['--stop',pid,'0','invalid-boot'],{timeout:5000});
  assert.ifError(child.error);
  assert.equal(child.status,64,`Invalid PID must be rejected: ${JSON.stringify(pid)}`);
 }
});
const fixture=new URL('./test-fixtures/run-process.mjs',import.meta.url).pathname;
async function setup(spawnOverride){
 const dir=await mkdtemp(join(tmpdir(),'pb-run-test-'));
 const mod=await import('./proxmox-backup-run-process.mjs').catch(()=>({}));
 assert.equal(typeof mod.createRunProcessManager,'function','Missing run supervisor manager');
 const manager=mod.createRunProcessManager({stateDir:dir,workerPath:fixture,spawn:spawnOverride});
 const plan={runId:'run-1',config:{pidFile:join(dir,'pids')},credential:'SYNTHETIC_PRIVATE_PASSWORD'};
 return {dir,manager,plan};
}
async function until(fn){for(let i=0;i<250;i++){if(await fn())return;await delay(20);}assert.fail('Timed out waiting for actual process state');}
async function launchAfterCleanup(manager,plan){
 let handle;
 await until(async()=>{
  try{handle=await manager.launch(plan);return true;}
  catch(error){assert.equal(error.message,'Run cleanup is pending');return false;}
 });
 return handle;
}
async function pids(file){return (await readFile(file,'utf8').catch(()=>'' )).trim().split('\n').filter(Boolean).map(Number);}
function gone(pid){try{process.kill(pid,0);return false;}catch(e){if(e.code==='ESRCH')return true;throw e;}}
async function assertGone(ids){await until(()=>ids.every(gone));for(const pid of ids)assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});}
async function cleanup(s){await s.manager.close();await rm(s.dir,{recursive:true,force:true});}
test('kill_reaps_worker_cli_and_grandchild',linux,async()=>{
 const s=await setup();try{
 const h=await s.manager.launch(s.plan);await h.ready;
 await until(async()=> (await pids(s.plan.config.pidFile)).length===3);
 const ids=await pids(s.plan.config.pidFile);await h.terminate('run_timeout');await h.exited;await assertGone(ids);
 const ticks=await readFile(`${s.plan.config.pidFile}.ticks`,'utf8');await delay(80);assert.equal(await readFile(`${s.plan.config.pidFile}.ticks`,'utf8'),ticks);
 assert.equal((await h.result).state,'failed');await until(async()=>(await readdir(join(s.dir,'runs'))).length===0);
 }finally{await cleanup(s);}
});
test('parent_crash_leaves_no_run_process',linux,async()=>{
 const s=await setup();const parent=spawn(process.execPath,[fixture,'manager',s.dir],{stdio:['ignore','ignore','ignore','pipe']});
 parent.stdio[3].end(JSON.stringify(s.plan));
 try{await until(async()=> (await pids(s.plan.config.pidFile)).length===3);const ids=await pids(s.plan.config.pidFile);parent.kill('SIGKILL');await assertGone(ids);await until(async()=> (await s.manager.recover())[0]?.exited===true);}
 finally{parent.kill('SIGKILL');await cleanup(s);}
});
test('reused_pid_is_not_signalled',linux,async()=>{
 const s=await setup();const other=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 try{const h=await s.manager.launch(s.plan);await h.ready;
 const path=join(s.dir,'runs','run-1.json');const original=await readFile(path,'utf8');
 const lease=JSON.parse(original);lease.pid=other.pid;lease.startTime='0';await writeFile(path,JSON.stringify(lease));
 assert.deepEqual(await s.manager.recover(),[{runId:'run-1',exited:false}]);assert.equal(gone(other.pid),false);
 await assert.rejects(h.terminate('test'),/identity/);assert.equal(gone(other.pid),false);
 await writeFile(path,original);await h.terminate('cleanup');
 }finally{other.kill('SIGKILL');await cleanup(s);}
});
test('stop_before_ready_and_exit_before_ack_are_reaped',linux,async()=>{
 for(const config of [{noReady:true},{exitEarly:true}]){
 const s=await setup();try{Object.assign(s.plan.config,config);const h=await s.manager.launch(s.plan);h.ready.catch(()=>{});
 await h.terminate('early');await h.exited;await assertGone(await pids(s.plan.config.pidFile));
 }finally{await cleanup(s);}}
});
test('failed_kill_keeps_lease_and_capacity',linux,async()=>{
 const s=await setup();try{const h=await s.manager.launch(s.plan);await h.ready;
 const path=join(s.dir,'runs','run-1.json'),original=await readFile(path,'utf8');
 const lease=JSON.parse(original);lease.bootId='wrong-boot';await writeFile(path,JSON.stringify(lease));
 let exited=false;h.exited.then(()=>{exited=true;});await assert.rejects(h.terminate('timeout'),/identity/);await delay(60);
 assert.equal(exited,false);assert.equal((await stat(path)).isFile(),true);await assert.rejects(s.manager.launch(s.plan),/active/);
 lease.bootId='11111111-1111-4111-8111-111111111111';await writeFile(path,JSON.stringify(lease));
 assert.deepEqual(await s.manager.recover(),[{runId:'run-1',exited:false}]);await assert.rejects(h.terminate('timeout'),/identity/);
 assert.equal((await stat(path)).isFile(),true);assert.equal(exited,false);
 await writeFile(path,original);await h.terminate('cleanup');
 }finally{await cleanup(s);}
});
test('secret_absent_from_cmdline_env_and_lease',linux,async()=>{
 const s=await setup();try{const h=await s.manager.launch(s.plan);await h.ready;
 const path=join(s.dir,'runs','run-1.json');const lease=JSON.parse(await readFile(path,'utf8'));
 for(const pid of [lease.pid,lease.pgid])for(const name of ['cmdline','environ'])assert.equal((await readFile(`/proc/${pid}/${name}`,'utf8')).includes(s.plan.credential),false);
 assert.equal((await readFile(path,'utf8')).includes(s.plan.credential),false);assert.equal((await stat(path)).mode&0o777,0o600);assert.equal((await stat(join(s.dir,'runs'))).mode&0o777,0o700);
 await h.terminate('cleanup');
 }finally{await cleanup(s);}
});

test('result_message_does_not_release_live_processes',linux,async()=>{
 const s=await setup();try{s.plan.config.sendResult=true;const h=await s.manager.launch(s.plan);await h.ready;
 let exited=false;h.exited.then(()=>{exited=true;});await delay(60);assert.equal(exited,false);
 assert.equal((await readdir(join(s.dir,'runs'))).includes('run-1.json'),true);await h.terminate('cleanup');
 }finally{await cleanup(s);}
});
test('existing_lease_is_preserved_on_launch_rejection',linux,async()=>{
 const s=await setup();try{await s.manager.recover();const path=join(s.dir,'runs','run-1.json');await writeFile(path,'existing identity');
 await assert.rejects(s.manager.launch(s.plan));assert.equal(await readFile(path,'utf8'),'existing identity');
 }finally{await cleanup(s);}
});

test('stop_before_start_ack_reaps_gated_worker',linux,async()=>{
 const s=await setup((...args)=>{const child=spawn(...args);const write=child.stdio[3].write.bind(child.stdio[3]);
 child.stdio[3].write=(data,...rest)=>data==='A'?true:write(data,...rest);return child;});
 try{const h=await s.manager.launch(s.plan);const lease=JSON.parse(await readFile(join(s.dir,'runs','run-1.json'),'utf8'));
 await h.terminate('before_ack');await h.exited;await assertGone([lease.pgid,lease.pid]);assert.deepEqual(await pids(s.plan.config.pidFile),[]);
 }finally{await cleanup(s);}
});
test('worker_exit_before_ack_is_reaped',linux,async()=>{
 let gated;
 const s=await setup((...args)=>{const child=spawn(...args);const write=child.stdio[3].write.bind(child.stdio[3]);
 child.stdio[3].write=(data,...rest)=>{if(data==='A'){gated=true;return true;}return write(data,...rest);};return child;});
 try{const h=await s.manager.launch(s.plan);assert.equal(gated,true);const lease=JSON.parse(await readFile(join(s.dir,'runs','run-1.json'),'utf8'));
 process.kill(lease.pgid,'SIGKILL');await h.exited;await assertGone([lease.pgid,lease.pid]);assert.equal((await h.result).state,'failed');
 }finally{await cleanup(s);}
});

test('parent_eof_before_ack_reaps_gated_worker',linux,async()=>{
 const s=await setup();s.plan.config.gate=true;const parent=spawn(process.execPath,[fixture,'manager',s.dir],{stdio:['ignore','ignore','ignore','pipe']});
 parent.stdio[3].end(JSON.stringify(s.plan));
 try{const path=join(s.dir,'runs','run-1.json');let lease;
 await until(async()=>{try{lease=JSON.parse(await readFile(path,'utf8'));return !!lease.pgid;}catch{return false;}});
 parent.kill('SIGKILL');await assertGone([lease.pgid,lease.pid]);assert.deepEqual(await pids(s.plan.config.pidFile),[]);
 await until(async()=> (await s.manager.recover())[0]?.exited===true);
 }finally{parent.kill('SIGKILL');await cleanup(s);}
});
test('successful_result_waits_for_descendant_reaping',linux,async()=>{
 const s=await setup();try{s.plan.config.finish=true;const h=await s.manager.launch(s.plan);await h.ready;
 await until(async()=> (await pids(s.plan.config.pidFile)).length===3);const ids=await pids(s.plan.config.pidFile);
 await h.exited;assert.equal((await h.result).state,'succeeded');await assertGone(ids);
 }finally{await cleanup(s);}
});

test('escaped_process_group_descendants_are_adopted_and_reaped',linux,async()=>{
 const s=await setup();try{s.plan.config.detached=true;const h=await s.manager.launch(s.plan);await h.ready;
 await until(async()=> (await pids(s.plan.config.pidFile)).length===3);const ids=await pids(s.plan.config.pidFile);
 await h.terminate('cleanup');await h.exited;await assertGone(ids);
 }finally{await cleanup(s);}
});

test('recover_waits_for_the_active_handle_finalizer_before_cleaning_reaped_lease',linux,async()=>{
 let releaseClose,intercept=true;
 const s=await setup((...args)=>{
  const child=spawn(...args);if(!intercept)return child;intercept=false;const emit=child.emit.bind(child);
  child.emit=(event,...values)=>{if(event==='close'){releaseClose=()=>emit(event,...values);return true;}return emit(event,...values);};return child;
 });
 try{
  s.plan.config.finish=true;const handle=await s.manager.launch(s.plan);await handle.ready;
  const path=join(s.dir,'runs','run-1.json'),lease=JSON.parse(await readFile(path,'utf8'));
  await until(async()=>gone(lease.pid)&&(await readFile(join(s.dir,'runs','run-1.reaped'),'utf8').catch(()=>''))==='reaped\n'&&!!releaseClose);
  let recovered=false;
  const first=s.manager.recover().then(value=>{recovered=true;return value;});const second=s.manager.recover();
  await delay(60);assert.equal(recovered,false,'Recovery must wait for the owning Handle finalizer');
  assert.equal((await stat(path)).isFile(),true);
  releaseClose();releaseClose=undefined;
  const firstResult=await first;assert.equal(firstResult[0].exited,true);
  const secondResult=await second;assert.ok(secondResult.length===0||secondResult[0].exited===true);
  await handle.exited;assert.equal((await handle.result).state,'succeeded');
  await until(async()=>(await readdir(join(s.dir,'runs'))).length===0);
  const next=await launchAfterCleanup(s.manager,{...s.plan,config:{...s.plan.config,finish:false}});await next.terminate('cleanup');
 }finally{releaseClose?.();await s.manager.close().catch(()=>{});await rm(s.dir,{recursive:true,force:true});}
});

test('recover_releases_complete_prior_boot_lease_without_signalling_reused_processes',linux,async t=>{
 const fs=await import('node:fs/promises'),{syncBuiltinESMExports}=await import('node:module');
 const s=await setup();const other=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 const openOriginal=fs.default.open;let releaseSync,syncBlocked=false;
 const syncGate=new Promise(resolve=>{releaseSync=resolve;});
 try{
  await s.manager.recover();
  const text=await readFile(`/proc/${other.pid}/stat`,'utf8'),fields=text.slice(text.lastIndexOf(')')+2).split(' ');
  const currentBoot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
  const oldBoot=currentBoot==='11111111-1111-4111-8111-111111111111'?'22222222-2222-4222-8222-222222222222':'11111111-1111-4111-8111-111111111111';
  const lease={runId:'run-1',bootId:oldBoot,pid:other.pid,startTime:fields[19],pgid:other.pid,workerStartTime:fields[19],supervisorPgid:Number(fields[2])};
  await writeFile(join(s.dir,'runs','run-1.json'),JSON.stringify(lease),{mode:0o600});
  t.mock.method(fs.default,'open',async(...args)=>{
   const fd=await openOriginal(...args);
   if(args[0]===join(s.dir,'runs')){const sync=fd.sync.bind(fd);fd.sync=async()=>{
    if((await readdir(join(s.dir,'runs'))).length===0){syncBlocked=true;await syncGate;}
    return sync();
   };}return fd;
  });syncBuiltinESMExports();
  assert.deepEqual(await s.manager.recover(),[{runId:'run-1',exited:true,cleanupPending:true}]);
  assert.equal(gone(other.pid),false);await until(async()=>(await readdir(join(s.dir,'runs'))).length===0);
  await until(()=>syncBlocked);
  // Unlinking the last file precedes directory fsync and reservation release.
  await assert.rejects(s.manager.launch(s.plan),/^Error: Run cleanup is pending$/);
  releaseSync();
  const h=await launchAfterCleanup(s.manager,s.plan);await h.terminate('cleanup');
 }finally{releaseSync();t.mock.restoreAll();syncBuiltinESMExports();other.kill('SIGKILL');await cleanup(s);}
});

test('historical_boot_recovery_keeps_incomplete_or_untrusted_lease_files',linux,async()=>{
 for(const variant of ['incomplete','wrong-name','permissions','hardlink','symlink']){
 const s=await setup();try{
  await s.manager.recover();const path=join(s.dir,'runs','run-1.json');
  const lease={runId:'run-1',bootId:'11111111-1111-4111-8111-111111111111',pid:process.pid,startTime:'1',pgid:process.pid,workerStartTime:'1',supervisorPgid:process.pid};
  if(variant==='incomplete')delete lease.workerStartTime;
  if(variant==='wrong-name')lease.runId='another-run';
  const target=variant==='symlink'?join(s.dir,'runs','target'):path;
  await writeFile(target,JSON.stringify(lease),{mode:0o600});
  if(variant==='permissions')await chmod(path,0o644);
  if(variant==='hardlink')await link(path,join(s.dir,'runs','alias'));
  if(variant==='symlink')await symlink(target,path);
  assert.deepEqual(await s.manager.recover(),[{runId:'run-1',exited:false}],variant);
  assert.equal((await readFile(path,'utf8')),JSON.stringify(lease),variant);
 }finally{await cleanup(s);}}
});

test('manager_owns_private_run_work_and_cleans_only_after_exit',linux,async()=>{
 const s=await setup();try{
  const h=await s.manager.launch({...s.plan,runtime:{workRoot:'/never-delete-this'}});await h.ready;
  const work=join(s.dir,'runs','run-1.work');assert.equal((await stat(work)).mode&0o777,0o700);await writeFile(join(work,'private'),'synthetic');
  await h.terminate('test');await h.exited;await until(async()=>{try{await stat(work);return false;}catch(error){return error.code==='ENOENT';}});
 }finally{await cleanup(s);}
});

test('cleanup_pending_preserves_proof_but_confirms_os_exit',linux,async()=>{
 const s=await setup();try{
  const h=await s.manager.launch(s.plan);await h.ready;
  await writeFile(join(s.dir,'runs','run-1.work','publication.json'),'{}');
  await h.terminate('test');await h.exited;assert.equal((await h.result).state,'failed');
  assert.equal((await stat(join(s.dir,'runs','run-1.reaped'))).isFile(),true);
  assert.deepEqual(await s.manager.recover(),[{runId:'run-1',exited:true,cleanupPending:true}]);
 }finally{await cleanup(s);}
});

test('launch_collision_preserves_unleased_existing_workspace',linux,async()=>{
 const s=await setup();try{
  await s.manager.recover();const {mkdir}=await import('node:fs/promises');const work=join(s.dir,'runs','run-1.work');await mkdir(work,{mode:0o700});await writeFile(join(work,'unknown'),'preserve');
  await assert.rejects(s.manager.launch(s.plan));assert.equal(await readFile(join(work,'unknown'),'utf8'),'preserve');
 }finally{await cleanup(s);}
});

test('blocked_housekeeping_never_holds_exit_or_other_runs',linux,async()=>{
 const {createRunProcessManager}=await import('./proxmox-backup-run-process.mjs');
 const s=await setup();let release,entered,cleanupCalls=0;
 const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);
 s.manager=createRunProcessManager({stateDir:s.dir,workerPath:fixture,getRuntime:async plan=>{
  if(!plan.config){cleanupCalls++;entered();await gate;return {shareProvider:{socketPath:'/no-synthetic-socket',token:'synthetic'}};}return {};
 }});
 const promptly=p=>Promise.race([p,delay(600).then(()=>{throw Error('OS exit waited for housekeeping');})]);
 try{
  const h=await s.manager.launch(s.plan);await h.ready;
  const work=join(s.dir,'runs','run-1.work');await writeFile(join(work,'publication.json'),'{}');
  const stopped=h.terminate('test');await started;
  await promptly(Promise.all([h.exited,h.result,stopped]));
  assert.deepEqual(await promptly(s.manager.recover()),[{runId:'run-1',exited:true,cleanupPending:true}]);
  await promptly(s.manager.recover());await assert.rejects(s.manager.launch(s.plan),/cleanup is pending/);assert.equal(cleanupCalls,1,'Only one housekeeping operation may own a Run');
  const other=await promptly(s.manager.launch({...s.plan,runId:'run-2',config:{pidFile:join(s.dir,'other-pids')}}));await other.ready;await promptly(other.terminate('test'));
  await promptly(s.manager.close());
  await rm(join(work,'publication.json'));release();
  await until(async()=>!(await readdir(join(s.dir,'runs'))).some(name=>name.startsWith('run-1.')));
 }finally{release();await cleanup(s);}
});

for(const failedSuffix of ['.json','.reaped'])test('fresh_manager_recovers_interrupted_final_unlink_'+failedSuffix,linux,async t=>{
 const fs=await import('node:fs/promises'),{syncBuiltinESMExports}=await import('node:module'),{createRunProcessManager}=await import('./proxmox-backup-run-process.mjs');
 const s=await setup();const original=fs.default.unlink;let injected=false;
 try{
  const h=await s.manager.launch(s.plan);await h.ready;
  t.mock.method(fs.default,'unlink',async path=>{if(path===join(s.dir,'runs','run-1'+failedSuffix)){injected=true;throw Object.assign(Error('synthetic metadata unlink failure'),{code:'EIO'});}return original(path);});syncBuiltinESMExports();
  await h.terminate('test');await h.exited;await until(()=>injected);await delay(20);
  t.mock.restoreAll();syncBuiltinESMExports();assert.equal(await readFile(join(s.dir,'runs','run-1.reaped'),'utf8'),'reaped\n');await s.manager.close();
  s.manager=createRunProcessManager({stateDir:s.dir,workerPath:fixture});
  const recovered=await s.manager.recover();assert.equal(recovered[0]?.exited,true,'Durable proof must survive interrupted metadata cleanup');
  await until(async()=>(await readdir(join(s.dir,'runs'))).length===0);
  const next=await launchAfterCleanup(s.manager,s.plan);await next.ready;await next.terminate('test');
  await until(async()=>(await readdir(join(s.dir,'runs'))).length===0);
 }finally{t.mock.restoreAll();syncBuiltinESMExports();await cleanup(s);}
});

test('orphan_proof_recovery_keeps_unknown_metadata_and_work',linux,async()=>{
 const {mkdir}=await import('node:fs/promises');
 for(const variant of ['partial','permissions','hardlink','symlink','work']){
  const s=await setup();try{
   await s.manager.recover();const proof=join(s.dir,'runs','run-1.reaped'),target=variant==='symlink'?join(s.dir,'runs','unknown-proof'):proof;
   await writeFile(target,variant==='partial'?'reap':'reaped\n',{mode:0o600});
   if(variant==='permissions')await chmod(target,0o644);
   if(variant==='hardlink')await link(target,join(s.dir,'runs','alias'));
   if(variant==='symlink')await symlink(target,proof);
   if(variant==='work'){await mkdir(join(s.dir,'runs','run-1.work'),{mode:0o700});await writeFile(join(s.dir,'runs','run-1.work','unknown'),'preserve');}
   assert.deepEqual(await s.manager.recover(),[]);await assert.rejects(s.manager.launch(s.plan),/Existing run proof/);
   assert.equal(await readFile(proof,'utf8'),variant==='partial'?'reap':'reaped\n');await assert.rejects(stat(join(s.dir,'runs','run-1.json')),{code:'ENOENT'});
  }finally{await cleanup(s);}
 }
});

test('launch_reclaims_only_its_trusted_orphan_proof_without_stopping_other_run',linux,async()=>{
 const s=await setup();try{
  const other=await s.manager.launch({...s.plan,runId:'run-2',config:{pidFile:join(s.dir,'other-pids')}});await other.ready;
  const proof=join(s.dir,'runs','run-1.reaped');await writeFile(proof,'reaped\n',{mode:0o600});
  await assert.rejects(s.manager.launch(s.plan),/Existing run proof/);
  await until(async()=>{try{await stat(proof);return false;}catch(error){return error.code==='ENOENT';}});
  assert.ok((await pids(join(s.dir,'other-pids'))).every(pid=>!gone(pid)));
  const next=await launchAfterCleanup(s.manager,s.plan);await next.ready;await next.terminate('test');await other.terminate('test');
  await until(async()=>(await readdir(join(s.dir,'runs'))).length===0);
 }finally{await cleanup(s);}
});

for(const fault of ['proof-unlink','last-directory-sync'])test('same_manager_retries_retired_without_lease_'+fault,linux,async t=>{
 const fs=await import('node:fs/promises'),{syncBuiltinESMExports}=await import('node:module');const s=await setup();let injected=0;
 const unlinkOriginal=fs.default.unlink,openOriginal=fs.default.open,directory=join(s.dir,'runs');
 try{
  const h=await s.manager.launch(s.plan);await h.ready;
  if(fault==='proof-unlink')t.mock.method(fs.default,'unlink',async path=>{
   if(path===join(directory,'run-1.reaped')&&injected++===0)throw Object.assign(Error('synthetic one-shot proof failure'),{code:'EIO'});return unlinkOriginal(path);
  });
  else t.mock.method(fs.default,'open',async(...args)=>{
   const fd=await openOriginal(...args);
   if(args[0]===directory){const sync=fd.sync.bind(fd);fd.sync=async()=>{
    if((await readdir(directory)).length===0&&injected++===0)throw Object.assign(Error('synthetic one-shot final sync failure'),{code:'EIO'});return sync();
   };}return fd;
  });
  syncBuiltinESMExports();await h.terminate('test');await h.exited;await until(()=>injected>0);await delay(40);assert.equal(injected,1,'Housekeeping must not spin after failure');
  assert.deepEqual(await readdir(directory),fault==='proof-unlink'?['run-1.reaped']:[]);
  t.mock.restoreAll();syncBuiltinESMExports();
  assert.deepEqual(await s.manager.recover(),[{runId:'run-1',exited:true,cleanupPending:true}],'Explicit recovery owns pending state even without a lease or proof');
  const next=await launchAfterCleanup(s.manager,s.plan);
  await next.ready;await next.terminate('test');await until(async()=>(await readdir(directory)).length===0);
 }finally{t.mock.restoreAll();syncBuiltinESMExports();await cleanup(s);}
});
test('launch_pre_spawn_failure_marks_proven_absence_but_lease_collision_does_not',linux,async()=>{
 const dir=await mkdtemp(join(tmpdir(),'pb-launch-proof-'));const {createRunProcessManager}=await import('./proxmox-backup-run-process.mjs');
 const manager=createRunProcessManager({stateDir:dir,getRuntime:async()=>{throw new Error('synthetic runtime failure');}});
 try{await assert.rejects(manager.launch({runId:'fresh'}),error=>error.exited===true);
 await writeFile(join(dir,'runs','collision.json'),JSON.stringify({runId:'collision'}),{mode:0o600});
 await assert.rejects(manager.launch({runId:'collision'}),error=>error.exited!==true);
 }finally{await manager.close();await rm(dir,{recursive:true,force:true});}
});

test('slow_runtime_crossing_deadline_never_releases_a_worker', linux, async () => {
 const s = await setup();
 const {createRunProcessManager} = await import('./proxmox-backup-run-process.mjs');
 let release, entered;
 const gate = new Promise(resolve => { release = resolve; });
 const ready = new Promise(resolve => { entered = resolve; });
 const controller = new AbortController();
 let remaining = 1000;
 const manager = createRunProcessManager({stateDir:s.dir,workerPath:fixture,getRuntime:async()=>{
  entered();
  await gate;
  return {};
 }});
 try {
  const pending = manager.launch({...s.plan,remainingMs:1000}, {signal:controller.signal,remainingMs:()=>remaining});
  await ready;
  remaining = 0;
  controller.abort();
  // Cancellation must finish without waiting for this lookup to resolve.
  await assert.rejects(pending, error => error.code === 'cli_timeout' && error.exited === true);
  release();
  await delay(10);
  assert.deepEqual(await pids(s.plan.config.pidFile), []);
 } finally {
  release();
  await manager.close();
  await cleanup(s);
 }
});

test('launch_rechecks_budget_after_payload_before_native_release', linux, async () => {
 const s = await setup();
 const {createRunProcessManager} = await import('./proxmox-backup-run-process.mjs');
 const controller = new AbortController();
 let remaining = 1000;
 let releaseCount = 0;
 const manager = createRunProcessManager({stateDir:s.dir,workerPath:fixture,spawn:(...args)=>{
  const child = spawn(...args);
  const end = child.stdio[4].end.bind(child.stdio[4]);
  child.stdio[4].end = (...values) => {
   const result = end(...values);
   remaining = 0;
   controller.abort();
   return result;
  };
  const write = child.stdio[3].write.bind(child.stdio[3]);
  child.stdio[3].write = (value,...rest) => {
   if(value === 'A')releaseCount++;
   return write(value,...rest);
  };
  return child;
 }});
 try {
  await assert.rejects(manager.launch({...s.plan,remainingMs:1000}, {
   signal:controller.signal, remainingMs:()=>remaining,
  }), error => error.code === 'cli_timeout');
  assert.equal(releaseCount, 0);
  assert.deepEqual(await pids(s.plan.config.pidFile), []);
 } finally {
  await manager.close();
  await cleanup(s);
 }
});

test('runtime_wait_is_subtracted_from_private_worker_payload_budget', linux, async () => {
 const s = await setup();
 const {createRunProcessManager} = await import('./proxmox-backup-run-process.mjs');
 let remaining = 1000;
 let payload;
 const manager = createRunProcessManager({stateDir:s.dir,workerPath:fixture,
  getRuntime:async()=>{remaining=400;return {};},
  spawn:(...args)=>{
   const child = spawn(...args);
   const end = child.stdio[4].end.bind(child.stdio[4]);
   child.stdio[4].end = (value,...rest)=>{payload=JSON.parse(value);return end(value,...rest);};
   return child;
  },
 });
 try {
  const handle = await manager.launch({...s.plan,remainingMs:1000}, {remainingMs:()=>remaining});
  await handle.ready;
  assert.equal(payload.remainingMs, 400);
  assert.equal(payload.signal, undefined);
  assert.equal(payload.remainingMs instanceof Function, false);
  await handle.terminate('test');
 } finally {
  await manager.close();
  await cleanup(s);
 }
});

test('manager_close_cancels_pending_runtime_without_waiting_for_its_result', linux, async () => {
 const s = await setup();
 const {createRunProcessManager} = await import('./proxmox-backup-run-process.mjs');
 let entered, release;
 const ready = new Promise(resolve=>{entered=resolve;});
 const gate = new Promise(resolve=>{release=resolve;});
 const manager = createRunProcessManager({stateDir:s.dir,workerPath:fixture,getRuntime:async()=>{
  entered();
  await gate;
  return {};
 }});
 try {
  const pending = manager.launch({...s.plan,remainingMs:1000});
  const rejected = assert.rejects(pending,error=>error.code==='operation_interrupted'&&error.exited===true);
  await ready;
  await manager.close();
  await rejected;
  release();
  await delay(10);
  assert.deepEqual(await pids(s.plan.config.pidFile), []);
 } finally {
  release();
  await manager.close();
  await cleanup(s);
 }
});
