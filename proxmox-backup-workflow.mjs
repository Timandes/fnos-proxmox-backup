import { join } from "node:path";
import { createStateStore } from "./proxmox-backup-store.mjs";
import { createRunProcessManager } from "./proxmox-backup-run-process.mjs";
import { createQueryManager } from "./proxmox-backup-query.mjs";
import { createExecutor } from "./proxmox-backup-executor.mjs";
import { createSchedulerProcess } from "./proxmox-backup-scheduler.mjs";
import { createCronAdapter } from "./proxmox-backup-cron-adapter.mjs";
import { parseSchedule } from "./proxmox-backup-schedule.mjs";
import { fail, validateTask, connectionFields } from "./proxmox-backup-model.mjs";
const keys = (body, allowed) => body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).every((k) => allowed.includes(k));
const requireKeys = (body, allowed, code = "invalid_task") => {
  if (!keys(body, allowed)) fail(code);
};
const revision = (task, body) => {
  if (body?.expectedRevision !== void 0 && body.expectedRevision !== task.expectedRevision) fail("task_changed", 409);
};
const connection = (target) => Object.fromEntries(connectionFields.filter((k) => target[k] !== void 0).map((k) => [k, target[k]]));
function createWorkflow({ stateDir, cliPath, shares, clock = Date.now, timeout = 6e5, getRuntime = async () => ({ cliPath, shareProvider: { socketPath: "/var/run/trim_open_gateway_apiscope.socket", token: process.env.TRIM_API_TOKEN } }), processes, queries, scheduler } = {}) {
  const store = createStateStore({ stateDir, clock, deferNativeRecovery: true }), adapter = createCronAdapter();
  queries ??= createQueryManager({ stateDir: stateDir && join(stateDir, "query-sessions"), getRuntime });
  const operationRuntime = async (plan) => {
    const runtime = await getRuntime(plan);
    if (plan.taskType) {
      let version;
      try {
        version = await queries.execute({ query: "version", trustedCliPath: runtime.cliPath }, { timeout: 2500 });
      } catch {
        fail("cli_unavailable", 503);
      }
      if (version.state !== "ready") fail("cli_unavailable", 503);
    }
    return runtime;
  };
  processes ??= createRunProcessManager({ stateDir, getRuntime: operationRuntime });
  const executor = createExecutor({ store, cronAdapter: adapter, processes, shares, clock });
  let stopped = false, initializing, stopping;
  const schedulingErrors = /* @__PURE__ */ new Map();
  scheduler ??= createSchedulerProcess({ onTrigger: (request) => {
    if (stopped) fail("workflow_unavailable", 503);
    return executor.submit(request);
  }, onError: (error) => {
    const code = ["schedule_unavailable", "scheduler_backpressure", "scheduler_ipc_failed", "scheduler_spawn_failed", "scheduler_exited", "scheduler_disconnected", "scheduler_admission_failed", "scheduler_invalid_message"].includes(error.code) ? error.code : "schedule_unavailable";
    schedulingErrors.set(error.taskId ?? "scheduler", { code, ...error.taskId ? { taskId: error.taskId, scheduleRevision: error.scheduleRevision } : {}, ...error.occurrence ? { occurrence: Object.fromEntries(["scheduledAt", "triggeredAt", "nextScheduledAt", "localKey", "triggerKey"].filter((k) => typeof error.occurrence[k] === "string").map((k) => [k, error.occurrence[k]])) } : {} });
  } });
  const tasks = () => store.listTasks({ canonical: true });
  const sync = async () => {
    const current = await tasks();
    for (const [id, error] of schedulingErrors) if (id !== "scheduler" && !current.some((t) => t.id === id && t.scheduleRevision === error.scheduleRevision && t.schedule?.enabled)) schedulingErrors.delete(id);
    scheduler.sync(current.map((t) => ({ ...t, checkpoint: t.scheduleCheckpoint })));
  };
  const find = async (id) => {
    const t = (await tasks()).find((t2) => t2.id === id);
    if (!t) fail("task_not_found", 404);
    return t;
  };
  async function init() {
    return initializing ??= (async () => {
      await store.init();
      await Promise.all([executor.recover(), queries.recover()]);
      if (stopped) fail("workflow_unavailable", 503);
      await scheduler.start((await tasks()).map((t) => ({ ...t, checkpoint: t.scheduleCheckpoint })));
    })().catch(async (error) => {
      await Promise.allSettled([executor.stop(), queries.close()]);
      await store.close();
      throw error;
    });
  }
  async function ready() {
    await init();
    if (stopped) fail("workflow_unavailable", 503);
  }
  async function authorize(uid, data) {
    const c = data.config;
    return shares.resolve(uid, data.type === "backup" ? c.shareId : c.destinationShareId, data.type === "backup" ? "read" : "write");
  }
  const api = {
    init,
    async list() {
      await ready();
      return tasks();
    },
    async targets() {
      await ready();
      return store.listTargets();
    },
    async runs(id) {
      await ready();
      return store.listRuns(id);
    },
    async getRun(id, runId) {
      await ready();
      return store.getRun(id, runId);
    },
    async createTarget(uid, body) {
      await ready();
      return store.createTarget(body);
    },
    async updateTarget(uid, id, body) {
      await ready();
      const target = await store.updateTarget(id, body);
      await executor.configurationChanged({ targetId: id });
      await sync();
      return target;
    },
    async deleteTarget(uid, id, body) {
      requireKeys(body, ["expectedRevision"]);
      await ready();
      return store.deleteTarget(id, body.expectedRevision);
    },
    async testTarget(uid, id, body, signal) {
      requireKeys(body, ["expectedRevision"]);
      await ready();
      const { target, secret } = await store.resolveTarget(id);
      if (body.expectedRevision !== target.revision) fail("target_changed", 409);
      return queries.execute({ query: "test", connection: connection(target), credential: secret }, { signal, timeout: Math.min(timeout, 15e3) });
    },
    async localVersion(queryTimeout = 2500) {
      await ready();
      try {
        return await queries.execute({ query: "version" }, { timeout: queryTimeout });
      } catch (error) {
        return { state: error.code === "cli_timeout" ? "timeout" : "failed" };
      }
    },
    async create(uid, body) {
      requireKeys(body, ["name", "type", "targetId", "config", "execution"]);
      const data = validateTask(body, { allowUnnamed: true });
      await ready();
      const grant = await authorize(uid, data);
      const created = await store.createTask({ ...body, name: data.name || "备份" + grant.label }, { creatorUid: uid });
      return find(created.id);
    },
    async update(uid, id, body) {
      requireKeys(body, ["name", "targetId", "config", "execution", "expectedRevision"]);
      await ready();
      const old = await find(id);
      revision(old, body);
      const data = validateTask(body, { old, allowUnnamed: true });
      const grant = await authorize(uid, data);
      const task = await store.updateTask(id, { ...body, name: data.name || "备份" + grant.label });
      await executor.configurationChanged({ taskId: id });
      await sync();
      return find(task.id);
    },
    async deleteTask(uid, id, body) {
      requireKeys(body, ["expectedRevision"]);
      await ready();
      const value = await store.deleteTask(id, body.expectedRevision);
      await sync();
      return value;
    },
    async deleteRun(uid, id, runId, body) {
      requireKeys(body, ["expectedRevision"]);
      await ready();
      return store.deleteRun(id, runId, body.expectedRevision);
    },
    async settings() {
      await ready();
      return store.getSettings();
    },
    async updateSettings(body) {
      requireKeys(body, ["scheduledConcurrency"], "invalid_settings");
      await ready();
      const settings = await store.saveSettings(body);
      await executor.settingsChanged();
      return settings;
    },
    async scheduling() {
      await ready();
      return { available: true, state: scheduler.status?.().state ?? "running", errors: [...schedulingErrors.values()] };
    },
    async previewSchedule(body) {
      requireKeys(body, ["schedule"], "invalid_schedule");
      await ready();
      const schedule = parseSchedule(body.schedule), occurrences = [];
      let after = clock();
      for (let i = 0; i < 3; i++) {
        const date = adapter.next(schedule, after);
        if (date === null) break;
        occurrences.push(new Date(date).toISOString());
        after = date;
      }
      return { occurrences };
    },
    async configureSchedule(uid, id, body) {
      requireKeys(body, ["schedule", "expectedRevision"], "invalid_schedule");
      await ready();
      const old = await find(id);
      revision(old, body);
      const schedule = parseSchedule(body.schedule);
      if (schedule?.enabled) await authorize(old.executionUid ?? uid, old);
      const task = await store.saveSchedule(id, schedule, { executionUid: uid, expectedRevision: body.expectedRevision });
      if (schedule?.enabled) await executor.configurationChanged({ taskId: id });
      else await executor.scheduleDisabled(id);
      await sync();
      return find(task.id);
    },
    async run(uid, id, body) {
      requireKeys(body, ["expectedRevision"]);
      await ready();
      return executor.submit({ taskId: id, trigger: "manual", triggeredByUid: uid, expectedRevision: body.expectedRevision });
    },
    async backup(uid, id, body) {
      await ready();
      if ((await find(id)).type !== "backup") fail("invalid_task");
      return api.run(uid, id, body);
    },
    async snapshots(uid, id, body, signal) {
      requireKeys(body, ["expectedRevision"]);
      await ready();
      const task = await find(id);
      revision(task, body);
      if (task.type !== "backup") fail("invalid_task");
      await authorize(task.executionUid ?? uid, task);
      const { target, secret } = await store.resolveTarget(task.targetId);
      return queries.execute({ query: "snapshots", backupId: task.config.backupId, connection: connection(target), credential: secret }, { signal, timeout });
    },
    async restore(uid, id, body) {
      requireKeys(body, ["snapshot", "archive", "shareId", "destination", "expectedRevision"]);
      await ready();
      const source = await find(id);
      revision(source, body);
      if (source.type !== "backup") fail("invalid_task");
      if (typeof body.snapshot !== "string" || !body.snapshot.startsWith("host/" + source.config.backupId + "/")) fail("snapshot_not_allowed");
      if (body.archive !== "data.pxar") fail("archive_not_allowed");
      const task = await api.create(uid, { name: source.name + " 恢复", type: "restore", targetId: source.targetId, config: { snapshot: body.snapshot, archive: body.archive, destinationShareId: body.shareId, destination: body.destination, sourceTaskId: id } });
      const run = await api.run(uid, task.id, { expectedRevision: task.expectedRevision });
      return { task, run };
    },
    stop() {
      stopped = true;
      if (stopping) return stopping;
      const schedulerExited = scheduler.stop();
      return stopping = Promise.all([executor.stop(), queries.close(), schedulerExited]);
    },
    async close() {
      await api.stop();
      adapter.close();
      await store.close();
    }
  };
  return api;
}
export {
  createWorkflow
};
