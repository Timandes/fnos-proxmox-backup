import {test as nativeTest} from 'node:test';
const test=(name,fn)=>nativeTest(name,{skip:process.platform!=='linux'?'Workflow supervisor integration requires Linux':false},fn);
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createGatewayApp} from './proxmox-backup-gateway.mjs';
import {taskPrecondition} from './proxmox-backup-task-revision.mjs';

const base='/app/proxmox-backup/api';
const admin={'x-trim-userid':'1000','x-trim-isadmin':'true'};
const origin={'origin':'https://nas.example.com','sec-fetch-site':'same-origin','content-type':'application/json'};
const connection={host:'backup.example.com',port:8007,datastore:'example',namespace:'test',tokenId:'tester@pbs!gui'};
async function fixture(t){
  const stateDir=await mkdtemp(join(tmpdir(),'pb-gateway-work-'));
  const shares={async list(){return [{id:'share-test',label:'Synthetic',path:'/private/internal-path',readable:true,writable:true}];},async resolve(uid,id){if(uid!==1000||id!=='share-test')throw Object.assign(new Error('private-secret raw path'),{code:'authorization_required',status:403});}};
  const app=createGatewayApp({stateDir,shares});const target=await app.locals.workflow.createTarget(1000,{name:'Repository',...connection,secret:'synthetic-target-secret'});
  const server=createServer(app);server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await app.locals.workflow.close();await rm(stateDir,{recursive:true,force:true});});
  return {stateDir,targetId:target.id,call:(path,method='GET',body,headers=admin)=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path:base+path,method,headers:Object.fromEntries(Object.entries(headers).filter(([,value])=>value!==undefined))},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));
    });req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
  })};
}
test('workflow API is administrator-only, same-origin JSON and hides system share paths',async(t)=>{
  const {call,stateDir,targetId}=await fixture(t);
  assert.equal((await call('/shares','GET',undefined,{})).status,401);
  assert.equal((await call('/shares','GET',undefined,{...admin,'x-trim-isadmin':'false'})).status,403);
  const roots=await call('/shares');assert.equal(roots.status,200);assert(!roots.body.includes('/private/'));
  assert.deepEqual(JSON.parse(roots.body),{shares:[{id:'share-test',label:'Synthetic',readable:true,writable:true}]});
  const task={name:'Synthetic files',type:'backup',config:{shareId:'share-test',source:''},targetId};
  assert.equal((await call('/tasks','POST',task,admin)).status,403);
  const made=await call('/tasks','POST',task,{...admin,...origin});assert.equal(made.status,201);
  const listed=await call('/tasks');assert.equal(listed.status,200);assert.equal(JSON.parse(listed.body).tasks.length,1);
  const rejected=await call('/tasks','POST',{...task,config:{...task.config,shareId:'ungranted'}},{...admin,...origin});
  assert.equal(rejected.status,403);assert.deepEqual(JSON.parse(rejected.body),{error:'authorization_required'});
  assert(!(await Promise.resolve(JSON.stringify(JSON.parse((await call('/tasks')).body)))).includes('private-secret'));
});
test('HTTP management accepts same-origin JSON without requiring HTTPS',async t=>{
 const {call,targetId}=await fixture(t);
 const made=await call('/tasks','POST',{name:'HTTP task',type:'backup',config:{shareId:'share-test',source:''},targetId},{...admin,...origin,origin:'http://desktop.example.test:5666'});
 assert.equal(made.status,201);assert.match(JSON.parse(made.body).task.expectedRevision,/^[a-f0-9]{64}$/);
});
test('HTTP without Fetch Metadata uses a user and process bound CSRF token and rejects unsafe requests',async t=>{
 const {call,targetId}=await fixture(t),other=await fixture(t);
 const status=await call('/status'),token=status.headers['x-pb-csrf'];assert.equal(typeof token,'string');assert.match(token,/^[a-f0-9]{64}$/);
 assert.equal(status.headers['cache-control'],'no-store');
 const headers={...admin,origin:'http://desktop.example.test:5666','content-type':'application/json','x-pb-csrf':token};
 const body={name:'HTTP task',type:'backup',config:{shareId:'share-test',source:''},targetId};
 assert.equal((await call('/tasks','POST',body,{...headers,'x-pb-csrf':undefined})).status,403);
 for(const patch of [
  {'x-pb-csrf':'0'.repeat(64)},{'x-pb-csrf':[token,token]},
  {origin:undefined},{origin:'null'},{origin:'file://desktop.example.test'},
  {origin:'http://desktop.example.test/path'},{origin:'http://user@desktop.example.test'},
  {origin:[headers.origin,headers.origin]},
  {'sec-fetch-site':'cross-site'},{'sec-fetch-site':'same-site'},{'sec-fetch-site':['same-origin','same-origin']},
  {'x-trim-userid':'1001'},{'x-trim-isadmin':'false'},
 ])assert.equal((await call('/tasks','POST',body,{...headers,...patch})).status,403);
 assert.equal((await call('/tasks','POST',body,{...headers,'content-type':'text/plain'})).status,415);
 // Target creation has no share ACL that could mask a broken user binding.
 assert.equal((await call('/targets','POST',{name:'Must stay absent',...connection,secret:'synthetic-only'},{...headers,'x-trim-userid':'1001'})).status,403);
 assert.equal((await other.call('/tasks','POST',body,headers)).status,403);
 assert.equal((await call('/tasks','POST',body,headers)).status,201);
 const created=JSON.parse((await call('/tasks')).body).tasks[0];
 assert.equal((await call('/tasks/'+created.id,'POST',{name:'Edited over HTTP',targetId:body.targetId,config:body.config,expectedRevision:created.expectedRevision},headers)).status,200);
 assert.equal((await call('/tasks/'+created.id+'/delete','POST',{expectedRevision:created.expectedRevision},headers)).status,409);
 const fresh=JSON.parse((await call('/tasks')).body).tasks[0];
 assert.equal((await call('/tasks/'+fresh.id+'/delete','POST',{expectedRevision:fresh.expectedRevision},headers)).status,200);
});
test('old browser clients without a task configuration precondition cannot submit secrets or overwrite tasks',async t=>{
  const {call,targetId}=await fixture(t);const metadata={name:'Guarded',type:'backup',config:{shareId:'share-test',source:''},targetId};
  const created=JSON.parse((await call('/tasks','POST',metadata,{...admin,...origin})).body).task;
  for(const suffix of ['', '/backup','/snapshots','/restore','/schedule']){
    const result=await call('/tasks/'+created.id+suffix,'POST',{...metadata,secret:'synthetic-stale-client'},{...admin,...origin});
    assert.equal(result.status,409);assert.deepEqual(JSON.parse(result.body),{error:'task_changed'});
  }
  assert.deepEqual(JSON.parse((await call('/tasks')).body).tasks,[created]);
});

