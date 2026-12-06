import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const subject = await import('./proxmox-backup-files.mjs').catch(() => ({}));
const linux = process.platform === 'linux';
const errorCode = (code, status) => (error) => {
  assert.equal(error.code, code);
  assert.equal(error.status, status);
  assert.equal(error.message.includes('/'), false, 'public errors must not reveal a path');
  return true;
};
const permit = async () => {};
const nativePublisher = fileURLToPath(new URL('./bin/pb-publish', import.meta.url));

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-files-test-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const share = path.join(base, 'share');
  const stage = path.join(base, 'stage');
  const restored = path.join(base, 'restored');
  const outside = path.join(base, 'outside');
  for (const directory of [share, stage, restored, outside]) await fs.mkdir(directory, { mode: 0o700 });
  return { base, share, stage, restored, outside };
}

async function twoFiles(root) {
  await fs.mkdir(path.join(root, 'nested'));
  await fs.writeFile(path.join(root, 'one.txt'), 'synthetic backup fixture\n');
  await fs.writeFile(path.join(root, 'nested', 'two.bin'), Buffer.from([0, 1, 2, 127, 128, 255]));
}

async function hashes(root) {
  const result = {};
  for (const relative of ['one.txt', 'nested/two.bin']) {
    result[relative] = createHash('sha256').update(await fs.readFile(path.join(root, relative))).digest('hex');
  }
  return result;
}

test('relative paths reject traversal, CLI hazards, malformed segments and control characters', () => {
  assert.equal(typeof subject.assertRelative, 'function', 'relative path validation is missing');
  for (const value of ['', '/', '/absolute', '.', '..', '../escape', 'a/../b', 'a/./b', 'a//b', 'a/', 'a\\b', 'a:b', '-argument', 'a/--flag', 'a\0b', 'a\nb', 'a\x7fb', 'a\x85b', null, 42]) {
    assert.throws(() => subject.assertRelative(value), errorCode('invalid_path', 400), JSON.stringify(value));
  }
  assert.equal(subject.assertRelative('', { allowEmpty: true }), '');
  assert.equal(subject.assertRelative('folder/hello world.txt'), 'folder/hello world.txt');
  assert.equal(subject.assertRelative('文件/测试.bin'), '文件/测试.bin');
});

test('non-Linux file operations fail closed', { skip: linux }, async () => {
  assert.equal(typeof subject.stageSource, 'function', 'source staging is missing');
  assert.equal(typeof subject.publishRestore, 'function', 'restore publishing is missing');
  await assert.rejects(subject.stageSource('/tmp/share', '', '/tmp/stage', permit), errorCode('platform_unsupported', 503));
  await assert.rejects(subject.publishRestore('/tmp/share', 'new', '/tmp/restored', permit), errorCode('platform_unsupported', 503));
});

test('authorized shares remain usable below search-only ancestors without widening their permissions', {skip:!linux}, async(t)=>{
  const {base,stage,restored}=await fixture(t);
  const ancestor=path.join(base,'search-only');
  const share=path.join(ancestor,'share');
  await fs.mkdir(ancestor);await fs.mkdir(share);await twoFiles(share);await twoFiles(restored);
  await fs.chmod(ancestor,0o111);
  try{
    const staged=await subject.stageSource(share,'',stage,permit);
    assert.equal(staged.files,2);
    await subject.publishRestore(share,'restored',restored,permit);
    assert.deepEqual(await hashes(path.join(share,'restored')),await hashes(share));
    assert.equal((await fs.stat(ancestor)).mode&0o777,0o111);
  }finally{await fs.chmod(ancestor,0o700);}
});

test('restore needs write and search on the target parent, not permission to enumerate it', {skip:!linux}, async(t)=>{
  const {share,restored}=await fixture(t);await twoFiles(restored);
  await fs.chmod(share,0o300);
  try{
    await subject.publishRestore(share,'restored',restored,permit);
    assert.deepEqual(await hashes(path.join(share,'restored')),await hashes(restored));
    assert.equal((await fs.stat(share)).mode&0o777,0o300);
  }finally{await fs.chmod(share,0o700);}
});

