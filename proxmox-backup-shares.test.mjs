import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createShareProvider } from './proxmox-backup-shares.mjs';

const ROOT = '/vol1/shared/synthetic';
const OTHER = '/vol2/shared/documents';
const LEGACY_DECLARED = '/vol1/@appshare/proxmox-backup/test-data';
const SECRET = 'synthetic-api-token-never-disclose';
const required = { code: 'authorization_required', status: 403 };
const unavailable = { code: 'authorization_unavailable', status: 503 };

async function fixture(t, options = {}) {
  const socketPath = `/tmp/pb-${randomUUID().slice(0, 12)}.sock`;
  const state = {
    paths: [ROOT], token: SECRET, requests: [],
    acl: (uid, path) => ({ path, readable: uid === 1000, writable: uid === 1000, deletable: false }),
    ...options,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    state.requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
    if (state.respond) return state.respond(req, res, body);
    if (req.headers.authorization !== `Bearer ${state.token}`) {
      res.end(JSON.stringify({ code: 401, msg: SECRET }));
      return;
    }
    const data = body.req === 'trim.file.getSharedAccessibleFolders'
      ? { paths: state.paths }
      : [state.acl(body.data.uid, body.data.path)];
    res.end(JSON.stringify({ reqId: body.reqId, code: 0, msg: '', data }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(socketPath, { force: true });
  });
  return {
    state,
    provider: createShareProvider({ socketPath, getToken: () => state.token }),
  };
}

async function rejectsWithoutDisclosure(promise, expected) {
  await assert.rejects(promise, error => {
    assert.equal(error.code, expected.code);
    assert.equal(error.status, expected.status);
    const text = `${error.stack} ${JSON.stringify(error)}`;
    for (const forbidden of [SECRET, ROOT, OTHER, LEGACY_DECLARED, 'server-private-diagnostic']) assert.ok(!text.includes(forbidden));
    return true;
  });
}

test('lists only live authorized shares with deterministic IDs, deduplication and user ACLs', async t => {
  const { state, provider } = await fixture(t, { paths: [ROOT, OTHER, ROOT] });
  const shares = await provider.list('1000');
  assert.equal(shares.length, 2);
  assert.deepEqual(shares.map(({ label, path, readable, writable }) => ({ label, path, readable, writable })), [
    { label: 'synthetic', path: ROOT, readable: true, writable: true },
    { label: 'documents', path: OTHER, readable: true, writable: true },
  ]);
  assert.match(shares[0].id, /^share-[a-f0-9]{16}$/);
  assert.notEqual(shares[0].id, shares[1].id);
  assert.deepEqual((await provider.list(1000)).map(share => share.id), shares.map(share => share.id));
  assert.equal(state.requests[0].method, 'POST');
  assert.equal(state.requests[0].url, '/api/v1/trimapp');
  assert.equal(state.requests[0].body.appName, 'proxmox-backup');
  assert.ok(state.requests.every(request => request.authorization === `Bearer ${SECRET}`));
  assert.ok(state.requests.filter(request => request.body.req === 'trim.file.checkUserACL').every(request => request.body.data.uid === 1000));
  assert.deepEqual(await provider.list(1001), []);
});

test('legacy declared directories cannot grant access without live administrator authorization', async t => {
  const previous = process.env.TRIM_DATA_SHARE_PATHS;
  process.env.TRIM_DATA_SHARE_PATHS = LEGACY_DECLARED;
  t.after(() => {
    if (previous === undefined) delete process.env.TRIM_DATA_SHARE_PATHS;
    else process.env.TRIM_DATA_SHARE_PATHS = previous;
  });
  const { state, provider } = await fixture(t, { paths: [] });
  assert.deepEqual(await provider.list(1000), []);
  await rejectsWithoutDisclosure(provider.authorize(1000, LEGACY_DECLARED, 'read'), required);
  state.paths = [LEGACY_DECLARED];
  const [share] = await provider.list(1000);
  assert.equal(share.path, LEGACY_DECLARED);
  assert.equal(await provider.authorize(1000, `${LEGACY_DECLARED}/source`, 'read'), true);
  state.paths = [];
  await rejectsWithoutDisclosure(provider.resolve(1000, share.id, 'read'), required);
  await rejectsWithoutDisclosure(provider.authorize(1000, `${LEGACY_DECLARED}/restore`, 'write'), required);
});

test('resolve refreshes grants and denies revoked shares and access modes without caching', async t => {
  const { state, provider } = await fixture(t);
  const [share] = await provider.list(1000);
  assert.deepEqual(await provider.resolve(1000, share.id, 'read'), share);
  state.acl = (uid, path) => ({ path, readable: true, writable: false, deletable: false });
  await rejectsWithoutDisclosure(provider.resolve(1000, share.id, 'write'), required);
  await rejectsWithoutDisclosure(provider.resolve(1000, share.id, 'delete'), required);
  state.paths = [];
  await rejectsWithoutDisclosure(provider.resolve(1000, share.id, 'read'), required);
});

test('authorize checks the actual file ACL, its user, and current root containment', async t => {
  const { state, provider } = await fixture(t);
  assert.equal(await provider.authorize(1000, `${ROOT}/file.txt`, 'read'), true);
  state.acl = (uid, path) => ({ path, readable: uid === 1000 && path === ROOT, writable: uid === 1000 && path === ROOT, deletable: false });
  await rejectsWithoutDisclosure(provider.authorize(1000, `${ROOT}/file.txt`, 'read'), required);
  await rejectsWithoutDisclosure(provider.authorize(1001, ROOT, 'read'), required);
  for (const path of [`${ROOT}-other/file.txt`, `${ROOT}/../private`, 'relative', `${ROOT}/a\0b`]) {
    await rejectsWithoutDisclosure(provider.authorize(1000, path, 'read'), required);
  }
  state.paths = [];
  await rejectsWithoutDisclosure(provider.authorize(1000, ROOT, 'read'), required);
});

test('missing API token blocks discovery and tokens are fetched again on every request', async t => {
  const { state, provider } = await fixture(t);
  state.token = '';
  await rejectsWithoutDisclosure(provider.list(1000), unavailable);
  assert.equal(state.requests.length, 0);
  state.token = 'synthetic-rotated-token';
  assert.equal((await provider.list(1000)).length, 1);
  assert.ok(state.requests.every(request => request.authorization === 'Bearer synthetic-rotated-token'));
});

test('missing or malformed ACL records deny rather than granting permission', async t => {
  const { state, provider } = await fixture(t);
  for (const acl of [undefined, {}, { path: ROOT, readable: 'true', writable: true }, { path: `${ROOT}/wrong`, readable: true, writable: true }, { path: ROOT, readable: true, writable: true }]) {
    state.acl = () => acl;
    assert.deepEqual(await provider.list(1000), []);
    await rejectsWithoutDisclosure(provider.authorize(1000, ROOT, 'read'), required);
  }
});

test('malformed authorized root paths fail closed', async t => {
  const { state, provider } = await fixture(t);
  for (const invalid of ['relative', '/', `${ROOT}/`, `${ROOT}/../private`, `${ROOT}//child`, `${ROOT}\0child`, 42]) {
    state.paths = [ROOT, invalid];
    await rejectsWithoutDisclosure(provider.list(1000), unavailable);
  }
});

test('invalid user IDs never reach the authorization API', async t => {
  const { state, provider } = await fixture(t);
  for (const uid of ['', '1e3', -1, 1.5, undefined, null, Number.MAX_SAFE_INTEGER + 1]) {
    await rejectsWithoutDisclosure(provider.list(uid), required);
  }
  assert.equal(state.requests.length, 0);
});

test('API errors, oversized data and unexpected response shapes have stable redacted diagnostics', async t => {
  const { state, provider } = await fixture(t);
  const bodies = [
    JSON.stringify({ code: 401, msg: `${SECRET} ${ROOT} server-private-diagnostic` }),
    '{bad json', JSON.stringify({ code: 0, data: {} }),
    JSON.stringify({ code: 0, data: { paths: null } }),
    'x'.repeat(65537),
  ];
  for (const body of bodies) {
    state.respond = (req, res) => res.end(body);
    await rejectsWithoutDisclosure(provider.list(1000), unavailable);
  }
  state.respond = (req, res) => { res.statusCode = 500; res.end(SECRET); };
  await rejectsWithoutDisclosure(provider.list(1000), unavailable);
});

test('network failures and request timeouts fail closed without disclosing credentials', async t => {
  const provider = createShareProvider({ socketPath: '/tmp/pb-no-such-api.sock', getToken: () => SECRET });
  await rejectsWithoutDisclosure(provider.list(1000), unavailable);
  const fixtureData = await fixture(t);
  fixtureData.state.respond = () => {};
  const started = Date.now();
  await rejectsWithoutDisclosure(fixtureData.provider.list(1000), unavailable);
  assert.ok(Date.now() - started < 5000);
});
