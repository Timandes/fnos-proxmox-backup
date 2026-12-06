import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createGatewayApp} from './proxmox-backup-gateway.mjs';

const base='/app/proxmox-backup/api';
const admin={'x-trim-userid':'1000','x-trim-isadmin':'true'};
const origin={'origin':'https://nas.example.com','sec-fetch-site':'same-origin','content-type':'application/json'};
const connection={host:'backup.example.com',port:8007,datastore:'example',namespace:'test',tokenId:'tester@pbs!gui'};
async function fixture(t){
  const stateDir=await mkdtemp(join(tmpdir(),'pb-gateway-work-'));
  const shares={async list(){return [{id:'share-test',label:'Synthetic',path:'/private/internal-path',readable:true,writable:true}];},async resolve(uid,id){if(uid!==1000||id!=='share-test')throw Object.assign(new Error('private-secret raw path'),{code:'authorization_required',status:403});}};
  const server=createServer(createGatewayApp({stateDir,shares}));server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(stateDir,{recursive:true,force:true});});
  return {stateDir,call:(path,method='GET',body,headers=admin)=>new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path:base+path,method,headers},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString()}));
    });req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
  })};
}
test('workflow API is administrator-only, HTTPS same-origin JSON and hides system share paths',async(t)=>{
  const {call,stateDir}=await fixture(t);
  assert.equal((await call('/shares','GET',undefined,{})).status,401);
  assert.equal((await call('/shares','GET',undefined,{...admin,'x-trim-isadmin':'false'})).status,403);
  const roots=await call('/shares');assert.equal(roots.status,200);assert(!roots.body.includes('/private/'));
  assert.deepEqual(JSON.parse(roots.body),{shares:[{id:'share-test',label:'Synthetic',readable:true,writable:true}]});
  const task={name:'Synthetic files',shareId:'share-test',source:'',connection};
  assert.equal((await call('/tasks','POST',task,admin)).status,403);
  const made=await call('/tasks','POST',task,{...admin,...origin});assert.equal(made.status,201);
  const listed=await call('/tasks');assert.equal(listed.status,200);assert.equal(JSON.parse(listed.body).tasks.length,1);
  const rejected=await call('/tasks','POST',{...task,shareId:'ungranted'},{...admin,...origin});
  assert.equal(rejected.status,403);assert.deepEqual(JSON.parse(rejected.body),{error:'authorization_required'});
  assert(!(await readFile(join(stateDir,'tasks.json'),'utf8')).includes('private-secret'));
});
