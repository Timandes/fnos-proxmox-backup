import React,{useEffect,useRef,useState} from 'react';
import {credentialOperation,workflowMessage,workflowRequest,workflowState} from './proxmox-backup-workflow-api.mjs';
import {mergeMetadata,taskRevision,canReadSource} from './proxmox-backup-ui-state.mjs';
import {taskPrecondition} from '../proxmox-backup-task-revision.mjs';
import {Badge,Time,TaskSummary,targetLabel,sourceLabel,ErrorNotice,Panel,DiscardDialog,useNarrow} from './proxmox-backup-ui.jsx';
import {TaskWizard,OperationPanel,RestoreWizard} from './proxmox-backup-panels.jsx';
import {ConnectionSettings} from './proxmox-backup-connection-ui.jsx';
import {HttpsRequired} from './proxmox-backup-diagnostics.jsx';
import {ScheduleControls} from './proxmox-backup-automation.jsx';
import './proxmox-backup-app.css';

const adminErrors=new Set(['administrator_required','invalid_gateway_identity']);
const kindName=kind=>({backup:'备份',restore:'恢复',snapshots:'读取快照'}[kind]??'操作');
const triggerName=trigger=>({manual:'手动',schedule:'定时',system:'系统'}[trigger]??'来源未知');
export function BackupApp({secure=typeof location!=='undefined'&&location.protocol==='https:'&&window.origin!=='null',embedded=typeof window!=='undefined'&&window.top!==window}={}) {
  const [data,setData]=useState({tasks:[],shares:[],cli:null,capability:null}),[selectedId,setSelected]=useState('');
  const [page,setPage]=useState('tasks'),[tab,setTab]=useState('overview'),[loading,setLoading]=useState(true),[loadError,setLoadError]=useState(''),[shareError,setShareError]=useState(''),[denied,setDenied]=useState('');
  const [busy,setBusy]=useState(''),[panel,setPanel]=useState(null),[dirty,setDirty]=useState(false),[confirm,setConfirm]=useState(false),[notice,setNotice]=useState(''),[panelError,setPanelError]=useState('');
  const [snapshots,setSnapshots]=useState(null),[history,setHistory]=useState([]),[historyLoading,setHistoryLoading]=useState(false),[historyError,setHistoryError]=useState(''),[revision,setRevision]=useState(0);
  const state=useRef({}),sequence=useRef(0),pending=useRef(null),mounted=useRef(true),requestLock=useRef(false);const narrow=useNarrow();
  state.current={data,selectedId,panel,dirty};
  const task=data.tasks.find(t=>t.id===selectedId),running=data.tasks.some(t=>t.state==='running'),disabled=!!busy||running||loading;
  const metadataDisabled=disabled||!secure||!!shareError;
  const fileDisabled=metadataDisabled||!canReadSource(task,data.shares);
  function invalidateIdentity(code){sequence.current++;setDenied(code);setLoading(false);setNotice('');setPanelError('');setData({tasks:[],shares:[],cli:null,capability:null});setPanel(null);setDirty(false);setSnapshots(null);setHistory([]);setSelected('');setConfirm(false);pending.current=null;}
  function handleError(error){if(adminErrors.has(error.code)){invalidateIdentity(error.code);return true;}return false;}
  async function refresh({announce=false,savedTask=null}={}){
    const token=++sequence.current;
    try{
      const status=await workflowRequest('status');
      if(!mounted.current||token!==sequence.current)return false;
      const [tasksResult,sharesResult,schedulingResult]=await Promise.allSettled([workflowRequest('tasks'),workflowRequest('shares'),workflowRequest('scheduling')]);
      if(!mounted.current||token!==sequence.current)return false;
      for(const result of [tasksResult,sharesResult,schedulingResult])if(result.status==='rejected'&&adminErrors.has(result.reason.code)){invalidateIdentity(result.reason.code);return false;}
      if(tasksResult.status==='rejected')throw tasksResult.reason;
      const tasks=await Promise.all(tasksResult.value.tasks.map(async task=>({...task,expectedRevision:secure?await taskPrecondition(task):''})));
      if(!mounted.current||token!==sequence.current)return false;
      const previous=state.current;
      const merge=mergeMetadata(previous.data.tasks,tasks,previous.selectedId);
      const freshShares=sharesResult.status==='fulfilled'?sharesResult.value.shares:[];
      const freshTask=tasks.find(t=>t.id===previous.selectedId);
      const filePanel=['backup','snapshots','restore','schedule'].includes(previous.panel?.kind);
      const sourceRevoked=filePanel&&!canReadSource(freshTask,freshShares);
      const targetRevoked=previous.panel?.kind==='restore'&&previous.panel.restoreShareId&&!freshShares.some(s=>s.id===previous.panel.restoreShareId&&s.writable);
      setSelected(merge.selectedId);setDenied('');setLoadError('');
      setShareError(sharesResult.status==='rejected'?sharesResult.reason.code:'');
      setData({tasks,shares:sharesResult.status==='fulfilled'?sharesResult.value.shares:[],cli:status.cli,capability:schedulingResult.status==='fulfilled'?schedulingResult.value:{available:false}});
      if(merge.invalidated){setPanel(null);setDirty(false);setSnapshots(null);setNotice('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。');}
      else if(sourceRevoked||targetRevoked){setPanel(null);setDirty(false);setSnapshots(null);setNotice('所选任务的共享授权已撤回，操作已关闭。');}
      else if(announce)setNotice('已刷新共享授权与任务状态。');
      const ownChange=savedTask&&taskRevision(tasks.find(t=>t.id===savedTask.id))===taskRevision(savedTask);
      setRevision(n=>n+1);return (!merge.invalidated||ownChange)&&!sourceRevoked&&!targetRevoked;
    }catch(error){if(mounted.current&&token===sequence.current){if(!handleError(error)){setLoadError(error.code??'transport_failed');setPanel(null);setDirty(false);setSnapshots(null);}}return false;
    }finally{if(mounted.current&&token===sequence.current)setLoading(false);}
  }
  useEffect(()=>{mounted.current=true;refresh();return()=>{mounted.current=false;sequence.current++;};},[]);
  useEffect(()=>{if(!running||busy)return;const timer=setInterval(()=>refresh(),2500);return()=>clearInterval(timer);},[running,busy]);
  useEffect(()=>{if(!dirty)return;const leave=e=>{e.preventDefault();e.returnValue='';};window.addEventListener('beforeunload',leave);return()=>window.removeEventListener('beforeunload',leave);},[dirty]);
  useEffect(()=>{
    let active=true;setHistory([]);setHistoryError('');if(!selectedId||denied||loadError)return;
    setHistoryLoading(true);workflowRequest('tasks/'+encodeURIComponent(selectedId)+'/runs').then(result=>{if(active)setHistory(result.runs.slice(0,50));}).catch(error=>{if(active&&!handleError(error))setHistoryError(error.code);}).finally(()=>{if(active)setHistoryLoading(false);});return()=>{active=false;};
  },[selectedId,revision,denied,loadError]);
  function transition(action){if(busy)return;if(dirty){pending.current=action;setConfirm(true);}else action();}
  function close(){transition(()=>{setPanel(null);setDirty(false);});}
  function open(kind,extra={}){transition(()=>{setPanel({kind,...extra});setDirty(false);setNotice('');setPanelError('');});}
  function navigate(next){transition(()=>{setPage(next);setPanel(null);setDirty(false);setNotice('');});}
  function choose(id){transition(()=>{setSelected(id);setSnapshots(null);setPanel(null);setDirty(false);setTab('overview');});}
  async function saveTask(body){
    if(requestLock.current)return;requestLock.current=true;setBusy('save');
    const editing=panel.kind==='edit';
    try{const result=await workflowRequest(editing?'tasks/'+encodeURIComponent(task.id):'tasks',{method:'POST',body:editing?{...body,expectedRevision:task.expectedRevision}:body,secure});setSelected(result.task.id);setDirty(false);setPanel(null);setSnapshots(null);const valid=await refresh({savedTask:result.task});if(valid){setSelected(result.task.id);setNotice(editing?'任务修改已保存，运行时将重新检查授权。':'任务已保存，尚未执行备份。');}}
    catch(error){if(!handleError(error)){if(error.code==='task_changed')await refresh();else setPanelError(error.code);}}
    finally{requestLock.current=false;if(mounted.current)setBusy('');}
  }
  async function operate(kind,form,body={}){
    if(requestLock.current)return;requestLock.current=true;
    const activeTask=task,key=taskRevision(task),oldPanel=panel;
    // credentialOperation clears the uncontrolled secret before the first await.
    const operation=credentialOperation(form,'tasks/'+encodeURIComponent(task.id)+'/'+kind,{...body,expectedRevision:activeTask.expectedRevision},secure);
    setBusy(kind);setDirty(false);setPanel({kind:'running',operation:kind});
    try{
      const result=await operation;
      if(!mounted.current)return;
      if(kind==='snapshots'){
        const valid=await refresh();
        if(valid&&key===taskRevision(state.current.data.tasks.find(t=>t.id===activeTask.id))){setSnapshots({taskId:activeTask.id,key,items:result.snapshots});setPage('snapshots');setPanel(null);setNotice(result.snapshots.length?'已读取任务快照。':'查询成功，此任务暂无快照。');}
      }else{
        const valid=await refresh();
        if(valid)setPanel({kind:'result',operation:kind,ok:result.run?.state==='succeeded',code:result.run?.detail,restore:kind==='restore'?{snapshot:oldPanel.snapshot,body}:null});
      }
    }catch(error){if(mounted.current&&!handleError(error)){const valid=await refresh();if(valid)setPanel({kind:'result',operation:kind,ok:false,code:error.code,restore:kind==='restore'?{snapshot:oldPanel.snapshot,body}:null});}}
    finally{requestLock.current=false;if(mounted.current)setBusy('');}
  }
  async function changeSchedule(event,enabled){event?.preventDefault();if(requestLock.current)return;requestLock.current=true;
    const path='tasks/'+encodeURIComponent(task.id)+'/schedule',expectedRevision=task.expectedRevision;
    const operation=enabled?credentialOperation(event.currentTarget,path,{enabled:true,time:event.currentTarget.elements.namedItem('time').value,timeZone:event.currentTarget.elements.namedItem('timeZone').value,expectedRevision},secure):workflowRequest(path,{method:'POST',secure,body:{enabled:false,expectedRevision}});
    setBusy('schedule');try{await operation;const valid=await refresh();if(valid)setNotice(enabled?'每日定时已启用。':'每日定时已关闭。');}catch(error){if(!handleError(error)){if(error.code==='task_changed')await refresh();else setNotice(workflowMessage(error.code));}}finally{requestLock.current=false;if(mounted.current)setBusy('');}
  }
  function snapshotPage(){const list=task&&snapshots?.taskId===task.id&&snapshots.key===taskRevision(task)?snapshots.items:null;
    if(!task)return <Empty title="还没有备份任务" text="先创建任务并完成备份，再查看快照。"><button onClick={()=>navigate('tasks')}>前往备份任务</button></Empty>;
    return <><div className="snapshot-title"><label>备份任务<select aria-label="当前任务" value={selectedId} disabled={disabled} onChange={e=>choose(e.target.value)}>{data.tasks.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label><button disabled={fileDisabled} onClick={()=>open('snapshots')}>{list?'刷新快照':'读取快照'}</button></div><p className="caption">{targetLabel(task)} · 仅显示当前任务备份组</p>{!list?<Empty title="读取此任务的快照" text="输入单次凭据后，从 PBS 查询快照与归档。"><button className="primary" disabled={fileDisabled} onClick={()=>open('snapshots')}>读取任务快照</button></Empty>:!list.length?<Empty title="此任务还没有快照" text="已成功查询 PBS，当前任务备份组中没有可用快照。"/>:<section className="card"><table className="table" aria-label="任务快照"><thead><tr><th>快照时间</th><th>归档</th><th/></tr></thead><tbody>{list.map(s=><tr key={s.snapshot}><td><b>{snapshotTime(s.snapshot)}</b><small>{s.snapshot}</small></td><td>{s.archives.length} 个归档</td><td><button data-snapshot={s.snapshot} disabled={fileDisabled||!data.shares.some(s=>s.writable)||!s.archives.length} onClick={()=>open('restore',{snapshot:s})}>恢复到新目录</button></td></tr>)}</tbody></table></section>}<p className="caption">仅恢复到新目录；不提供覆盖、快照删除或文件树浏览。</p></>;
  }
  function tasksPage(){return <><div className="toolbar"><button className="primary" disabled={metadataDisabled||!data.shares.some(s=>s.readable)} onClick={()=>open('create')}>＋ 新建任务</button><button disabled={fileDisabled||!task} onClick={()=>open('backup')}>立即备份</button><span className="count">{data.tasks.length} 个任务</span><button className="quiet small" disabled={disabled} onClick={()=>refresh({announce:true})}>刷新共享与任务</button></div>{!data.tasks.length?<Empty title="创建第一个备份任务" text="选择已授权共享，配置 PBS 目标。保存任务不会执行备份。"/>:<><section className="card"><table className="table" aria-label="备份任务列表"><thead><tr><th>任务 / 来源</th><th className="target-col">备份目标</th><th>计划</th><th>最近结果</th></tr></thead><tbody>{data.tasks.map(t=><tr key={t.id} className={t.id===selectedId?'selected':''} aria-selected={t.id===selectedId}><td><button className="task-link" disabled={!!busy} onClick={()=>choose(t.id)}>{t.name}</button><small>{sourceLabel(t,data.shares)}</small></td><td className="target-col">{t.connection.datastore}<small>{t.connection.namespace||'根命名空间'}</small></td><td><span className="caption">{t.schedule?.enabled?'每日定时':'手动'}</span></td><td><Badge state={t.state}/><small><Time value={t.lastRun?.finishedAt??t.lastRun?.startedAt}/></small></td></tr>)}</tbody></table></section>{task&&<section className="card"><div className="section-head"><h3>{task.name}</h3><button className="small" disabled={metadataDisabled||!data.shares.some(s=>s.readable)} onClick={()=>open('edit')}>编辑任务</button></div><div className="tabs" role="tablist" aria-label="任务详情"><button role="tab" aria-selected={tab==='overview'} className={tab==='overview'?'active':''} onClick={()=>setTab('overview')}>任务概览</button><button role="tab" aria-selected={tab==='runs'} className={tab==='runs'?'active':''} onClick={()=>setTab('runs')}>运行记录</button></div><div className="detail">{tab==='runs'?<><ErrorNotice code={historyError}/>{historyLoading?<p role="status">正在读取运行记录…</p>:<RunList runs={history} onSelect={run=>open('run',{run})}/>}</>:<><dl className="kv"><dt>来源目录</dt><dd>{sourceLabel(task,data.shares)}</dd><dt>备份目标</dt><dd>{targetLabel(task)}</dd><dt>最近结果</dt><dd><Badge state={task.lastRun?.state??task.state}/> <Time value={task.lastRun?.finishedAt??task.lastRun?.startedAt}/>{task.lastRun?.detail&&<p>{workflowMessage(task.lastRun.detail)}</p>}</dd></dl><div className="actions"><button disabled={fileDisabled} onClick={()=>navigate('snapshots')}>查看快照</button><button className="quiet" onClick={()=>setTab('runs')}>查看运行记录</button></div><div className="schedule-row"><span>备份计划：{task.schedule?.enabled?'每日定时':'手动'}</span><button className="link" disabled={disabled} onClick={()=>open('schedule')}>{data.capability?.available||task.schedule?.enabled?'查看备份计划':'定时暂不可用 ⓘ'}</button></div></>}</div></section>}</>}</>;}
  function panelBody(){if(!panel||!task&&panel.kind!=='create')return null;
    if(['create','edit'].includes(panel.kind))return <><ErrorNotice code={panelError}/><TaskWizard task={panel.kind==='edit'?task:undefined} shares={data.shares} disabled={!!busy} onDirty={()=>{setDirty(true);setPanelError('');}} onCancel={close} onSave={saveTask}/></>;
    if(['backup','snapshots'].includes(panel.kind))return <OperationPanel kind={panel.kind} task={task} shares={data.shares} onCancel={close} onSubmit={form=>operate(panel.kind,form)}/>;
    if(panel.kind==='restore')return <RestoreWizard task={task} snapshot={panel.snapshot} shares={data.shares} initialDestination={panel.destination} onScope={restoreShareId=>setPanel(p=>({...p,restoreShareId}))} onDirty={()=>setDirty(true)} onCancel={close} onSubmit={(form,body)=>operate('restore',form,body)}/>;
    if(panel.kind==='running')return <><TaskSummary task={task} shares={data.shares}/><div className="busy-line" role="status"><i className="spinner"/>{kindName(panel.operation)}正在执行…</div><div className="progress"/><p>提交的凭据已清空，请等待服务返回结果。</p><p className="caption">不提供虚构百分比；同一时间只执行一个操作。离开页面不会取消后端任务。</p></>;
    if(panel.kind==='run')return <RunDetail run={panel.run} shares={data.shares}/>;
    if(panel.kind==='schedule')return data.capability?.available||task.schedule?.enabled?<ScheduleControls task={task} capability={data.capability} disabled={!!busy||running} secure={secure} onSubmit={e=>changeSchedule(e,true)} onDisable={()=>changeSchedule(null,false)}/>:<><div className="summary"><b>当前计划：手动</b><span className="pill">定时暂不可用</span></div><p>安全凭据服务或权限核验不可用，定时执行保持关闭。</p><p>手动输入的密码或 Token 不会保存为定时凭据。</p><button onClick={close}>知道了</button></>;
    if(panel.kind==='result')return <><div className={'result-icon '+(panel.ok?'':'bad')}>{panel.ok?'✓':'!'}</div>{panel.ok?<><h3>{kindName(panel.operation)}成功</h3><p>{panel.operation==='restore'?<>已恢复到 {data.shares.find(s=>s.id===panel.restore?.body.shareId)?.label??'授权共享'} / {panel.restore?.body.destination}，原有目录未更改。</>:'已创建任务的新快照。'}</p></>:<ErrorNotice code={panel.code??'unknown'}/>}<div className="panel-footer"><button onClick={close}>关闭</button>{panel.ok?<button className="primary" onClick={()=>{setPanel(null);if(panel.operation==='backup')setPage('snapshots');else {setPage('tasks');setTab('runs');}}}>{panel.operation==='backup'?'查看快照':'查看运行记录'}</button>:<button className="primary" disabled={fileDisabled} onClick={()=>{if(panel.operation==='restore')setPanel({kind:'restore',snapshot:panel.restore.snapshot,destination:panel.restore.body.destination});else setPanel({kind:panel.operation});}}>{panel.code==='target_exists'?'修改恢复位置':'重新输入凭据'}</button>}</div></>;
  }
  const titles={tasks:'备份任务',snapshots:'快照与恢复',connection:'连接设置'};
  const panelTitle=panel?({create:'新建任务',edit:'编辑任务',backup:'立即备份',snapshots:'读取任务快照',restore:'恢复到新目录',schedule:'备份计划',run:'运行详情',running:'正在'+kindName(panel.operation),result:panel.ok?kindName(panel.operation)+'完成':'操作未完成'}[panel.kind]):'';
  const restricted=!!denied||!!loadError;
  return <div className="pb-app window"><header inert={narrow&&!!panel||undefined}><b className="logo">P</b><strong>Proxmox Backup</strong><span className="sub">/ 飞牛桌面应用</span></header><div className={'grid '+(panel?'open':'')}><nav aria-label="主导航" inert={narrow&&!!panel||undefined}>{Object.entries(titles).map(([id,label])=><button key={id} className={page===id?'active':''} aria-current={page===id?'page':undefined} disabled={!!busy} onClick={()=>navigate(id)}>{label}</button>)}{!restricted&&!loading&&<div className="target"><div className="eyebrow">所选任务的备份目标</div><b>{task?.connection.host??'尚未配置'}</b><p>{task?task.connection.datastore+' / '+(task.connection.namespace||'根命名空间'):'创建任务后显示'}</p><span className="caption">{task?'任务：'+task.name:'不保存手动凭据'}</span></div>}</nav><main inert={narrow&&!!panel||undefined}><h1 id="main-title" tabIndex="-1">{denied?'无法访问工作区':titles[page]}</h1><p className="subtitle">{page==='tasks'?'管理共享目录备份，查看最近运行与恢复点。':page==='snapshots'?'查看任务备份版本，恢复到授权共享中的新目录。':'检查 PBS 连接与本地客户端状态。'}</p>{!secure&&<HttpsRequired/>}{denied?<Empty title="需要当前飞牛管理员授权" text={workflowMessage(denied)}><button onClick={()=>{setLoading(true);refresh();}}>重新检查</button></Empty>:loadError?<Empty title="任务加载失败" text={workflowMessage(loadError)}><button onClick={()=>{setLoading(true);refresh();}}>重试</button></Empty>:loading?<div className="card detail" role="status" aria-busy="true"><p>正在读取任务与共享授权…</p>{[1,2,3].map(n=><div className="skeleton" key={n}/>)}</div>:<>{page!=='connection'&&(!data.shares.some(s=>s.readable)||shareError)&&<div className="note warning" role="alert">没有可用的共享授权。请在飞牛应用设置中授权共享，并检查当前管理员目录权限后刷新。</div>}{page==='tasks'?tasksPage():page==='snapshots'?snapshotPage():<ConnectionSettings secure={secure} embedded={embedded} tasks={data.tasks} shares={data.shares} cli={data.cli} shareError={shareError} onDenied={invalidateIdentity} onBusy={value=>setBusy(value?'connection':'')} busy={!!busy} onRefresh={()=>refresh({announce:true})}/>}</>}{notice&&<p className="notice" role="status">{notice}</p>}</main>{panel&&!restricted&&<Panel key={panel.kind+(panel.snapshot?.snapshot??'')} title={panelTitle} subtitle={task?.name??'配置来源和 PBS 目标'} onClose={close} busy={!!busy} narrow={narrow}>{panelBody()}</Panel>}</div><footer><span>手动凭据仅用于单次操作 · 不保存在浏览器</span><span>时间：Asia/Shanghai（UTC+08:00）</span></footer>{confirm&&<DiscardDialog onKeep={()=>{pending.current=null;setConfirm(false);}} onDiscard={()=>{const action=pending.current;pending.current=null;setConfirm(false);setDirty(false);action?.();}}/>}</div>;
}
function Empty({title,text,children}){return <section className="card empty"><div className="symbol">▤</div><h3>{title}</h3><p>{text}</p>{children}</section>;}
function snapshotTime(snapshot){const value=snapshot.split('/').at(-1);return <Time value={value}/>;}
function RunList({runs,onSelect}){return <div className="pb-run-history">{runs.length?runs.map(run=><div className="activity" key={run.id}><div><b>{kindName(run.kind)} · {triggerName(run.trigger)}</b> <Badge state={run.state}/><p><Time value={run.startedAt}/> → <Time value={run.finishedAt}/></p>{run.detail&&<p>{workflowMessage(run.detail)}</p>}</div><button className="link" onClick={()=>onSelect(run)}>详情</button></div>):<p>暂无运行记录。</p>}<p className="caption">最近最多 50 条记录，仅展示脱敏结果。</p></div>;}
export function RunDetail({run,shares=[]}){return <div className="summary"><b>{kindName(run.kind)} · {triggerName(run.trigger)} <Badge state={run.state}/></b><dl className="kv"><dt>开始时间</dt><dd><Time value={run.startedAt}/></dd><dt>结束时间</dt><dd><Time value={run.finishedAt}/></dd>{run.snapshot&&<><dt>快照</dt><dd>{run.snapshot}</dd></>}{run.archive&&<><dt>归档</dt><dd>{run.archive}</dd></>}{run.kind==='restore'&&run.destination&&<><dt>恢复位置</dt><dd>{shares.find(s=>s.id===run.shareId)?.label??'原授权共享'} / {run.destination}</dd></>}</dl>{run.detail&&<ErrorNotice code={run.detail}/>}</div>;}
