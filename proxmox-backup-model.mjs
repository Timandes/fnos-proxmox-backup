import {createHash} from 'node:crypto';
import {parseConnection} from './proxmox-backup-connection.mjs';
import {validateRun} from './proxmox-backup-history.mjs';

export const fail=(code,status=400)=>{throw Object.assign(new Error(code),{code,status});};
export const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
export const only=(value,fields)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>fields.includes(k));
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
export function validateTask(body,{allowUnnamed=false}={}){
  if(!only(body,['name','shareId','source','targetId','expectedRevision'])||typeof body.shareId!=='string'||!/^[-a-zA-Z0-9_]{1,100}$/.test(body.shareId)||!uuid(body.targetId))fail('invalid_task');
  return {name:allowUnnamed&&unnamed(body.name)?'':nameOf(body.name),shareId:body.shareId,source:relativePath(body.source,{empty:true}),targetId:body.targetId};
}
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const executionKey=(task,target)=>digest([task.id,task.shareId,task.source,task.targetId,task.executionRevision,target.executionRevision]);
export const taskExpected=(task,target)=>digest([task.id,task.name,task.shareId,task.source,task.targetId,task.revision,target.revision]);
export const targetSummary=t=>`${t.connection.host}:${t.connection.port} · ${t.connection.datastore} / ${t.connection.namespace||'根命名空间'}`;
export function validateStoredRun(value){
  const extra=['configurationKey','targetId','targetRevision','targetName','targetSummary'];
  const base=Object.fromEntries(Object.entries(value).filter(([k])=>!extra.includes(k)));
  validateRun(base);
  if(value.configurationKey!==undefined&&!/^[a-f0-9]{64}$/.test(value.configurationKey)||value.targetId!==undefined&&!uuid(value.targetId)||
     value.targetRevision!==undefined&&(!Number.isSafeInteger(value.targetRevision)||value.targetRevision<1)||
     value.targetName!==undefined&&(typeof value.targetName!=='string'||value.targetName.length>260||/[\x00-\x1f\x7f]/.test(value.targetName))||
     value.targetSummary!==undefined&&(typeof value.targetSummary!=='string'||value.targetSummary.length>1024||/[\x00-\x1f\x7f]/.test(value.targetSummary)))fail('invalid_run');
  return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined));
}
