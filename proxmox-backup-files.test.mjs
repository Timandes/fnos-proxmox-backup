import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import fsDefault from 'node:fs/promises';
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
const randomWorkspaces = async share => (await fs.readdir(share)).filter(name => name.startsWith('.proxmox-backup-restore-'));
const assertNoWorkspaces = async share => assert.deepEqual(await randomWorkspaces(share), []);

async function sameDeviceExdevPublisher(base) {
  const publishPath = path.join(base, 'same-device-exdev-publisher');
  const trace = path.join(base, 'publisher-attempts');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await fs.writeFile(publishPath, '#!/bin/sh\n' +
    `printf '%s\\n' "$1" >> ${quote(trace)}\n` +
    'if [ "$1" != "--session" ]; then exit 18; fi\n' +
    `exec ${quote(nativePublisher)} "$@"\n`, { mode: 0o700 });
  return { publishPath, trace };
}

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

test('source and same-filesystem restore accept more than 64 MiB', { skip: !linux }, async (t) => {
  const { share, stage } = await fixture(t);
  const handle = await fs.open(path.join(share, 'oversized'), 'w');
  await handle.truncate(67108865);
  await handle.close();
  const staged=await subject.stageSource(share,'',stage,permit);
  assert.equal(staged.bytes,67108865);
  assert.deepEqual(await subject.publishRestore(share,'large-restored',staged.sourcePath,permit),{files:1,bytes:67108865});
  const digest=async p=>{const h=createHash('sha256');for await(const chunk of (await fs.open(p)).createReadStream())h.update(chunk);return h.digest('hex');};
  assert.equal(await digest(path.join(share,'large-restored/oversized')),await digest(path.join(share,'oversized')));
});

test('source and same-filesystem restore accept more than 4096 entries', { skip: !linux }, async (t) => {
  const { share, stage } = await fixture(t);
  for (let i = 0; i < 4097; i++) await fs.writeFile(path.join(share, `file-${String(i).padStart(4, '0')}`), '');
  const staged=await subject.stageSource(share,'',stage,permit);
  assert.equal(staged.files,4097);
  assert.deepEqual(await subject.publishRestore(share,'many-restored',staged.sourcePath,permit),{files:4097,bytes:0});
  assert.equal((await fs.readdir(path.join(share,'many-restored'))).length,4097);
});

test('space lost while streaming source data aborts without touching source bytes', {skip:!linux},async t=>{
 const {share,stage}=await fixture(t);await fs.writeFile(path.join(share,'large'),Buffer.alloc(3*1024*1024,7));
 const original=fsDefault.statfs;
 t.mock.method(fsDefault,'statfs',async(p,o)=>{
  const info=await original(p,o),copied=await fs.stat(path.join(stage,'data/large')).catch(()=>({size:0}));
  return copied.size>0?{...info,bavail:0n}:info;
 });
 await assert.rejects(subject.stageSource(share,'',stage,permit),errorCode('insufficient_space',507));
 assert.equal((await fs.stat(path.join(share,'large'))).size,3*1024*1024);
 assert((await fs.stat(path.join(stage,'data/large'))).size<3*1024*1024);
});

test('cancellation inside a single large file stops copying before publication', {skip:!linux},async t=>{
 const f=await fixture(t),controller=new AbortController();await fs.writeFile(path.join(f.restored,'large'),Buffer.alloc(3*1024*1024,7));
 const original=fsDefault.statfs;
 t.mock.method(fsDefault,'statfs',async(p,o)=>{
  const info=await original(p,o),copied=await fs.stat(path.join(p,'large')).catch(()=>({size:0}));
  if(copied.size>0)controller.abort();return info;
 });
 await assert.rejects(subject.publishRestore(f.share,'cancelled',f.restored,permit,{signal:controller.signal}),errorCode('operation_interrupted',409));
 await assert.rejects(fs.stat(path.join(f.share,'cancelled')),{code:'ENOENT'});
 assert.deepEqual((await fs.readdir(f.base)).sort(),['outside','restored','share','stage']);
});

