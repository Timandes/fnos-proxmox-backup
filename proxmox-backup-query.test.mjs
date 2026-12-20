import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createQueryManager } from "./proxmox-backup-query.mjs";
const linux = { skip: process.platform !== "linux" ? "Native query supervisor requires Linux" : false };
test("query cancellation reaps descendants and creates no business database", linux, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pb-query-")), cliPath = join(dir, "cli"), marker = join(dir, "marker");
  await writeFile(cliPath, "#!/bin/sh\n(sleep 1; touch " + marker + ") &\nwait\n", { mode: 448 });
  const q = createQueryManager({ stateDir: dir, getRuntime: async () => ({ cliPath }) });
  t.after(async () => {
    await q.close();
    await rm(dir, { recursive: true, force: true });
  });
  const controller = new AbortController(), pending = q.execute({ query: "version" }, { signal: controller.signal, timeout: 5e3 });
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(pending);
  await new Promise((r) => setTimeout(r, 1100));
  await assert.rejects(access(marker));
  await assert.rejects(access(join(dir, "workflow.sqlite")));
});
test("query recovery hardens its fresh private root under gateway umask 0177", linux, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pb-query-mask-")), stateDir = join(dir, "query-sessions"), cliPath = join(dir, "cli");
  await writeFile(cliPath, `#!/bin/sh
echo '{"client":{"version":"4.0","release":"11"}}'
`, { mode: 448 });
  const q = createQueryManager({ stateDir, getRuntime: async () => ({ cliPath }) }), previous = process.umask(127);
  try {
    await q.recover();
    assert.deepEqual(await q.execute({ query: "version" }), { state: "ready", version: "4.0.11" });
  } finally {
    process.umask(previous);
    await q.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("query close waits for in-flight launch registration before retiring manager", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pb-query-drain-"));
  let entered, release, finish, retired = false;
  const atLaunch = new Promise((r) => entered = r), gate = new Promise((r) => release = r), result = new Promise((r) => finish = r);
  const manager = { recover: async () => [], launch: async () => {
    entered();
    await gate;
    if (retired) throw Error("closed before registration");
    return { result, exited: Promise.resolve(), terminate: async () => {
      finish({ state: "failed", detail: "operation_interrupted" });
    } };
  }, close: async () => {
    retired = true;
    finish({ state: "failed", detail: "operation_interrupted" });
  } };
  const q = createQueryManager({ stateDir: dir, manager }), pending = q.execute({ query: "version" }).catch((e) => e);
  try {
    await atLaunch;
    let stopped = false;
    const close = q.close().then(() => stopped = true);
    await new Promise(setImmediate);
    assert.equal(stopped, false);
    release();
    await close;
    await pending;
  } finally {
    release();
    await pending;
    await q.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("query close immediately stops live handles while another registration is pending", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pb-query-live-"));
  let release, entered, finish, count = 0, terminated = false;
  const gate = new Promise((r) => release = r), atLaunch = new Promise((r) => entered = r), result = new Promise((r) => finish = r);
  const handle = { result, exited: Promise.resolve(), terminate: async () => {
    terminated = true;
    finish({ state: "failed", detail: "operation_interrupted" });
  } };
  const manager = { recover: async () => [], launch: async () => {
    if (++count === 2) {
      entered();
      await gate;
    }
    return handle;
  }, close: async () => handle.terminate() };
  const q = createQueryManager({ stateDir: dir, manager });
  const first = q.execute({ query: "version" }).catch((e) => e);
  while (count < 1) await new Promise(setImmediate);
  const second = q.execute({ query: "version" }).catch((e) => e);
  try {
    await atLaunch;
    const closing = q.close();
    await new Promise(setImmediate);
    assert.equal(terminated, true);
    release();
    await closing;
    await Promise.all([first, second]);
  } finally {
    release();
    await q.close();
    await Promise.all([first, second]);
    await rm(dir, { recursive: true, force: true });
  }
});
