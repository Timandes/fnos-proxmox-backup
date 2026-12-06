import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {isIP} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const id = /^[a-z0-9][a-z0-9_.-]{0,31}$/i;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const fields = new Set(['host', 'port', 'datastore', 'namespace', 'tokenId', 'secret', 'fingerprint']);
const matches = (v, pattern) => typeof v === 'string' && pattern.test(v);
const token = /^[a-z0-9_][a-z0-9_.-]{0,63}@[a-z][a-z0-9_.-]{0,31}![a-z0-9_][a-z0-9_.-]{0,63}$/i;

export function parseConnection(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.has(key))) return;
  const {host, port, datastore, namespace, tokenId, secret, fingerprint = ''} = body;
  if (typeof host !== 'string' || host.length > 253 || !(isIP(host) || host.split('.').every(part => label.test(part)))) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !matches(datastore, id)) return;
  if (typeof namespace !== 'string' || namespace.split('/').length > 7 || !namespace.split('/').every(part => id.test(part))) return;
  if (!matches(tokenId, token) || !matches(secret, /^[!-~]{1,256}$/)) return;
  if (fingerprint !== '' && !matches(fingerprint, /^(?:[a-f0-9]{2}:){31}[a-f0-9]{2}$/i)) return;
  const endpoint = isIP(host) === 6 ? '[' + host + ']' : host;
  return {repository: tokenId + '@' + endpoint + ':' + port + ':' + datastore, namespace, secret, fingerprint};
}

export async function testConnection(cliPath, {repository, namespace, secret, fingerprint}, signal, timeout = 15000) {
  const home = await mkdtemp(join(tmpdir(), 'proxmox-backup-connection-'));
  try {
    const config = join(home, 'config');
    const cache = join(home, 'cache');
    await Promise.all([mkdir(config, {mode: 0o700}), mkdir(cache, {mode: 0o700})]);
    if (signal.aborted) return 'connection_failed';
    return await new Promise((resolve) => {
      const env = {LC_ALL: 'C', HOME: home, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: cache, PBS_PASSWORD_FD: '3'};
      if (fingerprint) env.PBS_FINGERPRINT = fingerprint.toLowerCase();
      const child = spawn(cliPath, ['list', '--repository', repository, '--ns', namespace, '--output-format', 'json'], {
        shell: false, env, stdio: ['ignore', 'pipe', 'ignore', 'pipe'],
      });
      let state, size = 0;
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
      child.stdio[3].on('error', () => stop('connection_failed'));
      child.stdio[3].end(secret + '\n');
      child.once('close', (code) => {
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
        if (state || code !== 0) return resolve(state ?? 'connection_failed');
        try {
          return resolve(Array.isArray(JSON.parse(Buffer.concat(chunks))) ? 'connected' : 'connection_failed');
        } catch {
          return resolve('connection_failed');
        }
      });
    });
  } finally {
    await rm(home, {recursive: true, force: true});
  }
}