test('two synthetic files roundtrip with SHA-256, explicit private modes and per-entry authorization', { skip: !linux }, async (t) => {
  const { share, stage } = await fixture(t);
  await twoFiles(share);
  const authorized = [];
  const authorize = async (name, access) => authorized.push([name, access]);
  const previous = process.umask(0o177);
  let staged;
  let published;
  try {
    staged = await subject.stageSource(share, '', stage, authorize);
    published = await subject.publishRestore(share, 'new/nested', staged.sourcePath, authorize).catch(async (error) => {
      assert.equal(error.code, 'filesystem_denied', 'missing parents must not be implicitly created');
      return subject.publishRestore(share, 'restored', staged.sourcePath, authorize);
    });
  } finally {
    process.umask(previous);
  }
  assert.deepEqual({ files: staged.files, bytes: staged.bytes }, { files: 2, bytes: 31 });
  assert.deepEqual(published, { files: 2, bytes: 31 });
  assert.equal(path.dirname(staged.sourcePath), stage);
  assert.deepEqual(await hashes(path.join(share, 'restored')), await hashes(share));
  for (const relative of ['', 'nested']) {
    assert.equal((await fs.stat(path.join(staged.sourcePath, relative))).mode & 0o777, 0o700);
    assert.equal((await fs.stat(path.join(share, 'restored', relative))).mode & 0o777, 0o700);
  }
  for (const relative of ['one.txt', 'nested/two.bin']) {
    assert.equal((await fs.stat(path.join(staged.sourcePath, relative))).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.join(share, 'restored', relative))).mode & 0o777, 0o600);
    assert(authorized.some(([name, access]) => name === path.join(share, relative) && access === 'read'));
  }
  assert(authorized.some(([name, access]) => name === path.join(share, 'nested') && access === 'read'));
  assert(authorized.some(([name, access]) => name === share && access === 'write'));
});

test('missing authorization and denied file ACL prevent source reads and publishing', { skip: !linux }, async (t) => {
  const { share, stage, restored } = await fixture(t);
  await fs.writeFile(path.join(share, 'secret.txt'), 'synthetic');
  await assert.rejects(subject.stageSource(share, '', stage), errorCode('authorization_required', 403));
  await assert.rejects(subject.publishRestore(share, 'new', restored), errorCode('authorization_required', 403));
  await assert.rejects(subject.stageSource(share, '', stage, async (name) => {
    if (name.endsWith('/secret.txt')) throw new Error('raw /private/secret path');
  }), errorCode('authorization_required', 403));
  const denyStage = path.join(path.dirname(stage), 'deny-stage');
  await fs.mkdir(denyStage);
  await assert.rejects(subject.publishRestore(share, 'new', restored, async (name, access) => {
    if (access === 'write') throw new Error(name);
  }), errorCode('authorization_required', 403));
  await assert.rejects(fs.stat(path.join(share, 'new')), { code: 'ENOENT' });
});

test('source traversal and escaping symlinks never read outside the authorized root', { skip: !linux }, async (t) => {
  const { base, share, stage, outside } = await fixture(t);
  await fs.writeFile(path.join(outside, 'secret'), 'outside');
  await assert.rejects(subject.stageSource(share, '../outside', stage, permit), errorCode('invalid_path', 400));
  await fs.symlink(outside, path.join(share, 'escape'));
  const seen = [];
  await assert.rejects(subject.stageSource(share, '', stage, async (name) => seen.push(name)), errorCode('unsafe_path', 400));
  assert.equal(seen.some((name) => name.startsWith(`${outside}/`)), false);
  const secondStage = path.join(base, 'second-stage');
  await fs.mkdir(secondStage);
  await assert.rejects(subject.stageSource(share, 'escape', secondStage, permit), errorCode('unsafe_path', 400));
});

test('root ancestor symlinks and destination parent symlinks are refused', { skip: !linux }, async (t) => {
  const { base, share, stage, restored, outside } = await fixture(t);
  await fs.mkdir(path.join(share, 'nested'));
  await fs.symlink(share, path.join(base, 'alias'));
  await assert.rejects(subject.stageSource(path.join(base, 'alias'), '', stage, permit), errorCode('unsafe_path', 400));
  await assert.rejects(subject.stageSource(path.join(base, 'alias', 'nested'), '', stage, permit), errorCode('unsafe_path', 400));
  await fs.symlink(outside, path.join(share, 'parent'));
  await assert.rejects(subject.publishRestore(share, 'parent/new', restored, permit), errorCode('unsafe_path', 400));
  assert.deepEqual(await fs.readdir(outside), []);
});

