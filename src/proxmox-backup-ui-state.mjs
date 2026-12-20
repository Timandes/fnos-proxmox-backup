export function validRelativePath(value,{required=false}={}) {
  return typeof value==='string' && (!required||value.trim().length>0) && value.length<=1024 &&
    !value.startsWith('/') && !/[\\\x00-\x1f\x7f:]/.test(value) && !value.split('/').includes('..');
}

export function serverUrl(server){
  const {host,port}=server??{};
  if(typeof host!=='string'||host.length>253||!Number.isInteger(port)||port<1||port>65535)return;
  if(host.includes(':')?!/^[a-f0-9:.]+$/i.test(host):!host.split('.').every(part=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)))return;
  try{return new URL(`https://${host.includes(':')?'['+host+']':host}:${port}/`).href;}catch{}
}

import {taskRevision} from '../proxmox-backup-task-revision.mjs';
export {taskRevision};
export const canReadSource=(task,shares)=>!!task&&(task.executionUid!=null||shares.some(share=>share.id===task.config?.shareId&&share.readable===true));

export function mergeMetadata(previous,tasks,selectedId) {
  const old=previous.find(task=>task.id===selectedId);
  const fresh=tasks.find(task=>task.id===selectedId);
  return {selectedId:fresh?.id??tasks[0]?.id??'',invalidated:!!old&&taskRevision(old)!==taskRevision(fresh)};
}

export const liveRun=run=>['queued','running','stopping'].includes(run?.state);
export function runCounts(runs){return {scheduled:runs.filter(r=>r.trigger==='schedule'&&liveRun(r)&&r.state!=='queued').length,waiting:runs.filter(r=>r.trigger==='schedule'&&r.state==='queued').length,manual:runs.filter(r=>r.trigger==='manual'&&liveRun(r)).length};}
export function scheduleLabel(schedule){if(!schedule?.enabled)return '仅手动执行';if(schedule.mode==='cron')return schedule.expression;const s=schedule.simple;return `${({daily:'每日',weekly:'每周',monthly:'每月'}[s.frequency])}${s.frequency==='weekly'?s.weekDays.map(n=>'一二三四五六日'[n-1]).join('、'):s.frequency==='monthly'?(s.monthDay==='last'?'月底':s.monthDay+'日'):''} ${s.time} · ${schedule.timeZone}`;}
