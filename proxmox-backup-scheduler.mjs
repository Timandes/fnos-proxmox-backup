import { fork } from 'node:child_process';
import { createCronAdapter } from './proxmox-backup-cron-adapter.mjs';

const LIMIT = 256;
const fault = (code, task, occurrence) => Object.assign(new Error(code), { code }, task ? { taskId: task.id, scheduleRevision: task.scheduleRevision, ...(occurrence ? { occurrence: copy(occurrence) } : {}) } : {});
const copy = value => JSON.parse(JSON.stringify(value));
const key = task => `${task.id}:${task.scheduleRevision}`;
function checkpoint(a, b, revision) {
  const valid = c => c?.scheduleRevision === revision && Number.isFinite(Date.parse(c.scheduledAt)) && typeof c.localKey === 'string';
  if (!valid(a)) return valid(b) ? copy(b) : null;
  if (!valid(b)) return copy(a);
  // Both independent high water marks must advance, including during folds.
  return { ...a, ...(Date.parse(b.scheduledAt) > Date.parse(a.scheduledAt) ? b : {}),
    scheduledAt: Date.parse(b.scheduledAt) > Date.parse(a.scheduledAt) ? b.scheduledAt : a.scheduledAt,
    localKey: b.localKey > a.localKey ? b.localKey : a.localKey };
}
function project(task) {
  const s = task.schedule;
  const schedule = !s ? null : { enabled: s.enabled, mode: s.mode, timeZone: s.timeZone,
    ...(s.mode === 'cron' ? { expression: s.expression } : { simple: {
      frequency: s.simple?.frequency, time: s.simple?.time,
      ...(s.simple?.weekDays ? { weekDays: [...s.simple.weekDays] } : {}),
      ...(s.simple?.monthDay !== undefined ? { monthDay: s.simple.monthDay } : {}),
    } }) };
  const c = task.checkpoint;
  return copy({ id: task.id, type: task.type, scheduleRevision: task.scheduleRevision, schedule,
    execution: { timeoutSeconds: task.execution?.timeoutSeconds },
    checkpoint: c ? { scheduleRevision: c.scheduleRevision, scheduledAt: c.scheduledAt,
      localKey: c.localKey, triggerKey: c.triggerKey, runId: c.runId } : null });
}
function ahead(o, c) {
  return !c || (Date.parse(o.scheduledAt) > Date.parse(c.scheduledAt) && o.localKey > c.localKey);
}
function requestValid(request, task) {
  if (!request || Object.keys(request).some(k => !['taskId','trigger','triggeredByUid','scheduleRevision','occurrence'].includes(k))
      || !task || task.type !== 'backup' || !task.schedule?.enabled || request.trigger !== 'schedule'
      || request.triggeredByUid !== null || request.scheduleRevision !== task.scheduleRevision) return false;
  const o = request.occurrence;
  return o && Object.keys(o).length === 5 && ['scheduledAt','triggeredAt','nextScheduledAt'].every(k =>
    typeof o[k] === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(o[k]) && Number.isFinite(Date.parse(o[k])))
    && Date.parse(o.nextScheduledAt) > Date.parse(o.scheduledAt)
    && typeof o.localKey === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?$/.test(o.localKey)
    && o.triggerKey === `${task.schedule.timeZone}|${o.localKey}`;
}

