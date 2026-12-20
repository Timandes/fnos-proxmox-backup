import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,connection,secret,linux} from './test-fixtures/workflow.mjs';
import * as operations from './proxmox-backup-operations.mjs';

const planFor=(f,type='backup')=>({runId:'run-test',taskId:type==='restore'?'other-restore-task':'backup-task',taskType:type,executionUid:1000,config:type==='backup'?{shareId:'share-test',source:'',backupId:'gui-source',archive:'data.pxar'}:{snapshot:'host/gui-source/2026-12-19T00:00:00Z',archive:'data.pxar',destinationShareId:'share-test',destination:'restored'},targetConnection:connection,credential:secret,runtime:{cliPath:f.cliPath,workRoot:join(f.dir,'work')},remainingMs:5000});
async function setup(t){const f=await fixture(t);t.after(()=>f.workflow.close());await mkdir(join(f.dir,'work'),{mode:0o700});await writeFile(join(f.root,'example'),'payload');return f;}
test('operation entry exists',()=>assert.equal(typeof operations.executeOperation,'function'));
for(const trigger of ['manual','schedule'])test('fixed_task_uid_is_used_for_'+trigger,linux,async t=>{
 const f=await setup(t),observed=[];const shares={resolve:(uid,...args)=>{observed.push(uid);return f.shares.resolve(uid,...args);},authorize:(uid,...args)=>{observed.push(uid);return f.shares.authorize(uid,...args);}};
 const plan={...planFor(f),trigger,triggeredByUid:2000};const out=await operations.executeOperation(plan,{shares,remainingMs:()=>5000});
 assert.equal(out.state,'succeeded');assert.deepEqual([...new Set(observed)],[1000]);assert.equal(JSON.stringify(out).includes(secret),false);
});
test('restore_uses_snapshot_group_not_restore_task_id',linux,async t=>{
 const f=await setup(t);await mkdir(join(f.store,'gui-source','files'),{recursive:true});await writeFile(join(f.store,'gui-source','files','example'),'original');await writeFile(join(f.store,'snapshot.json'),JSON.stringify({'backup-type':'host','backup-id':'gui-source','backup-time':1797638400}));
 const plan=planFor(f,'restore'),out=await operations.executeOperation(plan,{shares:f.shares,remainingMs:()=>5000});assert.equal(out.state,'succeeded');assert.equal(out.result.snapshot,plan.config.snapshot);assert.equal(await readFile(join(f.root,'restored','example'),'utf8'),'original');
 const again=await operations.executeOperation(plan,{shares:f.shares,remainingMs:()=>5000});assert.equal(again.detail,'target_exists');
});
test('raw_cli_diagnostics_never_leave_worker',linux,async t=>{const f=await setup(t);await writeFile(join(f.store,'fail'),'1');const out=await operations.executeOperation(planFor(f),{shares:f.shares,remainingMs:()=>5000});assert.equal(out.state,'failed');assert.equal(out.detail,'cli_failed');assert.equal(JSON.stringify(out).includes(secret),false);});
test('acl_revoked_during_stage_fails_current_run',linux,async t=>{const f=await setup(t);let calls=0;const shares={...f.shares,authorize:async(...args)=>{if(++calls===2)f.revoke();return f.shares.authorize(...args);}};const out=await operations.executeOperation(planFor(f),{shares,remainingMs:()=>5000});assert.equal(out.detail,'authorization_required');});
test('staging_cli_verification_share_one_budget',linux,async t=>{const f=await setup(t);let left=5000;const budgets=[];const out=await operations.executeOperation(planFor(f),{shares:f.shares,remainingMs:()=>{budgets.push(left);return left-=10;}});assert.equal(out.state,'succeeded');assert.ok(budgets.length>=3);assert.ok(budgets[1]<budgets[0]);});

test('worker_keeps_original_target_credentials_after_edit',linux,async t=>{
 const {createServer}=await import('node:http');const {createHash}=await import('node:crypto');const {createRunProcessManager}=await import('./proxmox-backup-run-process.mjs');const {setTimeout:delay}=await import('node:timers/promises');
 const f=await setup(t),socketPath=join(f.dir,'fnos.socket'),uids=[],token='SYNTHETIC_PRIVATE_FNOS_TOKEN';
 const shareId='share-'+createHash('sha256').update(f.root).digest('hex').slice(0,16);
 const server=createServer(async(req,res)=>{assert.equal(req.headers.authorization,'Bearer '+token);let body='';for await(const chunk of req)body+=chunk;const {req:method,data}=JSON.parse(body);let result;if(method==='trim.file.getSharedAccessibleFolders')result={paths:[f.root]};else{uids.push(data.uid);result=[{path:data.path,readable:true,writable:true,deletable:true}];}res.end(JSON.stringify({code:0,data:result}));});
 await new Promise(r=>server.listen(socketPath,r));t.after(()=>new Promise(r=>server.close(r)));
 const manager=createRunProcessManager({stateDir:join(f.dir,'process-state'),getRuntime:()=>({cliPath:f.cliPath,shareProvider:{socketPath,token}})});t.after(()=>manager.close());
 const plan=planFor(f);plan.config.shareId=shareId;plan.remainingMs=10000;await writeFile(join(f.store,'hold'),'1');
 const h=await manager.launch(plan);await h.ready;plan.credential='edited-credential';plan.targetConnection={...connection,host:'edited.invalid'};
 const lease=JSON.parse(await readFile(join(f.dir,'process-state','runs','run-test.json'),'utf8'));
 for(const pid of [lease.pid,lease.pgid])for(const name of ['cmdline','environ']){const text=await readFile(`/proc/${pid}/${name}`,'utf8');assert.equal(text.includes(secret),false);assert.equal(text.includes(token),false);}
 await delay(100);const {rm}=await import('node:fs/promises');await rm(join(f.store,'hold'));const out=await h.result;await h.exited;
 assert.equal(out.state,'succeeded');assert.deepEqual([...new Set(uids)],[1000]);assert.equal(JSON.stringify(out).includes(secret),false);assert.equal(JSON.stringify(out).includes(token),false);
});

