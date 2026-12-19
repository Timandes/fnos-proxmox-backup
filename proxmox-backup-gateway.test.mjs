import {test as nativeTest} from 'node:test';
const test=(name,fn)=>nativeTest(name,{skip:process.platform!=='linux'?'Gateway query supervisor integration requires Linux':false},fn);
import assert from 'node:assert/strict';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createGatewayApp} from './proxmox-backup-gateway.mjs';

const base = '/app/proxmox-backup';
const admin = ['X-Trim-Userid', '1000', 'X-Trim-Isadmin', 'true'];
const version = base + '/api/status';
const valid = 'printf \'%s\\n\' \'{"client":{"version":"4.0","release":"11","repoid":"example-source-revision"}}\'';

async function fixture(t, script, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pb-tdd-'));
  const cliPath = join(dir, 'proxmox-backup-client');
  if (script !== null) await writeFile(cliPath, '#!/bin/sh\n' + script + '\n', { mode: options.mode ?? 0o700 });
  const app=createGatewayApp({cliPath,stateDir:join(dir,'state'),timeout:options.timeout});
  const server=createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await app.locals.workflow.close();
    await rm(dir, {recursive: true, force: true});
  });
  return (path, headers = admin, method = 'GET', body) => new Promise((resolve, reject) => {
    const req = request({hostname: '127.0.0.1', port: server.address().port, path, method, headers: ['Host', 'localhost', ...headers]}, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()}));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('gate rejects anonymous, malformed, duplicate and non-admin identity', async (t) => {
  const http = await fixture(t, valid);
  assert.equal((await http(version, [])).status, 401);
  assert.equal((await http(version, ['X-Trim-Userid', '1e3', 'X-Trim-Isadmin', 'true'])).status, 401);
  assert.equal((await http(version, [...admin, 'X-Trim-Userid', '1001'])).status, 401);
  assert.equal((await http(version, ['X-Trim-Userid', '1000', 'X-Trim-Isadmin', 'false'])).status, 403);
  assert.equal((await http(version, ['X-Trim-Userid', '1000', 'X-Trim-Isadmin', 'TRUE'])).status, 401);
  assert.equal((await http(version, ['X-Trim-Userid', '1000'])).status, 401);
});

test('admin gets local-only CLI version, with a fixed argv and no inherited PBS credentials', async (t) => {
  const prior = process.env.PBS_REPOSITORY;
  process.env.PBS_REPOSITORY = 'never-sent.invalid:backup';
  t.after(() => { if (prior === undefined) delete process.env.PBS_REPOSITORY; else process.env.PBS_REPOSITORY = prior; });
  const http = await fixture(t, '[ "$#" = 3 ] && [ "$1" = version ] && [ "$2" = --output-format ] && [ "$3" = json ] && [ -z "${PBS_REPOSITORY+x}" ] || exit 41\n' + valid);
  const res = await http(version + '?repository=ignored');
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(res.body), {cli: {state: 'ready', version: '4.0.11'}});
});

test('missing executable and filesystem permission denied have separate diagnostics', async (t) => {
  const missing = await fixture(t, null);
  const denied = await fixture(t, valid, {mode: 0o600});
  assert.deepEqual(JSON.parse((await missing(version)).body), {cli: {state: 'missing'}});
  assert.deepEqual(JSON.parse((await denied(version)).body), {cli: {state: 'not-executable'}});
});

test('other versions are visible but not called ready; malformed output and stderr are not exposed', async (t) => {
  const newer = await fixture(t, valid.replace('4.0','4.1'));
  const broken = await fixture(t, 'printf "%s\\n" "confidential fixture"; echo "private stderr" >&2');
  const failed = await fixture(t, 'echo "private stderr" >&2; exit 3');
  assert.deepEqual(JSON.parse((await newer(version)).body), {cli: {state: 'unsupported', version: '4.1.11'}});
  for (const http of [broken, failed]) assert.deepEqual(JSON.parse((await http(version)).body), {cli: {state: 'failed'}});
});

test('a stuck or noisy CLI is bounded without returning its raw output', async (t) => {
  const stuck = await fixture(t, 'while :; do :; done', {timeout: 80});
  const noisy = await fixture(t, 'while :; do printf "confidential fixture\\n"; done');
  assert.deepEqual(JSON.parse((await stuck(version)).body), {cli: {state: 'timeout'}});
  assert.deepEqual(JSON.parse((await noisy(version)).body), {cli: {state: 'failed'}});
});

test('gateway redirects to the trailing slash, serves built assets, and does not expose demo or command routes', async (t) => {
  const http = await fixture(t, valid);
  const redirect = await http(base);
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.location, base + '/');
  const home = await http(base + '/');
  assert.equal(home.status, 200);
  const asset = home.body.match(/src="\.\/(assets\/[^"]+)"/)?.[1];
  assert.ok(asset);
  const bundle = await http(base + '/' + asset);
  assert.equal(bundle.status, 200);
  assert.match(bundle.body, /CLI 版本探测/);
  assert.doesNotMatch(bundle.body, /模拟备份完成/);
  assert.equal((await http('/api/status')).status, 404);
  assert.equal((await http(base + '/api/backup', admin, 'POST')).status, 404);
  assert.equal((await http(version, admin, 'POST')).status, 404);
});

