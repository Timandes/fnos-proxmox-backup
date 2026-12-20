// Synthetic test setup only. Production never exposes raw database access.
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {createStateStore} from '../proxmox-backup-store.mjs';
import {validateTask} from '../proxmox-backup-model.mjs';
export async function createTask(workflow,body,secret='synthetic-one-operation-secret'){
 const {connection,...fields}=body;
 const target=await workflow.createTarget(1000,{name:'Synthetic repository',...connection,secret});
 return workflow.create(1000,{name:fields.name,type:'backup',config:{shareId:fields.shareId,source:fields.source},targetId:target.id,...Object.fromEntries(Object.entries(fields).filter(([k])=>!['name','shareId','source'].includes(k)))});
}
export async function updateTask(workflow,id,body){
 const {connection,...fields}=body,old=(await workflow.list()).find(t=>t.id===id);
 if(!old)return workflow.update(1000,id,{...fields,targetId:'00000000-0000-4000-8000-000000000000'});
 const targetId=old.targetId;
 validateTask({...fields,targetId});
 if(connection&&fields.expectedRevision!==undefined&&fields.expectedRevision!==old.expectedRevision)return workflow.update(1000,id,{...fields,targetId});
 if(connection){const target=(await workflow.targets()).find(a=>a.id===targetId);await workflow.updateTarget(1000,targetId,{name:target.name,...connection,expectedRevision:target.revision});}
 return workflow.update(1000,id,{...fields,targetId,...(fields.expectedRevision?{expectedRevision:(await workflow.list()).find(t=>t.id===id).expectedRevision}:{})});
}
export async function publicState(stateDir){const store=createStateStore({stateDir});try{return await store.listTasks();}finally{await store.close();}}
export async function seedRun(stateDir,taskId,overrides){
 const store=createStateStore({stateDir});try{const {configurationKey}=await store.resolveTask(taskId);await store.upsertRun({taskId,configurationKey,...overrides});}finally{await store.close();}
}
export function alterTasks(stateDir,transform){
 const db=new DatabaseSync(join(stateDir,'workflow.sqlite'));
 try{for(const row of db.prepare('SELECT * FROM tasks').all()){
  const next=transform(row);db.prepare('UPDATE tasks SET schedule=?,execution_uid=?,config=? WHERE id=?').run(next.schedule,next.execution_uid,next.config,row.id);
 }}finally{db.close();}
}
export function appRows(stateDir){
 const db=new DatabaseSync(join(stateDir,'workflow.sqlite'));try{return [db.prepare('SELECT * FROM tasks').all(),db.prepare('SELECT * FROM runs').all()];}finally{db.close();}
}
