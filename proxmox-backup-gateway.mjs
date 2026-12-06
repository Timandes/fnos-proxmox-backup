import express from 'express';
import {execFile} from 'node:child_process';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const PB_PREFIX = '/app/proxmox-backup';
const PB_CLI_PATH = '/var/apps/cn.timandes.fnos.pbs-cli/target/bin/proxmox-backup-client';
const PB_SOCKET_NAME = 'proxmox-backup.sock';
const PB_DIST = fileURLToPath(new URL('./dist-fnos', import.meta.url));

function singleHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function requireAdmin(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const uid = singleHeader(req, 'x-trim-userid');
  const admin = singleHeader(req, 'x-trim-isadmin');
  if (!/^(0|[1-9][0-9]{0,9})$/.test(uid ?? '') || Number(uid) > 0xfffffffe ||
      (admin !== 'true' && admin !== 'false')) {
    return res.status(401).json({error: 'invalid_gateway_identity'});
  }
  if (admin !== 'true') return res.status(403).json({error: 'administrator_required'});
  next();
}

function localVersion(cliPath, timeout) {
  return new Promise((resolve) => {
    execFile(cliPath, ['version', '--output-format', 'json'], {
      shell: false, env: {LC_ALL: 'C'}, timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024,
    }, (error, stdout) => {
      if (error) {
        if (error.code === 'ENOENT') return resolve({state: 'missing'});
        if (error.code === 'EACCES') return resolve({state: 'not-executable'});
        if (!error.code && error.signal === 'SIGKILL' && error.killed) return resolve({state: 'timeout'});
        return resolve({state: 'failed'});
      }
      try {
        const {client} = JSON.parse(stdout);
        const {version: majorMinor, release: patch} = client;
        if (typeof majorMinor !== 'string' || !/^\d{1,4}\.\d{1,4}$/.test(majorMinor) ||
            typeof patch !== 'string' || !/^\d{1,8}$/.test(patch)) {
          return resolve({state: 'failed'});
        }
        // Proxmox encodes major.minor and patch separately; the Debian revision is not reported.
        const version = majorMinor + '.' + patch;
        const state = version === '4.0.11' ? 'ready' : 'unsupported';
        return resolve({state, version});
      } catch {
        return resolve({state: 'failed'});
      }
    });
  });
}

export function createGatewayApp({cliPath = PB_CLI_PATH, timeout = 2500} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.enable('case sensitive routing');
  app.enable('strict routing');

  app.use(PB_PREFIX, requireAdmin);
  app.get(PB_PREFIX, (_req, res) => res.redirect(308, PB_PREFIX + '/'));
  app.get(PB_PREFIX + '/api/status', async (_req, res) => {
    res.json({cli: await localVersion(cliPath, timeout)});
  });
  app.use(PB_PREFIX + '/api', (_req, res) => res.status(404).json({error: 'not_found'}));
  app.use(PB_PREFIX, express.static(PB_DIST));
  app.use((_req, res) => res.status(404).json({error: 'not_found'}));
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Only the fnOS service entry point opens the socket. The HTTP factory is used by local tests.
  const target = process.env.TRIM_APPDEST;
  if (process.getuid?.() === 0 || !target || !isAbsolute(target)) {
    console.error('Run the gateway as the fnOS package user with an absolute TRIM_APPDEST.');
    process.exitCode = 1;
  } else {
    // Default private until gateway-account access is verified on fnOS; never listen on TCP.
    process.umask(0o177);
    const server = createGatewayApp().listen(join(target, PB_SOCKET_NAME), (error) => {
      if (error) {
        console.error('Unable to bind the private gateway socket: ' + (error.code || 'unknown'));
        process.exitCode = 1;
      }
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
  }
}
