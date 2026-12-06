import React, {useEffect, useState} from 'react';

const messages = {
  'ready': '版本与首版目标一致',
  'missing': '未找到 CLI，请先安装 Proxmox Backup Client 应用。',
  'not-executable': '无法执行 CLI，请检查 CLI 应用和运行权限。',
  'unsupported': '当前 CLI 版本未纳入首版验证范围。',
  'failed': 'CLI 版本探测失败，请检查 CLI 应用。',
  'timeout': 'CLI 版本探测超时。',
};

const probeMessages = {
  connected: '连接成功：已读取测试账号在指定命名空间可见的备份组。未验证备份写入或恢复。',
  cli_unavailable: '本地 CLI 不可用或版本不匹配，请先检查版本探测结果。',
  connection_timeout: '连接测试超时，请检查地址、端口及 NAS 到服务器的网络。',
  connection_failed: '无法读取备份组。请检查网络、证书、凭据和该命名空间的权限。',
  invalid_connection: '连接参数格式不正确，请检查填写内容。',
  same_origin_required: '飞牛入口未传递连接测试所需的安全信息。请在可信的 HTTPS 浏览器标签页中打开应用后重试。',
  connection_busy: '已有连接测试在运行，请稍后再试。',
  administrator_required: '需要飞牛管理员权限。',
  invalid_gateway_identity: '需要从飞牛桌面以管理员身份打开应用。',
};

const diagnosticDetails = {
  certificate_expired: 'PBS 证书已过期。请更新服务器证书，再核对新的 SHA-256 指纹。',
  certificate_mismatch: '服务器证书与输入的指纹不匹配。请通过 PBS 控制台核对，不要盲目替换指纹。',
  certificate_untrusted: '飞牛上的 CLI 无法验证 PBS 证书。请检查证书有效期、证书链和主机名；如使用自签名证书，请从 PBS 控制台独立核对 SHA-256 指纹。',
  permission_denied: 'PBS 拒绝了读取权限。检查该命名空间的权限；若使用 Token，也检查所属用户的有效权限。',
  authentication_failed: 'PBS 未接受凭据。检查用户名是否带正确的 Realm、密码，或 API Token ID 和密钥。',
  resource_not_found: 'PBS 报告资源不存在。请核对 Datastore 和命名空间名。根命名空间留空，不要填界面里的 Root。',
  network_error: 'CLI 报告网络连接异常。请从飞牛检查 PBS 地址、DNS 和端口。',
  connection_timeout: '飞牛在 15 秒内没有完成 PBS 查询。请检查 NAS 到 PBS 的网络和服务器负载。',
  invalid_connection: '提交的字段未通过格式校验；请核对地址、端口、身份和指纹格式。',
  cli_unavailable: '应用未能使用指定版本的 Proxmox Backup Client。',
  transport_failed: '浏览器未收到有效结果。检查飞牛 HTTPS 入口、登录状态和应用网关。',
  unknown: 'CLI 未返回可识别的原因。为保护凭据，不显示原始命令和日志。',
};

export function HttpsRequired() {
  const url = new URL(typeof location==='undefined'?'http://localhost/':location.href);
  // Offer a link only for the documented standard port pairs. A custom port
  // cannot be inferred safely; never move query strings or auth data across origins.
  const ports = new Map([['5666', '5667'], ['8000', '8001'], ['', '']]);
  const desktop = ports.has(url.port) ? 'https://' + url.hostname + (ports.get(url.port) ? ':' + ports.get(url.port) : '') + '/' : null;
  return <div className="pb-https-required" role="alert">
    <strong>当前通过 HTTP 打开，不能输入 PBS 凭据。</strong>
    <p>请登录飞牛的 HTTPS 桌面（默认端口 5667），再打开 Proxmox Backup。若修改过端口，请使用飞牛「设置 → 安全性」中配置的 HTTPS 端口。确认浏览器信任飞牛证书后再输入密钥。</p>
    {desktop && <a href={desktop} target="_blank" rel="noopener noreferrer">打开飞牛 HTTPS 桌面</a>}
  </div>;
}

