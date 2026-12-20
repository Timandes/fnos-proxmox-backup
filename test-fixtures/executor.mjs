import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStateStore} from '../proxmox-backup-store.mjs';
export const schedule={enabled:true,mode:'cron',timeZone:'UTC',expression:'*/10 * * * *'};
export const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});promise.catch(()=>{});return {promise,resolve,reject};};
export async function until(predicate){const end=Date.now()+5000;while(!await predicate()){if(Date.now()>end)throw Error('Timed out waiting for executor observation');await new Promise(r=>setTimeout(r,1));}}
export async function flush(){for(let i=0;i<200;i++)await new Promise(r=>setImmediate(r));}
export async function fixture(t,createExecutor){
 let utc=Date.UTC(2030,0,1),mono=0,seq=0;const timers=new Map();
 const clock={now:()=>utc,setTimeout(fn,delay){const id=++seq;timers.set(id,{fn,at:mono+delay,delay});return id;},clearTimeout:id=>timers.delete(id)};
 const dir=await mkdtemp(join(tmpdir(),'executor-'));
 const store=createStateStore({stateDir:join(dir,'state'),clock:clock.now,deferNativeRecovery:true});
 const target=await store.createTarget({name:'Target',host:'pbs.example.test',port:8007,datastore:'main',namespace:'',authMethod:'token',tokenId:'fixture@pbs!desktop',fingerprint:'',secret:'private'});
 const handles=[],events=[];
 const processes={async recover(){events.push('recover');return [];},async launch(plan){const result=deferred(),exited=deferred();const h={plan,result:result.promise,exited:exited.promise,finish(outcome={state:'succeeded'}){exited.resolve();result.resolve(outcome);},async terminate(reason){events.push(plan.runId+':terminate');h.reason=reason;if(h.stopFails)throw Error('stop failed');if(!h.holdExit)h.finish({state:'failed',detail:'operation_interrupted'});await exited.promise;}};handles.push(h);return h;},async close(){}};
 const shares={async resolve(uid,id,access){return {path:'/synthetic/'+id};}};
 const executor=createExecutor({store,cronAdapter:{interval:()=>({intervalMs:600000})},processes,shares,clock,monotonicNow:()=>mono});
 t.after(async()=>{for(const h of handles){h.stopFails=false;h.holdExit=false;h.finish();}await executor.stop();await store.close();await rm(dir,{recursive:true,force:true});});
 async function task({policy='skip',scheduled=false,uid=0,timeout=1800,type='backup',config}={}){let task=await store.createTask({name:'Task',type,targetId:target.id,config:config??(type==='backup'?{shareId:'share',source:'docs'}:{snapshot:'host/gui-12345678-1234-4234-8234-123456789012/2030-01-01T00:00:00Z',archive:'data.pxar',destinationShareId:'share',destination:'restore'}),execution:{timeoutSeconds:timeout,overlapPolicy:policy}},{creatorUid:uid});if(scheduled)task=await store.saveSchedule(task.id,schedule,{executionUid:uid});return task;}
 function request(task,trigger='manual',at=utc){return {taskId:task.id,trigger,triggeredByUid:trigger==='manual'?7:null,...(trigger==='manual'?{expectedRevision:task.expectedRevision}:{scheduleRevision:task.scheduleRevision,occurrence:{scheduledAt:new Date(at).toISOString(),triggeredAt:new Date(utc).toISOString(),nextScheduledAt:new Date(at+600000).toISOString(),localKey:new Date(at).toISOString().replace('Z',''),triggerKey:String(at)}})};}
 async function advance(ms,{wall=ms}={}){mono+=ms;utc+=wall;for(const [id,timer] of [...timers])if(timer.at<=mono){timers.delete(id);timer.fn();}await flush();}
 return {store,target,executor,handles,events,task,request,advance,clock,timers,processes,shares,now:()=>utc};
}
