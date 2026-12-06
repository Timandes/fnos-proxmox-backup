import {createCipheriv, createDecipheriv, randomBytes, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdir, open, realpath, rename, rm} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {parseConnection} from './proxmox-backup-connection.mjs';
import {assertRelative} from './proxmox-backup-files.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const connectionFields = ['host', 'port', 'datastore', 'namespace', 'authMethod', 'tokenId', 'fingerprint'];
const unavailable = () => Object.assign(new Error('credential_unavailable'), {code: 'credential_unavailable', status: 503});
const scopeUnverified = () => Object.assign(new Error('token_scope_unverified'), {code: 'token_scope_unverified', status: 403});
const plainObject = value => value && typeof value === 'object' && !Array.isArray(value);

function normalizeBinding(value) {
  if (!plainObject(value) || !uuid.test(value.taskId) || !Number.isSafeInteger(value.ownerUid) || value.ownerUid < 0 ||
      typeof value.shareId !== 'string' || !value.shareId || value.shareId.length > 256 || /[\x00-\x1f\x7f]/.test(value.shareId) ||
      typeof value.backupId !== 'string' || !/^[a-z0-9_.-]{1,100}$/i.test(value.backupId)) throw unavailable();
  const source = assertRelative(value.source, {allowEmpty: true});
  if (!plainObject(value.connection) || value.connection.authMethod !== 'token' || !value.connection.namespace) throw scopeUnverified();
  if (Object.keys(value.connection).some(field => !connectionFields.includes(field)) ||
      !parseConnection({...value.connection, secret: 'validation-only'})) throw unavailable();
  const {host, port, datastore, namespace, tokenId, fingerprint = ''} = value.connection;
  return {taskId: value.taskId, ownerUid: value.ownerUid, shareId: value.shareId, source, backupId: value.backupId,
    connection: {host, port, datastore, namespace, authMethod: 'token', tokenId, fingerprint}};
}

function privateStat(stat, directory) {
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) || stat.uid !== process.geteuid?.() ||
      (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)) throw unavailable();
}

function decode(value, length) {
  if (typeof value !== 'string' || value.length > 1024) throw unavailable();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || (length !== undefined && bytes.length !== length)) throw unavailable();
  return bytes;
}