test('editing saved tasks requires administrator same-origin JSON and rejects scope or credential injection',async(t)=>{
  const {call,stateDir,targetId}=await fixture(t);
  const task={name:'Saved task',type:'backup',config:{shareId:'share-test',source:'folder'},targetId};
  const created=await call('/tasks','POST',task,{...admin,...origin});
  const id=JSON.parse(created.body).task.id,path='/tasks/'+id;
  assert.equal((await call(path,'POST',task,{})).status,401);
  assert.equal((await call(path,'POST',task,{...admin,...origin,'x-trim-isadmin':'false'})).status,403);
  assert.equal((await call(path,'POST',task,admin)).status,403);
  assert.equal((await call(path,'POST',task,{...admin,...origin,'sec-fetch-site':'cross-site'})).status,403);
  assert.equal((await call(path,'POST',task,{...admin,...origin,origin:'null'})).status,403);
  assert.equal((await call(path,'POST',task,{...admin,...origin,'content-type':'text/plain'})).status,415);
  const saved=await call(path,'POST',{name:'Edited task',targetId:task.targetId,config:task.config,expectedRevision:await taskPrecondition(JSON.parse(created.body).task)},{...admin,...origin});
  assert.equal(saved.status,200);assert.equal(JSON.parse(saved.body).task.id,id);
  const expectedRevision=await taskPrecondition(JSON.parse(saved.body).task);
  for(const patch of [{secret:'synthetic-never-store'},{connection:{...connection,secret:'synthetic-never-store'}},{source:'../escape'},{backupId:'injected'}]){
    const rejected=await call(path,'POST',{name:task.name,targetId:task.targetId,config:task.config,...patch,expectedRevision},{...admin,...origin});
    assert.equal(rejected.status,400);assert(!rejected.body.includes('synthetic-never-store'));
  }
  const denied=await call(path,'POST',{name:task.name,targetId:task.targetId,config:{...task.config,shareId:'ungranted'},expectedRevision},{...admin,...origin});
  assert.equal(denied.status,403);assert.deepEqual(JSON.parse(denied.body),{error:'authorization_required'});
  const missing=await call('/tasks/00000000-0000-4000-8000-000000000000','POST',{name:task.name,targetId:task.targetId,config:task.config,expectedRevision},{...admin,...origin});
  assert.equal(missing.status,404);
  const rows=JSON.parse((await call('/tasks')).body).tasks;
  assert.equal(rows.length,1);assert.equal(rows[0].name,'Edited task');
  assert(!(await Promise.resolve(JSON.stringify(JSON.parse((await call('/tasks')).body)))).includes('synthetic-never-store'));
});

