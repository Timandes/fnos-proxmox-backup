// Browser and backend share this explicit field order; object insertion order is irrelevant.
const configIdentity=task=>task.type==='backup'
  ?[task.config?.shareId,task.config?.source,task.config?.backupId,task.config?.archive]
  :[task.config?.snapshot,task.config?.archive,task.config?.destinationShareId,task.config?.destination];
const execution=value=>[value?.timeoutSeconds??1800,value?.overlapPolicy??'skip'];
const schedule=value=>value==null?null:[value.enabled,value.mode,value.timeZone,value.expression??null,value.simple?[value.simple.frequency,value.simple.time,value.simple.weekDays??null,value.simple.monthDay??null]:null];
export const executionIdentity=task=>[task.id,task.type,task.targetId,configIdentity(task),execution(task.execution),task.executionUid??null,task.executionRevision];
export function taskRevision(task) {
  if(!task)return '';
  if(!task.type)return JSON.stringify([task.id,task.name,task.shareId,task.source,task.targetId,task.revision,task.targetRevision]);
  return JSON.stringify([...executionIdentity(task),task.name,task.revision,task.scheduleRevision,schedule(task.schedule),task.targetRevision]);
}
export async function taskPrecondition(task) {
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(taskRevision(task)));
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}