export function ConnectionForm({secure=typeof location!=='undefined'&&location.protocol==='https:'&&window.origin!=='null',embedded=typeof window!=='undefined'&&window.top!==window,initialConnection={},onDenied=()=>{},onBusy=()=>{}}={}) {
  const [busy, setBusy] = useState(false);
  const [authMethod, setAuthMethod] = useState(initialConnection.authMethod??'token');
  const [detail, setDetail] = useState('');
  const https = typeof location!=='undefined'&&location.protocol==='https:';
  const [status, setStatus] = useState('');
  async function submit(event) {
    event.preventDefault();
    if (!secure || busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const payload = Object.fromEntries(fields);
    payload.port = Number(payload.port);
    form.elements.namedItem('secret').value = '';
    setBusy(true);
    onBusy(true);
    setDetail('');
    setStatus('正在测试…');
    try {
      const response = await fetch('./api/connection/test', {
        method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(25000),
      });
      const result = await response.json();
      const code = result.state ?? result.error;
      if(['administrator_required','invalid_gateway_identity'].includes(code))onDenied(code);
      setStatus(probeMessages[code] ?? '连接测试未完成，请检查飞牛应用入口。');
      if (code !== 'connected') setDetail(result.detail ?? (diagnosticDetails[code] ? code : 'unknown'));
    } catch {
      setStatus('未收到连接测试结果，请检查飞牛应用入口或稍后重试。');
      setDetail('transport_failed');
    } finally {
      payload.secret='';
      setBusy(false);
      onBusy(false);
    }
  }
  return <section className="pb-connection">
    <h3>PBS 连接测试</h3>
    <p>仅列出指定命名空间的备份组。不保存密码或 Token 密钥，不写入备份服务器。</p>
    {!https && <HttpsRequired />}
    {https && !secure && <p role="alert">当前应用窗口不允许安全提交。请在浏览器新标签页打开后再填写。</p>}
    {https && embedded && <p><a href="/app/proxmox-backup/" target="_blank" rel="noopener noreferrer">在浏览器新标签页打开</a></p>}
    {secure && <form method="post" autoComplete="off" onSubmit={submit}>
      <label>服务器地址<input name="host" defaultValue={initialConnection.host??''} placeholder="backup.example.com" maxLength="253" required /></label>
      <label>端口<input name="port" type="number" defaultValue={initialConnection.port??8007} min="1" max="65535" required /></label>
      <label>Datastore<input name="datastore" defaultValue={initialConnection.datastore??''} maxLength="32" required /></label>
      <label>命名空间<input name="namespace" defaultValue={initialConnection.namespace??''} placeholder="留空＝根命名空间" maxLength="230" /></label>
      <label>认证方式<select name="authMethod" value={authMethod} onChange={event => setAuthMethod(event.target.value)}>
        <option value="token">API Token</option><option value="password">用户名＋密码</option>
      </select></label>
      {authMethod === 'token'
        ? <label>API Token ID<input key="token-id" name="tokenId" defaultValue={initialConnection.tokenId??''} placeholder="tester@pbs!gui" maxLength="162" required /></label>
        : <label>用户名（含 Realm）<input key="username" name="username" defaultValue={initialConnection.username??''} placeholder="tester@pbs" maxLength="97" required /></label>}
      <label>{authMethod === 'token' ? 'Token 密钥' : '密码'}<input key={authMethod} name="secret" type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none" maxLength="256" required /></label>
      <details open={!!initialConnection.fingerprint||undefined}><summary>TLS 信任：系统 CA / 可选指纹</summary><label>TLS SHA-256 指纹（可选）<input name="fingerprint" defaultValue={initialConnection.fingerprint??''} placeholder="仅填写从 PBS 控制台核对的指纹" maxLength="95" /></label></details>
      <button type="submit" disabled={busy}>{busy ? '测试中…' : '测试连接'}</button>
    </form>}
    <p role="status">{status}</p>
    {detail && <details key={detail}>
      <summary>查看错误详情</summary>
      <p>{diagnosticDetails[detail] ?? diagnosticDetails.unknown}</p>
      <p>诊断代码：<code>{Object.hasOwn(diagnosticDetails, detail) ? detail : 'unknown'}</code></p>
    </details>}
  </section>;
}

export function Diagnostics() {
  const [status, setStatus] = useState('正在检查 CLI…');
  useEffect(() => {
    const controller = new AbortController();
    fetch('./api/status', {signal: controller.signal}).then(async (response) => {
      if (response.status === 401 || response.status === 403) return '需要飞牛管理员权限。';
      if (!response.ok) throw new Error();
      const {cli} = await response.json();
      const message = messages[cli.state] ?? '无法识别 CLI 状态。';
      return cli.version ? message + '：' + cli.version : message;
    }).then(setStatus).catch((error) => {
      if (error.name !== 'AbortError') setStatus('无法读取 CLI 诊断结果。');
    });
    return () => controller.abort();
  }, []);
  return <div className="window">
    <header><b className="logo">P</b><strong>Proxmox Backup</strong></header>
    <main>
      <h1>CLI 版本探测</h1>
      <p role="status">{status}</p>
      <p>以上版本探测只检查本地客户端。</p>
      <ConnectionForm />
    </main>
  </div>;
}
