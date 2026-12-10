import React from 'react';
import {ErrorNotice} from './proxmox-backup-ui.jsx';
const cliMessages={ready:'可用',missing:'未安装',unsupported:'版本未验证','not-executable':'不可执行',failed:'探测失败',timeout:'探测超时'};
export function ConnectionSettings({secure,embedded,tasks,shares,cli,shareError,onDenied,onBusy,busy,onRefresh}){
  return <div className="connection-layout"><section className="card detail"><div className="cli-row"><div><h3>本地客户端</h3><p>Proxmox Backup Client {cli?.version??''}</p></div><span className={'pill '+(cli?.state==='ready'?'ok':'')}>{cliMessages[cli?.state]??'检查中'}</span></div><details><summary>CLI 版本探测</summary><p>客户端可用不等于 PBS 连接成功。</p><button disabled={busy} onClick={onRefresh}>重新检查</button></details></section><section className="card detail"><h3>共享授权</h3><p className="caption">须同时满足应用授权与当前管理员的目录权限。</p><ErrorNotice code={shareError}/>{shares.length?shares.map(s=><div key={s.id} className="activity"><b>{s.label}</b><span className="pill">{s.readable?'可读':'不可读'} · {s.writable?'可写':'不可写'}</span></div>):<p>暂无获授权共享。请在飞牛应用设置中授权目录后刷新。</p>}<button disabled={busy} onClick={onRefresh}>刷新共享授权</button></section></div>;
}
