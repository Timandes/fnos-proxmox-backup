import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, mkdir, symlink, rm, access } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fixture, connection, secret, linux, completed } from "./test-fixtures/workflow.mjs";
async function task(f, extra = {}) {
  const target = await f.workflow.createTarget(1e3, { name: "Synthetic target", ...connection, secret });
  return f.workflow.create(1e3, { name: "Files", type: "backup", targetId: target.id, config: { shareId: f.shareId, source: "" }, ...extra });
}
test("restore_submission_creates_typed_owner and preserves file hashes and source history", linux, async (t) => {
  const f = await fixture(t), w = f.workflow;
  await writeFile(join(f.root, "alpha"), "alpha");
  await writeFile(join(f.root, "beta"), Buffer.from([0, 1, 255]));
  const source = await task(f);
  assert.equal((await completed(w, await w.run(1e3, source.id, {}))).state, "succeeded");
  const snapshots = await w.snapshots(1e3, source.id, {});
  assert.equal(snapshots.length, 1);
  const receipt = await w.restore(1e3, source.id, { snapshot: snapshots[0].snapshot, archive: "data.pxar", shareId: f.shareId, destination: "restored" });
  assert.equal(receipt.task.type, "restore");
  assert.notEqual(receipt.task.id, source.id);
  assert.equal(receipt.run.taskId, receipt.task.id);
  assert.equal((await completed(w, receipt.run)).state, "succeeded");
  for (const name of ["alpha", "beta"]) assert.equal(createHash("sha256").update(await readFile(join(f.root, name))).digest("hex"), createHash("sha256").update(await readFile(join(f.root, "restored", name))).digest("hex"));
  assert.equal((await w.runs(source.id)).length, 1);
  assert.equal((await w.runs(receipt.task.id)).length, 1);
  assert.equal((await completed(w, await w.run(1e3, receipt.task.id, {}))).detail, "target_exists");
  assert(!JSON.stringify(await w.list()).includes(secret));
  assert(!JSON.stringify(await w.runs(source.id)).includes(secret));
});
test("admin_b_triggers_task_as_uid_a and ACL revocation fails only that run", linux, async (t) => {
  const f = await fixture(t), w = f.workflow, source = await task(f);
  await writeFile(join(f.root, "alpha"), "a");
  const run = await w.run(2e3, source.id, {});
  assert.equal(run.executionUid, 1e3);
  assert.equal(run.triggeredByUid, 2e3);
  assert.equal((await completed(w, run)).state, "succeeded");
  assert(f.uids.every((uid) => uid === 1e3));
  f.revoke();
  const denied = await w.run(2e3, source.id, {});
  assert.equal(denied.state, "failed");
  assert.equal(denied.detail, "authorization_required");
});
test("typed inputs reject injected identity, paths and invalid restore archive", linux, async (t) => {
  const f = await fixture(t), w = f.workflow, source = await task(f);
  for (const patch of [{ executionUid: 0 }, { backupId: "other" }, { config: { shareId: f.shareId, source: "../escape" } }]) await assert.rejects(w.create(1e3, { name: "bad", type: "backup", targetId: source.targetId, config: { shareId: f.shareId, source: "" }, ...patch }), (error) => ["invalid_task", "invalid_path"].includes(error.code));
  await symlink(f.dir, join(f.root, "escape"));
  const changed = await w.update(1e3, source.id, { name: "Files", targetId: source.targetId, config: { shareId: f.shareId, source: "escape" }, expectedRevision: source.expectedRevision });
  assert.equal(changed.config.backupId, source.config.backupId);
  assert.equal((await completed(w, await w.run(1e3, source.id, {}))).detail, "unsafe_path");
  await assert.rejects(w.restore(1e3, source.id, { snapshot: "host/other/2026-01-01T00:00:00Z", archive: "etc.pxar", shareId: f.shareId, destination: "bad" }), { code: "snapshot_not_allowed" });
});
test("accepted run retains config while edit changes future runs; HTTP signal does not cancel accepted work", linux, async (t) => {
  const f = await fixture(t), w = f.workflow;
  await mkdir(join(f.root, "old"));
  await mkdir(join(f.root, "new"));
  await writeFile(join(f.root, "old", "file"), "old");
  await writeFile(join(f.root, "new", "file"), "new");
  const source = await task(f, { config: { shareId: f.shareId, source: "old" } });
  await writeFile(join(f.store, "hold"), "1");
  const c = new AbortController(), run = await w.backup(1e3, source.id, {}, c.signal);
  c.abort();
  while ((await w.getRun(source.id, run.id)).state === "queued") await new Promise((r) => setTimeout(r, 10));
  await w.update(1e3, source.id, { name: "Edited", targetId: source.targetId, config: { shareId: f.shareId, source: "new" }, expectedRevision: source.expectedRevision });
  await rm(join(f.store, "hold"));
  assert.equal((await completed(w, run)).state, "succeeded");
  assert.equal(await readFile(join(f.store, source.config.backupId, "files", "file"), "utf8"), "old");
  assert.equal((await completed(w, await w.run(1e3, source.id, {}))).state, "succeeded");
  assert.equal(await readFile(join(f.store, source.config.backupId, "files", "file"), "utf8"), "new");
});
test("CLI failures are redacted and service stop proves interruption before close", linux, async (t) => {
  const f = await fixture(t), w = f.workflow, source = await task(f);
  await writeFile(join(f.root, "file"), "a");
  await writeFile(join(f.store, "fail"), "1");
  const failed = await completed(w, await w.run(1e3, source.id, {}));
  assert.equal(failed.state, "failed");
  assert(!JSON.stringify(failed).includes(secret));
  await rm(join(f.store, "fail"));
  await writeFile(join(f.store, "hold"), "1");
  const run = await w.run(1e3, source.id, {});
  while ((await w.getRun(source.id, run.id)).state === "queued") await new Promise((r) => setTimeout(r, 10));
  await w.stop();
  await assert.rejects(w.run(1e3, source.id, {}), { code: "workflow_unavailable" });
});
test("unsupported CLI version fails accepted run without backup or restore CLI execution", linux, async (t) => {
  const f = await fixture(t), w = f.workflow, source = await task(f);
  const script = await readFile(f.cliPath, "utf8");
  await writeFile(f.cliPath, script.replace("version:'4.0'", "version:'4.1'"));
  const run = await completed(w, await w.run(1e3, source.id, {}));
  assert.equal(run.state, "failed");
  assert.equal(run.detail, "cli_unavailable");
  await assert.rejects(access(join(f.store, "last-argv.json")));
  const restore = await w.create(1e3, { name: "Restore", type: "restore", targetId: source.targetId, config: { snapshot: "host/" + source.config.backupId + "/2026-12-19T00:00:00Z", archive: "data.pxar", destinationShareId: f.shareId, destination: "restored" } });
  assert.equal((await completed(w, await w.run(1e3, restore.id, {}))).detail, "cli_unavailable");
  await assert.rejects(access(join(f.store, "last-argv.json")));
});
test("stop during version query prevents late backup launch", linux, async (t) => {
  const f = await fixture(t), w = f.workflow, source = await task(f), script = await readFile(f.cliPath, "utf8");
  await writeFile(f.cliPath, script.replace("if(a[0]==='version'){", "if(a[0]==='version'){writeFileSync(join(store,'version-entered'),'1');await new Promise(r=>setTimeout(r,1500));"));
  const run = await w.run(1e3, source.id, {});
  const end = Date.now() + 5e3;
  while (Date.now() < end) {
    try {
      await access(join(f.store, "version-entered"));
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  await w.stop();
  await assert.rejects(access(join(f.store, "last-argv.json")));
  await assert.rejects(w.run(1e3, source.id, {}), { code: "workflow_unavailable" });
});
test("budget expiry during version query prevents late operation spawn", linux, async (t) => {
  const f = await fixture(t), w = f.workflow, source = await task(f, { execution: { timeoutSeconds: 1, overlapPolicy: "skip" } }), script = await readFile(f.cliPath, "utf8");
  await writeFile(f.cliPath, script.replace("if(a[0]==='version'){", "if(a[0]==='version'){await new Promise(r=>setTimeout(r,1500));"));
  const run = await completed(w, await w.run(1e3, source.id, {}));
  assert.equal(run.state, "timed_out");
  assert.equal(run.detail, "cli_timeout");
  await assert.rejects(access(join(f.store, "last-argv.json")));
});
test("startup cleanup runtime lookup works when current CLI version is unsupported", linux, async (t) => {
  let f;
  const contexts = [];
  f = await fixture(t, { getRuntime: async (plan) => {
    contexts.push(plan);
    return f.getRuntime();
  } });
  const runs = join(f.stateDir, "runs"), work = join(runs, "previous-boot.work");
  await mkdir(work, { recursive: true, mode: 448 });
  await writeFile(join(runs, "previous-boot.json"), JSON.stringify({ runId: "previous-boot", bootId: "00000000-0000-0000-0000-000000000000", pid: 2147483640, pgid: 2147483640, supervisorPgid: 2147483640, startTime: "1", workerStartTime: "1" }), { mode: 384 });
  await writeFile(join(work, "publication.json"), "{}", { mode: 384 });
  const script = await readFile(f.cliPath, "utf8");
  await writeFile(f.cliPath, script.replace("version:'4.0'", "version:'4.1'"));
  assert.deepEqual(await f.workflow.list(), []);
  const end = Date.now() + 3e3;
  while (!contexts.length && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert(contexts.length);
  assert(contexts.every((plan) => Object.keys(plan).length === 1 && plan.runId === "previous-boot"));
});

async function holdFirstVersionWithDescendant(f,{inheritPipes=false}={}) {
  const original = await readFile(f.cliPath, 'utf8');
  const childCode = `import {appendFileSync} from 'node:fs';setInterval(()=>appendFileSync(${JSON.stringify(join(f.store,'version-ticks'))},'x'),20);`;
  const holding = `
if(a[0]==='version'&&!existsSync(join(store,'version-once'))){
 writeFileSync(join(store,'version-once'),'1');
 const {spawn}=await import('node:child_process');
 const child=spawn(process.execPath,['--input-type=module','-e',${JSON.stringify(childCode)}],{stdio:${JSON.stringify(inheritPipes?'inherit':'ignore')}});
 writeFileSync(join(store,'version-pids.json'),JSON.stringify([process.pid,child.pid]));
 await new Promise(()=>setInterval(()=>{},1000));
}
if(a[0]==='backup'){
 const ids=JSON.parse(readFileSync(join(store,'version-pids.json'),'utf8'));
 const live=ids.filter(pid=>{try{process.kill(pid,0);return true;}catch{return false;}});
 writeFileSync(join(store,'backup-saw-old.json'),JSON.stringify(live));
}
`;
  await writeFile(f.cliPath,original.replace("if(a[0]==='version'){",holding+"if(a[0]==='version'){"));
  const end=Date.now()+5000;
  return async()=>{
    while(Date.now()<end){
      try {const ids=JSON.parse(await readFile(join(f.store,'version-pids.json'),'utf8'));assert.equal(ids.length,2);return ids;}
      catch(error){if(error.code!=='ENOENT')throw error;await new Promise(r=>setTimeout(r,10));}
    }
    assert.fail('Version CLI and its descendant did not start');
  };
}
const pidGone=pid=>{try{process.kill(pid,0);return false;}catch(error){if(error.code==='ESRCH')return true;throw error;}};

test('Run deadline reaps version CLI and descendants before terminal state releases capacity',linux,async t=>{
  const f=await fixture(t),w=f.workflow,source=await task(f,{execution:{timeoutSeconds:1,overlapPolicy:'skip'}});
  const started=await holdFirstVersionWithDescendant(f),accepted=await w.run(1000,source.id,{}),ids=await started();
  const run=await completed(w,accepted);
  assert.equal(run.state,'timed_out');
  assert(ids.every(pidGone),'Run became terminal while version CLI descendants were still alive');
  const ticks=await readFile(join(f.store,'version-ticks'),'utf8');
  await new Promise(r=>setTimeout(r,100));
  assert.equal(await readFile(join(f.store,'version-ticks'),'utf8'),ticks);
  await assert.rejects(access(join(f.store,'last-argv.json')));
});

test('replace reaps old version group before replacement actually starts backup',linux,async t=>{
  const f=await fixture(t),w=f.workflow,source=await task(f,{execution:{timeoutSeconds:10,overlapPolicy:'replace'}});
  await writeFile(join(f.root,'payload'),'replace version ownership');
  const started=await holdFirstVersionWithDescendant(f),old=await w.run(1000,source.id,{}),ids=await started();
  const replacement=await completed(w,await w.run(1000,source.id,{}));
  assert.equal(replacement.state,'succeeded');
  assert.deepEqual(JSON.parse(await readFile(join(f.store,'backup-saw-old.json'),'utf8')),[]);
  assert(ids.every(pidGone));
  assert.equal((await w.getRun(source.id,old.id)).state,'cancelled');
});


test('local version cap reaps inherited-pipe descendants without waiting for the full Run budget',linux,async t=>{
  const f=await fixture(t),w=f.workflow;
  const source=await task(f,{execution:{timeoutSeconds:10,overlapPolicy:'skip'}});
  const started=await holdFirstVersionWithDescendant(f,{inheritPipes:true});
  const accepted=await w.run(1000,source.id,{}),ids=await started();
  const end=Date.now()+4000;
  let run;
  do{
    run=await w.getRun(source.id,accepted.id);
    if(!['queued','running','stopping'].includes(run.state))break;
    await new Promise(r=>setTimeout(r,10));
  }while(Date.now()<end);
  assert.equal(run.state,'failed','Version local cap must finish before the 10-second Run deadline');
  assert.equal(run.detail,'cli_unavailable');
  assert(ids.every(pidGone),'Terminal Run must prove inherited-pipe descendants were reaped');
  const ticks=await readFile(join(f.store,'version-ticks'),'utf8');
  await new Promise(r=>setTimeout(r,100));
  assert.equal(await readFile(join(f.store,'version-ticks'),'utf8'),ticks);
  await assert.rejects(access(join(f.store,'last-argv.json')));
});

test('generated_restore_name_accepts_maximum_length_source_names_without_changing_sources',linux,async t=>{
 const f=await fixture(t),w=f.workflow;
 await mkdir(join(f.root,'source'));await writeFile(join(f.root,'source','file'),'name boundary');
 for(const length of [258,259,260]){
  const name='界'.repeat(length);
  const source=await task(f,{name,config:{shareId:f.shareId,source:'source'}});
  assert.equal((await completed(w,await w.run(1000,source.id,{}))).state,'succeeded');
  const snapshots=await w.snapshots(1000,source.id,{});
  const restored=await w.restore(1000,source.id,{snapshot:snapshots[0].snapshot,archive:'data.pxar',shareId:f.shareId,destination:'restored-'+length});
  assert.equal(restored.task.name,name.slice(0,257)+' 恢复');assert.equal(restored.task.name.length,260);
  assert.equal(restored.run.taskId,restored.task.id);
  assert.equal((await completed(w,restored.run)).state,'succeeded');
  assert.equal((await w.list()).find(t=>t.id===source.id).name,name);
 }
});