test('native metadata ENOSPC and EDQUOT remain space failures at direct publish, session startup and commit', {skip:!linux},async t=>{
 for(const kind of ['direct','startup','commit'])for(const code of ['ENOSPC','EDQUOT'])await t.test(kind+' '+code,async t=>{
  const f=kind==='direct'?await fixture(t):await crossFixture(t);await twoFiles(f.restored);
  const c=path.join(f.base,'fault.c'),library=path.join(f.base,'fault.so'),wrapper=path.join(f.base,'fault-publisher');
  const body=kind==='startup'?'char *mkdtemp(char *name){(void)name;errno=PB_TEST_ERRNO;return 0;}':'long syscall(long n,...){(void)n;errno=PB_TEST_ERRNO;return -1;}';
  await fs.writeFile(c,'#include <errno.h>\n#include <sys/types.h>\n#include <unistd.h>\n'+body+'\n');
  execFileSync('cc',['-shared','-fPIC','-DPB_TEST_ERRNO='+code,c,'-o',library]);
  const quote=p=>"'"+p.replaceAll("'","'\\''")+"'";
  await fs.writeFile(wrapper,'#!/bin/sh\nexport LD_PRELOAD='+quote(library)+'\nexec '+quote(nativePublisher)+' "$@"\n',{mode:0o700});
  await assert.rejects(subject.publishRestore(f.share,'failed-copy',f.restored,permit,{publishPath:wrapper}),errorCode('insufficient_space',507));
  await assert.rejects(fs.stat(path.join(f.share,'failed-copy')),{code:'ENOENT'});
  if(kind==='commit')await assertNoWorkspaces(f.share);
 });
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

test('same_device_EXDEV publishes through a private target workspace with a recovery journal', { skip: !linux }, async t => {
  const f = await fixture(t);
  await twoFiles(f.restored);
  const { publishPath, trace } = await sameDeviceExdevPublisher(f.base);
  assert.equal((await fs.stat(f.base)).dev, (await fs.stat(f.share)).dev);
  const publication = { runId: 'same-device-exdev', executionUid: process.getuid(), shareId: 'synthetic-grant', workRoot: f.stage };

  assert.deepEqual(await subject.publishRestore(f.share, 'new-copy', f.restored, permit, { publishPath, publication }), { files: 2, bytes: 31 });

  assert.deepEqual(await hashes(path.join(f.share, 'new-copy')), await hashes(f.restored));
  assert.deepEqual((await fs.readFile(trace, 'utf8')).trim().split('\n'), ['.pb-publish-same-device-exdev', '--session']);
  await assertNoWorkspaces(f.share);
  assert.equal((await fs.readdir(f.base)).some(name => name.startsWith('.pb-publish-')), false);
  const journal = JSON.parse(await fs.readFile(path.join(f.stage, 'publication.json'), 'utf8'));
  assert.equal(journal.runId, publication.runId);
  assert.equal(journal.shareId, publication.shareId);
  assert.equal(journal.executionUid, process.getuid());
  assert.equal(journal.parent, '');
  assert.equal(journal.root.ino, String((await fs.stat(f.share)).ino));
  assert(journal.payload?.ino);
});

test('same_device_EXDEV keeps a competing destination unchanged', { skip: !linux }, async t => {
  const f = await fixture(t);
  await twoFiles(f.restored);
  const { publishPath, trace } = await sameDeviceExdevPublisher(f.base);
  let inserted = false;
  const authorize = async (_name, access) => {
    if (access !== 'write' || inserted || !await fs.stat(trace).catch(() => null)) return;
    inserted = true;
    await fs.mkdir(path.join(f.share, 'new-copy'), { mode: 0o755 });
    await fs.writeFile(path.join(f.share, 'new-copy', 'keep'), 'existing content');
  };

  await assert.rejects(subject.publishRestore(f.share, 'new-copy', f.restored, authorize, { publishPath }), errorCode('target_exists', 409));

  assert.equal(inserted, true);
  assert.deepEqual(await fs.readdir(path.join(f.share, 'new-copy')), ['keep']);
  assert.equal(await fs.readFile(path.join(f.share, 'new-copy', 'keep'), 'utf8'), 'existing content');
  await assertNoWorkspaces(f.share);
});

test('same_device_EXDEV rechecks authorization before creating a target workspace', { skip: !linux }, async t => {
  const f = await fixture(t);
  await twoFiles(f.restored);
  const { publishPath, trace } = await sameDeviceExdevPublisher(f.base);
  const authorize = async (_name, access) => {
    if (access === 'write' && await fs.stat(trace).catch(() => null)) throw new Error('revoked');
  };

  await assert.rejects(subject.publishRestore(f.share, 'new-copy', f.restored, authorize, { publishPath }), errorCode('authorization_required', 403));

  await assert.rejects(fs.stat(path.join(f.share, 'new-copy')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(f.share, '.proxmox-backup-restore')), { code: 'ENOENT' });
  assert.equal((await fs.readdir(f.base)).some(name => name.startsWith('.pb-publish-')), false);
  assert.equal((await fs.readFile(trace, 'utf8')).includes('--session'), false);
});

test('trimacl_new_workspace_enforces_private_mode_before_publication', { skip: !linux || !process.env.PB_TRIMACL_TEST_ROOT }, async t => {
  const f = await fixture(t);
  await twoFiles(f.restored);
  const share = await fs.mkdtemp(path.join(process.env.PB_TRIMACL_TEST_ROOT, 'native-acl-regression-'));
  t.after(() => fs.rm(share, { recursive: true, force: true }));
  assert.equal((await fs.stat(share)).mode & 0o777, 0, 'this fixture requires actual fnOS inherited Windows ACLs');
  assert.notEqual((await fs.stat(f.base)).dev, (await fs.stat(share)).dev);
  const observed=[];
  for(const target of ['new-copy','second-copy']) {
    let inspected=false;
    await subject.publishRestore(share,target,f.restored,async (_name,access)=>{
      if(!inspected&&access==='read') {
        const names=await randomWorkspaces(share);
        if(names.length) {
          assert.equal(names.length,1);const stat=await fs.stat(path.join(share,names[0]));
          assert.equal(stat.uid,process.getuid());assert.equal(stat.mode&0o7777,0o700);
          observed.push(names[0]);inspected=true;
        }
      }
    });
    assert.equal(inspected,true);await assertNoWorkspaces(share);
    assert.deepEqual(await hashes(path.join(share,target)),await hashes(f.restored));
  }
  assert.notEqual(observed[0],observed[1]);
});

test('a different but unwritable filesystem fails closed before any publication', { skip: !linux }, async (t) => {
  const { restored, base } = await fixture(t);
  if ((await fs.stat('/proc')).dev === (await fs.stat(base)).dev) return t.skip('requires distinct proc filesystem');
  await fs.writeFile(path.join(restored, 'data'), 'synthetic');
  await assert.rejects(subject.publishRestore('/proc', 'pb-restore-isolated-test', restored, permit), errorCode('filesystem_denied', 403));
  assert.equal(await fs.readFile(path.join(restored, 'data'), 'utf8'), 'synthetic');
});

async function crossFixture(t) {
  const f=await fixture(t);
  const target=await fs.mkdtemp('/dev/shm/pb-cross-');
  t.after(()=>fs.rm(target,{recursive:true,force:true}));
  assert.notEqual((await fs.stat(target)).dev,(await fs.stat(f.base)).dev,'fixture must use distinct real filesystems');
  return {...f,share:target,workspace:path.join(target,'.proxmox-backup-restore')};
}

test('cross-filesystem restore accepts a file above 64 MiB and checks its hash', {skip:!linux},async t=>{
 const f=await crossFixture(t),info=await fs.statfs(f.share);
 if(info.bavail*info.bsize<70*1024*1024){t.skip('Isolated second filesystem lacks space for this 65 MiB fixture.');return;}
 const file=await fs.open(path.join(f.restored,'large'),'w');await file.truncate(67108865);await file.close();
 assert.deepEqual(await subject.publishRestore(f.share,'large-copy',f.restored,permit),{files:1,bytes:67108865});
 const hash=async p=>{const h=createHash('sha256');for await(const chunk of (await fs.open(p)).createReadStream())h.update(chunk);return h.digest('hex');};
 assert.equal(await hash(path.join(f.share,'large-copy/large')),await hash(path.join(f.restored,'large')));
});

test('cross-filesystem space failure cleans only the private payload and never publishes', {skip:!linux},async t=>{
 const f=await crossFixture(t);await twoFiles(f.restored);await fs.writeFile(path.join(f.share,'keep'),'unchanged');
 const original=fsDefault.statfs;
 t.mock.method(fsDefault,'statfs',async(p,o)=>({...await original(p,o),bavail:0n}));
 await assert.rejects(subject.publishRestore(f.share,'failed-copy',f.restored,permit),errorCode('insufficient_space',507));
 await assert.rejects(fs.stat(path.join(f.share,'failed-copy')),{code:'ENOENT'});
 await assertNoWorkspaces(f.share);assert.equal(await fs.readFile(path.join(f.share,'keep'),'utf8'),'unchanged');
});

test('an empty restored tree still checks available target space before publication', {skip:!linux},async t=>{
 const f=await crossFixture(t),original=fsDefault.statfs;
 t.mock.method(fsDefault,'statfs',async(p,o)=>({...await original(p,o),bavail:0n}));
 await assert.rejects(subject.publishRestore(f.share,'empty-copy',f.restored,permit),errorCode('insufficient_space',507));
 await assert.rejects(fs.stat(path.join(f.share,'empty-copy')),{code:'ENOENT'});await assertNoWorkspaces(f.share);
});

test('cross-filesystem restore publishes two files with SHA-256 and private modes under restrictive umask', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);let privateMode;
  const old=process.umask(0o177);
  try{assert.deepEqual(await subject.publishRestore(f.share,'new-copy',f.restored,async()=>{
    const names=await randomWorkspaces(f.share);
    if(names.length)privateMode=(await fs.stat(path.join(f.share,names[0]))).mode&0o777;
  }),{files:2,bytes:31});}finally{process.umask(old);}
  assert.deepEqual(await hashes(path.join(f.share,'new-copy')),await hashes(f.restored));
  assert.equal(privateMode,0o700);await assertNoWorkspaces(f.share);
  for(const name of ['one.txt','nested/two.bin'])assert.equal((await fs.stat(path.join(f.share,'new-copy',name))).mode&0o777,0o600);
  await subject.publishRestore(f.share,'second-copy',f.restored,permit);
  assert.deepEqual(await hashes(path.join(f.share,'second-copy')),await hashes(f.restored));
  await assertNoWorkspaces(f.share);
});

