import React,{useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import './proxmox-backup.css';
import {Diagnostics} from './proxmox-backup-diagnostics.jsx';
const dates=['2026-11-21 02:00','2026-11-20 02:00'];
const seed=[{id:1,name:'项目资料',folder:'Projects',archive:'projects.pxar',state:'成功',snapshots:dates},{id:2,name:'照片归档',folder:'Photos',archive:'photos.pxar',state:'尚未运行',snapshots:[]}];
function App(){
 const [page,nav]=useState('备份任务'),[tasks,update]=useState(seed),[selected,select]=useState(1),[panel,show]=useState('恢复'),[notice,announce]=useState(''),[diag,diagnose]=useState('检查中'),[logs,setLogs]=useState({1:'示例：备份完成，未连接实际 PBS。'});
 const [dest,setDest]=useState('恢复测试 / Projects-demo'),[connection,setConnection]=useState({host:'backup.example.com',namespace:'proxmox-backup-demo'});
 const [draft,setDraft]=useState(connection);
 const task=tasks.find(t=>t.id===selected);
 useEffect(()=>{if(location.protocol==='file:'){diagnose('未接入 CLI（离线预览）');return;}fetch('./api/status').then(r=>{if(!r.ok)throw Error();return r.json()}).then(d=>diagnose(d.client)).catch(()=>diagnose('演示后端未连接'));},[]);
 function openRestore(t=task){select(t.id);setDest('恢复测试 / '+t.folder+'-demo');show('恢复');}
 function simulate(){const time=new Date().toLocaleString('zh-CN',{hour12:false}); update(ts=>ts.map(t=>t.id===selected?{...t,state:'成功',snapshots:[time,...t.snapshots]}:t));setLogs(l=>({...l,[selected]:'模拟备份 '+time+'；未写入 PBS。'}));announce('模拟备份完成：'+task.name);}
 function add(e){e.preventDefault();const d=new FormData(e.currentTarget),folder=String(d.get('folder')),id=Math.max(...tasks.map(t=>t.id))+1;
 update([...tasks,{id,name:String(d.get('name')).trim()||folder,folder,archive:folder.toLowerCase()+'.pxar',state:'尚未运行',snapshots:[]}]);select(id);nav('备份任务');show(null);announce('已新增演示任务。');}
 return <div className="window"><header><b className="logo">P</b><strong>Proxmox Backup</strong><span>/ 飞牛桌面应用</span><small>交互原型 · 不操作真实数据</small></header>
 <div className={'grid '+(panel?'with-panel':'')}>
 <nav aria-label="主导航">{['备份任务','快照与恢复','连接设置'].map(n=><button type="button" key={n} aria-current={n===page?'page':undefined} onClick={()=>{nav(n);show(null);announce('')}}>{n}</button>)}
 <div className="target"><b>备份目标</b><p>{connection.host} · {connection.namespace}</p><span>● 示例连接</span></div></nav>
 <main>
 {page==='备份任务'&&<><h1>备份任务</h1><p>选择 NAS 共享目录，备份到 Proxmox Backup Server。</p>
 <div className="actions"><button className="primary" onClick={()=>show('新建')}>＋ 新建任务</button><button onClick={simulate}>立即备份</button><span>{tasks.length} 个任务</span></div>
 <section className="card"><div className="row heading"><span>任务 / 来源</span><span>计划</span><span>最近结果</span></div>
 {tasks.map(t=><button type="button" key={t.id} className={'row data '+(t.id===selected?'selected':'')} aria-pressed={t.id===selected} onClick={()=>{if(panel==='恢复')openRestore(t);else select(t.id)}}><span><b>{t.name}</b><small>共享文件夹 / {t.folder}</small></span><span>手动</span><span><em className={t.state==='成功'?'ok':''}>{t.state}</em></span></button>)}</section>
 <section className="card details"><h3>{task.name} · 最近一次备份</h3><p>{task.snapshots[0]??'尚未运行'}</p><button onClick={()=>show('日志')}>查看任务日志</button> <button onClick={()=>{nav('快照与恢复');openRestore()}}>查看快照</button></section></>}
 {page==='快照与恢复'&&<><h1>快照与恢复</h1><p>选择任务，再查看它的模拟快照。</p><label>备份任务<select value={selected} onChange={e=>{select(Number(e.target.value));show(null)}}>{tasks.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label><section className="card details"><h3>{task.name}</h3>{task.snapshots.length?<ul>{task.snapshots.map((s,i)=><li key={i}>{s}</li>)}</ul>:<p>还没有快照，请先试一次手动备份。</p>}<button disabled={!task.snapshots.length} onClick={()=>openRestore()}>恢复到新目录</button></section></>}
 {page==='连接设置'&&<><h1>连接设置</h1><p>示例表单不保存凭据，也不测试真实网络。</p><form className="card details" onSubmit={e=>{e.preventDefault();setConnection(draft);announce('示例配置已保存到当前页面。')}}><label>PBS 地址<input required value={draft.host} onChange={e=>setDraft({...draft,host:e.target.value})}/></label><label>命名空间<input required value={draft.namespace} onChange={e=>setDraft({...draft,namespace:e.target.value})}/></label><p>CLI：{diag}</p><button className="primary">保存示例配置</button></form></>}
 {notice&&<p className="info" role="status">{notice}</p>}</main>
 {panel&&<aside aria-label="操作面板">
 {panel==='恢复'&&<><b className="blue">快照与恢复</b><h2>恢复{task.name}</h2><p>选择一个备份版本和恢复位置。</p><form key={task.id} onSubmit={e=>{e.preventDefault();if(!dest.trim())return;announce('已模拟恢复到 '+dest+'。未写入文件。');show(null)}}>
 <label>快照时间<select required>{task.snapshots.length?task.snapshots.map((s,i)=><option key={i}>{s}</option>):<option value="">尚无快照</option>}</select></label><label>归档<select><option>{task.archive}</option></select></label><label>恢复到<input required value={dest} onChange={e=>setDest(e.target.value)}/></label><p className="info">正式版仅恢复到尚不存在的新目录，不覆盖源文件。</p><button className="primary" disabled={!task.snapshots.length}>确认恢复</button> <button type="button" onClick={()=>show(null)}>取消</button>
 </form></>}
 {panel==='新建'&&<><h2>新建任务</h2><form onSubmit={add}><label>任务名<input name="name" required maxLength="60"/></label><label>共享目录<select name="folder"><option>Projects</option><option>Photos</option><option>Documents</option></select></label><p className="info">首版只做手动运行。</p><button className="primary">保存</button> <button type="button" onClick={()=>show(null)}>取消</button></form></>}
 {panel==='日志'&&<><h2>任务日志</h2><p>{logs[selected]??'此任务尚无运行日志。'}</p><button onClick={()=>show(null)}>关闭</button></>}
 </aside>}</div><footer>按照 11 月 21 日原型：左侧导航 · 中间任务 · 右侧恢复面板</footer></div>;
}
createRoot(document.getElementById('root')).render(import.meta.env.MODE === 'fnos' ? <Diagnostics/> : <App/>);