/** Child-side registrations. Framework callbacks only enqueue an IPC message. */
export function createScheduler({ adapter = createCronAdapter(), send, onError = () => {}, clock = Date.now }) {
  const registrations = new Map();
  const water = new Map();
  function sync(tasks) {
    const desired = new Map(tasks.map(project).map(t => [t.id, t]));
    for (const [id, entry] of registrations) {
      const next = desired.get(id);
      if (!next || JSON.stringify({ ...next, checkpoint: null }) !== entry.signature || !next.schedule?.enabled) {
        entry.handle.destroy(); registrations.delete(id);
      }
    }
    for (const task of desired.values()) {
      const k = key(task);
      water.set(k, checkpoint(water.get(k), task.checkpoint, task.scheduleRevision));
      if (task.type !== 'backup' || !task.schedule?.enabled || registrations.has(task.id)) continue;
      const entry = { signature: JSON.stringify({ ...task, checkpoint: null }), handle: null };
      const startedAt = clock();
      try {
        // Fail this registration alone when no future occurrence exists.
        adapter.next(task.schedule, startedAt);
        entry.handle = adapter.register(task.schedule, occurrence => {
          if (registrations.get(task.id) !== entry || Date.parse(occurrence.scheduledAt) <= startedAt
              || !ahead(occurrence, water.get(k))) return;
          water.set(k, checkpoint(water.get(k), { ...occurrence, scheduleRevision: task.scheduleRevision }, task.scheduleRevision));
          try {
            if (!send({ type: 'trigger', request: { taskId: task.id, trigger: 'schedule', triggeredByUid: null,
              scheduleRevision: task.scheduleRevision, occurrence } })) onError(fault('scheduler_backpressure', task, occurrence));
          } catch { onError(fault('scheduler_ipc_failed', task, occurrence)); }
        });
        registrations.set(task.id, entry);
      } catch { onError(fault('schedule_unavailable', task)); }
    }
    const retained = new Set([...desired.values()].map(key));
    for (const k of water.keys()) if (!retained.has(k)) water.delete(k);
  }
  return { sync, accepted(message) {
    const k = `${message.taskId}:${message.scheduleRevision}`;
    if (message.checkpoint && water.has(k)) water.set(k, checkpoint(water.get(k), message.checkpoint, message.scheduleRevision));
  }, stop() {
    for (const entry of registrations.values()) entry.handle.destroy();
    registrations.clear(); water.clear(); adapter.close?.();
  } };
}

