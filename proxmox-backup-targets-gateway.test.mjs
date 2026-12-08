import test from 'node:test';
import assert from 'node:assert/strict';
import {createGatewayApp} from './proxmox-backup-gateway.mjs';
import {fixture,connection,secret} from './test-fixtures/workflow.mjs';
import fs from 'node:fs/promises';
import {join} from 'node:path';
test('gateway preserves a sanitized insufficient-space HTTP status',async t=>{
 const f=await fixture(t),app=createGatewayApp({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares}),w=app.locals.workflow;
 const target=await w.createTarget(1000,{...connection,secret}),task=await w.create(1000,{shareId:'share-test',source:'',targetId:target.id});
 // The gateway owns transport mapping; file/workflow tests exercise the real failure.
 t.mock.method(w,'backup',async()=>{throw Object.assign(Error('raw private-path synthetic-secret'),{code:'insufficient_space',status:507});});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(async()=>{await new Promise(r=>server.close(r));await w.close();});
 const response=await fetch(`http://127.0.0.1:${server.address().port}/app/proxmox-backup/api/tasks/${task.id}/backup`,{method:'POST',headers:{'x-trim-userid':'1000','x-trim-isadmin':'true','sec-fetch-site':'same-origin',origin:'https://desktop.example.test','content-type':'application/json'},body:JSON.stringify({expectedRevision:task.expectedRevision})});
 assert.equal(response.status,507);assert.deepEqual(await response.json(),{error:'insufficient_space'});
});
test('target gateway enforces administrator, origin and versions with secret-free responses',async t=>{
 const f=await fixture(t),app=createGatewayApp({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares}),server=app.listen(0,'127.0.0.1');
 await new Promise(r=>server.once('listening',r));t.after(()=>new Promise(r=>server.close(r)));
 const root=`http://127.0.0.1:${server.address().port}/app/proxmox-backup/api`;
 const headers={'x-trim-userid':'1000','x-trim-isadmin':'true','sec-fetch-site':'same-origin',origin:'https://desktop.example.test','content-type':'application/json'};
 const post=(p,b,h=headers)=>fetch(root+p,{method:'POST',headers:h,body:JSON.stringify(b)});
 assert.equal((await post('/targets',{},{...headers,'x-trim-isadmin':'false'})).status,403);
 assert.equal((await post('/targets',{},{...headers,'sec-fetch-site':'cross-site'})).status,403);
 let response=await post('/targets',{name:'Repository',...connection,secret});assert.equal(response.status,201);
 const {target}=await response.json();assert(!JSON.stringify(target).includes(secret));
 response=await post('/tasks',{name:'Files',shareId:'share-test',source:'',targetId:target.id});const {task}=await response.json();assert.equal(response.status,201);
 response=await post('/targets/'+target.id+'/delete',{expectedRevision:target.revision});assert.equal(response.status,409);
 assert.deepEqual((await response.json()).tasks,[{id:task.id,name:task.name}]);
 assert.equal((await post('/targets/'+target.id,{name:'No version',...connection})).status,409);
 assert.equal((await post('/tasks/'+task.id+'/backup',{secret,expectedRevision:task.expectedRevision})).status,400);
 assert.equal((await post('/tasks/'+task.id+'/delete',{expectedRevision:task.expectedRevision})).status,200);
 assert.equal((await post('/targets/'+target.id+'/delete',{expectedRevision:target.revision})).status,200);
});

test('HTTP backup returns 507 with the same sanitized space failure persisted in history',{skip:process.platform!=='linux'},async t=>{
 const f=await fixture(t),app=createGatewayApp({stateDir:f.stateDir,cliPath:f.cliPath,shares:f.shares}),w=app.locals.workflow;
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 t.after(async()=>{await new Promise(r=>server.close(r));await w.close();});
 const target=await w.createTarget(1000,{...connection,secret}),task=await w.create(1000,{shareId:'share-test',source:'',targetId:target.id});
 await fs.writeFile(join(f.root,'large'),Buffer.alloc(3*1024*1024,7));
 const original=fs.statfs;
 t.mock.method(fs,'statfs',async(p,o)=>{
  const info=await original(p,o),written=await fs.stat(join(p,'large')).catch(()=>({size:0}));
  return written.size>0?{...info,bavail:0n}:info;
 });
 const response=await fetch(`http://127.0.0.1:${server.address().port}/app/proxmox-backup/api/tasks/${task.id}/backup`,{method:'POST',headers:{'x-trim-userid':'1000','x-trim-isadmin':'true','sec-fetch-site':'same-origin',origin:'https://desktop.example.test','content-type':'application/json'},body:JSON.stringify({expectedRevision:task.expectedRevision})});
 assert.equal(response.status,507);assert.deepEqual(await response.json(),{error:'insufficient_space'});
 assert.equal((await w.runs(task.id))[0].detail,'insufficient_space');
 assert.deepEqual((await fs.readdir(f.stateDir)).filter(n=>n.startsWith('pb-work-')),[]);
});