test('cross-filesystem competing destination stays unchanged and only this operation payload is cleaned', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);let inserted=false;
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,async(name,access)=>{
    if(!inserted&&access==='read'&&name.endsWith('/one.txt')){inserted=true;await fs.mkdir(path.join(f.share,'new-copy'),{mode:0o755});await fs.chmod(path.join(f.share,'new-copy'),0o755);await fs.writeFile(path.join(f.share,'new-copy/keep'),'existing');}
  }),errorCode('target_exists',409));
  assert.equal(inserted,true);assert.equal(await fs.readFile(path.join(f.share,'new-copy/keep'),'utf8'),'existing');
  assert.equal((await fs.stat(path.join(f.share,'new-copy'))).mode&0o777,0o755);
  await assertNoWorkspaces(f.share);
});

test('cross-filesystem publication rechecks revoked authorization and rejects an out-of-scope moved parent', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);let writes=0;
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,async(name,access)=>{
    if(access==='write'&&++writes>1)throw new Error('revoked');
  }),errorCode('authorization_required',403));
  await assert.rejects(fs.stat(path.join(f.share,'new-copy')),{code:'ENOENT'});await assertNoWorkspaces(f.share);
  await fs.mkdir(path.join(f.share,'parent'));let moved=false;
  await assert.rejects(subject.publishRestore(f.share,'parent/new-copy',f.restored,async(name,access)=>{
    if(access==='read'&&!moved&&name.endsWith('/one.txt')){moved=true;await fs.rename(path.join(f.share,'parent'),path.join(f.share,'moved'));}
    if(access==='write'&&name!==path.join(f.share,'parent'))throw new Error('out of scope');
  }),errorCode('authorization_required',403));
  await assert.rejects(fs.stat(path.join(f.share,'moved/new-copy')),{code:'ENOENT'});
});

