// Shared non-secret configuration identity. Run state and schedules are deliberately excluded.
export function taskRevision(task) {
  if(!task)return '';
  return JSON.stringify([task.id,task.name,task.shareId,task.source,task.targetId,task.revision,task.targetRevision]);
}
export async function taskPrecondition(task) {
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(taskRevision(task)));
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}
