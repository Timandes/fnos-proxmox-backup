import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixture, connection, secret, linux, completed } from "./test-fixtures/workflow.mjs";
const schedule = { enabled: true, mode: "cron", expression: "* * * * * *", timeZone: "UTC" };
async function setup(t) {
  const f = await fixture(t), w = f.workflow;
  await writeFile(join(f.root, "file"), "scheduled");
  const target = await w.createTarget(1e3, { name: "Synthetic", ...connection, namespace: "", secret });
  const task = await w.create(1e3, { name: "Scheduled", type: "backup", targetId: target.id, config: { shareId: f.shareId, source: "" } });
  return { ...f, w, task };
}
test("real scheduler child admits automatic runs without manual prerequisite or dedicated token scope", linux, async (t) => {
  const { w, task } = await setup(t);
  await w.configureSchedule(1e3, task.id, { schedule, expectedRevision: task.expectedRevision });
  let rows = [];
  const end = Date.now() + 6e3;
  while (!rows.length && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 25));
    rows = await w.runs(task.id);
  }
  assert(rows.length);
  assert.equal(rows[0].trigger, "schedule");
  assert.equal(rows[0].executionUid, 1e3);
  assert.equal((await completed(w, rows[0])).state, "succeeded");
  const fresh = (await w.list())[0];
  await w.configureSchedule(1e3, task.id, { schedule: { ...schedule, enabled: false }, expectedRevision: fresh.expectedRevision });
});
test("failed scheduled ACL does not disable schedule or immediately retry", linux, async (t) => {
  const f = await setup(t);
  await f.w.configureSchedule(1e3, f.task.id, { schedule, expectedRevision: f.task.expectedRevision });
  f.revoke();
  let rows = [];
  const end = Date.now() + 5e3;
  while (!rows.length && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 25));
    rows = await f.w.runs(f.task.id);
  }
  assert.equal(rows[0].detail, "authorization_required");
  assert.equal((await f.w.list())[0].schedule.enabled, true);
});
test("settings and previews use canonical engine without creating runs or binding identity", linux, async (t) => {
  const { w, task } = await setup(t);
  assert.deepEqual(await w.settings(), { scheduledConcurrency: 2 });
  assert.deepEqual(await w.updateSettings({ scheduledConcurrency: 1 }), { scheduledConcurrency: 1 });
  await assert.rejects(w.updateSettings({ scheduledConcurrency: 9 }), { code: "invalid_settings" });
  const p = await w.previewSchedule({ schedule });
  assert.equal(p.occurrences.length, 3);
  assert.equal(new Set(p.occurrences).size, 3);
  assert.deepEqual(await w.runs(task.id), []);
});
async function bounded(promise, message, timeout = 4e3) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(message)), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
test("isolated real cron fork dispatches two tasks and future occurrences while admission and results are blocked", { timeout: 1e4 }, async (t) => {
  const { createSchedulerProcess } = await import("./proxmox-backup-scheduler.mjs");
  const { fork } = await import("node:child_process");
  const children = [], requests = [], errors = [];
  const result = new Promise(() => {
  }), predecessorExited = new Promise(() => {
  });
  let firstAt, resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  const scheduler = createSchedulerProcess({ spawn: (file, args, options) => {
    const child = fork(file, args, options);
    children.push(child);
    return child;
  }, onError: (error) => errors.push(error.code), onTrigger: async (request) => {
    requests.push(request);
    firstAt ??= request.occurrence.scheduledAt;
    if (requests.some((r) => r.taskId === "fork-b") && requests.some((r) => r.occurrence.scheduledAt !== firstAt)) resolveReady();
    if (request.taskId === "fork-a") return new Promise(() => {
    });
    return { id: "run-" + requests.length, result, exited: predecessorExited };
  } });
  t.after(async () => {
    scheduler.stop();
    await Promise.all(children.map((child) => child.exitCode !== null || child.signalCode !== null ? null : new Promise((resolve) => child.once("exit", resolve))));
  });
  const tasks = ["fork-a", "fork-b"].map((id) => ({
    id,
    type: "backup",
    scheduleRevision: 1,
    execution: { timeoutSeconds: 1800 },
    schedule: { enabled: true, mode: "cron", expression: "* * * * * *", timeZone: "UTC" },
    credential: secret,
    config: { source: "/never-pass" }
  }));
  await scheduler.start(tasks);
  await bounded(ready, "Independent real runner dispatch was blocked.", 5e3);
  assert.ok(requests.filter((r) => r.taskId === "fork-a").length >= 1);
  assert.ok(requests.filter((r) => r.taskId === "fork-b").length >= 1);
  assert.ok(!JSON.stringify(requests).includes(secret));
  assert.deepEqual(errors, []);
  const before = requests.length;
  children[0].kill("SIGKILL");
  await bounded(new Promise((resolve) => {
    const poll = () => {
      if (children.length > 1 && scheduler.status().state === "running") resolve();
      else setTimeout(poll, 20);
    };
    poll();
  }), "Child did not recover future registrations.");
  assert.equal(children.length, 2);
  scheduler.sync(tasks.map((task) => ({ ...task, schedule: { ...task.schedule, enabled: false } })));
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.ok(requests.length <= before + 2, "Disabled registrations must stop future dispatch.");
  assert.ok(errors.includes("scheduler_exited"));
});
test("replayed_trigger_does_not_replace_itself across scheduler IPC and real executor/store", async (t) => {
  const { createSchedulerProcess } = await import("./proxmox-backup-scheduler.mjs");
  const { createExecutor } = await import("./proxmox-backup-executor.mjs");
  const { fixture: fixture2, flush, until } = await import("./test-fixtures/executor.mjs");
  const { EventEmitter } = await import("node:events");
  const f = await fixture2(t, createExecutor), task = await f.task({ scheduled: true, policy: "replace" });
  const child = new EventEmitter();
  child.connected = true;
  const messages = [];
  child.send = (message, cb) => {
    messages.push(message);
    cb?.();
    return true;
  };
  child.disconnect = () => {
  };
  child.kill = () => {
    queueMicrotask(() => child.emit("exit", 0));
  };
  const scheduler = createSchedulerProcess({
    spawn: () => {
      queueMicrotask(() => child.emit("message", { type: "ready" }));
      return child;
    },
    onTrigger: (request2) => f.executor.submit(request2),
    onError: (e) => assert.fail(e.code)
  });
  t.after(() => scheduler.stop());
  await scheduler.start([task]);
  const request = f.request(task, "schedule");
  request.occurrence.triggerKey = `UTC|${request.occurrence.localKey}`;
  child.emit("message", { type: "trigger", request });
  await until(() => messages.some((m) => m.type === "accepted"));
  await until(() => f.handles.length === 1);
  child.emit("message", { type: "trigger", request });
  await until(() => messages.filter((m) => m.type === "accepted").length === 2);
  await flush();
  const accepted = messages.filter((m) => m.type === "accepted");
  assert.equal(accepted[0].runId, accepted[1].runId);
  assert.equal(f.handles.length, 1);
  assert.equal(f.handles[0].reason, void 0);
  assert.equal((await f.store.resolveTask(task.id, { canonical: true })).task.scheduleCheckpoint.runId, accepted[0].runId);
});
test("real child IPC backpressure reports occurrence identity and exits without buffering retries", { timeout: 7e3 }, async (t) => {
  const { createSchedulerProcess } = await import("./proxmox-backup-scheduler.mjs");
  const { fork } = await import("node:child_process");
  let resolveFault;
  const fault = new Promise((resolve) => {
    resolveFault = resolve;
  });
  const children = [];
  const preload = `const original=process.send.bind(process);process.send=(message,...args)=>{const result=original(message,...args);return message?.type==='trigger'?false:result;};`;
  const scheduler = createSchedulerProcess({ spawn: (file, args, options) => {
    const child = fork(file, args, { ...options, execArgv: ["--import", "data:text/javascript," + encodeURIComponent(preload)] });
    children.push(child);
    return child;
  }, onTrigger: async () => ({ id: "accepted-before-channel-loss" }), onError: (error2) => {
    if (error2.code === "scheduler_backpressure") resolveFault(error2);
  } });
  t.after(async () => {
    scheduler.stop();
    await Promise.all(children.map((c) => c.exitCode !== null || c.signalCode !== null ? null : new Promise((resolve) => c.once("exit", resolve))));
  });
  await scheduler.start([{
    id: "pressure-task",
    type: "backup",
    scheduleRevision: 3,
    execution: { timeoutSeconds: 1800 },
    schedule: { enabled: true, mode: "cron", expression: "* * * * * *", timeZone: "UTC" }
  }]);
  const error = await bounded(fault, "Backpressure occurrence diagnostic was lost.");
  assert.equal(error.taskId, "pressure-task");
  assert.equal(error.scheduleRevision, 3);
  assert.ok(Number.isFinite(Date.parse(error.occurrence.scheduledAt)));
});
test("rapid stop/start keeps a real retiring fork owned until its actual exit", { timeout: 7e3 }, async (t) => {
  const { createSchedulerProcess } = await import("./proxmox-backup-scheduler.mjs");
  const { fork } = await import("node:child_process");
  const children = [];
  let live = 0, maxLive = 0, release;
  const scheduler = createSchedulerProcess({ onTrigger: async () => ({ id: "unused" }), spawn: (file, args, options) => {
    const child = fork(file, args, options), kill = child.kill.bind(child), disconnect = child.disconnect.bind(child);
    live++;
    maxLive = Math.max(maxLive, live);
    child.once("exit", () => {
      live--;
    });
    children.push({ child, kill });
    if (children.length === 1) {
      child.disconnect = () => {
      };
      child.kill = () => true;
      release = () => {
        disconnect();
        kill("SIGTERM");
      };
    }
    return child;
  } });
  t.after(async () => {
    scheduler.stop();
    await Promise.all(children.map(({ child, kill }) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      return new Promise((resolve) => {
        child.once("exit", resolve);
        kill("SIGKILL");
      });
    }));
  });
  await scheduler.start([]);
  scheduler.stop();
  let restarted = false;
  const next = scheduler.start([]).then(() => {
    restarted = true;
  });
  await new Promise(setImmediate);
  assert.equal(children.length, 1, "Real retiring fork must block a replacement");
  assert.equal(restarted, false);
  release();
  await bounded(next, "Queued restart did not finish after actual exit.");
  assert.equal(children.length, 2);
  assert.equal(maxLive, 1);
});
test("enable_legacy_task_binds_current_trusted_uid_once", linux, async (t) => {
  const f = await setup(t);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(f.stateDir, "workflow.sqlite"));
  try {
    db.prepare("UPDATE tasks SET execution_uid=NULL WHERE id=?").run(f.task.id);
  } finally {
    db.close();
  }
  const old = (await f.w.list())[0];
  assert.equal(old.executionUid, null);
  const enabled = await f.w.configureSchedule(1e3, old.id, { schedule: { ...schedule, expression: "0 0 1 1 *" }, expectedRevision: old.expectedRevision });
  assert.equal(enabled.executionUid, 1e3);
  const changed = await f.w.configureSchedule(2e3, old.id, { schedule: { ...enabled.schedule, enabled: false }, expectedRevision: enabled.expectedRevision });
  assert.equal(changed.executionUid, 1e3);
  const run = await f.w.run(2e3, old.id, {});
  assert.equal(run.executionUid, 1e3);
  assert.equal((await completed(f.w, run)).state, "succeeded");
});