test('existing destination files, directories and symlinks remain untouched', { skip: !linux }, async (t) => {
  const { share, restored, outside } = await fixture(t);
  await fs.writeFile(path.join(share, 'existing-file'), 'keep');
  await fs.mkdir(path.join(share, 'existing-directory'));
  await fs.symlink(outside, path.join(share, 'existing-link'));
  for (const name of ['existing-file', 'existing-directory', 'existing-link']) {
    await assert.rejects(subject.publishRestore(share, name, restored, permit), errorCode('target_exists', 409));
  }
  assert.equal(await fs.readFile(path.join(share, 'existing-file'), 'utf8'), 'keep');
  assert.deepEqual(await fs.readdir(outside), []);
});

test('hardlinks in either source or restored staging are refused', { skip: !linux }, async (t) => {
  const { share, stage, restored, outside } = await fixture(t);
  await fs.writeFile(path.join(outside, 'original'), 'outside');
  await fs.link(path.join(outside, 'original'), path.join(share, 'hardlink'));
  await assert.rejects(subject.stageSource(share, '', stage, permit), errorCode('unsafe_path', 400));
  await fs.link(path.join(outside, 'original'), path.join(restored, 'hardlink'));
  await assert.rejects(subject.publishRestore(share, 'new', restored, permit), errorCode('unsafe_path', 400));
  assert.equal(await fs.readFile(path.join(outside, 'original'), 'utf8'), 'outside');
});

test('FIFO special files fail without blocking or writing through them', { skip: !linux, timeout: 5000 }, async (t) => {
  const { share, stage, restored } = await fixture(t);
  execFileSync('mkfifo', [path.join(share, 'pipe')]);
  execFileSync('mkfifo', [path.join(restored, 'pipe')]);
  await assert.rejects(subject.stageSource(share, '', stage, permit), errorCode('unsafe_path', 400));
  await assert.rejects(subject.publishRestore(share, 'new', restored, permit), errorCode('unsafe_path', 400));
});

test('64 MiB size limit refuses a sparse oversized file without publishing it', { skip: !linux }, async (t) => {
  const { share, stage } = await fixture(t);
  const handle = await fs.open(path.join(share, 'oversized'), 'w');
  await handle.truncate(67108865);
  await handle.close();
  await assert.rejects(subject.stageSource(share, '', stage, permit), errorCode('size_limit', 413));
});

test('4096 entry limit bounds empty-file trees', { skip: !linux }, async (t) => {
  const { share, stage } = await fixture(t);
  for (let i = 0; i < 4097; i++) await fs.writeFile(path.join(share, `file-${String(i).padStart(4, '0')}`), '');
  await assert.rejects(subject.stageSource(share, '', stage, permit), errorCode('size_limit', 413));
});

test('source descriptor remains pinned when an authorized directory is swapped for a symlink', { skip: !linux }, async (t) => {
  const { base, share, stage, outside } = await fixture(t);
  await fs.mkdir(path.join(share, 'source'));
  await fs.writeFile(path.join(share, 'source', 'data'), 'inside');
  await fs.writeFile(path.join(outside, 'data'), 'outside');
  let swapped = false;
  const result = await subject.stageSource(share, 'source', stage, async (name) => {
    if (!swapped && name === path.join(share, 'source')) {
      swapped = true;
      await fs.rename(path.join(share, 'source'), path.join(base, 'moved'));
      await fs.symlink(outside, path.join(share, 'source'));
    }
  });
  assert.equal(await fs.readFile(path.join(result.sourcePath, 'data'), 'utf8'), 'inside');
});

test('destination descriptor remains pinned when its authorized parent is swapped for a symlink', { skip: !linux }, async (t) => {
  const { base, share, restored, outside } = await fixture(t);
  await fs.mkdir(path.join(share, 'parent'));
  await fs.writeFile(path.join(restored, 'data'), 'synthetic');
  let swapped = false;
  await subject.publishRestore(share, 'parent/new', restored, async (name, access) => {
    if (!swapped && name === path.join(share, 'parent') && access === 'write') {
      swapped = true;
      await fs.rename(path.join(share, 'parent'), path.join(base, 'moved'));
      await fs.symlink(outside, path.join(share, 'parent'));
    }
  });
  assert.equal(await fs.readFile(path.join(base, 'moved', 'new', 'data'), 'utf8'), 'synthetic');
  assert.deepEqual(await fs.readdir(outside), []);
});

