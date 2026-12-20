// Stable, non-secret codes are the only diagnostics accepted by persistent history.
const details=new Set([
  'invalid_task','invalid_connection','invalid_path','unsafe_path','snapshot_not_allowed',
  'archive_not_allowed','task_not_found','authorization_required','authorization_unavailable',
  'workflow_unavailable','platform_unsupported','cli_unavailable','cli_failed','cli_timeout',
  'cli_auth_failed','cli_permission_denied','cli_tls_failed','cli_connect_failed',
  'operation_busy','target_exists','filesystem_denied','size_limit','insufficient_space','operation_interrupted','publication_uncertain',
  'credential_missing','target_not_found','target_changed','runtime_unsupported','storage_unavailable','cross_filesystem','credential_unavailable','token_scope_unverified',
  'schedule_unavailable','schedule_missed','schedule_blocked','invalid_schedule','schedule_disabled','manual_backup_required',
]);
// Expose membership without exposing Set mutation to consumers.
export const RUN_DETAILS=Object.freeze({has:code=>typeof code==='string'&&details.has(code),[Symbol.iterator]:()=>details[Symbol.iterator]()});
export const safeDetail=code=>RUN_DETAILS.has(code)?code:'cli_failed';

export function classifyCliError(text){
  if(typeof text!=='string')return 'cli_failed';
  if(/no space left on device|disk quota exceeded/i.test(text))return 'insufficient_space';
  if(/authentication failed|authentication failure|invalid (?:credentials|token)|(?:http\s*)?401\b|unauthorized|no ticket/i.test(text))return 'cli_auth_failed';
  if(/permission (?:check )?(?:failed|denied)|access denied|(?:http\s*)?403\b|forbidden|missing (?:privilege|permission)/i.test(text))return 'cli_permission_denied';
  if(/certificate (?:verify|verification|validation|has expired)|fingerprint (?:mismatch|does not match)|tls (?:error|handshake|fingerprint)|ssl (?:error|certificate)/i.test(text))return 'cli_tls_failed';
  if(/connection (?:refused|reset|timed out)|connect(?:ion)? timeout|dns error|failed to (?:connect|lookup)|name or service not known|network is unreachable|no route to host/i.test(text))return 'cli_connect_failed';
  return 'cli_failed';
}