/** Management-side boundary. onTrigger resolves at admission, never at execution. */
export function createSchedulerProcess({ onTrigger, onError = () => {}, spawn = fork }) {
  let child = null, tasks = [], state = 'stopped', restarts = 0, generation = 0;
  let restartTimer = null, failures = 0, healthyAt = null;
  let retiring = false, waitingStart = null;
  let ownedExit=Promise.resolve(),resolveOwnedExit=()=>{};
  const accepted = new Map();
  const pending = new Set();
  const report = (code, request) => {
    const error = fault(code);
    if (request) Object.assign(error, { taskId: request.taskId, scheduleRevision: request.scheduleRevision,
      ...(request.occurrence ? { occurrence: copy(request.occurrence) } : {}) });
    try { onError(error); } catch {}
  };
  function restart() {
    if (state === 'stopped' || restartTimer) return;
    state = 'restarting';
    const delay = Math.min(30000, 100 * 2 ** Math.min(failures++, 9));
    restartTimer = setTimeout(() => { restartTimer = null; ++restarts; void launch(); }, delay);
  }
  function send(endpoint, message) {
    if (!endpoint?.connected) return false;
    try {
      const ok = endpoint.send(message, error => { if (error) report('scheduler_ipc_failed'); });
      if (!ok) report('scheduler_backpressure');
      return ok;
    } catch { report('scheduler_ipc_failed'); return false; }
  }
  function snapshot() {
    return tasks.map(t => ({ ...t, checkpoint: checkpoint(t.checkpoint, accepted.get(key(t)), t.scheduleRevision) }));
  }
  function sync(next) {
    tasks = next.map(project);
    const retained = new Set(tasks.map(key));
    for (const k of accepted.keys()) if (!retained.has(k)) accepted.delete(k);
    for (const t of tasks) accepted.set(key(t), checkpoint(accepted.get(key(t)), t.checkpoint, t.scheduleRevision));
    if (state === 'running') send(child, { type: 'replace-config', tasks: snapshot() });
  }
  function launch() {
    state = 'starting'; const epoch = ++generation;
    let endpoint;
    try {
      endpoint = spawn(new URL('./proxmox-backup-scheduler-process.mjs', import.meta.url), [], {
        env: { TZ: 'UTC', NODE_ENV: 'production' }, execArgv: [], stdio: ['ignore','ignore','ignore','ipc'],
      });
    } catch { report('scheduler_spawn_failed'); restart(); return Promise.resolve(); }
    child = endpoint;
    ownedExit=new Promise(resolve=>{resolveOwnedExit=resolve;});
    return new Promise(resolve => {
      let ready = false;
      endpoint.on('message', message => {
        if (child !== endpoint || epoch !== generation || state === 'stopped' || state === 'failed') return;
        if (message?.type === 'ready' && !ready) {
          ready = true; healthyAt = Date.now(); state = 'running'; send(endpoint, { type: 'replace-config', tasks: snapshot() }); resolve(); return;
        }
        if (!ready) return;
        if (message?.type === 'error') {
          const t = tasks.find(t => t.id === message.taskId && t.scheduleRevision === message.scheduleRevision);
          const code = ['schedule_unavailable','scheduler_backpressure','scheduler_ipc_failed'].includes(message.code) ? message.code : 'scheduler_ipc_failed';
          if (t && message.occurrence && requestValid({ taskId: t.id, trigger: 'schedule', triggeredByUid: null, scheduleRevision: t.scheduleRevision, occurrence: message.occurrence }, t))
            report(code, { taskId: t.id, scheduleRevision: t.scheduleRevision, occurrence: message.occurrence });
          else report(code, t ? { taskId: t.id, scheduleRevision: t.scheduleRevision } : undefined);
          return;
        }
        if (message?.type !== 'trigger') { report('scheduler_invalid_message'); return; }
        const request = message.request;
        const task = tasks.find(t => t.id === request?.taskId);
        if (!requestValid(request, task)) { report('scheduler_invalid_message'); return; }
        if (pending.size >= LIMIT) { report('scheduler_backpressure', request);
          send(endpoint, { type: 'accepted', taskId: request.taskId, scheduleRevision: request.scheduleRevision, triggerKey: request.occurrence.triggerKey, rejected: 'scheduler_backpressure' }); return; }
        const token = {}; pending.add(token);
        // Each request has its own admission Promise. No global execution gate.
        Promise.resolve().then(() => onTrigger(copy(request))).then(run => {
          if (typeof run?.id !== 'string') throw fault('scheduler_admission_failed');
          const c = { scheduleRevision: request.scheduleRevision, ...request.occurrence,
            scheduledAt: run.scheduledAt ?? request.occurrence.scheduledAt,
            triggerKey: `${request.taskId}:${request.scheduleRevision}:${request.occurrence.triggerKey}`, runId: run.id };
          const k = `${request.taskId}:${request.scheduleRevision}`;
          if (tasks.some(t => key(t) === k)) {
            accepted.set(k, checkpoint(accepted.get(k), c, request.scheduleRevision));
            // A completed admission remains authoritative after its child exits.
            send(child, { type: 'accepted', taskId: request.taskId, scheduleRevision: request.scheduleRevision,
              triggerKey: request.occurrence.triggerKey, runId: run.id, checkpoint: accepted.get(k) });
          }
        }).catch(() => {
          report('scheduler_admission_failed', request);
          send(endpoint, { type: 'accepted', taskId: request.taskId, scheduleRevision: request.scheduleRevision,
            triggerKey: request.occurrence.triggerKey, rejected: 'scheduler_admission_failed' });
        }).finally(() => pending.delete(token));
      });
      const lost = () => {
        if (child !== endpoint) return;
        child = null; resolveOwnedExit(); resolve();
        if (retiring) {
          retiring = false; healthyAt = null;
          const waiting = waitingStart; waitingStart = null;
          if (waiting) {
            if (waiting.generation === generation && state !== 'stopped') void launch().then(waiting.resolve);
            else waiting.resolve();
          }
          return;
        }
        report('scheduler_exited');
        if (state === 'stopped') return;
        if (healthyAt !== null && Date.now() - healthyAt >= 60000) failures = 0;
        healthyAt = null; restart();
      };
      endpoint.once('exit', lost);
      endpoint.once('error', () => {
        report('scheduler_spawn_failed');
        if (endpoint.pid) endpoint.kill('SIGKILL'); else lost();
      });
      endpoint.once('disconnect', () => {
        if (child !== endpoint || epoch !== generation) return;
        report('scheduler_disconnected'); endpoint.kill('SIGKILL');
        // Exit is the ownership boundary; never fork a replacement while this
        // child can still be alive after its IPC channel disappears.
      });
    });
  }
  return { start(next) {
    if (waitingStart) { sync(next); return waitingStart.promise; }
    if (state !== 'stopped' && state !== 'failed') { sync(next); return Promise.resolve(); }
    restarts = 0; failures = 0; sync(next);
    if (retiring) {
      state = 'starting';
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      waitingStart = { generation, promise, resolve };
      return promise;
    }
    return launch();
  }, sync, stop() {
    state = 'stopped'; ++generation;
    clearTimeout(restartTimer); restartTimer = null;
    // Cancellation settles queued callers without granting them a new child.
    if (waitingStart) { waitingStart.resolve(); waitingStart = null; }
    const old = child;
    if (old && !retiring) {
      // Invalidate messages immediately, but retain process ownership until exit.
      retiring = true;
      try { old.disconnect(); } catch {} old.kill();
    }
    return ownedExit;
  }, status() { return { state, restarts, pending: pending.size }; } };
}
