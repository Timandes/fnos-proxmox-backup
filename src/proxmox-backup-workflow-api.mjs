const messages = {
  connection_failed:'连接失败，请核对目标配置、凭据和网络。',
  connection_timeout:'连接测试超时。',
  authentication_failed:'目标认证失败，请编辑目标凭据。',
  permission_denied:'服务器拒绝访问，请检查目标权限。',
  certificate_expired:'服务器证书已过期。',
  certificate_mismatch:'服务器证书指纹不匹配。',
  certificate_untrusted:'服务器证书不受信任，请独立核对指纹。',
  resource_not_found:'目标存储位置不存在。',
  network_error:'无法连接目标服务器。',
  metadata_changed:'任务与目标的版本不同步，请刷新后重新确认。',
  target_not_found:'备份目标不存在，请刷新。',
  target_changed:'备份目标已变化，请刷新后重新确认。',
  target_in_use:'目标有关联任务，禁止删除。',
  credential_missing:'目标尚未配置凭据，请编辑备份目标。',
  runtime_unsupported:'需要 Node.js 22.13 或更新的 22 系列版本。',
  run_not_found:'运行记录不存在，请刷新。',
  invalid_task: '任务信息不完整或格式不正确。',
  invalid_connection: '任务连接参数格式不正确，请检查填写内容。',
  invalid_path: '请填写共享内的有效相对路径。',
  unsafe_path: '路径包含越界、链接或不支持的文件，已拒绝操作。',
  snapshot_not_allowed: '该快照不属于当前任务，请重新读取快照。',
  archive_not_allowed: '该归档不属于所选快照，请重新选择。',
  task_not_found: '任务不存在，请刷新任务列表。',
  task_changed: '任务配置已变化，本次操作已拒绝。请刷新并重新确认来源与目标。',
  authorization_required: '缺少共享授权或访问权限，请检查共享目录的授权。',
  authorization_unavailable: '无法检查共享授权，已停止操作。',
  workflow_unavailable: '手动备份服务尚不可用。',
  platform_unsupported: '当前系统不支持安全的共享目录操作。',
  cli_unavailable: '本地 CLI 不可用或版本不匹配。',
  cli_failed: 'CLI 执行失败，请检查连接、证书、凭据和服务器权限。',
  cli_auth_failed: '认证失败，请检查或重新配置目标凭据。',
  cli_permission_denied: '服务器权限不足，请核对该任务命名空间的授权。',
  cli_tls_failed: 'TLS 校验失败，请独立核对证书或指纹；不会跳过验证。',
  cli_connect_failed: '无法连接备份服务器，请检查地址、网络和服务状态。',
  credential_unavailable: '目标凭据不可用，请检查备份目标。',
  token_scope_unverified: '目标权限核验失败，请检查备份目标。',
  manual_backup_required: '请检查任务当前配置。',
  invalid_schedule: '请检查定时规则、Cron 表达式和 IANA 时区。',
  schedule_missed: '错过的定时已跳过，不自动追补；等待下一次计划。',
  schedule_blocked: '同任务已有执行，按冲突策略跳过本次。',
  schedule_disabled: '定时执行已关闭。',
  cli_timeout: 'CLI 执行超时，请检查网络和服务器后刷新任务状态。',
  operation_busy: '已有操作正在运行，请完成后再试。',
  target_exists: '恢复目标已存在，请选择尚不存在的新目录。',
  cross_filesystem: '目标文件系统不支持此次原子发布，请选择其他获授权目录。',
  publication_uncertain: '恢复结果待核对：发布确认丢失，新目录可能已完整创建。请核对目标目录与文件后再操作；已有内容不会被覆盖。',
  filesystem_denied: '没有访问该目录或文件的权限。',
  size_limit: '请求或返回结果过大，请缩小查询范围。',
  insufficient_space: '暂存或恢复目标的可用空间不足，操作已中止。请释放空间后重试。',
  operation_interrupted: '操作已中断，请检查任务状态后手动重试。',
  storage_unavailable: '无法访问应用的私有任务存储。',
  administrator_required: '需要飞牛管理员权限。',
  invalid_gateway_identity: '请从飞牛桌面以管理员身份打开应用。',
  same_origin_required: '同源校验未通过，请刷新飞牛桌面后重新打开应用。',
  secure_context_required: '当前页面来源不可用，请从飞牛桌面重新打开应用。',
  transport_failed: '未收到有效结果。请刷新任务状态，确认上次操作的结果后再操作。',
  schedule_unavailable:'调度服务暂不可用；已保存计划保持原状，请检查应用状态。',
  invalid_settings:'定时并发必须为 1–8。',
  invalid_execution:'请检查超时预算和冲突策略。',
  unknown: '操作未完成。为保护凭据，不显示原始错误或日志。',
};

export function workflowMessage(code) {
  return Object.hasOwn(messages, code) ? messages[code] : messages.unknown;
}

export function workflowState(state) {
  const states = {queued:'等待执行',stopping:'停止中',skipped:'已跳过',cancelled:'已取消',timed_out:'执行超时',expired:'等待过期',idle:'尚未运行', running:'正在运行', succeeded:'成功', failed:'失败', interrupted:'已中断'};
  return Object.hasOwn(states, state) ? states[state] : '状态未知';
}

function failure(code) {
  const safeCode = Object.hasOwn(messages, code) ? code : 'unknown';
  return Object.assign(new Error(workflowMessage(safeCode)), {code:safeCode});
}

let csrfToken='',statusSequence=0;
export async function workflowRequest(path, {method = 'GET', body, secure = false} = {}, transport = fetch) {
  if (method !== 'GET' && !secure) throw failure('secure_context_required');
  const statusRequest=path==='status'&&method==='GET';
  const statusVersion=statusRequest?++statusSequence:0;
  const currentStatus=()=>statusRequest&&statusVersion===statusSequence;
  let response;
  let result;
  try {
    response = await transport('./api/' + path, {
      method, mode:'same-origin', cache:'no-store', redirect:'error',
      headers: method === 'GET' ? undefined : {'Content-Type':'application/json',...(csrfToken?{'X-PB-CSRF':csrfToken}:{})},
      body: method === 'GET' ? undefined : JSON.stringify(body),
    });
    result = await response.json();
  } catch {
    if(currentStatus())csrfToken='';
    throw failure('transport_failed');
  }
  if (!response.ok){if(currentStatus())csrfToken='';throw failure(result?.error??result?.detail??result?.state);}
  if(currentStatus()){const token=response.headers?.get('X-PB-CSRF');csrfToken=typeof token==='string'&&/^[a-f0-9]{64}$/.test(token)?token:'';}
  return result;
}

export async function credentialOperation(form, path, body, secure, transport = fetch) {
  const input = form.elements.namedItem('secret');
  let secret = input.value;
  input.value = '';
  const payload = {...body, secret};
  secret = '';
  try {
    return await workflowRequest(path, {method:'POST', body:payload, secure}, transport);
  } finally {
    payload.secret = '';
  }
}
