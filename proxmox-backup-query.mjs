import { constants } from "node:fs";
import { mkdir, open, lstat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRunProcessManager } from "./proxmox-backup-run-process.mjs";
import { fail } from "./proxmox-backup-model.mjs";
function createQueryManager({ stateDir, getRuntime, manager = createRunProcessManager({ stateDir, getRuntime, workerPath: fileURLToPath(new URL("./proxmox-backup-query-worker.mjs", import.meta.url)) }) }) {
  let recovery, closed = false;
  const launches = /* @__PURE__ */ new Set();
  const handles = /* @__PURE__ */ new Set();
  const recover = () => recovery ??= (async () => {
    const made = await mkdir(stateDir, { mode: 448 }).then(() => true, (error) => {
      if (error.code !== "EEXIST") throw error;
      return false;
    });
    if (made) {
      const handle = await open(stateDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const st2 = await handle.stat();
        if (!st2.isDirectory() || st2.uid !== process.getuid()) fail("storage_unavailable", 503);
        await handle.chmod(448);
      } finally {
        await handle.close();
      }
    }
    const st = await lstat(stateDir);
    if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 4095) !== 448) fail("storage_unavailable", 503);
    const rows = await manager.recover();
    if (rows.some((row) => row.exited !== true)) fail("workflow_unavailable", 503);
  })();
  return { recover, async execute(query, { signal, timeout = 15e3 } = {}) {
    await recover();
    if (closed) fail("workflow_unavailable", 503);
    const start = performance.now(), remainingMs = () => timeout - (performance.now() - start), controller = new AbortController(), combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(), timeout);
    let handle;
    try {
      const launching = manager.launch({ ...query, runId: randomUUID(), remainingMs: remainingMs() }, { signal: combined, remainingMs });
      launches.add(launching);
      try {
        handle = await launching;
      } finally {
        launches.delete(launching);
      }
      handles.add(handle);
      const stop = () => {
        void handle.terminate().catch(() => {
        });
      };
      combined.addEventListener("abort", stop, { once: true });
      if (combined.aborted || closed) stop();
      try {
        const [outcome] = await Promise.all([handle.result, handle.exited]);
        if (controller.signal.aborted) fail("cli_timeout", 504);
        if (signal?.aborted) fail("operation_interrupted", 409);
        if (outcome.state !== "succeeded") fail(outcome.detail ?? "cli_failed", 502);
        return outcome.result;
      } finally {
        handles.delete(handle);
        combined.removeEventListener("abort", stop);
      }
    } finally {
      clearTimeout(timer);
    }
  }, async close() {
    closed = true;
    const stopping = Promise.allSettled([...handles].map((handle) => handle.terminate()));
    while (launches.size) await Promise.allSettled([...launches]);
    await manager.close();
    const results = await stopping;
    if (results.some((result) => result.status === "rejected")) fail("workflow_unavailable", 503);
  } };
}
export {
  createQueryManager
};
