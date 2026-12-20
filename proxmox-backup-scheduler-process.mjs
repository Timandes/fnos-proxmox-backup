import { createScheduler } from './proxmox-backup-scheduler.mjs';

// No business database, operation module, credentials, or inherited parent env.
if (typeof process.send === 'function') {
  let blocked = false, failing = false;
  function send(message) {
    if (!process.connected || blocked) return false;
    try {
      const ok = process.send(message, error => {
        blocked = false;
        if (error) { scheduler.stop(); process.exitCode = 1; process.disconnect?.(); }
      });
      if (!ok) blocked = true;
      return ok;
    } catch { scheduler.stop(); process.exitCode = 1; return false; }
  }
  const scheduler = createScheduler({ send, onError: error => {
    const message = { type: 'error', code: error.code, taskId: error.taskId, scheduleRevision: error.scheduleRevision, occurrence: error.occurrence };
    if (error.code === 'schedule_unavailable') { send(message); return; }
    // Backpressure is a channel fault, never a trigger retry queue. Stop the
    // registrations before sending one final diagnostic through the IPC pipe.
    if (failing) return;
    failing = true; scheduler.stop();
    try {
      if (process.connected) process.send(message, () => { if (process.connected) process.disconnect(); });
    } catch { if (process.connected) process.disconnect(); }
  } });
  process.on('message', message => {
    if (message?.type === 'replace-config' && Array.isArray(message.tasks)) {
      try { scheduler.sync(message.tasks); } catch { send({ type: 'error', code: 'schedule_unavailable' }); }
    } else if (message?.type === 'accepted') scheduler.accepted(message);
  });
  process.once('disconnect', () => { scheduler.stop(); });
  process.once('SIGTERM', () => { scheduler.stop(); process.exit(0); });
  send({ type: 'ready' });
}
