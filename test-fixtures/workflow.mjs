import {createServer} from 'node:http';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, rm,access,chmod,symlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createWorkflow} from '../proxmox-backup-workflow.mjs';

export const connection = {host:'backup.example.com',port:8007,datastore:'example',namespace:'test',authMethod:'token',tokenId:'tester@pbs!gui',fingerprint:'AB:'.repeat(31)+'CD'};
export const secret = 'synthetic-one-operation-secret';
export const linux = {skip:process.platform !== 'linux' ? 'Descriptor-anchored workflow requires Linux.' : false};

export async function fixture(t,options={}) {
  const cleanups=[];
  const dir = await mkdtemp(join(tmpdir(),'pb-workflow-'));

  const root=join(dir,'share'), store=join(dir,'synthetic-pbs'), stateDir=join(dir,'state');
  await mkdir(root); await mkdir(store);
  const shareId='share-'+createHash('sha256').update(root).digest('hex').slice(0,16);
  let allowed=true, writable=true;
  const shares={
    async list(){return allowed?[{id:'share-test',label:'Synthetic share',path:root,readable:true,writable}]:[];},
    async resolve(uid,id,access){
      assert.equal(uid,1000);
      if(!allowed||!['share-test',shareId].includes(id)||access==='write'&&!writable)throw Object.assign(new Error('denied'),{code:'authorization_required',status:403});
      return (await this.list())[0];
    },
    async authorize(uid,path,access){
      assert.equal(uid,1000); assert.ok(path===root||path.startsWith(root+'/'));
      if(!allowed||access==='write'&&!writable)throw Object.assign(new Error('denied'),{code:'authorization_required',status:403});
    },
  };
  const cliPath=join(dir,'synthetic-cli.mjs');
  await writeFile(cliPath,`#!${process.execPath}
import {readFileSync,writeFileSync,existsSync,cpSync,mkdirSync,openSync,closeSync,constants} from 'node:fs';
import assert from 'node:assert/strict';
import {join,isAbsolute} from 'node:path';
const a=process.argv.slice(2),store=${JSON.stringify(store)};
if(a[0]==='version'){
 assert.deepEqual(a,['version','--output-format','json']);
 assert.equal(process.env.PBS_PASSWORD_FD,undefined);
 console.log(JSON.stringify({client:{version:'4.0',release:'11'}}));process.exit(0);
}
assert.equal(readFileSync(3,'utf8').trim(),${JSON.stringify(secret)});
assert(!a.join(' ').includes(${JSON.stringify(secret)}));
assert.equal(process.env.PBS_PASSWORD,undefined);
assert.equal(process.env.PBS_PASSWORD_FD,'3');
assert.equal(process.env.PBS_FINGERPRINT,${JSON.stringify(connection.fingerprint.toLowerCase())});
writeFileSync(join(store,'last-argv.json'),JSON.stringify(a));
if(existsSync(join(store,'fail'))) {console.error(${JSON.stringify(secret)}+' private CLI error');process.exit(7);}
const flag=n=>a[a.indexOf(n)+1];
if(a[0]==='backup')while(existsSync(join(store,'hold')))await new Promise(resolve=>setTimeout(resolve,20));
if(a[0]==='backup'){
 assert.equal(flag('--crypt-mode'),'none');
 const id=flag('--backup-id'),time=Number(flag('--backup-time'));
 mkdirSync(join(store,id),{recursive:true});
 cpSync(a[1].slice('data.pxar:'.length),join(store,id,'files'),{recursive:true});
 writeFileSync(join(store,'snapshot.json'),JSON.stringify({'backup-type':'host','backup-id':id,'backup-time':time}));
} else if(a[0]==='snapshot'&&a[1]==='list'){
 const row=existsSync(join(store,'snapshot.json'))?JSON.parse(readFileSync(join(store,'snapshot.json'))):null;
 assert(!row||a[2]==='host/'+row['backup-id']);
 console.log(JSON.stringify(row?[row]:[]));
} else if(a[0]==='snapshot'&&a[1]==='files'){
 console.log(JSON.stringify([{filename:'data.pxar.didx',size:17,'crypt-mode':'none'}]));
} else if(a[0]==='restore'){
 assert.equal(a[2],'data.pxar'); assert(!a.includes('--overwrite'));assert(!a.includes('--allow-existing-dirs'));
 // Model the real CLI's restore target traversal, which opens every supplied
 // ancestor for reading even when the kernel only needs search permission.
 if(existsSync(join(store,'strict-target-ancestors'))){
  let parent=isAbsolute(a[3])?'/':'.';
  for(const part of a[3].split('/').slice(0,-1).filter(Boolean)){
   parent=join(parent,part);closeSync(openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY));
  }
 }
 assert(!existsSync(a[3]));
 if(existsSync(join(store,'oversize-restore'))){mkdirSync(a[3]);writeFileSync(join(a[3],'oversize'),Buffer.alloc(67108865));await new Promise(resolve=>setTimeout(resolve,1000));writeFileSync(join(store,'oversize-completed'),'1');process.exit(0);}
 const row=JSON.parse(readFileSync(join(store,'snapshot.json')));
 cpSync(join(store,row['backup-id'],'files'),a[3],{recursive:true});
} else {process.exit(9);}
`,{mode:0o700});
  const socketPath=join(dir,'acl.sock'),token='synthetic-acl-token',uids=[];
  const server=createServer(async(req,res)=>{let text='';for await(const c of req)text+=c;const {req:method,data}=JSON.parse(text);assert.equal(req.headers.authorization,'Bearer '+token);let result;
   if(method==='trim.file.getSharedAccessibleFolders')result={paths:allowed?[root]:[]};else{uids.push(data.uid);result=[{path:data.path,readable:allowed,writable:allowed&&writable,deletable:allowed&&writable}];}res.end(JSON.stringify({code:0,data:result}));});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,resolve);});
  const getRuntime=async()=>({cliPath,shareProvider:{socketPath,token}});
  const workflow=createWorkflow({stateDir,cliPath,shares,timeout:5000,getRuntime,...options});
  t.after(async()=>{try{for(const cleanup of cleanups.reverse())await cleanup();await workflow.close();}finally{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}});
  return {dir,root,store,stateDir,workflow,shares,cliPath,getRuntime,uids,shareId,addCleanup:fn=>cleanups.push(fn),revoke:()=>{allowed=false;},denyWrite:()=>{writable=false;}};
}
export async function completed(workflow,run){const end=Date.now()+10000;while(['queued','running','stopping'].includes(run.state)){if(Date.now()>end)throw Error('Run did not finish: '+JSON.stringify(run));await delay(10);run=await workflow.getRun(run.taskId,run.id);}return run;}
