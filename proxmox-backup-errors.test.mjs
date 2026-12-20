import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyCliError,safeDetail,RUN_DETAILS} from './proxmox-backup-errors.mjs';

test('classifies known CLI failures without returning process output',()=>{
  for(const [text,code] of [
    ['authentication failed: token=synthetic-secret','cli_auth_failed'],
    ['HTTP 401 Unauthorized secret=synthetic-secret','cli_auth_failed'],
    ['permission check failed (Datastore.Backup) synthetic-secret','cli_permission_denied'],
    ['HTTP 403 Forbidden synthetic-secret','cli_permission_denied'],
    ['certificate verify failed for synthetic-secret','cli_tls_failed'],
    ['TLS fingerprint mismatch synthetic-secret','cli_tls_failed'],
    ['connection refused synthetic-secret','cli_connect_failed'],
    ['dns error: failed to lookup address synthetic-secret','cli_connect_failed'],
    ['unknown diagnostic synthetic-secret','cli_failed'],
    ['', 'cli_failed'],[null,'cli_failed'],
  ]) assert.equal(classifyCliError(text),code);
});

test('only returns fixed allowlisted detail codes',()=>{
  for(const code of ['target_exists','publication_uncertain','operation_interrupted','credential_unavailable','token_scope_unverified','schedule_missed','schedule_blocked','cli_auth_failed']) {
    assert.equal(safeDetail(code),code);assert.ok(RUN_DETAILS.has(code));
  }
  assert.equal(safeDetail('password=synthetic-secret'),'cli_failed');
  assert.equal(safeDetail({toString(){throw Error('must not coerce');}}),'cli_failed');
  assert.equal(classifyCliError({toString(){throw Error('must not coerce');}}),'cli_failed');
});
test('scheduling unavailability is a stable non-secret run detail',()=>{assert.equal(safeDetail('schedule_unavailable'),'schedule_unavailable');});
