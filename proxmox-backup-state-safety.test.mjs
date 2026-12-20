import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStateStore } from "./proxmox-backup-store.mjs";
import { createExecutor } from "./proxmox-backup-executor.mjs";
import { fixture, until } from "./test-fixtures/executor.mjs";
const now = Date.UTC(2030, 0, 1);
const metadata = { name: "Synthetic state safety", shareId: "fixture", source: "", connection: { host: "backup.example.test", port: 8007, datastore: "store", namespace: "dedicated", authMethod: "token", tokenId: "fixture@pbs!scheduled", fingerprint: "" } };
async function malformed(t, id) {
  const stateDir = await fs.mkdtemp(join(tmpdir(), "pb-legacy-bad-"));
  await fs.chmod(stateDir, 448);
  const store = createStateStore({ stateDir });
  t.after(async () => {
    await store.close();
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  const taskId = randomUUID(), row = { ...metadata, id: taskId, backupId: "gui-" + taskId, archive: "data.pxar", state: "failed", schedule: { enabled: false }, lastRun: { id, kind: "backup", trigger: "manual", state: "failed", startedAt: new Date(now - 1e3).toISOString(), finishedAt: new Date(now).toISOString(), detail: "synthetic-raw-diagnostic-never-public", snapshot: "/synthetic/internal-path" } };
  const bytes = JSON.stringify([row]);
  await fs.writeFile(join(stateDir, "tasks.json"), bytes, { mode: 384 });
  await assert.rejects(store.init(), { code: "storage_unavailable" });
  assert.equal(await fs.readFile(join(stateDir, "tasks.json"), "utf8"), bytes);
}
test("legacy lastRun without valid id cannot publish raw diagnostics", async (t) => malformed(t, "invalid"));
test("legacy valid UUID still rejects raw diagnostics without changing original bytes", async (t) => malformed(t, randomUUID()));
test("disabling schedule cancels queued occurrence without restoring stale enabled state", async (t) => {
  const f = await fixture(t, createExecutor);
  await f.store.saveSettings({ scheduledConcurrency: 1 });
  const a = await f.task({ scheduled: true }), b = await f.task({ scheduled: true });
  await f.executor.submit(f.request(a, "schedule"));
  await until(() => f.handles.length === 1);
  const queued = await f.executor.submit(f.request(b, "schedule"));
  assert.equal(queued.state, "queued");
  const changed = await f.store.saveSchedule(b.id, { ...b.schedule, enabled: false });
  await f.executor.scheduleDisabled(b.id);
  assert.equal((await f.store.getRun(b.id, queued.id)).state, "cancelled");
  assert.equal((await f.store.resolveTask(b.id, { canonical: true })).task.schedule.enabled, false);
  assert.equal(changed.schedule.enabled, false);
});
test("accepted occurrence timestamps remain immutable after schedule edit", async (t) => {
  const f = await fixture(t, createExecutor), a = await f.task({ scheduled: true }), request = f.request(a, "schedule");
  const run = await f.executor.submit(request);
  await f.store.saveSchedule(a.id, { ...a.schedule, expression: "0 0 * * *" });
  const stored = await f.store.getRun(a.id, run.id);
  assert.equal(stored.scheduledAt, request.occurrence.scheduledAt);
  assert.equal(stored.nextScheduledAt, request.occurrence.nextScheduledAt);
  assert.equal(stored.triggerKey, a.id + ":" + a.scheduleRevision + ":" + request.occurrence.triggerKey);
});
test("database and private directory identity replacement reject management reads and writes", async (t) => {
  for (const kind of ["database", "directory"]) {
    const dir = await fs.mkdtemp(join(tmpdir(), "pb-state-identity-")), stateDir = join(dir, "state"), store = createStateStore({ stateDir });
    try {
      await store.init();
      if (kind === "database") {
        await fs.rename(join(stateDir, "workflow.sqlite"), join(stateDir, "old.sqlite"));
        await fs.copyFile(join(stateDir, "old.sqlite"), join(stateDir, "workflow.sqlite"));
        await fs.chmod(join(stateDir, "workflow.sqlite"), 384);
      } else {
        await fs.rename(stateDir, join(dir, "old"));
        await fs.mkdir(stateDir, { mode: 448 });
      }
      await assert.rejects(store.listTasks(), { code: "storage_unavailable" });
      await assert.rejects(store.saveSettings({ scheduledConcurrency: 1 }), { code: "storage_unavailable" });
    } finally {
      await store.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});
