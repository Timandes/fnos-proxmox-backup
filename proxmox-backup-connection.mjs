import {spawnCli} from './proxmox-backup-process.mjs';
import {chmod, mkdir, mkdtemp, rm} from 'node:fs/promises';
import {isIP} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const id = /^[a-z0-9][a-z0-9_.-]{0,31}$/i;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const fields = new Set(['host', 'port', 'datastore', 'namespace', 'tokenId', 'authMethod', 'username', 'secret', 'fingerprint']);
const matches = (v, pattern) => typeof v === 'string' && pattern.test(v);
const user = /^[a-z0-9_][a-z0-9_.-]{0,63}@[a-z][a-z0-9_.-]{0,31}$/i;
const token = /^[a-z0-9_][a-z0-9_.-]{0,63}@[a-z][a-z0-9_.-]{0,31}![a-z0-9_][a-z0-9_.-]{0,63}$/i;

export function parseConnection(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.has(key))) return;
  const {host, port, datastore, namespace = '', tokenId, username, authMethod = 'token', secret, fingerprint = ''} = body;
  if (typeof host !== 'string' || host.length > 253 || !(isIP(host) || host.split('.').every(part => label.test(part)))) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !matches(datastore, id)) return;
  if (typeof namespace !== 'string' || (namespace !== '' && (namespace.split('/').length > 7 || !namespace.split('/').every(part => id.test(part))))) return;
  if (authMethod === 'token') {
    if (username !== undefined || !matches(tokenId, token) || !matches(secret, /^[!-~]{1,256}$/)) return;
  } else if (authMethod === 'password') {
    if (tokenId !== undefined || !matches(username, user) || !matches(secret, /^[^\x00-\x1f\x7f]{1,256}$/u)) return;
  } else return;
  if (fingerprint !== '' && !matches(fingerprint, /^(?:[a-f0-9]{2}:){31}[a-f0-9]{2}$/i)) return;
  const endpoint = isIP(host) === 6 ? '[' + host + ']' : host;
  return {repository: (authMethod === 'token' ? tokenId : username) + '@' + endpoint + ':' + port + ':' + datastore, namespace, secret, fingerprint};
}

// Never return the subprocess text: only choose a stable category from it.
function failureDetail(stderr) {
  const rules = [
    ['certificate_expired', /certificate has expired|certificate expired|cert_has_expired/i],
    ['certificate_mismatch', /fingerprint.*(?:mismatch|does not match|did not match|wrong)|(?:wrong|mismatched) fingerprint/i],
    ['certificate_untrusted', /fingerprint|certificate|self.signed/i],
    ['permission_denied', /\b403\b|\bforbidden\b|permission check failed/i],
    ['authentication_failed', /\b401\b|\bunauthorized\b|authentication failed|invalid credentials/i],
    ['resource_not_found', /\b404\b|\bENOENT\b|no such file|(?:namespace|datastore).*(?:not found|does not exist)/i],
    ['network_error', /connection refused|connection reset|timed? out|unable to resolve|failed to lookup|network is unreachable|dns error/i],
  ];
  return rules.find(([, pattern]) => pattern.test(stderr))?.[0];
}

export async function testConnection(cliPath, {repository, namespace, secret, fingerprint}, signal, timeout = 15000, tempDir = tmpdir()) {
  const home = await mkdtemp(join(tempDir, 'proxmox-backup-connection-'));
  try {
    // The gateway's socket umask (0177) also strips directory traversal bits.
    // Restore owner-only access on these fresh private directories, not globally.
    await chmod(home, 0o700);
    const config = join(home, 'config');
    const cache = join(home, 'cache');
    for (const path of [config, cache]) {
      await mkdir(path, {mode: 0o700});
      await chmod(path, 0o700);
    }
    if (signal.aborted) return {state:'connection_failed'};
    return await new Promise((resolve) => {
      const env = {LC_ALL: 'C', HOME: home, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: cache, PBS_PASSWORD_FD: '3'};
      if (fingerprint) env.PBS_FINGERPRINT = fingerprint.toLowerCase();
      const child = spawnCli(cliPath, ['list', '--repository', repository, ...(namespace ? ['--ns', namespace] : []), '--output-format', 'json'], {
        shell: false, env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      });
      let state, size = 0, errSize = 0;
      const errors = [];
      const chunks = [];
      const stop = (reason) => {
        state ??= reason;
        child.kill('SIGKILL');
      };
      const abort = () => stop('connection_failed');
      signal.addEventListener('abort', abort, {once: true});
      const deadline = setTimeout(() => stop('connection_timeout'), timeout);
      child.once('error', () => { state ??= 'connection_failed'; });
      child.stdout.on('data', (data) => {
        size += data.length;
        if (size > 2 * 1024 * 1024) stop('connection_failed');
        else chunks.push(data);
      });
      child.stderr.on('data', (data) => {
        const remaining = 16384 - errSize;
        if (remaining > 0) {
          const clipped = data.subarray(0, remaining);
          errors.push(clipped);
          errSize += clipped.length;
        }
      });
      // A child can exit before reading FD 3; retain its actual diagnostic.
      child.stdio[3].on('error', () => {});
      child.stdio[3].end(secret + '\n');
      child.once('close', (code) => {
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
        if (state || code !== 0) {
          const detail = !state ? failureDetail(Buffer.concat(errors).toString()) : undefined;
          return resolve({state: state ?? 'connection_failed', ...(detail ? {detail} : {})});
        }
        try {
          return resolve({state: Array.isArray(JSON.parse(Buffer.concat(chunks))) ? 'connected' : 'connection_failed'});
        } catch {
          return resolve({state:'connection_failed'});
        }
      });
    });
  } finally {
    await rm(home, {recursive: true, force: true});
  }
}
