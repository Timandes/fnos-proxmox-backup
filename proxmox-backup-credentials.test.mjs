import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {chmod, mkdtemp, mkdir, readFile, writeFile, readdir, realpath, rm, symlink, link} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const implementation = await import('./proxmox-backup-credentials.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});

test('protected scheduled credential vault is available as an isolated backend module', () => {
  assert.equal(typeof implementation.createCredentialVault, 'function');
});

const ready = typeof implementation.createCredentialVault === 'function';
const credentialTest = (name, fn) => test(name, {skip: !ready}, fn);
const secret = 'synthetic-scheduled-token-never-real';
const binding = () => {
  const taskId = randomUUID();
  return {taskId, ownerUid: 1234, shareId: 'synthetic-share', source: 'small-fixture', backupId: 'gui-' + taskId,
    connection: {host: 'backup.example.test', port: 8007, datastore: 'store', namespace: 'dedicated-task', authMethod: 'token', tokenId: 'fixture@pbs!scheduled', fingerprint: ''}};
};
async function fixture(t, overrides = {}) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pb-vault-test-')));
  await chmod(parent, 0o700);
  t.after(() => rm(parent, {recursive: true, force: true}));
  const key = randomBytes(32), stateDir = join(parent, 'vault');
  const options = {stateDir, keyProvider: async () => Buffer.from(key), verifyTokenScope: async () => true, ...overrides};
  return {parent, stateDir, key, options, vault: implementation.createCredentialVault(options)};
}
const rejects = (fn, code = 'credential_unavailable') => assert.rejects(fn, error => {
  assert.equal(error.code, code);
  assert.equal(error.message, code);
  assert.equal(JSON.stringify(error).includes(secret), false);
  return true;
});

credentialTest('defaults fail closed without a protected key provider or scope verifier', async t => {
  const {stateDir} = await fixture(t);
  const vault = implementation.createCredentialVault({stateDir});
  assert.deepEqual(await vault.capabilities(), {available: false});
  await rejects(() => vault.put(binding(), secret));
  const noScope = implementation.createCredentialVault({stateDir, keyProvider: async () => randomBytes(32)});
  assert.deepEqual(await noScope.capabilities(), {available: false});
  await rejects(() => noScope.put(binding(), secret), 'token_scope_unverified');
});

credentialTest('encrypted credentials survive restart without plaintext or master key on disk', async t => {
  const {vault, stateDir, key, options} = await fixture(t), task = binding();
  assert.deepEqual(await vault.capabilities(), {available: true});
  await vault.put(task, secret);
  const files = await readdir(stateDir);
  assert.equal(files.length, 1);
  const bytes = await readFile(join(stateDir, files[0]));
  assert.equal(bytes.includes(Buffer.from(secret)), false);
  assert.equal(bytes.includes(key), false);
  assert.equal(await implementation.createCredentialVault(options).get(task), secret);
});

credentialTest('fresh random nonces make repeated writes different', async t => {
  const {vault, stateDir} = await fixture(t), task = binding();
  await vault.put(task, secret);
  const file = join(stateDir, (await readdir(stateDir))[0]), before = await readFile(file, 'utf8');
  await vault.put(task, secret);
  assert.notEqual(await readFile(file, 'utf8'), before);
});

credentialTest('caller-owned provider buffers are erased without modifying the independent provider master key', async t => {
  const master = randomBytes(32), original = Buffer.from(master), acquired = [];
  const {vault} = await fixture(t, {keyProvider: async () => {
    const temporary = Buffer.from(master); acquired.push(temporary); return temporary;
  }}), task = binding();
  assert.deepEqual(await vault.capabilities(), {available: true});
  await vault.put(task, secret); assert.equal(await vault.get(task), secret);
  assert.equal(acquired.length, 3);
  for (const temporary of acquired) assert.equal(temporary.every(byte => byte === 0), true);
  assert.deepEqual(master, original);
});

credentialTest('every binding field is authenticated against substitution', async t => {
  const {vault} = await fixture(t), task = binding();
  await vault.put(task, secret);
  const variants = [{ownerUid: 4321}, {shareId: 'other-share'}, {source: 'different'}, {backupId: 'other-group'},
    ...['host', 'port', 'datastore', 'namespace', 'tokenId', 'fingerprint'].map(field => ({connection: {...task.connection, [field]:
      field === 'port' ? 8008 : field === 'fingerprint' ? Array(32).fill('aa').join(':') : field === 'tokenId' ? 'other@pbs!token' : 'different'}}))];
  for (const change of variants) await rejects(() => vault.get({...task, ...change}));
  await rejects(() => vault.get({...task, taskId: randomUUID()}));
});