test('cross-filesystem workspace name replacement never redirects copying, publishing or cleanup', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);let swapped=false;
  await subject.publishRestore(f.share,'new-copy',f.restored,async(name,access)=>{
    if(!swapped&&access==='read'&&name.endsWith('/one.txt')){
      const names=await randomWorkspaces(f.share);assert.equal(names.length,1);f.activeWorkspace=path.join(f.share,names[0]);
      swapped=true;await fs.rename(f.activeWorkspace,path.join(f.share,'parked-workspace'));await fs.symlink(f.outside,f.activeWorkspace);
    }
  });
  assert.equal(swapped,true);assert.deepEqual(await hashes(path.join(f.share,'new-copy')),await hashes(f.restored));
  assert.deepEqual(await fs.readdir(f.outside),[]);assert.equal((await fs.lstat(f.activeWorkspace)).isSymbolicLink(),true);
  assert.deepEqual(await fs.readdir(path.join(f.share,'parked-workspace')),[]);
  await subject.publishRestore(f.share,'second-copy',f.restored,permit);
  assert.equal((await fs.lstat(f.activeWorkspace)).isSymbolicLink(),true);
  assert.deepEqual(await hashes(path.join(f.share,'second-copy')),await hashes(f.restored));
});

test('cross-filesystem legacy workspace is untouched and unsafe restored contents are still rejected', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);await fs.mkdir(f.workspace,{mode:0o755});await fs.chmod(f.workspace,0o755);await fs.writeFile(path.join(f.workspace,'keep'),'existing');
  await subject.publishRestore(f.share,'legacy-ignored',f.restored,permit);
  assert.equal((await fs.stat(f.workspace)).mode&0o777,0o755);assert.equal(await fs.readFile(path.join(f.workspace,'keep'),'utf8'),'existing');
  await fs.symlink(f.outside,path.join(f.restored,'link'));
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,permit),errorCode('unsafe_path',400));
  assert.deepEqual(await fs.readdir(f.workspace),['keep']);await fs.unlink(path.join(f.restored,'link'));
  assert.deepEqual(await subject.publishRestore(f.share,'new-copy',f.restored,permit),{files:2,bytes:31});
  assert.deepEqual(await fs.readdir(f.workspace),['keep']);
});

