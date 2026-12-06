import React, {useEffect, useState} from 'react';

const messages = {
  'ready': '版本与首版目标一致',
  'missing': '未找到 CLI，请先安装 Proxmox Backup Client 应用。',
  'not-executable': '无法执行 CLI，请检查 CLI 应用和运行权限。',
  'unsupported': '当前 CLI 版本未纳入首版验证范围。',
  'failed': 'CLI 版本探测失败，请检查 CLI 应用。',
  'timeout': 'CLI 版本探测超时。',
};

export function Diagnostics() {
  const [status, setStatus] = useState('正在检查 CLI…');
  useEffect(() => {
    const controller = new AbortController();
    fetch('./api/status', {signal: controller.signal}).then(async (response) => {
      if (response.status === 401 || response.status === 403) return '需要飞牛管理员权限。';
      if (!response.ok) throw new Error();
      const {cli} = await response.json();
      const message = messages[cli.state] ?? '无法识别 CLI 状态。';
      return cli.version && cli.release ? message + '：' + cli.version + '-' + cli.release : message;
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
      <p>此页只检查本地客户端，不连接备份服务器，也不执行备份或恢复。</p>
    </main>
  </div>;
}