test('schedule and history endpoints remain administrator-only and reject unsafe setup',async(t)=>{
  const {call,targetId}=await fixture(t);
  const made=await call('/tasks','POST',{name:'Daily',type:'backup',config:{shareId:'share-test',source:''},targetId},{...admin,...origin});
  const id=JSON.parse(made.body).task.id;
  assert.equal((await call('/scheduling','GET',undefined,{})).status,401);
  const capability=await call('/scheduling');assert.equal(capability.status,200);assert.equal(JSON.parse(capability.body).available,true);
  assert.deepEqual(JSON.parse((await call('/tasks/'+id+'/runs')).body),{runs:[]});
  const expectedRevision=await taskPrecondition(JSON.parse(made.body).task);
  const path='/tasks/'+id+'/schedule',body={schedule:{enabled:true,mode:'simple',timeZone:'UTC',simple:{frequency:'daily',time:'02:00'}},expectedRevision};
  assert.equal((await call(path,'POST',body,admin)).status,403);
  assert.equal((await call(path,'POST',body,{...admin,...origin,'x-trim-isadmin':'false'})).status,403);
  const prerequisite=await call(path,'POST',body,{...admin,...origin});assert.equal(prerequisite.status,200);
  assert.equal((await call(path,'POST',{schedule:{...body.schedule,enabled:false},expectedRevision:JSON.parse(prerequisite.body).task.expectedRevision},{...admin,...origin})).status,200);
});

test('generic run and scheduling settings API expose asynchronous admission',async t=>{
 const {call,targetId}=await fixture(t);
 const made=await call('/tasks','POST',{name:'Typed',type:'backup',targetId,config:{shareId:'share-test',source:''}},{...admin,...origin});
 assert.equal(made.status,201);
 const task=JSON.parse(made.body).task;
 const settings=await call('/settings');assert.equal(settings.status,200);assert.equal(JSON.parse(settings.body).scheduledConcurrency,2);
 const preview=await call('/scheduling/preview','POST',{schedule:{enabled:true,mode:'cron',expression:'0 0 * * *',timeZone:'UTC'}},{...admin,...origin});
 assert.equal(preview.status,200);assert.equal(JSON.parse(preview.body).occurrences.length,3);
 const run=await call('/tasks/'+task.id+'/run','POST',{expectedRevision:task.expectedRevision},{...admin,...origin});
 assert.equal(run.status,202);assert.equal(JSON.parse(run.body).run.taskId,task.id);
});

test('public_run_target_history_survives_target_edits_without_credentials',async t=>{
 const f=await fixture(t),headers={...admin,...origin};
 const made=await f.call('/tasks','POST',{name:'Target history',type:'backup',targetId:f.targetId,config:{shareId:'share-test',source:''}},headers);
 const task=JSON.parse(made.body).task;
 const accepted=await f.call('/tasks/'+task.id+'/run','POST',{expectedRevision:task.expectedRevision},headers);
 assert.equal(accepted.status,202);const run=JSON.parse(accepted.body).run;
 assert.deepEqual([run.targetId,run.targetRevision,run.targetName,run.targetSummary],[f.targetId,1,'Repository','backup.example.com:8007 · example / test']);
 const changed=await f.call('/targets/'+f.targetId,'POST',{...connection,name:'Renamed repository',host:'changed.example.com',secret:'replacement-secret',expectedRevision:1},headers);
 assert.equal(changed.status,200);
 const response=await f.call('/tasks/'+task.id+'/runs/'+run.id);
 assert.equal(response.status,200);const historical=JSON.parse(response.body).run;
 assert.deepEqual([historical.targetId,historical.targetRevision,historical.targetName,historical.targetSummary],[run.targetId,run.targetRevision,run.targetName,run.targetSummary]);
 assert(!response.body.includes('synthetic-target-secret'));assert(!response.body.includes('replacement-secret'));assert.equal(historical.credential,undefined);
});