test('cross-filesystem helper failure is redacted and never creates the final directory', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);
  const helper=path.join(f.base,'failed-helper');await fs.writeFile(helper,'#!/bin/sh\nprintf private-sensitive-output\\n\nexit 1\n',{mode:0o700});
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,permit,{publishPath:helper}),errorCode('filesystem_denied',403));
  await assert.rejects(fs.stat(path.join(f.share,'new-copy')),{code:'ENOENT'});
  assert.deepEqual(await hashes(f.restored),{'one.txt':'6055eb31aebbb340710621662d6d26ad03110f149b234c4f61480fe0e2b139d7','nested/two.bin':'da2cb6ad175bc966de5e79c6e16777f8a98b610c2424a894132df2815be50677'});
});

test('cross-filesystem interruption before commit leaves no final directory', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);let writes=0;
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,async(name,access)=>{
    if(access==='write'&&++writes===2)throw Object.assign(new Error('operation_interrupted'),{code:'operation_interrupted'});
  }),errorCode('operation_interrupted',409));
  await assert.rejects(fs.stat(path.join(f.share,'new-copy')),{code:'ENOENT'});await assertNoWorkspaces(f.share);
});

test('lost publisher acknowledgement reports uncertainty and preserves the complete committed directory', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);
  const helper=path.join(f.base,'lost-ack-helper');
  await fs.writeFile(helper,`#!/usr/bin/python3
import os,subprocess,sys
os.umask(0o077)
name='.proxmox-backup-restore-AbC123'
os.mkdir(name,0o700,dir_fd=5)
fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=5)
os.dup2(fd,6)
print('ready '+name,flush=True)
if sys.stdin.read(1)=='P':
 result=subprocess.run([${JSON.stringify(nativePublisher)},sys.argv[2],sys.argv[3]],pass_fds=(4,5,6),preexec_fn=lambda:os.dup2(6,4))
 sys.exit(result.returncode)
`,{mode:0o700});
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,permit,{publishPath:helper}),errorCode('publication_uncertain',409));
  assert.deepEqual(await hashes(path.join(f.share,'new-copy')),await hashes(f.restored));
  await assertNoWorkspaces(f.share);
});

