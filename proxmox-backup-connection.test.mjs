import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const exec = promisify(execFile);

test('connection directories work under umask 0177 and are private and cleaned on success or failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pb-umask-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const report = join(dir, 'report.json');
  const cliSource = `#!${process.execPath}
import assert from 'node:assert/strict';
import {statSync, writeFileSync} from 'node:fs';
assert.deepEqual(process.argv.slice(2), ['list', '--repository', 'tester@pbs!gui@backup.example.com:8007:main', '--output-format', 'json']);
const paths = [process.env.HOME, process.env.XDG_CONFIG_HOME, process.env.XDG_CACHE_HOME];
const modes = paths.map(path => statSync(path).mode & 0o777);
assert.deepEqual(modes, [0o700, 0o700, 0o700]);
for (const path of paths) writeFileSync(path + '/probe', 'fixture');
writeFileSync(${JSON.stringify(report)}, JSON.stringify({home: paths[0], modes, umask: process.umask()}));
process.stdout.write('[]');
process.exitCode = Number(process.argv[1].endsWith('failure.mjs'));
`;
  // .mjs makes the fixture independent of package metadata in the temporary directory.
  for (const [name, expected] of [['success.mjs', 'connected'], ['failure.mjs', 'connection_failed']]) {
    const cliPath = join(dir, name);
    await writeFile(cliPath, cliSource, {mode: 0o700});
    const {stdout} = await exec(process.execPath, ['--input-type=module', '--eval', `
      import {testConnection} from ${JSON.stringify(new URL('./proxmox-backup-connection.mjs', import.meta.url).href)};
      process.umask(0o177);
      const result = await testConnection(${JSON.stringify(cliPath)}, {
        repository: 'tester@pbs!gui@backup.example.com:8007:main', namespace: '',
        secret: 'fixture-only-secret', fingerprint: '',
      }, new AbortController().signal);
      console.log(JSON.stringify({result, umask: process.umask()}));
    `], {timeout: 10000});
    assert.deepEqual(JSON.parse(stdout), {result: {state: expected}, umask: 0o177});
    const recorded = JSON.parse(await readFile(report, 'utf8'));
    assert.deepEqual(recorded.modes, [0o700, 0o700, 0o700]);
    assert.equal(recorded.umask, 0o077);
    await assert.rejects(stat(recorded.home), {code: 'ENOENT'});
  }
});

test('production entry keeps its Unix socket at 0600 and rejects anonymous requests', {
  skip: process.platform!=='linux'?'Production supervisor requires Linux':process.getuid?.() === 0 ? 'The production entry deliberately rejects root.' : false,
}, async (t) => {
  // macOS TMPDIR can exceed the Unix socket path length limit.
  const dir = await mkdtemp('/tmp/pb-socket-test-');
  await mkdir(join(dir,'var'),{mode:0o700});
  const socketPath = join(dir, 'proxmox-backup.sock');
  const child = spawn(process.execPath, [new URL('./proxmox-backup-gateway.mjs', import.meta.url).pathname], {
    env: {...process.env, TRIM_APPDEST: dir,TRIM_PKGVAR:join(dir,'var')}, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGTERM');
    await exited;
    await rm(dir, {recursive: true, force: true});
  });
  let socket;
  for (let attempt = 0; attempt < 150; attempt++) {
    try { socket = await stat(socketPath); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    assert.equal(child.exitCode, null, 'gateway exited before creating the socket: ' + stderr);
    await delay(20);
  }
  assert.ok(socket?.isSocket(), 'production gateway must create a Unix socket');
  assert.equal(socket.mode & 0o777, 0o600);
  const status = await new Promise((resolve, reject) => {
    const req = request({socketPath, path: '/app/proxmox-backup/api/status'}, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
    req.end();
  });
  assert.equal(status, 401);
});
