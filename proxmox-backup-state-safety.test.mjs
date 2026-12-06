import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {createHash, randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createWorkflow} from './proxmox-backup-workflow.mjs';

const now = Date.UTC(2030, 0, 1);
const metadata = {name: 'Synthetic state safety', shareId: 'fixture', source: '', connection: {
  host: 'backup.example.test', port: 8007, datastore: 'store', namespace: 'dedicated',
  authMethod: 'token', tokenId: 'fixture@pbs!scheduled', fingerprint: '',
}};

async function fixture(t) {
  const stateDir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pb-state-safety-')));
  await fs.chmod(stateDir, 0o700);
  t.after(() => fs.rm(stateDir, {recursive: true, force: true}));
  const credentials = {
    capabilities: async () => ({available: true}),
    put: async () => {}, remove: async () => {},
    get: async () => {throw new Error('Blocked occurrence must never acquire a credential.');},
  };
  const options = {stateDir, clock: () => now, shares: {resolve: async () => ({path: '/synthetic'})},
    credentials, authorizeScheduled: async () => true};
  const workflow = createWorkflow(options);
  const task = await workflow.create(1000, structuredClone(metadata));
  return {stateDir, options, task, file: join(stateDir, 'tasks.json')};
}

test('a busy scheduled occurrence cannot restore enabled disk state after the administrator disables it', {timeout: 10000}, async t => {
  const {file, options, task} = await fixture(t);
  const rows = JSON.parse(await fs.readFile(file, 'utf8')), row = rows[0];
  row.manualBackupAt = new Date(now - 60000).toISOString();
  row.manualBackupFor = createHash('sha256').update(JSON.stringify([row.shareId, row.source, row.connection])).digest('hex');
  row.schedule = {enabled: true, time: '00:00', timeZone: 'UTC', ownerUid: 1000, nextRunAt: new Date(now).toISOString()};
  await fs.writeFile(file, JSON.stringify(rows));
  const workflow = createWorkflow(options);
  await workflow.list();

  // Delay only this fixture's atomic task replacements. This exercises the
  // user-visible configureSchedule and timer tick entry points with real files.
  const rename = fs.rename;
  let disableReached, enabledReached, releaseDisable, releaseEnabled;
  const disableAtRename = new Promise(resolve => {disableReached = resolve;});
  const enabledAtRename = new Promise(resolve => {enabledReached = resolve;});
  const disableHold = new Promise(resolve => {releaseDisable = resolve;});
  const enabledHold = new Promise(resolve => {releaseEnabled = resolve;});
  fs.rename = async (from, to) => {
    if (to === file) {
      const snapshot = JSON.parse(await fs.readFile(from, 'utf8'));
      if (snapshot[0].schedule.enabled) {enabledReached(); await enabledHold;}
      else {disableReached(); await disableHold;}
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  let disabling, ticking;
  try {
    disabling = workflow.configureSchedule(1000, task.id, {enabled: false});
    await disableAtRename;
    ticking = workflow.tick();
    // A safe busy tick can finish without writing task JSON. The old path
    // reaches the enabled replacement instead, which we release last.
    await Promise.race([enabledAtRename, ticking]);
    releaseDisable(); await disabling;
    releaseEnabled(); await ticking;
    assert.equal((await workflow.list())[0].schedule.enabled, false);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8'))[0].schedule.enabled, false);
  } finally {
    releaseDisable(); releaseEnabled();
    await Promise.allSettled([disabling, ticking].filter(Boolean));
    fs.rename = rename; syncBuiltinESMExports();
  }
});

test('one due batch claims the executor once and skips other simultaneous occurrences',async t=>{
  const {file,options,task}=await fixture(t);
  const setup=createWorkflow(options);
  const second=await setup.create(1000,{...structuredClone(metadata),name:'Second daily',connection:{...metadata.connection,tokenId:'fixture@pbs!second'}});
  const rows=JSON.parse(await fs.readFile(file,'utf8'));
  for(const row of rows){
    row.manualBackupAt=new Date(now-60000).toISOString();
    row.manualBackupFor=createHash('sha256').update(JSON.stringify([row.shareId,row.source,row.connection])).digest('hex');
    row.schedule={enabled:true,time:'00:00',timeZone:'UTC',ownerUid:1000,nextRunAt:new Date(now).toISOString()};
  }
  await fs.writeFile(file,JSON.stringify(rows));
  let reads=0;
  const workflow=createWorkflow({...options,credentials:{...options.credentials,get:async()=>{reads++;throw Object.assign(new Error('credential_unavailable'),{code:'credential_unavailable'});}}});
  await workflow.tick();
  assert.equal(reads,1,'Other due tasks must not silently queue behind the first occurrence.');
  assert.equal((await workflow.runs(task.id))[0].state,'failed');
  assert.equal((await workflow.runs(second.id))[0].detail,'schedule_blocked');
});

async function assertMalformedLegacyIsSafe(t, id) {
  const {file, options} = await fixture(t), rows = JSON.parse(await fs.readFile(file, 'utf8'));
  const marker = 'synthetic-raw-diagnostic-never-public';
  rows[0].lastRun = {id, kind: 'backup', trigger: 'manual', state: 'failed',
    startedAt: new Date(now - 1000).toISOString(), finishedAt: new Date(now).toISOString(),
    detail: marker, snapshot: '/synthetic/internal-path'};
  await fs.writeFile(file, JSON.stringify(rows));
  let tasks;
  try {tasks = await createWorkflow(options).list();}
  catch (error) {
    assert.equal(error.code, 'storage_unavailable');
    assert.equal(error.message, 'storage_unavailable');
    return;
  }
  const json = JSON.stringify(tasks);
  assert.equal(json.includes(marker), false);
  assert.equal(json.includes('/synthetic/internal-path'), false);
  const saved = await fs.readFile(file, 'utf8');
  assert.equal(saved.includes(marker), false);
}

test('legacy lastRun without a valid run id cannot publish arbitrary diagnostic or absolute path fields', async t => {
  await assertMalformedLegacyIsSafe(t, 'legacy-invalid-id');
});

test('legacy lastRun with a valid UUID still rejects raw diagnostics using a fixed storage error', async t => {
  await assertMalformedLegacyIsSafe(t, randomUUID());
});
