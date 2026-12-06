export function validRelativePath(value,{required=false}={}) {
  return typeof value==='string' && (!required||value.trim().length>0) && value.length<=1024 &&
    !value.startsWith('/') && !/[\\\x00-\x1f\x7f:]/.test(value) && !value.split('/').includes('..');
}

import {taskRevision} from '../proxmox-backup-task-revision.mjs';
export {taskRevision};
export const canReadSource=(task,shares)=>!!task&&shares.some(share=>share.id===task.shareId&&share.readable===true);

export function mergeMetadata(previous,tasks,selectedId) {
  const old=previous.find(task=>task.id===selectedId);
  const fresh=tasks.find(task=>task.id===selectedId);
  return {selectedId:fresh?.id??tasks[0]?.id??'',invalidated:!!old&&taskRevision(old)!==taskRevision(fresh)};
}