const connection = base + '/api/targets';
const sameOrigin = ['Content-Type', 'application/json', 'Sec-Fetch-Site', 'same-origin', 'Origin', 'https://nas.example.com'];
const input = {host: 'backup.example.com', port: 8007, datastore: 'store', namespace: 'team/test', tokenId: 'tester@pbs!gui', secret: 'fixture-only-secret'};
const probe = async (http, body = input, headers = [...admin, ...sameOrigin]) => {
 const created=await http(connection,headers,'POST',JSON.stringify({name:'Repository',...body}));
 if(created.status!==201)return created;
 const {target}=JSON.parse(created.body);
 return http(connection+'/'+target.id+'/test',headers,'POST',JSON.stringify({expectedRevision:target.revision}));
};

test('connection test lists only the exact namespace; passes token secret via fd, not args or inherited env', async (t) => {
  const http = await fixture(t, [
    'if [ "$1" = version ]; then ' + valid + '; exit; fi',
    '[ "$#" = 7 ] && [ "$1" = list ] && [ "$2" = --repository ] && [ "$3" = "tester@pbs!gui@backup.example.com:8007:store" ] && [ "$4" = --ns ] && [ "$5" = team/test ] && [ "$6" = --output-format ] && [ "$7" = json ] || exit 1',
    '[ "$PBS_PASSWORD_FD" = 3 ] && [ -z "${PBS_PASSWORD+x}" ] && [ -d "$XDG_CACHE_HOME" ] && [ -d "$XDG_CONFIG_HOME" ] || exit 2',
    'IFS= read -r secret <&3 && [ "$secret" = fixture-only-secret ] || exit 3',
    'printf \'[]\\n\'',
  ].join('\n'));
  const res = await probe(http);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(res.body), {state: 'connected'});
});

test('requires admin, same-origin browser POST and validated explicitly scoped fields', async (t) => {
  const http = await fixture(t, valid);
  assert.equal((await probe(http, input, sameOrigin)).status, 401);
  assert.equal((await probe(http, input, [...admin, ...sameOrigin.slice(0, 2)])).status, 403);
  assert.equal((await probe(http, input, [...admin, ...sameOrigin.map(v => v === 'same-origin' ? 'same-site' : v)])).status, 403);
  assert.equal((await probe(http, input, [...admin, ...sameOrigin.map(v => v === 'https://nas.example.com' ? 'null' : v)])).status, 403);
  for (const fields of [{namespace: 'x//y'}, {host: 'https://backup.example.com'}, {port: 65536}, {datastore: '--x'}, {tokenId: 'root@pam'}, {secret: 'x\ny'}, {fingerprint: '01'}]) {
    assert.deepEqual(JSON.parse((await probe(http, {...input, ...fields})).body), {error: 'invalid_connection'});
  }
});

test('does not report connection for a failed list or leak CLI output', async (t) => {
  const http = await fixture(t, 'if [ "$1" = version ]; then ' + valid + '; exit; fi\necho fixture-only-secret >&2; printf \'[]\\n\'; exit 1');
  const res = await probe(http);
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(res.body), {state: 'connection_failed'});
});

test('blank namespace queries PBS root without --ns; PBS password and fingerprint use the pinned CLI credential interface', async (t) => {
  const http = await fixture(t, [
    'if [ "$1" = version ]; then ' + valid + '; exit; fi',
    '[ "$#" = 5 ] && [ "$1" = list ] && [ "$2" = --repository ] && [ "$3" = "tester@pbs@backup.example.com:8007:store" ] && [ "$4" = --output-format ] && [ "$5" = json ] || exit 1',
    '[ "$PBS_PASSWORD_FD" = 3 ] && [ -z "${PBS_PASSWORD+x}" ] && [ "${#PBS_FINGERPRINT}" = 95 ] || exit 2',
    'IFS= read -r secret <&3 && [ "$secret" = "fixture pass word" ] || exit 3',
    "printf '[]\\n'",
  ].join('\n'));
  const {tokenId, ...rest} = input;
  const res = await probe(http, {...rest, authMethod:'password', username:'tester@pbs', namespace:'', secret:'fixture pass word', fingerprint:'AB:'.repeat(31)+'CD'});
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {state:'connected'});
  assert.equal((await probe(http, {...input, authMethod:'password', username:'tester@pbs'})).status, 400);
});

test('classified diagnostics never include arbitrary CLI stderr, credentials or backup metadata', async (t) => {
  for (const [line,detail] of [
    ['certificate verify failed: certificate has expired', 'certificate_expired'],
    ['error: fingerprint not verified', 'certificate_untrusted'],
    ['Error: HTTP 401 Unauthorized', 'authentication_failed'],
    ['Error: HTTP 403 Forbidden', 'permission_denied'],
    ['Error: ENOENT: No such file or directory', 'resource_not_found'],
    ['unable to resolve host:', 'network_error'],
  ]) {
    const http = await fixture(t, 'if [ "$1" = version ]; then ' + valid + '; exit; fi\necho "private-extra fixture-only-secret ' + line + '" >&2; exit 255');
    const response = await probe(http);
    assert.equal(response.status, 502);
    assert.deepEqual(JSON.parse(response.body), {state:'connection_failed',detail});
  }
});