test('hard_killed_cross_volume_publication_is_reclaimed_by_inode_journal',linux,async t=>{
 const {mkdtemp,rm,stat}=await import('node:fs/promises');const {spawn}=await import('node:child_process');const {setTimeout:delay}=await import('node:timers/promises');const {cleanupPublication}=await import('./proxmox-backup-files.mjs');
 const f=await setup(t),target=await mkdtemp('/dev/shm/pb-task6-');t.after(()=>rm(target,{recursive:true,force:true}));
 const work=join(f.dir,'work'),payload=join(work,'payload'),marker=join(work,'blocked');await mkdir(payload,{mode:0o700});await writeFile(join(payload,'file'),'complete');
 const source=`import {publishRestore} from ${JSON.stringify(new URL('./proxmox-backup-files.mjs',import.meta.url).href)};import {writeFile,access} from 'node:fs/promises';await publishRestore(${JSON.stringify(target)},'published',${JSON.stringify(payload)},async(path,accessMode)=>{try{await access(${JSON.stringify(join(work,'publication.json'))});await writeFile(${JSON.stringify(marker)},'1');await new Promise(()=>setInterval(()=>{},1000));}catch{}},{publication:{runId:'cross-run',shareId:'share-cross',executionUid:1000,workRoot:${JSON.stringify(work)}}});`;
 const child=spawn(process.execPath,['--input-type=module','-e',source],{stdio:'ignore'});t.after(()=>child.kill('SIGKILL'));const closed=new Promise(r=>child.once('close',r));
 for(let i=0;i<200;i++){try{await stat(marker);break;}catch{}await delay(10);}await stat(marker);child.kill('SIGKILL');await closed;
 const shares={resolve:async(uid,id,mode)=>{assert.equal(uid,1000);assert.equal(id,'share-cross');assert.equal(mode,'write');return {path:target};},authorize:async()=>true};
 const record=JSON.parse(await readFile(join(work,'publication.json'),'utf8'));
 assert.equal(record.version,2);assert.match(record.workspaceName,/^\.proxmox-backup-restore-[A-Za-z0-9]{6}$/);
 const workspace=join(target,record.workspaceName),privateName=join(workspace,'.pb-publish-cross-run');
 assert.equal(await cleanupPublication(work,'cross-run',shares),true);await assert.rejects(stat(workspace),{code:'ENOENT'});await assert.rejects(stat(join(target,'published')),{code:'ENOENT'});
 await mkdir(workspace,{mode:0o700});const recreated=await stat(workspace);record.workspace={dev:String(recreated.dev),ino:String(recreated.ino)};
 await mkdir(privateName,{mode:0o700});delete record.payload;await writeFile(join(work,'publication.json'),JSON.stringify(record));
 await writeFile(join(privateName,'unknown'),'preserve');assert.equal(await cleanupPublication(work,'cross-run',shares),false);assert.equal(await readFile(join(privateName,'unknown'),'utf8'),'preserve');
 await rm(join(privateName,'unknown'));assert.equal(await cleanupPublication(work,'cross-run',shares),true);
 assert.equal(await cleanupPublication(work,'cross-run',{...shares,resolve:async()=>{throw Error('revoked');}}),false);
 await mkdir(workspace,{mode:0o700});record.workspace.ino='0';await writeFile(join(work,'publication.json'),JSON.stringify(record));assert.equal(await cleanupPublication(work,'cross-run',shares),false);
});

test('stage_time_is_deducted_before_cli_starts',linux,async t=>{
 const f=await setup(t),{setTimeout:delay}=await import('node:timers/promises');const deadline=performance.now()+30;
 const shares={...f.shares,authorize:async(...args)=>{await delay(40);return f.shares.authorize(...args);}};
 const out=await operations.executeOperation(planFor(f),{shares,remainingMs:()=>deadline-performance.now()});assert.equal(out.detail,'cli_timeout');await assert.rejects(readFile(join(f.store,'last-argv.json')),{code:'ENOENT'});
});

test('shared_worker_cli_budget_timer_rearms_above_node_limit',async t=>{
 const cli=await import('./proxmox-backup-cli.mjs');assert.equal(typeof cli.startBudgetTimer,'function');
 t.mock.timers.enable({apis:['setTimeout']});let left=2147483647+100,expired=0;
 const cancel=cli.startBudgetTimer(()=>left,()=>expired++);
 left=100;t.mock.timers.tick(2147483647);assert.equal(expired,0);
 left=0;t.mock.timers.tick(100);assert.equal(expired,1);cancel();
});