// No production key source is supplied by this module. The caller must integrate
// an independently protected backend service. No file, environment, argv, or
// automatically generated persistent master-key fallback is accepted here.
// keyProvider must return a fresh caller-owned Buffer, which is erased after
// each acquisition; the provider retains its independent protected master key.
// Scope verification must be authoritative and repeated; a client assertion or
// token name is not evidence of dedicated, minimal PBS permissions.
export function createCredentialVault({stateDir, keyProvider, verifyTokenScope} = {}) {
  const configured = () => typeof keyProvider === 'function' && typeof verifyTokenScope === 'function';
  async function withKey(action) {
    let key, provided;
    try {
      if (typeof keyProvider !== 'function') throw unavailable();
      provided = await keyProvider();
      if (!Buffer.isBuffer(provided) || provided.length !== 32) throw unavailable();
      key = Buffer.from(provided);
      return await action(key);
    } catch { throw unavailable(); }
    finally { key?.fill(0); if (Buffer.isBuffer(provided)) provided.fill(0); }
  }
  async function verify(binding, secret) {
    try {
      if (typeof verifyTokenScope !== 'function' || await verifyTokenScope({binding: structuredClone(binding), secret}) !== true) throw scopeUnverified();
    } catch { throw scopeUnverified(); }
  }
  async function directory(action) {
    let handle, parent;
    try {
      if (typeof stateDir !== 'string' || !isAbsolute(stateDir)) throw unavailable();
      const parts = stateDir.slice(1).split('/');
      if (parts.some(part => !part || part === '.' || part === '..' || /[\x00-\x1f\x7f]/.test(part))) throw unavailable();
      const parentFlags = (process.platform === 'linux' ? 0x200000 : constants.O_RDONLY) | constants.O_DIRECTORY | constants.O_NOFOLLOW;
      parent = await open('/', parentFlags);
      let portablePath = '/';
      const anchored = handle => process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : portablePath;
      // Check every ancestor without following user-controlled symlinks. Linux
      // O_PATH descriptors require only search permission on protected parents.
      for (const part of parts.slice(0, -1)) {
        const path = join(anchored(parent), part), next = await open(path, parentFlags);
        await parent.close(); parent = next; portablePath = join(portablePath, part);
      }
      const path = join(anchored(parent), parts.at(-1));
      let created = false;
      try {await mkdir(path, {mode: 0o700}); created = true;} catch (error) {if (error.code !== 'EEXIST') throw error;}
      handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (created) await handle.chmod(0o700);
      privateStat(await handle.stat(), true);
      // Linux production paths are anchored to a pinned descriptor so moving
      // the directory cannot redirect vault IO. The portable path serves only
      // isolated tests; the gateway's workflow itself requires Linux.
      return await action(process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : await realpath(stateDir));
    } catch (error) {if (error.code === 'token_scope_unverified') throw scopeUnverified(); throw unavailable();}
    finally {await handle?.close().catch(() => {}); await parent?.close().catch(() => {});}
  }
  async function protect(action) {
    try {return await action();}
    catch (error) {throw error.code === 'token_scope_unverified' ? scopeUnverified() : unavailable();}
  }
  return {
    async capabilities() {
      if (!configured()) return {available: false};
      try {return await withKey(async () => ({available: true}));} catch {return {available: false};}
    },
    async put(value, secret) {
      return protect(async () => {
        if (typeof keyProvider !== 'function') throw unavailable();
        const binding = normalizeBinding(value);
        if (!parseConnection({...binding.connection, secret})) throw unavailable();
        await verify(binding, secret);
        const envelope = await withKey(async key => {
          const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
          cipher.setAAD(Buffer.from(JSON.stringify(binding)));
          const plaintext = Buffer.from(secret);
          try {
            const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
            return JSON.stringify({version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64')});
          } finally {plaintext.fill(0);}
        });
        await directory(async root => {
          const temporary = join(root, randomUUID() + '.tmp');
          let handle;
          try {
            handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            await handle.chmod(0o600); privateStat(await handle.stat(), false);
            await handle.writeFile(envelope); await handle.sync(); await handle.close(); handle = undefined;
            await rename(temporary, join(root, binding.taskId + '.json'));
          } finally {await handle?.close().catch(() => {}); await rm(temporary, {force: true}).catch(() => {});}
        });
      });
    },
    async get(value) {
      return protect(async () => {
        if (typeof keyProvider !== 'function') throw unavailable();
        const binding = normalizeBinding(value);
        const envelope = await directory(async root => {
          const handle = await open(join(root, binding.taskId + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = await handle.stat(); privateStat(stat, false);
            if (stat.size > 4096) throw unavailable();
            const bytes = Buffer.alloc(4097), {bytesRead} = await handle.read(bytes, 0, bytes.length, 0);
            if (bytesRead > 4096) throw unavailable();
            return JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
          } finally {await handle.close();}
        });
        if (!plainObject(envelope) || Object.keys(envelope).sort().join(',') !== 'ciphertext,iv,tag,version' || envelope.version !== 1) throw unavailable();
        const secret = await withKey(async key => {
          const decipher = createDecipheriv('aes-256-gcm', key, decode(envelope.iv, 12));
          decipher.setAAD(Buffer.from(JSON.stringify(binding))); decipher.setAuthTag(decode(envelope.tag, 16));
          const plaintext = Buffer.concat([decipher.update(decode(envelope.ciphertext)), decipher.final()]);
          try {
            const result = plaintext.toString('utf8');
            if (!parseConnection({...binding.connection, secret: result})) throw unavailable();
            return result;
          } finally {plaintext.fill(0);}
        });
        await verify(binding, secret);
        return secret;
      });
    },
    async remove(taskId) {
      return protect(async () => {
        if (!uuid.test(taskId)) throw unavailable();
        await directory(root => rm(join(root, taskId + '.json'), {force: true}));
      });
    },
  };
}
