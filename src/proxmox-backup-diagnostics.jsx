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
  connection_failed: '无法读取备份组。请检查网络、证书、Token 和该命名空间的权限。',
  invalid_connection: '连接参数格式不正确，请检查填写内容。',
  same_origin_required: '飞牛入口未传递连接测试所需的安全信息。请在可信的 HTTPS 浏览器标签页中打开应用后重试。',
  connection_busy: '已有连接测试在运行，请稍后再试。',
  administrator_required: '需要飞牛管理员权限。',
  invalid_gateway_identity: '需要从飞牛桌面以管理员身份打开应用。',
};

function HttpsRequired() {
  const url = new URL(location.href);
  // Offer a link only for the documented standard port pairs. A custom port
  // cannot be inferred safely; never move query strings or auth data across origins.
  const ports = new Map([['5666', '5667'], ['8000', '8001'], ['', '']]);
  const desktop = ports.has(url.port) ? 'https://' + url.hostname + (ports.get(url.port) ? ':' + ports.get(url.port) : '') + '/' : null;
  return <div className="pb-https-required" role="alert">
    <strong>当前通过 HTTP 打开，不能输入 Token 密钥。</strong>
    <p>请登录飞牛的 HTTPS 桌面（默认端口 5667），再打开 Proxmox Backup。若修改过端口，请使用飞牛「设置 → 安全性」中配置的 HTTPS 端口。确认浏览器信任飞牛证书后再输入密钥。</p>
    {desktop && <a href={desktop} target="_blank" rel="noopener noreferrer">打开飞牛 HTTPS 桌面</a>}
  </div>;
}

function ConnectionForm() {
  const [busy, setBusy] = useState(false);
  const https = location.protocol === 'https:';
  const secure = https && window.origin !== 'null';
  const embedded = window.top !== window;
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
    setStatus('正在测试…');
    try {
      const response = await fetch('./api/connection/test', {
        method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(25000),
      });
      const result = await response.json();
      setStatus(probeMessages[result.state ?? result.error] ?? '连接测试未完成，请检查飞牛应用入口。');
    } catch {
      setStatus('未收到连接测试结果，请检查飞牛应用入口或稍后重试。');
    } finally {
      setBusy(false);
    }
  }
  return <section className="pb-connection">
    <h2>连接设置</h2>
    <p>仅列出指定命名空间的备份组。不保存 Token，不写入备份服务器。</p>
    {!https && <HttpsRequired />}
    {https && !secure && <p role="alert">当前应用窗口不允许安全提交。请在浏览器新标签页打开后再填写。</p>}
    {https && embedded && <p><a href="/app/proxmox-backup/" target="_blank" rel="noopener noreferrer">在浏览器新标签页打开</a></p>}
    {secure && <form method="post" autoComplete="off" onSubmit={submit}>
      <label>服务器地址<input name="host" placeholder="backup.example.com" maxLength="253" required /></label>
      <label>端口<input name="port" type="number" defaultValue="8007" min="1" max="65535" required /></label>
      <label>Datastore<input name="datastore" maxLength="32" required /></label>
      <label>命名空间<input name="namespace" placeholder="proxmox-backup-test" maxLength="230" required /></label>
      <label>API Token ID<input name="tokenId" placeholder="tester@pbs!gui" maxLength="162" required /></label>
      <label>Token 密钥<input name="secret" type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none" maxLength="256" required /></label>
      <label>TLS SHA-256 指纹（可选）<input name="fingerprint" placeholder="仅在系统不信任服务端证书时使用" maxLength="95" /></label>
      <button type="submit" disabled={busy}>{busy ? '测试中…' : '测试连接'}</button>
    </form>}
    <p role="status">{status}</p>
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
