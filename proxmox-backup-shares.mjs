import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

const RESPONSE_LIMIT = 64 * 1024;
const REQUEST_TIMEOUT_MS = 2500;

function denied() {
  return Object.assign(new Error('authorization_required'), { code: 'authorization_required', status: 403 });
}

function unavailable() {
  return Object.assign(new Error('authorization_unavailable'), { code: 'authorization_unavailable', status: 503 });
}

function checkedUid(uid) {
  if (!((typeof uid === 'string' && /^(0|[1-9][0-9]*)$/.test(uid)) || typeof uid === 'number') ||
      !Number.isSafeInteger(Number(uid)) || Number(uid) < 0) throw denied();
  return Number(uid);
}

function canonical(value) {
  return typeof value === 'string' && value !== '/' && value.startsWith('/') &&
    !/[\x00-\x1f\x7f]/.test(value) && path.posix.normalize(value) === value && !value.endsWith('/');
}

function permission(access) {
  if (access === 'read') return 'readable';
  if (access === 'write') return 'writable';
  throw denied();
}

/** No grants or credentials are cached; fnOS remains the authority on every operation. */
export function createShareProvider({
  socketPath = '/var/run/trim_open_gateway_apiscope.socket',
  getToken = () => process.env.TRIM_API_TOKEN,
  declaredPaths = () => (process.env.TRIM_DATA_SHARE_PATHS ?? '').split(':').filter(Boolean),
} = {}) {
  async function call(req, data) {
    let token;
    try { token = getToken(); } catch { throw unavailable(); }
    if (typeof token !== 'string' || !token || /[\r\n]/.test(token)) throw unavailable();
    const body = JSON.stringify({ reqId: randomUUID(), req, appName: 'proxmox-backup', data });
    return new Promise((resolve, reject) => {
      let request;
      let finished = false;
      const timer = setTimeout(fail, REQUEST_TIMEOUT_MS);
      function fail() {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        request?.destroy();
        reject(unavailable());
      }
      try {
        request = http.request({
          socketPath, path: '/api/v1/trimapp', method: 'POST', agent: false,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${token}` },
        }, response => {
          if (response.statusCode !== 200) { fail(); return; }
          const chunks = [];
          let bytes = 0;
          response.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > RESPONSE_LIMIT) { fail(); return; }
            chunks.push(chunk);
          });
          response.once('error', fail);
          response.once('aborted', fail);
          response.once('end', () => {
            if (finished) return;
            try {
              const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (!result || typeof result !== 'object' || result.code !== 0) { fail(); return; }
              finished = true;
              clearTimeout(timer);
              resolve(result.data);
            } catch { fail(); }
          });
        });
        request.once('error', fail);
        request.end(body);
      } catch { fail(); }
    });
  }

  async function acl(uid, target) {
    const records = await call('trim.file.checkUserACL', { uid, path: target });
    // A response must contain one complete record for this exact path. Missing,
    // ambiguous or malformed records cannot grant either permission.
    if (!Array.isArray(records) || records.length !== 1) return { readable: false, writable: false };
    const record = records[0];
    if (!record || record.path !== target ||
        !['readable', 'writable', 'deletable'].every(key => typeof record[key] === 'boolean')) {
      return { readable: false, writable: false };
    }
    return { readable: record.readable, writable: record.writable };
  }

  async function list(uid) {
    uid = checkedUid(uid);
    const data = await call('trim.file.getSharedAccessibleFolders', {});
    let declared;
    try { declared = declaredPaths(); } catch { throw unavailable(); }
    if (!data || !Array.isArray(data.paths) || !Array.isArray(declared)) throw unavailable();
    const roots = [...new Set([...data.paths, ...declared])];
    if (!roots.every(canonical)) throw unavailable();
    const shares = [];
    for (const root of roots) {
      const permissions = await acl(uid, root);
      if (permissions.readable || permissions.writable) {
        shares.push({
          id: `share-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`,
          label: path.posix.basename(root), path: root, ...permissions,
        });
      }
    }
    return shares;
  }

  async function resolve(uid, id, access) {
    const key = permission(access);
    const share = (await list(uid)).find(candidate => candidate.id === id);
    if (!share || !share[key]) throw denied();
    return share;
  }

  async function authorize(uid, target, access) {
    uid = checkedUid(uid);
    const key = permission(access);
    if (!canonical(target)) throw denied();
    const shares = await list(uid);
    if (!shares.some(share => share[key] && (target === share.path || target.startsWith(`${share.path}/`)))) throw denied();
    if (!(await acl(uid, target))[key]) throw denied();
    return true;
  }

  return { list, resolve, authorize };
}
