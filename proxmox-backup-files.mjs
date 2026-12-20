import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { ensureSpace } from './proxmox-backup-space.mjs';

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Linux UAPI O_PATH is not exposed by Node's fs.constants. Path anchors need
// traversal permission, not permission to enumerate protected fnOS ancestors.
const PATH_FLAGS = 0x200000 | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const failures = new Map([
  ['invalid_path', 400], ['unsafe_path', 400], ['authorization_required', 403],
  ['filesystem_denied', 403], ['target_exists', 409], ['insufficient_space', 507],
  ['platform_unsupported', 503], ['cross_filesystem', 409], ['operation_interrupted', 409], ['cli_timeout', 504], ['publication_uncertain', 409],
]);

function failure(code) {
  return Object.assign(new Error(code), { code, status: failures.get(code) });
}

function sanitize(error) {
  if (failures.has(error?.code) && error.message === error.code) return error;
  if (error?.code === 'ELOOP' || error?.code === 'ENOTDIR') return failure('unsafe_path');
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') return failure('insufficient_space');
  return failure('filesystem_denied');
}

export function assertRelative(value, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || /[\\:\p{Cc}]/u.test(value)) throw failure('invalid_path');
  if (value === '' && allowEmpty) return value;
  if (value === '' || value.split('/').some((part) => part === '' || part === '.' || part === '..' || part.startsWith('-'))) {
    throw failure('invalid_path');
  }
  return value;
}

function requirePlatformAndAuthorization(authorize) {
  if (process.platform !== 'linux') throw failure('platform_unsupported');
  if (typeof authorize !== 'function') throw failure('authorization_required');
}

function anchored(handle, name = '') {
  return `/proc/self/fd/${handle.fd}${name ? `/${name}` : ''}`;
}

async function authorizeHandle(handle, access, authorize) {
  const canonical = await fs.readlink(anchored(handle));
  if (!path.isAbsolute(canonical) || canonical.endsWith(' (deleted)')) throw failure('unsafe_path');
  try {
    await authorize(canonical, access);
  } catch (error) {
    if (['operation_interrupted','cli_timeout'].includes(error?.code) && error.message === error.code) {
      throw failure(error.code);
    }
    throw failure('authorization_required');
  }
}

async function openDirectoryAt(parent, name, flags = PATH_FLAGS) {
  return fs.open(anchored(parent, name), flags);
}

// Every ancestor is opened without following symlinks, starting at the real /.
// Subsequent operations use only pinned descriptors, including across renames.
async function openAbsoluteDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw failure('invalid_path');
  const relative = value.slice(1);
  assertRelative(relative, { allowEmpty: true });
  let current = await fs.open('/', PATH_FLAGS);
  try {
    for (const part of relative ? relative.split('/') : []) {
      const next = await openDirectoryAt(current, part);
      await current.close();
      current = next;
    }
    return current;
  } catch (error) {
    await current.close();
    throw error;
  }
}

async function walkDirectory(root, relative, identities) {
  let current = await fs.open(anchored(root), PATH_FLAGS & ~constants.O_NOFOLLOW);
  try {
    for (const part of relative ? relative.split('/') : []) {
      const next = await openDirectoryAt(current, part);
      await current.close();
      current = next;
      if(identities)identities.push(identityOf(await current.stat()));
    }
    return current;
  } catch (error) {
    await current.close();
    throw error;
  }
}