test('a competing ordinary directory appearing during validation is never chmodded or written', { skip: !linux }, async (t) => {
  const { base, share, restored } = await fixture(t);
  await fs.writeFile(path.join(restored, 'new-file'), 'synthetic');
  const competitor = path.join(base, 'competitor');
  await fs.mkdir(competitor, { mode: 0o755 });
  await fs.chmod(competitor, 0o755);
  await fs.writeFile(path.join(competitor, 'keep'), 'existing data');
  let inserted = false;
  await assert.rejects(subject.publishRestore(share, 'target', restored, async (name, access) => {
    if (!inserted && access === 'read' && name === path.join(restored, 'new-file')) {
      inserted = true;
      // This occurs after the destination parent ACL check, while the private
      // restored contents are being validated, before the atomic publication.
      await fs.rename(competitor, path.join(share, 'target'));
    }
  }), errorCode('target_exists', 409));
  assert.equal(inserted, true);
  assert.equal((await fs.stat(path.join(share, 'target'))).mode & 0o777, 0o755);
  assert.deepEqual(await fs.readdir(path.join(share, 'target')), ['keep']);
  assert.equal(await fs.readFile(path.join(share, 'target', 'keep'), 'utf8'), 'existing data');
});

test('trusted operation interruption remains distinct from an ACL denial', { skip: !linux }, async (t) => {
  const { share, stage, restored } = await fixture(t);
  const interrupted = async () => {
    throw Object.assign(new Error('operation_interrupted'), { code: 'operation_interrupted', status: 409 });
  };
  await assert.rejects(subject.stageSource(share, '', stage, interrupted), errorCode('operation_interrupted', 409));
  await assert.rejects(subject.publishRestore(share, 'new', restored, interrupted), errorCode('operation_interrupted', 409));
  await assert.rejects(fs.stat(path.join(share, 'new')), { code: 'ENOENT' });
});

test('native helper accepts pinned parents, refuses existing entries and rejects non-basename arguments', { skip: !linux }, async (t) => {
  const { base, share } = await fixture(t);
  await fs.mkdir(path.join(base, 'payload'));
  await fs.writeFile(path.join(base, 'payload', 'data'), 'synthetic');
  await fs.mkdir(path.join(share, 'existing'));
  await fs.writeFile(path.join(share, 'existing', 'keep'), 'keep');
  const sourceParent = await fs.open(base, 'r');
  const targetParent = await fs.open(share, 'r');
  try {
    const execute = (sourceName, targetName) => spawnSync(nativePublisher, [sourceName, targetName], {
      stdio: ['ignore', 'pipe', 'pipe', 'ignore', sourceParent.fd, targetParent.fd],
    });
    assert.equal(execute('payload', 'existing').status, 17);
    assert.equal(await fs.readFile(path.join(share, 'existing', 'keep'), 'utf8'), 'keep');
    assert.equal(execute('../payload', 'new').status, 1);
    assert.equal(execute('payload', '../new').status, 1);
    const published = execute('payload', 'new');
    assert.equal(published.status, 0);
    assert.equal(published.stdout.length, 0);
    assert.equal(published.stderr.length, 0);
    assert.equal(await fs.readFile(path.join(share, 'new', 'data'), 'utf8'), 'synthetic');
  } finally {
    await sourceParent.close();
    await targetParent.close();
  }
});

test('missing or failed publisher never falls back to a shared-directory copy', { skip: !linux }, async (t) => {
  const { base, share, restored } = await fixture(t);
  await fs.writeFile(path.join(restored, 'data'), 'synthetic');
  const failedPublisher = path.join(base, 'failed-publisher');
  await fs.writeFile(failedPublisher, '#!/bin/sh\nprintf sensitive-output\nexit 1\n', { mode: 0o700 });
  for (const publishPath of [path.join(base, 'missing-publisher'), failedPublisher]) {
    await assert.rejects(subject.publishRestore(share, 'new', restored, permit, { publishPath }), errorCode('filesystem_denied', 403));
    await assert.rejects(fs.stat(path.join(share, 'new')), { code: 'ENOENT' });
    assert.equal((await fs.readdir(base)).some((name) => name.startsWith('.pb-publish-')), false);
  }
  assert.equal(await fs.readFile(path.join(restored, 'data'), 'utf8'), 'synthetic');
});

test('different destination filesystem fails closed before any publication', { skip: !linux }, async (t) => {
  const { restored, base } = await fixture(t);
  if ((await fs.stat('/proc')).dev === (await fs.stat(base)).dev) return t.skip('requires distinct proc filesystem');
  await fs.writeFile(path.join(restored, 'data'), 'synthetic');
  await assert.rejects(subject.publishRestore('/proc', 'pb-restore-isolated-test', restored, permit), errorCode('cross_filesystem', 409));
  assert.equal(await fs.readFile(path.join(restored, 'data'), 'utf8'), 'synthetic');
});