credentialTest('ciphertext and authentication tag tampering fail without returning raw errors', async t => {
  const {vault, stateDir} = await fixture(t), task = binding();
  for (const field of ['ciphertext', 'tag', 'iv']) {
    await vault.put(task, secret);
    const file = join(stateDir, (await readdir(stateDir))[0]), data = JSON.parse(await readFile(file, 'utf8'));
    const bytes = Buffer.from(data[field], 'base64'); bytes[0] ^= 1; data[field] = bytes.toString('base64');
    await writeFile(file, JSON.stringify(data), {mode: 0o600});
    await rejects(() => vault.get(task));
  }
});

credentialTest('wrong or unavailable keys fail closed with sanitized errors', async t => {
  const {vault, options} = await fixture(t), task = binding(); await vault.put(task, secret);
  await rejects(() => implementation.createCredentialVault({...options, keyProvider: async () => randomBytes(32)}).get(task));
  for (const keyProvider of [async () => Buffer.alloc(31), async () => {throw new Error(secret); }]) {
    const broken = implementation.createCredentialVault({...options, keyProvider});
    assert.deepEqual(await broken.capabilities(), {available: false});
    await rejects(() => broken.get(task));
  }
});

credentialTest('scope verification is mandatory on provision and every retrieval', async t => {
  let permitted = true, count = 0;
  const {vault} = await fixture(t, {verifyTokenScope: async input => {
    assert.equal(input.secret, secret); assert.equal(input.binding.connection.namespace, 'dedicated-task'); count++; return permitted;
  }}), task = binding();
  await vault.put(task, secret); assert.equal(await vault.get(task), secret); assert.equal(count, 2);
  permitted = false;
  await rejects(() => vault.get(task), 'token_scope_unverified');
  await rejects(() => vault.put(task, secret), 'token_scope_unverified');
});

credentialTest('scope callbacks cannot approve with truthy metadata or leak exceptions', async t => {
  for (const result of [1, {}, 'true', undefined]) {
    const {vault} = await fixture(t, {verifyTokenScope: async () => result});
    await rejects(() => vault.put(binding(), secret), 'token_scope_unverified');
  }
  const {vault} = await fixture(t, {verifyTokenScope: async () => {throw new Error(secret);}});
  await rejects(() => vault.put(binding(), secret), 'token_scope_unverified');
});

credentialTest('passwords and tokens without independent namespaces cannot be persisted', async t => {
  const {vault} = await fixture(t), task = binding();
  for (const connection of [{...task.connection, namespace: ''}, {host: task.connection.host, port: 8007, datastore: 'store', namespace: 'dedicated', authMethod: 'password', username: 'fixture@pbs'}]) {
    await rejects(() => vault.put({...task, connection}, secret), 'token_scope_unverified');
  }
});

credentialTest('private directories and credential files reject unsafe permissions and links', async t => {
  const {vault, parent, stateDir, options} = await fixture(t), task = binding(); await vault.put(task, secret);
  const file = join(stateDir, (await readdir(stateDir))[0]);
  await chmod(file, 0o644); await rejects(() => vault.get(task)); await chmod(file, 0o600);
  await link(file, join(parent, 'hardlink')); await rejects(() => vault.get(task)); await rm(join(parent, 'hardlink'));
  await chmod(stateDir, 0o755); await rejects(() => vault.get(task)); await chmod(stateDir, 0o700);
  const outside = join(parent, 'outside'); await mkdir(outside, {mode: 0o700}); await chmod(outside, 0o700);
  await symlink(outside, join(parent, 'linked-vault'));
  const linkedVault = implementation.createCredentialVault({...options, stateDir: join(parent, 'linked-vault')});
  await rejects(() => linkedVault.put(task, secret));
  await rm(file); await writeFile(join(outside, 'external'), 'untouched', {mode: 0o600});
  await symlink(join(outside, 'external'), file); await rejects(() => vault.get(task));
  assert.equal(await readFile(join(outside, 'external'), 'utf8'), 'untouched');
});

credentialTest('malformed and oversized files fail closed and removal deletes only the task credential', async t => {
  const {vault, stateDir} = await fixture(t), task = binding(); await vault.put(task, secret);
  const file = join(stateDir, (await readdir(stateDir))[0]);
  for (const data of ['not-json', JSON.stringify({version: 1}), 'a'.repeat(8192)]) {
    await writeFile(file, data); await rejects(() => vault.get(task));
  }
  await vault.put(task, secret); await vault.remove(task.taskId); await rejects(() => vault.get(task));
  await vault.remove(task.taskId);
  await rejects(() => vault.remove('../outside'));
});

credentialTest('vault creation refuses symlinked ancestors before writing credentials', async t => {
  const {parent, options} = await fixture(t), task = binding();
  const outside = join(parent, 'outside'); await mkdir(outside, {mode: 0o700}); await chmod(outside, 0o700);
  await symlink(outside, join(parent, 'redirect'));
  const vault = implementation.createCredentialVault({...options, stateDir: join(parent, 'redirect', 'vault')});
  await rejects(() => vault.put(task, secret));
  assert.deepEqual(await readdir(outside), []);
});