async function createDirectory(parent, name) {
  try {
    await fs.mkdir(anchored(parent, name), { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw failure('target_exists');
    throw error;
  }
  const handle = await openDirectoryAt(parent, name, DIRECTORY_FLAGS);
  try {
    await handle.chmod(0o700);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function checkFile(stat) {
  if (!stat.isFile() || stat.nlink !== 1) throw failure('unsafe_path');
}

async function copyFile(sourceParent, destinationParent, name, authorize, count, signal) {
  const source = await fs.open(anchored(sourceParent, name), FILE_FLAGS);
  let destination;
  try {
    const initial = await source.stat();
    checkFile(initial);
    await authorizeHandle(source, 'read', authorize);
    await ensureSpace(anchored(destinationParent));
    destination = await fs.open(anchored(destinationParent, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await destination.chmod(0o600);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let remaining=0;
    while (true) {
      if(signal?.aborted)throw failure('operation_interrupted');
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      if(remaining<bytesRead){await ensureSpace(anchored(destinationParent),bytesRead);remaining=1024*1024;}
      remaining-=bytesRead;
      count.bytes += bytesRead;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await destination.write(buffer, offset, bytesRead - offset, null);
        if (bytesWritten === 0) throw failure('filesystem_denied');
        offset += bytesWritten;
      }
    }
    checkFile(await source.stat());
    count.files++;
  } finally {
    if (destination) await destination.close();
    await source.close();
  }
}

async function copyDirectory(source, destination, authorize, count, signal) {
  if(signal?.aborted)throw failure('operation_interrupted');
  await authorizeHandle(source, 'read', authorize);
  await ensureSpace(anchored(destination));
  const directory = await fs.opendir(anchored(source));
  for await (const entry of directory) {
    count.entries++;
    await ensureSpace(anchored(destination));
    assertRelative(entry.name);
    // lstat selects a safe open mode; the opened descriptor is independently
    // checked, so replacing an entry between these operations cannot escape.
    const stat = await fs.lstat(anchored(source, entry.name));
    if (stat.isDirectory()) {
      const childSource = await openDirectoryAt(source, entry.name);
      let childDestination;
      try {
        childDestination = await createDirectory(destination, entry.name);
        await copyDirectory(childSource, childDestination, authorize, count, signal);
      } finally {
        if (childDestination) await childDestination.close();
        await childSource.close();
      }
    } else if (stat.isFile() && stat.nlink === 1) {
      await copyFile(source, destination, entry.name, authorize, count, signal);
    } else {
      throw failure('unsafe_path');
    }
  }
}

export async function stageSource(rootPath, relative, stagePath, authorize, {signal}={}) {
  let root;
  let source;
  let stage;
  let destination;
  try {
    requirePlatformAndAuthorization(authorize);
    assertRelative(relative, { allowEmpty: true });
    root = await openAbsoluteDirectory(rootPath);
    source = await walkDirectory(root, relative);
    await authorizeHandle(source, 'read', authorize);
    stage = await openAbsoluteDirectory(stagePath);
    destination = await createDirectory(stage, 'data');
    const count = { files: 0, bytes: 0, entries: 0 };
    await copyDirectory(source, destination, authorize, count, signal);
    return { sourcePath: path.join(stagePath, 'data'), files: count.files, bytes: count.bytes };
  } catch (error) {
    throw sanitize(error);
  } finally {
    for (const handle of [destination, stage, source, root]) if (handle) await handle.close();
  }
}

async function atomicPublish(publishPath, privateParent, sourceName, parent, targetName) {
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(publishPath, [sourceName, targetName], {
      stdio: ['ignore', 'ignore', 'ignore', 'ignore', privateParent.fd, parent.fd],
      timeout: 5000,
      killSignal: 'SIGKILL',
      env: {},
    });
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
  if (exitCode === 17) throw failure('target_exists');
  if (exitCode === 18) throw failure('cross_filesystem');
  if (exitCode === 28) throw failure('insufficient_space');
  if (exitCode !== 0) throw failure('filesystem_denied');
}

async function publisherSession(publishPath, privateParent, parent, payload, target) {
  const child = spawn(publishPath, ['--session', payload, target], {
    stdio: ['pipe', 'pipe', 'ignore', 'ignore', privateParent.fd, parent.fd], env: {},
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  let exited = false;
  const closed = new Promise(resolve => child.once('close', code => { exited = true; resolve(code); }));
  const protocol = createInterface({ input: child.stdout });
  const lines = protocol[Symbol.asyncIterator]();
  async function line() {
    let timer;
    try {
      const row = await Promise.race([lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(failure('filesystem_denied')), 5000);
      })]);
      if (row.done || row.value.length > 128) throw failure('filesystem_denied');
      return row.value;
    } finally { clearTimeout(timer); }
  }
  async function stop() {
    if (!child.stdin.writableEnded) child.stdin.end();
    let timer;
    try {
      await Promise.race([closed, new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
      if (!exited) { child.kill('SIGKILL'); await closed; }
    } finally { clearTimeout(timer); protocol.close(); }
  }
  async function exitCode() {
    let timer;
    try {
      return await Promise.race([closed, new Promise((_, reject) => {
        timer = setTimeout(() => reject(failure('publication_uncertain')), 5000);
      })]);
    } finally { clearTimeout(timer); }
  }
  try {
    const ready = /^ready (\.proxmox-backup-restore-[A-Za-z0-9]{6})$/.exec(await line());
    if (!ready) throw failure('filesystem_denied');
    const workspaceName = ready[1];
    // Follow only this known child-owned descriptor, never the mutable shared
    // workspace name. The helper keeps FD6 pinned until publication/abort.
    const workspace = await fs.open(`/proc/${child.pid}/fd/6`, DIRECTORY_FLAGS & ~constants.O_NOFOLLOW);
    try {
      const stat = await workspace.stat();
      if (stat.uid !== process.geteuid() || (stat.mode & 0o7777) !== 0o700 || stat.dev !== (await parent.stat()).dev) throw failure('unsafe_path');
      const entry = await fs.lstat(anchored(parent, workspaceName));
      if (!entry.isDirectory() || !sameIdentity(entry, identityOf(stat))) throw failure('unsafe_path');
    } catch (error) { await workspace.close(); throw error; }
    return {
      workspace, workspaceName, stop,
      async publish() {
        child.stdin.end('P');
        let response;
        try { response = await line(); } catch { throw failure('publication_uncertain'); }
        const match = /^result (0|1|17|18|28)$/.exec(response);
        if (!match || await exitCode() !== Number(match[1])) throw failure('publication_uncertain');
        if (match[1] === '17') throw failure('target_exists');
        if (match[1] === '18') throw failure('cross_filesystem');
        if (match[1] === '28') throw failure('insufficient_space');
        if (match[1] !== '0') throw failure('filesystem_denied');
      },
    };
  } catch (error) {
    await stop();
    if (await closed === 20) throw failure('unsafe_path');
    if (await closed === 28) throw failure('insufficient_space');
    throw error;
  }
}

const identityOf = stat => ({dev:String(stat.dev),ino:String(stat.ino)});
const sameIdentity = (stat, expected) => expected && String(stat.dev)===expected.dev && String(stat.ino)===expected.ino;
async function removeEmptyWorkspace(parent, name, workspace) {
  try {
    const entry = await fs.lstat(anchored(parent, name));
    const opened = await workspace.stat();
    if (!entry.isDirectory() || opened.uid !== process.geteuid() || !sameIdentity(entry, identityOf(opened))) return false;
    await fs.rmdir(anchored(parent, name));
    return true;
  } catch (error) { return error.code === 'ENOENT'; }
}
async function savePublication(workRoot, record) {
  const temporary=path.join(workRoot,'publication.next');
  const file=await fs.open(temporary,'w',0o600);
  try{await file.writeFile(JSON.stringify(record));await file.sync();}finally{await file.close();}
  await fs.rename(temporary,path.join(workRoot,'publication.json'));
  const directory=await fs.open(workRoot,DIRECTORY_FLAGS);try{await directory.sync();}finally{await directory.close();}
}

/** Only a Run-derived name inside a re-authorized, inode-verified workspace. */
export async function cleanupPublication(workRoot,runId,shares) {
  let record;
  try{record=JSON.parse(await fs.readFile(path.join(workRoot,'publication.json'),'utf8'));}
  catch(error){return error.code==='ENOENT';}
  const handles=[];
  try {
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(runId)||record.runId!==runId||!Number.isSafeInteger(record.executionUid)||record.executionUid<0)return false;
    const legacy=record.version===undefined&&record.workspaceName===undefined;
    if(!legacy&&(record.version!==2||typeof record.workspaceName!=='string'||!/^\.proxmox-backup-restore-[A-Za-z0-9]{6}$/.test(record.workspaceName)))return false;
    const workspaceName=legacy?'.proxmox-backup-restore':record.workspaceName;
    assertRelative(record.parent,{allowEmpty:true});
    const grant=await shares.resolve(record.executionUid,record.shareId,'write');
    const root=await openAbsoluteDirectory(grant.path);handles.push(root);
    if(!sameIdentity(await root.stat(),record.root))return false;
    const ancestors=[];const parent=await walkDirectory(root,record.parent,ancestors);handles.push(parent);
    if(JSON.stringify(ancestors)!==JSON.stringify(record.ancestors))return false;
    if(!sameIdentity(await parent.stat(),record.parentIdentity))return false;
    await shares.authorize(record.executionUid,await fs.realpath(anchored(parent,'')),'write');
    const workspace=await openDirectoryAt(parent,workspaceName,DIRECTORY_FLAGS).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(!workspace)return true;
    handles.push(workspace);
    const ws=await workspace.stat();if(!sameIdentity(ws,record.workspace)||ws.uid!==process.geteuid()||(ws.mode&0o7777)!==0o700)return false;
    const name='.pb-publish-'+runId;
    const stat=await fs.lstat(anchored(workspace,name)).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(stat){
      if(!stat.isDirectory()||stat.uid!==process.geteuid()||(stat.mode&0o7777)!==0o700)return false;
      if(record.payload){if(!sameIdentity(stat,record.payload))return false;await fs.rm(anchored(workspace,name),{recursive:true,force:true});}
      else await fs.rmdir(anchored(workspace,name));
    }
    return legacy||await removeEmptyWorkspace(parent,workspaceName,workspace);
  }catch{return false;}
  finally{for(const handle of handles.reverse())await handle.close();}
}

export async function publishRestore(rootPath, relative, restoredPath, authorize, {
  publishPath = fileURLToPath(new URL('./bin/pb-publish', import.meta.url)),
  signal,
  publication,
} = {}) {
  let root;
  let parent;
  let source;
  let destination;
  let privateParent;
  let cleanName;
  let session;
  let publicationParent;
  let published = false;
  try {
    requirePlatformAndAuthorization(authorize);
    assertRelative(relative);
    if (relative.split('/').some(part => part === '.proxmox-backup-restore' || part.startsWith('.proxmox-backup-restore-'))) throw failure('invalid_path');
    const parts = relative.split('/');
    const name = parts.pop();
    root = await openAbsoluteDirectory(rootPath);
    parent = await walkDirectory(root, parts.join('/'));
    await authorizeHandle(parent, 'write', authorize);
    // This check is only an early rejection. Atomic RENAME_NOREPLACE below
    // remains the authority if any competing entry appears after this point.
    const existing = await fs.lstat(anchored(parent, name)).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing) throw failure('target_exists');
    source = await openAbsoluteDirectory(restoredPath);
    await authorizeHandle(source, 'read', authorize);
    privateParent = await openAbsoluteDirectory(path.dirname(restoredPath));
    const privateStat = await privateParent.stat();
    if ((privateStat.mode & 0o077) !== 0 || privateStat.uid !== process.geteuid()) throw failure('unsafe_path');
    cleanName = `.pb-publish-${publication?.runId??randomUUID()}`;
    if(publication&&!/^[A-Za-z0-9_-]{1,128}$/.test(publication.runId))throw failure('unsafe_path');
    publicationParent = privateParent;
    if (privateStat.dev !== (await parent.stat()).dev) {
      session = await publisherSession(publishPath, privateParent, parent, cleanName, name);
      publicationParent = session.workspace;
    }
    async function preparePublication() {
      // New payloads are created only inside a pinned private parent. Shared
      // workspace names and competing final destinations are never chmodded.
      let journal;
      if(session&&publication){
        const ancestors=[],verified=await walkDirectory(root,parts.join('/'),ancestors);
        try{if(!sameIdentity(await verified.stat(),identityOf(await parent.stat())))throw failure('unsafe_path');}finally{await verified.close();}
        journal={version:2,workspaceName:session.workspaceName,ancestors,runId:publication.runId,shareId:publication.shareId,executionUid:publication.executionUid,parent:parts.join('/'),root:identityOf(await root.stat()),parentIdentity:identityOf(await parent.stat()),workspace:identityOf(await publicationParent.stat())};
        await savePublication(publication.workRoot,journal);
      }
      destination = await createDirectory(publicationParent, cleanName);
      if(journal)await savePublication(publication.workRoot,{...journal,payload:identityOf(await destination.stat())});
      const count = { files: 0, bytes: 0, entries: 0 };
      await copyDirectory(source, destination, authorize, count, signal);
      if(signal?.aborted)throw failure('operation_interrupted');
      await authorizeHandle(parent, 'write', authorize);
      return count;
    }
    let count = await preparePublication();
    if (session) await session.publish();
    else {
      try { await atomicPublish(publishPath, privateParent, cleanName, parent, name); }
      catch (error) {
        if (error.code !== 'cross_filesystem') throw error;
        // Equal device IDs do not guarantee rename compatibility (e.g. fnOS
        // application/user directory boundaries). EXDEV proves no publication
        // happened: retry only through the existing target-private protocol.
        const previous = destination;
        destination = undefined;
        await previous.close();
        await fs.rm(anchored(privateParent, cleanName), { recursive: true, force: true });
        if(signal?.aborted)throw failure('operation_interrupted');
        await authorizeHandle(parent, 'write', authorize);
        session = await publisherSession(publishPath, privateParent, parent, cleanName, name);
        publicationParent = session.workspace;
        count = await preparePublication();
        await session.publish();
      }
    }
    published = true;
    return { files: count.files, bytes: count.bytes };
  } catch (error) {
    throw sanitize(error);
  } finally {
    try {
      // Reap the helper before cleanup: an unacknowledged rename must never
      // race recursive cleanup of the payload that might already be published.
      if (session) await session.stop();
      if (publicationParent && destination && cleanName && !published) {
        // Cleanup is confined to private staging and must not mask the original
        // sanitized failure. The caller also owns this staging lifecycle.
        await fs.rm(anchored(publicationParent, cleanName), { recursive: true, force: true }).catch(() => {});
      }
      if (session?.workspace) await removeEmptyWorkspace(parent,session.workspaceName,session.workspace);
    } finally {
      for (const handle of [destination, source, session?.workspace, privateParent, parent, root]) if (handle) await handle.close();
    }
  }
}
