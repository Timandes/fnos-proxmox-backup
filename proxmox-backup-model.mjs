import {createHash} from 'node:crypto';
import {parseConnection} from './proxmox-backup-connection.mjs';
import {validateRun,validSnapshot} from './proxmox-backup-history.mjs';
import {taskRevision,executionIdentity} from './proxmox-backup-task-revision.mjs';

export const fail=(code,status=400)=>{throw Object.assign(new Error(code),{code,status});};
export const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
export const only=(value,fields)=>value&&typeof value==='object'&&!Array.isArray(value)&&Reflect.ownKeys(value).every(k=>fields.includes(k));
export const nameOf=value=>{if(typeof value!=='string'||!value.trim()||value.length>260||/[\x00-\x1f\x7f]/.test(value))fail('invalid_task');return value.trim();};
const unnamed=value=>value===undefined||typeof value==='string'&&!value.trim()&&!/[\x00-\x1f\x7f]/.test(value);
export function relativePath(value,{empty=false}={}){
  if(typeof value!=='string'||value.length>1024||!empty&&!value||/^[\/]|[\\\x00-\x1f\x7f:]/.test(value)||value&&value.split('/').some(x=>!x||x==='.'||x==='..'))fail('invalid_path');
  return value;
}
export const connectionFields=['host','port','datastore','namespace','authMethod','tokenId','username','fingerprint'];
export function connectionOf(value){
  const normalized={...value,namespace:value.namespace??'',authMethod:value.authMethod??'token',fingerprint:value.fingerprint??''};
  const c=Object.fromEntries(connectionFields.filter(k=>normalized[k]!==undefined).map(k=>[k,normalized[k]]));
  if(!parseConnection({...c,secret:'validation-only'}))fail('invalid_connection');
  c.host=c.host.toLowerCase();c.fingerprint=c.fingerprint.toLowerCase();
  return c;
}
export function validateTarget(body,{old}={}){
  if(!only(body,['name',...connectionFields,'secret','expectedRevision']))fail('invalid_connection');
  const connection=connectionOf(body),name=nameOf(unnamed(body.name)?`${connection.host.includes(':')?'['+connection.host+']':connection.host}:${connection.port}`:body.name);
  const identityChanged=old&&(old.connection.authMethod!==connection.authMethod||old.connection.tokenId!==connection.tokenId||old.connection.username!==connection.username);
  if((!old||identityChanged)&&typeof body.secret!=='string')fail('credential_missing',409);
  const secret=body.secret===undefined?old?.secret:body.secret;
  if(secret!==null&&!parseConnection({...connection,secret}))fail('invalid_connection');
  return {name,connection,secret};
}
/**
 * @typedef {{enabled:boolean,mode:'simple'|'cron',timeZone:string,simple?:{frequency:'daily'|'weekly'|'monthly',time:string,weekDays?:number[],monthDay?:number|'last'},expression?:string}} Schedule
 * @typedef {{timeoutSeconds:number, overlapPolicy:'skip'|'replace'}} ExecutionConfig
 * @typedef {{shareId:string,source:string,backupId:string,archive:'data.pxar'}} BackupConfig
 * @typedef {{snapshot:string,archive:'data.pxar',destinationShareId:string,destination:string,sourceTaskId?:string}} RestoreConfig
 * @typedef {{id:string,name:string,type:'backup'|'restore',targetId:string,config:BackupConfig|RestoreConfig,schedule:null|Schedule,execution:ExecutionConfig,executionUid:null|number,revision:number,executionRevision:number,scheduleRevision:number,expectedRevision:string}} Task
 * @typedef {{taskId:string,trigger:'manual'|'schedule',triggeredByUid:null|number,expectedRevision?:string,scheduleRevision?:number,occurrence?:Occurrence}} ExecutionRequest
 * @typedef {{scheduledAt:string,triggeredAt:string,nextScheduledAt:string,localKey:string,triggerKey:string}} Occurrence
 * @typedef {{id:string,taskId:string,kind:'backup'|'restore',trigger:'manual'|'schedule'|'system',state:string,requestSeq:null|number,triggerKey:null|string,triggeredByUid:null|number,executionUid:null|number,requestedAt:null|string,scheduledAt:null|string,triggeredAt:null|string,nextScheduledAt:null|string,deadlineAt:null|string,startedAt:null|string,finishedAt:null|string,configurationKey:null|string,previousRunId:null|string,recordOrigin:'native'|'legacy',detail:null|string}} Run
 */
