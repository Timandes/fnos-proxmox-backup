import { readFileSync, writeSync } from "node:fs";
import { execFile } from "node:child_process";
import { runCli, startBudgetTimer } from "./proxmox-backup-cli.mjs";
import { parseConnection, testConnection } from "./proxmox-backup-connection.mjs";
const send = (outcome) => writeSync(4, JSON.stringify(outcome) + "\n");
try {
  const plan = JSON.parse(readFileSync(3, "utf8")), start = performance.now(), remainingMs = () => plan.remainingMs - (performance.now() - start), controller = new AbortController();
  send({ type: "ready" });
  const cancel = startBudgetTimer(remainingMs, () => controller.abort());
  try {
    const { workRoot } = plan.runtime;
    const cliPath = plan.trustedCliPath ?? plan.runtime.cliPath;
    let result;
    if (plan.query === "version") result = await new Promise((resolve) => execFile(cliPath, ["version", "--output-format", "json"], { env: { LC_ALL: "C" }, timeout: Math.max(1, Math.ceil(remainingMs())), killSignal: "SIGKILL", maxBuffer: 16384 }, (error, stdout) => {
      if (error) return resolve({ state: error.code === "ENOENT" ? "missing" : error.code === "EACCES" ? "not-executable" : error.killed ? "timeout" : "failed" });
      try {
        const { version, release } = JSON.parse(stdout).client;
        if (!/^\d{1,4}\.\d{1,4}$/.test(version) || !/^\d{1,8}$/.test(release)) throw Error();
        const v = version + "." + release;
        resolve({ state: v === "4.0.11" ? "ready" : "unsupported", version: v });
      } catch {
        resolve({ state: "failed" });
      }
    }));
    else {
      const c = parseConnection({ ...plan.connection, secret: plan.credential });
      if (!c) throw Error();
      if (plan.query === "test") result = await testConnection(cliPath, c, controller.signal, remainingMs(), workRoot);
      else if (plan.query === "snapshots") {
        const args = ["--repository", c.repository, ...c.namespace ? ["--ns", c.namespace] : []], options = { credential: c.secret, signal: controller.signal, remainingMs, json: true, tempDir: workRoot };
        const rows = await runCli(cliPath, ["snapshot", "list", "host/" + plan.backupId, ...args, "--output-format", "json"], c, options);
        result = [];
        for (const row of rows) {
          if (row["backup-type"] !== "host" || row["backup-id"] !== plan.backupId || !Number.isSafeInteger(row["backup-time"]) || row["backup-time"] < 1) continue;
          const date = new Date(row["backup-time"] * 1e3);
          if (!Number.isFinite(date.getTime())) continue;
          const snapshot = "host/" + plan.backupId + "/" + date.toISOString().replace(".000Z", "Z");
          const files = await runCli(cliPath, ["snapshot", "files", snapshot, ...args, "--output-format", "json"], c, options);
          if (files.some((file) => file.filename === "data.pxar.didx")) result.push({ snapshot, archives: ["data.pxar"] });
          if (result.length >= 1e3) break;
        }
      } else throw Error();
    }
    send({ type: "result", outcome: { state: "succeeded", result } });
  } finally {
    cancel();
  }
} catch {
  try {
    send({ type: "result", outcome: { state: "failed", detail: "cli_failed" } });
  } catch {
  }
}