test('publisher exit acknowledgement cannot leave a restore waiting forever', {skip:!linux,timeout:12000}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);
  const pidFile=path.join(f.base,'helper.pid'),helper=path.join(f.base,'stopped-helper');
  await fs.writeFile(helper,`#!/usr/bin/python3
import os,signal,sys
os.umask(0o077)
name='.proxmox-backup-restore-AbC123'
os.mkdir(name,0o700,dir_fd=5)
fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=5)
os.dup2(fd,6)
with open(${JSON.stringify(pidFile)},'w') as f:f.write(str(os.getpid()))
print('ready '+name,flush=True)
if sys.stdin.read(1)=='P':
 print('result 0',flush=True)
 os.kill(os.getpid(),signal.SIGSTOP)
`,{mode:0o700});
  const started=Date.now();
  const watchdog=setTimeout(async()=>{try{process.kill(Number(await fs.readFile(pidFile,'utf8')),'SIGKILL');}catch{}},8500);
  try{await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,permit,{publishPath:helper}),errorCode('publication_uncertain',409));}
  finally{clearTimeout(watchdog);}
  assert.ok(Date.now()-started<7500,'publisher exit must have a bounded wait');
  await assert.rejects(fs.stat(path.join(f.share,'new-copy')),{code:'ENOENT'});await assertNoWorkspaces(f.share);
});

test('cross-filesystem hardlinks and special files cannot enter a published tree', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);await fs.writeFile(path.join(f.outside,'keep'),'outside');
  const bad=path.join(f.restored,'bad');await fs.link(path.join(f.outside,'keep'),bad);
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,permit),errorCode('unsafe_path',400));await fs.unlink(bad);
  execFileSync('mkfifo',[bad]);
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,permit),errorCode('unsafe_path',400));
  assert.equal(await fs.readFile(path.join(f.outside,'keep'),'utf8'),'outside');await assertNoWorkspaces(f.share);
});

test('cross-filesystem publication accepts more than 4096 entries without a partial final directory', {skip:!linux}, async t=>{
  const f=await crossFixture(t);for(let i=0;i<4097;i++)await fs.writeFile(path.join(f.restored,'entry-'+i),'');
  assert.deepEqual(await subject.publishRestore(f.share,'new-copy',f.restored,permit),{files:4097,bytes:0});
  assert.equal((await fs.readdir(path.join(f.share,'new-copy'))).length,4097);await assertNoWorkspaces(f.share);
  await assert.rejects(subject.publishRestore(f.share,'new-copy',f.restored,permit),errorCode('target_exists',409));
});

test('restore rejects reserved private workspace destinations before creating any shared entry', {skip:!linux}, async t=>{
  const f=await crossFixture(t);await twoFiles(f.restored);
  for(const relative of ['.proxmox-backup-restore','parent/.proxmox-backup-restore/new','.proxmox-backup-restore/new','.proxmox-backup-restore-AbC123','parent/.proxmox-backup-restore-AbC123/new']){
    await assert.rejects(subject.publishRestore(f.share,relative,f.restored,permit),errorCode('invalid_path',400));
    assert.deepEqual(await fs.readdir(f.share),[]);
  }
});