export function validateExecution(value){
  if(value===undefined)return {timeoutSeconds:1800,overlapPolicy:'skip'};
  if(!only(value,['timeoutSeconds','overlapPolicy'])||!Number.isSafeInteger(value.timeoutSeconds)||value.timeoutSeconds<1||!['skip','replace'].includes(value.overlapPolicy))fail('invalid_execution');
  return {timeoutSeconds:value.timeoutSeconds,overlapPolicy:value.overlapPolicy};
}
const shareId=value=>typeof value==='string'&&/^[-a-zA-Z0-9_]{1,100}$/.test(value);
/** Validate public TaskInput, never persisted identity or server-owned backup group fields. */
export function validateTask(body,{allowUnnamed=false,old}={}){
  if(!body||typeof body!=='object'||Array.isArray(body))fail('invalid_task');
  // Narrow v1 bridge while the existing store/workflow still use flat backup input.
  if(body&&!('type' in body)&&!('config' in body)&&!old?.type){
    if(!only(body,['name','shareId','source','targetId','expectedRevision'])||!shareId(body.shareId)||!uuid(body.targetId))fail('invalid_task');
    return {name:allowUnnamed&&unnamed(body.name)?'':nameOf(body.name),shareId:body.shareId,source:relativePath(body.source,{empty:true}),targetId:body.targetId};
  }
  if(!only(body,['name','type','targetId','config','execution','expectedRevision'])||!uuid(body.targetId))fail('invalid_task');
  const type=body.type===undefined?old?.type:body.type,c=body.config;
  if(!['backup','restore'].includes(type)||old?.type&&old.type!==type)fail('invalid_task');
  let config;
  if(type==='backup'){
    if(!only(c,['shareId','source'])||!shareId(c.shareId))fail('invalid_task');
    config={shareId:c.shareId,source:relativePath(c.source,{empty:true})};
  }else{
    if(!only(c,['snapshot','archive','destinationShareId','destination','sourceTaskId'])||!validSnapshot(c.snapshot)||c.archive!=='data.pxar'||!shareId(c.destinationShareId)||c.sourceTaskId!==undefined&&!uuid(c.sourceTaskId))fail('invalid_task');
    config={snapshot:c.snapshot,archive:c.archive,destinationShareId:c.destinationShareId,destination:relativePath(c.destination),...(c.sourceTaskId===undefined?{}:{sourceTaskId:c.sourceTaskId})};
  }
  return {name:allowUnnamed&&unnamed(body.name)?'':nameOf(body.name),type,targetId:body.targetId,config,execution:validateExecution(body.execution===undefined?old?.execution:body.execution)};
}
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const executionKey=(task,target)=>digest(task.type?[...executionIdentity(task),target.executionRevision]:[task.id,task.shareId,task.source,task.targetId,task.executionRevision,target.executionRevision]);
export const taskExpected=(task,target)=>createHash('sha256').update(taskRevision({...task,targetRevision:target.revision})).digest('hex');
export const targetSummary=t=>`${t.connection.host}:${t.connection.port} · ${t.connection.datastore} / ${t.connection.namespace||'根命名空间'}`;
export function validateStoredRun(value,{taskType,legacy=false}={}){
  const extra=['configurationKey','targetId','targetRevision','targetName','targetSummary'];
  if(!value||typeof value!=='object'||Array.isArray(value))fail('invalid_run');
  const base=Object.fromEntries(Reflect.ownKeys(value).filter(k=>!extra.includes(k)).map(k=>[k,value[k]]));
  const validated=validateRun(base,{taskType,legacy});
  if(value.configurationKey!=null&&(typeof value.configurationKey!=='string'||!/^[a-f0-9]{64}$/.test(value.configurationKey))||value.targetId!=null&&!uuid(value.targetId)||
     value.targetRevision!=null&&(!Number.isSafeInteger(value.targetRevision)||value.targetRevision<1)||
     value.targetName!=null&&(typeof value.targetName!=='string'||value.targetName.length>260||/[\x00-\x1f\x7f]/.test(value.targetName))||
     value.targetSummary!=null&&(typeof value.targetSummary!=='string'||value.targetSummary.length>1024||/[\x00-\x1f\x7f]/.test(value.targetSummary)))fail('invalid_run');
  return {...validated,...Object.fromEntries(extra.filter(k=>legacy||value[k]!==undefined).map(k=>[k,value[k]??null]))};
}
