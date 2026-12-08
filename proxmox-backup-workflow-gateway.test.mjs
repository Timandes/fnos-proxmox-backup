import {test} from 'node:test';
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
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(stateDir,{recursive:true,force:true});});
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
  const task={name:'Synthetic files',shareId:'share-test',source:'',targetId};
  assert.equal((await call('/tasks','POST',task,admin)).status,403);
  const made=await call('/tasks','POST',task,{...admin,...origin});assert.equal(made.status,201);
  const listed=await call('/tasks');assert.equal(listed.status,200);assert.equal(JSON.parse(listed.body).tasks.length,1);
  const rejected=await call('/tasks','POST',{...task,shareId:'ungranted'},{...admin,...origin});
  assert.equal(rejected.status,403);assert.deepEqual(JSON.parse(rejected.body),{error:'authorization_required'});
  assert(!(await Promise.resolve(JSON.stringify(JSON.parse((await call('/tasks')).body)))).includes('private-secret'));
});
test('HTTP management accepts same-origin JSON without requiring HTTPS',async t=>{
 const {call,targetId}=await fixture(t);
 const made=await call('/tasks','POST',{name:'HTTP task',shareId:'share-test',source:'',targetId},{...admin,...origin,origin:'http://desktop.example.test:5666'});
 assert.equal(made.status,201);assert.match(JSON.parse(made.body).task.expectedRevision,/^[a-f0-9]{64}$/);
});
test('HTTP without Fetch Metadata uses a user and process bound CSRF token and rejects unsafe requests',async t=>{
 const {call,targetId}=await fixture(t),other=await fixture(t);
 const status=await call('/status'),token=status.headers['x-pb-csrf'];assert.equal(typeof token,'string');assert.match(token,/^[a-f0-9]{64}$/);
 assert.equal(status.headers['cache-control'],'no-store');
 const headers={...admin,origin:'http://desktop.example.test:5666','content-type':'application/json','x-pb-csrf':token};
 const body={name:'HTTP task',shareId:'share-test',source:'',targetId};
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
 assert.equal((await call('/tasks/'+created.id,'POST',{...body,name:'Edited over HTTP',expectedRevision:created.expectedRevision},headers)).status,200);
 assert.equal((await call('/tasks/'+created.id+'/delete','POST',{expectedRevision:created.expectedRevision},headers)).status,409);
 const fresh=JSON.parse((await call('/tasks')).body).tasks[0];
 assert.equal((await call('/tasks/'+fresh.id+'/delete','POST',{expectedRevision:fresh.expectedRevision},headers)).status,200);
});
test('old browser clients without a task configuration precondition cannot submit secrets or overwrite tasks',async t=>{
  const {call,targetId}=await fixture(t);const metadata={name:'Guarded',shareId:'share-test',source:'',targetId};
  const created=JSON.parse((await call('/tasks','POST',metadata,{...admin,...origin})).body).task;
  for(const suffix of ['', '/backup','/snapshots','/restore','/schedule']){
    const result=await call('/tasks/'+created.id+suffix,'POST',{...metadata,secret:'synthetic-stale-client'},{...admin,...origin});
    assert.equal(result.status,409);assert.deepEqual(JSON.parse(result.body),{error:'task_changed'});
  }
  assert.deepEqual(JSON.parse((await call('/tasks')).body).tasks,[created]);
});

test('editing saved tasks requires administrator same-origin JSON and rejects scope or credential injection',async(t)=>{
  const {call,stateDir,targetId}=await fixture(t);
  const task={name:'Saved task',shareId:'share-test',source:'folder',targetId};
  const created=await call('/tasks','POST',task,{...admin,...origin});
  const id=JSON.parse(created.body).task.id,path='/tasks/'+id;
  assert.equal((await call(path,'POST',task,{})).status,401);
  assert.equal((await call(path,'POST',task,{...admin,...origin,'x-trim-isadmin':'false'})).status,403);
  assert.equal((await call(path,'POST',task,admin)).status,403);
  assert.equal((await call(path,'POST',task,{...admin,...origin,'sec-fetch-site':'cross-site'})).status,403);
  assert.equal((await call(path,'POST',task,{...admin,...origin,origin:'null'})).status,403);
  assert.equal((await call(path,'POST',task,{...admin,...origin,'content-type':'text/plain'})).status,415);
  const saved=await call(path,'POST',{...task,name:'Edited task',expectedRevision:await taskPrecondition(JSON.parse(created.body).task)},{...admin,...origin});
  assert.equal(saved.status,200);assert.equal(JSON.parse(saved.body).task.id,id);
  const expectedRevision=await taskPrecondition(JSON.parse(saved.body).task);
  for(const patch of [{secret:'synthetic-never-store'},{connection:{...connection,secret:'synthetic-never-store'}},{source:'../escape'},{backupId:'injected'}]){
    const rejected=await call(path,'POST',{...task,...patch,expectedRevision},{...admin,...origin});
    assert.equal(rejected.status,400);assert(!rejected.body.includes('synthetic-never-store'));
  }
  const denied=await call(path,'POST',{...task,shareId:'ungranted',expectedRevision},{...admin,...origin});
  assert.equal(denied.status,403);assert.deepEqual(JSON.parse(denied.body),{error:'authorization_required'});
  const missing=await call('/tasks/00000000-0000-4000-8000-000000000000','POST',{...task,expectedRevision},{...admin,...origin});
  assert.equal(missing.status,404);
  const rows=JSON.parse((await call('/tasks')).body).tasks;
  assert.equal(rows.length,1);assert.equal(rows[0].name,'Edited task');
  assert(!(await Promise.resolve(JSON.stringify(JSON.parse((await call('/tasks')).body)))).includes('synthetic-never-store'));
});

test('schedule and history endpoints remain administrator-only and reject unsafe setup',async(t)=>{
  const {call,targetId}=await fixture(t);
  const made=await call('/tasks','POST',{name:'Daily',shareId:'share-test',source:'',targetId},{...admin,...origin});
  const id=JSON.parse(made.body).task.id;
  assert.equal((await call('/scheduling','GET',undefined,{})).status,401);
  const capability=await call('/scheduling');assert.equal(capability.status,200);assert.equal(JSON.parse(capability.body).available,false);
  assert.deepEqual(JSON.parse((await call('/tasks/'+id+'/runs')).body),{runs:[]});
  const expectedRevision=await taskPrecondition(JSON.parse(made.body).task);
  const path='/tasks/'+id+'/schedule',body={enabled:true,time:'02:00',timeZone:'UTC',secret:'synthetic',expectedRevision};
  assert.equal((await call(path,'POST',body,admin)).status,403);
  assert.equal((await call(path,'POST',body,{...admin,...origin,'x-trim-isadmin':'false'})).status,403);
  const prerequisite=await call(path,'POST',body,{...admin,...origin});assert.equal(prerequisite.status,409);assert.deepEqual(JSON.parse(prerequisite.body),{error:'manual_backup_required'});
  assert.equal((await call(path,'POST',{enabled:false,expectedRevision},{...admin,...origin})).status,200);
});
