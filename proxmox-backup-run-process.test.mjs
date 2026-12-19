import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,readdir,rm,stat} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
const linux={skip:process.platform!=='linux'?'Run supervisor requires Linux':false};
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
 assert.equal((await h.result).state,'failed');assert.deepEqual(await readdir(join(s.dir,'runs')),[]);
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
