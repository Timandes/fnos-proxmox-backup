import React,{useEffect,useRef,useState} from 'react';
import {workflowMessage,workflowRequest} from './proxmox-backup-workflow-api.mjs';
import {mergeMetadata,taskRevision,canReadSource,liveRun,runCounts,scheduleLabel} from './proxmox-backup-ui-state.mjs';
import {Badge,Time,TaskSummary,targetLabel,sourceLabel,ErrorNotice,Panel,DiscardDialog,useNarrow} from './proxmox-backup-ui.jsx';
import {TaskWizard,OperationPanel,RestoreWizard} from './proxmox-backup-panels.jsx';
import {TargetForm,TargetWorkspace,DeleteConfirmation} from './proxmox-backup-targets.jsx';
import {ConnectionSettings} from './proxmox-backup-connection-ui.jsx';
import {GatewayOriginRequired} from './proxmox-backup-diagnostics.jsx';
import {ScheduleForm} from './proxmox-backup-schedule-form.jsx';
import {ExecutionForm} from './proxmox-backup-execution-form.jsx';
import {SchedulingSettings} from './proxmox-backup-scheduling-settings.jsx';
import './proxmox-backup-app.css';

function HeaderLinks(){return <div className="header-links" role="group" aria-label="项目支持">
  <a href="https://github.com/Timandes" target="_blank" rel="noopener noreferrer"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="currentColor"><path d="M12 .75a11.25 11.25 0 0 0-3.56 21.92c.56.1.77-.24.77-.54v-2.1c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.65-1.25-1.65-1.02-.7.08-.69.08-.69 1.13.08 1.73 1.16 1.73 1.16 1.01 1.73 2.65 1.23 3.3.94.1-.73.4-1.23.72-1.51-2.5-.29-5.13-1.25-5.13-5.56 0-1.23.44-2.23 1.16-3.02-.12-.29-.5-1.43.11-2.98 0 0 .95-.3 3.1 1.15a10.8 10.8 0 0 1 5.63 0c2.15-1.45 3.09-1.15 3.09-1.15.61 1.55.23 2.69.11 2.98.72.79 1.16 1.79 1.16 3.02 0 4.32-2.63 5.27-5.14 5.55.4.35.76 1.03.76 2.08v3.11c0 .3.2.65.77.54A11.25 11.25 0 0 0 12 .75Z"/></svg>联系作者</a>
  <a href="https://github.com/Timandes/fnos-proxmox-backup/issues" target="_blank" rel="noopener noreferrer"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 0 1 5 .3c0 1.7-2.5 2-2.5 3.7"/><circle cx="12" cy="16.5" r=".9" fill="currentColor" stroke="none"/></svg>提问题</a>
</div>;}

const adminErrors=new Set(['administrator_required','invalid_gateway_identity']);
const kindName=kind=>({backup:'备份',restore:'恢复',snapshots:'读取快照'}[kind]??'操作');
const triggerName=trigger=>({manual:'手动',schedule:'定时',system:'系统'}[trigger]??'来源未知');
export function BackupApp({secure:originAllowed=typeof location!=='undefined'&&['http:','https:'].includes(location.protocol)&&typeof window.origin==='string'&&window.origin!=='null',embedded=typeof window!=='undefined'&&window.top!==window}={}) {
  const [draftGeneration,setDraftGeneration]=useState(0),[allRuns,setAllRuns]=useState([]),[settings,setSettings]=useState({scheduledConcurrency:2});
  const [data,setData]=useState({tasks:[],targets:[],shares:[],cli:null,capability:null}),[selectedId,setSelected]=useState(''),[selectedTargetId,setTargetSelected]=useState('');
  const [filter,setFilter]=useState('all'),[page,setPage]=useState('tasks'),[tab,setTab]=useState('overview'),[loading,setLoading]=useState(true),[loadError,setLoadError]=useState(''),[shareError,setShareError]=useState(''),[denied,setDenied]=useState('');
  const [busy,setBusy]=useState(''),[panel,setPanel]=useState(null),[dirty,setDirty]=useState(false),[confirm,setConfirm]=useState(false),[notice,setNotice]=useState(''),[panelError,setPanelError]=useState('');
  const [snapshots,setSnapshots]=useState(null),[history,setHistory]=useState([]),[historyLoading,setHistoryLoading]=useState(false),[historyError,setHistoryError]=useState(''),[revision,setRevision]=useState(0);
  const state=useRef({}),sequence=useRef(0),pending=useRef(null),mounted=useRef(true),requestLock=useRef(false),refreshInFlight=useRef(null);const narrow=useNarrow();
  state.current={data,selectedId,panel,dirty};
  const task=data.tasks.find(t=>t.id===selectedId),disabled=!!busy||loading;
  const counts=runCounts(allRuns);
  const secure=originAllowed&&!data.readOnly;
  const target=data.targets.find(a=>a.id===task?.targetId),panelTarget=data.targets.find(a=>a.id===panel?.targetId);
  const metadataDisabled=disabled||!secure||!!shareError;
  const fileDisabled=disabled||!secure||!canReadSource(task,data.shares)||!target?.credentialConfigured;
  function invalidateIdentity(code){sequence.current++;setDenied(code);setLoading(false);setNotice('');setPanelError('');setData({tasks:[],targets:[],shares:[],cli:null,capability:null});setPanel(null);setDirty(false);setSnapshots(null);setHistory([]);setSelected('');setConfirm(false);pending.current=null;}
  function handleError(error){if(adminErrors.has(error.code)){invalidateIdentity(error.code);return true;}return false;}
  function refresh(options={}){
    if(!mounted.current)return Promise.resolve(false);
    if(refreshInFlight.current){return options.force||options.savedTask||options.deletedTaskId||options.savedTarget?refreshInFlight.current.then(()=>refresh(options)):refreshInFlight.current;}
    const operation=refreshNow(options);refreshInFlight.current=operation;
    operation.finally(()=>{if(refreshInFlight.current===operation)refreshInFlight.current=null;});
    return operation;
  }
  async function refreshNow({announce=false,savedTask=null,deletedTaskId=null,savedTarget=null}={}){
    const token=++sequence.current;
    try{
      const status=await workflowRequest('status');
      if(!mounted.current||token!==sequence.current)return false;
      const [tasksResult,sharesResult,schedulingResult,targetsResult]=await Promise.allSettled([workflowRequest('tasks'),workflowRequest('shares'),workflowRequest('scheduling'),workflowRequest('targets')]);
      if(!mounted.current||token!==sequence.current)return false;
      for(const result of [tasksResult,sharesResult,schedulingResult,targetsResult])if(result.status==='rejected'&&adminErrors.has(result.reason.code)){invalidateIdentity(result.reason.code);return false;}
      if(tasksResult.status==='rejected')throw tasksResult.reason;if(targetsResult.status==='rejected')throw targetsResult.reason;
      const tasks=tasksResult.value.tasks;
      if(!tasks.every(t=>typeof t.expectedRevision==='string'&&/^[a-f0-9]{64}$/.test(t.expectedRevision)))throw {code:'metadata_changed'};
      if(!mounted.current||token!==sequence.current)return false;
      if(!tasks.every(t=>targetsResult.value.targets.some(a=>a.id===t.targetId&&a.revision===t.targetRevision)))throw {code:'metadata_changed'};
      const previous=state.current;
      const merge=mergeMetadata(previous.data.tasks,tasks,previous.selectedId);
      const sharesKnown=sharesResult.status==='fulfilled';
      const freshShares=sharesKnown?sharesResult.value.shares:previous.data.shares;
      const freshTask=tasks.find(t=>t.id===previous.selectedId);
      const filePanel=['backup','snapshots','restore','schedule'].includes(previous.panel?.kind);
      const sourceRevoked=sharesKnown&&filePanel&&!canReadSource(freshTask,freshShares);
      const targetRevoked=sharesKnown&&previous.panel?.kind==='restore'&&previous.panel.restoreShareId&&!freshShares.some(s=>s.id===previous.panel.restoreShareId&&s.writable);
      setSelected(merge.selectedId);setDenied('');setLoadError('');
      setShareError(sharesResult.status==='rejected'?sharesResult.reason.code:'');
      setData({tasks,targets:targetsResult.value.targets,shares:freshShares,cli:status.cli,readOnly:status.mode==='demo',capability:schedulingResult.status==='fulfilled'?schedulingResult.value:{available:false}});
      const previousTarget=previous.data.targets.find(a=>a.id===previous.panel?.targetId),freshTarget=targetsResult.value.targets.find(a=>a.id===previous.panel?.targetId);
      const targetInvalidated=!!previousTarget&&previousTarget.revision!==freshTarget?.revision;
      if(sourceRevoked||targetRevoked){setPanel(null);setDirty(false);setSnapshots(null);setNotice('所选任务的共享授权已撤回，操作已关闭。');}
      else if(merge.invalidated||targetInvalidated){setSnapshots(null);if(previous.dirty){setNotice('任务配置已更新；未保存草稿保留，提交时将核验旧版本，请取消后重新打开以载入新配置。');}else {setPanel(null);setDirty(false);setNotice('任务配置已更新，请重新打开操作。');}}
      else if(!sharesKnown)setNotice('共享授权查询暂不可用，未保存草稿和上次共享列表保留；执行时由服务端重新核验授权。');
      else if(announce)setNotice('已刷新共享授权与任务状态。');
      const ownChange=savedTarget&&targetsResult.value.targets.some(a=>a.id===savedTarget.id&&a.revision===savedTarget.revision)||deletedTaskId===previous.selectedId&&!freshTask||savedTask&&taskRevision(tasks.find(t=>t.id===savedTask.id))===taskRevision(savedTask);
      setAllRuns(tasks.flatMap(t=>t.activeRuns??[]));
      const [settingsResult]=await Promise.allSettled([workflowRequest('settings')]);
      if(!mounted.current||token!==sequence.current)return false;
      if(settingsResult.status==='fulfilled')setSettings(settingsResult.value);
      setRevision(n=>n+1);return (!merge.invalidated&&!targetInvalidated||ownChange)&&!sourceRevoked&&!targetRevoked;
    }catch(error){if(mounted.current&&token===sequence.current){if(!handleError(error)){if(state.current.dirty)setNotice('状态刷新失败，未保存草稿保留。'+workflowMessage(error.code??'transport_failed'));else {setLoadError(error.code??'transport_failed');setPanel(null);setDirty(false);setSnapshots(null);}}}return false;
    }finally{if(mounted.current&&token===sequence.current)setLoading(false);}
  }
  useEffect(()=>{mounted.current=true;refresh();return()=>{mounted.current=false;sequence.current++;};},[]);
  useEffect(()=>{if(denied)return;let active=true,timer;
    async function observe(){try{if(!requestLock.current)await refresh();}finally{if(active)timer=setTimeout(observe,2500);}}
    timer=setTimeout(observe,2500);return()=>{active=false;clearTimeout(timer);};
  },[denied]);
  useEffect(()=>{if(!dirty)return;const leave=e=>{e.preventDefault();e.returnValue='';};window.addEventListener('beforeunload',leave);return()=>window.removeEventListener('beforeunload',leave);},[dirty]);
  useEffect(()=>{
    let active=true;setHistory([]);setHistoryError('');if(!selectedId||denied||loadError)return;
    setHistoryLoading(true);workflowRequest('tasks/'+encodeURIComponent(selectedId)+'/runs').then(result=>{if(active)setHistory(result.runs);}).catch(error=>{if(active&&!handleError(error))setHistoryError(error.code);}).finally(()=>{if(active)setHistoryLoading(false);});return()=>{active=false;};
  },[selectedId,revision,denied,loadError]);
  function transition(action){if(busy)return;if(dirty){pending.current=action;setConfirm(true);}else action();}
  function close(){transition(()=>{setPanel(null);setDirty(false);});}
  function open(kind,extra={}){transition(()=>{setPanel({kind,expectedRevision:task?.expectedRevision,targetRevision:data.targets.find(a=>a.id===extra.targetId)?.revision,...extra});setDirty(false);setNotice('');setPanelError('');});}
  function navigate(next){transition(()=>{
    if(next==='snapshots'&&task?.type!=='backup'){
      const source=data.tasks.find(t=>t.type==='backup'&&t.id===task?.config.sourceTaskId)??data.tasks.find(t=>t.type==='backup');
      if(source){setSelected(source.id);if(snapshots?.taskId!==source.id)setSnapshots(null);}
    }
    setPage(next);setPanel(null);setDirty(false);setNotice('');
  });}
  function choose(id){transition(()=>{setSelected(id);setSnapshots(null);setPanel(null);setDirty(false);setTab('overview');});}
  async function saveTask(body){
    if(requestLock.current)return;requestLock.current=true;setBusy('save');
    const editing=panel.kind==='edit';
    if(editing){const {type,...editable}=body;body=editable;}
    try{const result=await workflowRequest(editing?'tasks/'+encodeURIComponent(task.id):'tasks',{method:'POST',body:editing?{...body,expectedRevision:panel.expectedRevision??task.expectedRevision}:body,secure});setSelected(result.task.id);setDirty(false);setPanel(null);setSnapshots(null);const valid=await refresh({savedTask:result.task});if(valid){setSelected(result.task.id);setNotice(editing?'任务修改已保存，运行时将重新检查授权。':'任务已保存，尚未执行备份。');}}
    catch(error){if(!handleError(error)){if(error.code==='task_changed')await refresh();else setPanelError(error.code);}}
    finally{requestLock.current=false;if(mounted.current)setBusy('');}
  }
  async function operate(kind,form,body={}){
    if(requestLock.current)return;requestLock.current=true;
    const activeTask=task,key=taskRevision(task),oldPanel=panel;
    // Business requests use private saved Target credentials; admission is asynchronous.
    const operation=workflowRequest('tasks/'+encodeURIComponent(task.id)+'/'+(kind==='backup'||kind==='retry'?'run':kind),{method:'POST',body:{...body,expectedRevision:panel?.expectedRevision??activeTask.expectedRevision},secure});
    setBusy(kind);setDirty(false);setPanel({kind:'running',operation:kind});
    try{
      const result=await operation;
      if(!mounted.current)return;
      if(kind==='snapshots'){
        const valid=await refresh();
        if(valid&&key===taskRevision(state.current.data.tasks.find(t=>t.id===activeTask.id))){setSnapshots({taskId:activeTask.id,key,items:result.snapshots});setPage('snapshots');setPanel(null);setNotice(result.snapshots.length?'已读取任务快照。':'查询成功，此任务暂无快照。');}
      }else{
        setAllRuns(runs=>[result.run,...runs.filter(r=>r.id!==result.run.id)]);
        requestLock.current=false;setBusy('');
        setPanel(null);setNotice('执行请求已受理，最终结果请查看执行记录。');
        if(result.task){setSelected(result.task.id);setPage('tasks');setTab('runs');}
        void refresh({force:true}).then(()=>{if(mounted.current&&result.task)setSelected(result.task.id);});
      }
    }catch(error){if(mounted.current&&!handleError(error)){const valid=await refresh();if(valid)setPanel({kind:'result',operation:kind,ok:false,code:error.code,restore:kind==='restore'?{snapshot:oldPanel.snapshot,body}:null});}}
    finally{requestLock.current=false;if(mounted.current)setBusy('');}
  }
  async function saveConfiguration(kind,value,expectedRevision=task?.expectedRevision){
    if(requestLock.current)return;requestLock.current=true;setBusy(kind);setPanelError('');
    try{await workflowRequest(kind==='settings'?'settings':'tasks/'+encodeURIComponent(task.id)+(kind==='schedule'?'/schedule':''),{method:'POST',secure,body:kind==='settings'?value:kind==='schedule'?{schedule:value,expectedRevision}:{name:task.name,targetId:task.targetId,config:task.type==='backup'?{shareId:task.config.shareId,source:task.config.source}:task.config,execution:value,expectedRevision}});setDirty(false);setNotice('设置已保存；已开始执行保留原配置。');await refresh({force:true});setDraftGeneration(n=>n+1);}
    catch(error){if(!handleError(error)){setPanelError(error.code);setNotice(workflowMessage(error.code));}}
    finally{requestLock.current=false;if(mounted.current)setBusy('');}
  }
  function snapshotPage(){const list=task&&snapshots?.taskId===task.id&&snapshots.key===taskRevision(task)?snapshots.items:null;
    if(!task||task.type!=='backup')return <Empty title="还没有备份任务" text="先创建任务并完成备份，再查看快照。"><button onClick={()=>navigate('tasks')}>前往备份任务</button></Empty>;
    return <><div className="snapshot-title"><label>备份任务<select aria-label="当前任务" value={selectedId} disabled={disabled} onChange={e=>choose(e.target.value)}>{data.tasks.filter(t=>t.type==='backup').map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label><button disabled={fileDisabled} onClick={()=>open('snapshots')}>{list?'刷新快照':'读取快照'}</button></div><p className="caption">{targetLabel(task,data.targets)} · 仅显示当前任务备份组</p>{!list?<Empty title="读取此任务的快照" text="使用目标已保存的凭据，从 PBS 查询快照与归档。"><button className="primary" disabled={fileDisabled} onClick={()=>open('snapshots')}>读取任务快照</button></Empty>:!list.length?<Empty title="此任务还没有快照" text="已成功查询 PBS，当前任务备份组中没有可用快照。"/>:<section className="card"><table className="table" aria-label="任务快照"><thead><tr><th>快照时间</th><th>归档</th><th/></tr></thead><tbody>{list.map(s=><tr key={s.snapshot}><td><b>{snapshotTime(s.snapshot)}</b><small>{s.snapshot}</small></td><td>{s.archives.length} 个归档</td><td><button data-snapshot={s.snapshot} disabled={fileDisabled||!data.shares.some(s=>s.writable)||!s.archives.length} onClick={()=>open('restore',{snapshot:s})}>恢复到新目录</button></td></tr>)}</tbody></table></section>}<p className="caption">仅恢复到新目录；不提供覆盖、快照删除或文件树浏览。</p></>;
  }
  function tasksPage(){return <><div className="toolbar"><button className="primary" disabled={metadataDisabled||!data.shares.some(s=>s.readable)} onClick={()=>{if(data.targets.length)open('create');else {setPage('targets');open('target-create');}}}>＋ 新建任务</button><button disabled={fileDisabled||!task} onClick={()=>task.type==='restore'?operate('retry'):open('backup')}>{task?.type==='restore'?'再次执行恢复':'立即备份'}</button><label className="task-filter">类型<select aria-label="筛选任务类型" value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">全部</option><option value="backup">备份</option><option value="restore">恢复</option></select></label><span className="count">{data.tasks.length} 个任务 · 定时运行 {counts.scheduled} / {settings.scheduledConcurrency} · 等待 {counts.waiting} · 手动运行 {counts.manual}</span><button className="quiet small" disabled={disabled} onClick={()=>refresh({announce:true})}>刷新共享与任务</button></div>{!data.tasks.length?<Empty title="创建第一个备份任务" text="选择已授权共享和已保存备份目标。保存任务不会执行备份。"/>:<><section className="card"><table className="table" aria-label="备份任务列表"><thead><tr><th>任务 / 来源</th><th className="target-col">备份目标</th><th>计划</th><th>最近结果</th></tr></thead><tbody>{data.tasks.filter(t=>filter==='all'||t.type===filter).map(t=><tr key={t.id} className={'selectable-row '+(t.id===selectedId?'selected':'')} aria-selected={t.id===selectedId} aria-disabled={!!busy} onClick={()=>{if(!busy)choose(t.id);}}><td><button className="task-link" disabled={!!busy} onClick={e=>{e.stopPropagation();choose(t.id);}}>{t.name}</button><small>{t.type==='restore'?'恢复':'备份'} · {sourceLabel(t,data.shares)}</small></td><td className="target-col">{data.targets.find(a=>a.id===t.targetId)?.datastore??'目标不可用'}<small>{data.targets.find(a=>a.id===t.targetId)?.namespace||'根命名空间'}</small></td><td><span className="caption">{scheduleLabel(t.schedule)}</span></td><td><Badge state={allRuns.find(r=>r.taskId===t.id&&liveRun(r))?.state??t.lastRun?.state??t.state}/><small><Time value={t.lastRun?.finishedAt??t.lastRun?.startedAt}/></small></td></tr>)}</tbody></table></section>{task&&<section className="card"><div className="section-head"><h3>{task.name}</h3><div className="actions"><button className="small danger" disabled={disabled||!secure||historyLoading||!!historyError} onClick={()=>open('delete-task')}>删除任务</button><button className="small" disabled={metadataDisabled} onClick={()=>open('edit')}>编辑任务</button></div></div><div className="tabs" role="tablist" aria-label="任务详情"><button role="tab" aria-selected={tab==='overview'} className={tab==='overview'?'active':''} onClick={()=>transition(()=>setTab('overview'))}>任务概览</button>{task.type==='backup'&&<button role="tab" aria-selected={tab==='schedule'} onClick={()=>transition(()=>setTab('schedule'))}>定时设置</button>}<button role="tab" aria-selected={tab==='execution'} onClick={()=>transition(()=>setTab('execution'))}>执行设置</button><button role="tab" aria-selected={tab==='runs'} className={tab==='runs'?'active':''} onClick={()=>transition(()=>setTab('runs'))}>运行记录</button></div><div className="detail">{tab==='schedule'?<ScheduleForm key={task.id+':schedule:'+draftGeneration} task={task} secure={secure} disabled={disabled||!secure} onDirty={()=>setDirty(true)} onSave={(value,expected)=>saveConfiguration('schedule',value,expected)} onCancel={()=>transition(()=>setTab('overview'))}/>:tab==='execution'?<ExecutionForm key={task.id+':execution:'+draftGeneration} task={task} disabled={disabled||!secure} onDirty={()=>setDirty(true)} onSave={(value,expected)=>saveConfiguration('execution',value,expected)} onCancel={()=>transition(()=>setTab('overview'))}/>:tab==='runs'?<><ErrorNotice code={historyError}/>{historyLoading?<p role="status">正在读取运行记录…</p>:<RunList disabled={disabled||!secure} runs={history.slice(0,50)} onDelete={run=>open('delete-run',{run})} onSelect={run=>open('run',{run})}/>}</>:<><dl className="kv"><dt>操作类型</dt><dd>{task.type==='restore'?'恢复':'备份'}</dd><dt>固定执行身份</dt><dd>{task.executionUid==null?'尚未绑定':`fnOS UID ${task.executionUid}`}</dd><dt>超时上限</dt><dd>{task.execution?.timeoutSeconds??1800} 秒</dd><dt>同任务冲突</dt><dd>{task.execution?.overlapPolicy??'skip'}</dd>{task.type==='restore'&&<><dt>来源快照</dt><dd>{task.config.snapshot}</dd><dt>归档</dt><dd>{task.config.archive}</dd></>}<dt>来源 / 恢复目录</dt><dd>{sourceLabel(task,data.shares)}</dd><dt>备份目标</dt><dd>{targetLabel(task,data.targets)}</dd><dt>最近结果</dt><dd><Badge state={allRuns.find(r=>r.taskId===task.id&&liveRun(r))?.state??task.lastRun?.state??task.state}/> <Time value={task.lastRun?.finishedAt??task.lastRun?.startedAt}/>{task.lastRun?.detail&&<p>{workflowMessage(task.lastRun.detail)}</p>}</dd></dl><div className="actions">{target&&!target.credentialConfigured&&<button disabled={disabled||!secure} onClick={()=>{setPage('targets');open('target-edit',{targetId:target.id});}}>配置目标凭据</button>}{task.type==='backup'&&<button disabled={fileDisabled} onClick={()=>navigate('snapshots')}>查看快照</button>}<button className="quiet" onClick={()=>transition(()=>setTab('runs'))}>查看运行记录</button></div>{task.type==='backup'&&<div className="schedule-row"><span>备份计划：{scheduleLabel(task.schedule)}</span><button className="link" disabled={disabled} onClick={()=>transition(()=>setTab('schedule'))}>定时设置</button>{data.capability?.errors?.filter(e=>!e.taskId||e.taskId===task.id).map((e,i)=><ErrorNotice key={i} code={e.code}/>)}</div>}</>}</div></section>}</>}</>;}
  async function saveTarget(body){
    if(requestLock.current)return;requestLock.current=true;setBusy('save-target');
    try{const result=await workflowRequest(panel.kind==='target-edit'?'targets/'+panelTarget.id:'targets',{method:'POST',secure,body:panelTarget?{...body,expectedRevision:panel.targetRevision??panelTarget.revision}:body});setDirty(false);setPanel(null);setTargetSelected(result.target.id);if(await refresh({savedTarget:result.target}))setNotice('备份目标已保存。');}
    catch(error){if(!handleError(error)){if(['target_changed','target_not_found'].includes(error.code))await refresh();else setPanelError(error.code);}}
    finally{body.secret='';requestLock.current=false;if(mounted.current)setBusy('');}
  }
  async function testSavedTarget(item){
    if(requestLock.current)return;requestLock.current=true;setBusy('target-test');setPanel({kind:'target-testing',targetId:item.id});setDirty(false);setPanelError('');
    try{const result=await workflowRequest('targets/'+item.id+'/test',{method:'POST',secure,body:{expectedRevision:item.revision}});if(await refresh())setPanel({kind:'target-test-result',targetId:item.id,ok:result.state==='connected'});}
    catch(error){if(!handleError(error)){if(['target_changed','target_not_found'].includes(error.code))await refresh();else setPanel({kind:'target-test-result',targetId:item.id,server:{host:item.host,port:item.port},code:error.code});}}
    finally{requestLock.current=false;if(mounted.current)setBusy('');}
  }
  async function removeItem(){
    if(requestLock.current)return;requestLock.current=true;setBusy('delete');const kind=panel.kind;
    const path=kind==='delete-target'?'targets/'+panelTarget.id+'/delete':kind==='delete-task'?'tasks/'+task.id+'/delete':'tasks/'+task.id+'/runs/'+panel.run.id+'/delete';
    try{await workflowRequest(path,{method:'POST',secure,body:{expectedRevision:kind==='delete-target'?panelTarget.revision:task.expectedRevision}});setPanel(null);setSnapshots(null);if(await refresh({deletedTaskId:kind==='delete-task'?task.id:null}))setNotice('已删除应用记录；用户文件和 PBS 备份均保留。');}
    catch(error){if(!handleError(error)){if(['target_changed','task_changed','target_not_found','run_not_found'].includes(error.code))await refresh();else setPanelError(error.code);}}
    finally{requestLock.current=false;if(mounted.current)setBusy('');}
  }
  function panelBody(){if(!panel)return null;
    if(['target-create','target-edit'].includes(panel.kind))return <><ErrorNotice code={panelError}/><TargetForm tasks={data.tasks} target={panelTarget} disabled={!!busy} onSave={saveTarget} onCancel={close} onDirty={()=>{setDirty(true);setPanelError('');}}/></>;
    if(panel.kind==='target-testing')return <p role="status">正在测试已保存的目标连接…</p>;
    if(panel.kind==='target-test-result')return <>{panel.ok?<div className="note">连接成功，已验证目标存储位置。</div>:<ErrorNotice code={panel.code} server={panel.server}/>}<button onClick={close}>关闭</button></>;
    if(panel.kind.startsWith('delete-'))return <><ErrorNotice code={panelError}/><DeleteConfirmation kind={panel.kind.slice(7)} item={panel.kind==='delete-target'?panelTarget:panel.kind==='delete-task'?task:panel.run} tasks={data.tasks} runCount={history.length} disabled={!!busy} onCancel={close} onConfirm={removeItem}/></>;
    if(!task&&panel.kind!=='create')return null;
    if(['create','edit'].includes(panel.kind))return <><ErrorNotice code={panelError}/><TaskWizard task={panel.kind==='edit'?task:undefined} shares={data.shares} targets={data.targets} disabled={!!busy} onDirty={()=>{setDirty(true);setPanelError('');}} onCancel={close} onSave={saveTask}/></>;
    if(['backup','snapshots'].includes(panel.kind))return <OperationPanel kind={panel.kind} task={task} shares={data.shares} targets={data.targets} onCancel={close} onSubmit={form=>operate(panel.kind,form)}/>;
    if(panel.kind==='restore')return <RestoreWizard task={task} snapshot={panel.snapshot} shares={data.shares} initialDestination={panel.destination} onScope={restoreShareId=>setPanel(p=>({...p,restoreShareId}))} onDirty={()=>setDirty(true)} onCancel={close} onSubmit={(form,body)=>operate('restore',form,body)}/>;
    if(panel.kind==='running')return <><TaskSummary task={task} shares={data.shares} targets={data.targets}/><div className="busy-line" role="status"><i className="spinner"/>{kindName(panel.operation)}正在执行…</div><div className="progress"/><p>正在使用目标已保存的凭据，请等待服务返回结果。</p><p className="caption">不提供虚构百分比；请求受理后可继续运行其他任务。离开页面不会取消后端任务。</p></>;
    if(panel.kind==='run')return <RunDetail run={panel.run} shares={data.shares}/>;
    if(panel.kind==='result')return <><div className={'result-icon '+(panel.ok?'':'bad')}>{panel.ok?'✓':'!'}</div>{panel.ok?<><h3>{kindName(panel.operation)}成功</h3><p>{panel.operation==='restore'?<>已恢复到 {data.shares.find(s=>s.id===panel.restore?.body.shareId)?.label??'授权共享'} / {panel.restore?.body.destination}，原有目录未更改。</>:'已创建任务的新快照。'}</p></>:<ErrorNotice code={panel.code??'unknown'}/>}<div className="panel-footer"><button onClick={close}>关闭</button>{panel.ok?<button className="primary" onClick={()=>{setPanel(null);if(panel.operation==='backup')setPage('snapshots');else {setPage('tasks');setTab('runs');}}}>{panel.operation==='backup'?'查看快照':'查看运行记录'}</button>:<button className="primary" disabled={fileDisabled} onClick={()=>{if(panel.operation==='retry'){operate('retry');}else if(panel.operation==='restore')setPanel({kind:'restore',snapshot:panel.restore.snapshot,destination:panel.restore.body.destination});else setPanel({kind:panel.operation});}}>{panel.code==='target_exists'?'修改恢复位置':'重新检查并操作'}</button>}</div></>;
  }
  const titles={tasks:'备份任务',settings:'应用设置',targets:'备份目标',snapshots:'快照与恢复',connection:'应用状态'};
  const panelTitle=panel?({'target-create':'新建目标','target-edit':'编辑目标','target-testing':'测试连接','target-test-result':'测试连接','delete-target':'删除目标','delete-task':'删除任务','delete-run':'删除运行记录',create:'新建任务',edit:'编辑任务',backup:'立即备份',snapshots:'读取任务快照',restore:'恢复到新目录',schedule:'备份计划',run:'运行详情',running:'正在'+kindName(panel.operation),result:panel.ok?kindName(panel.operation)+'完成':'操作未完成'}[panel.kind]):'';
  const restricted=!!denied||!!loadError;
  return <div className="pb-app window"><header inert={narrow&&!!panel||undefined}><b className="logo">P</b><strong>Proxmox Backup</strong><span className="sub">/ 飞牛桌面应用</span><HeaderLinks/></header><div className={'grid '+(panel?'open':'')}><nav aria-label="主导航" inert={narrow&&!!panel||undefined}>{Object.entries(titles).map(([id,label])=><button key={id} className={page===id?'active':''} aria-current={page===id?'page':undefined} disabled={!!busy} onClick={()=>navigate(id)}>{label}</button>)}{!restricted&&!loading&&<div className="target"><div className="eyebrow">所选任务的备份目标</div><b>{target?.name??'尚未配置'}</b><p>{target?target.datastore+' / '+(target.namespace||'根命名空间'):'创建任务后显示'}</p><span className="caption">{task?'任务：'+task.name:'在备份目标中保存凭据'}</span></div>}</nav><main inert={narrow&&!!panel||undefined}><h1 id="main-title" tabIndex="-1">{denied?'无法访问工作区':titles[page]}</h1><p className="subtitle">{page==='tasks'?'管理共享目录备份，查看最近运行与恢复点。':page==='snapshots'?'查看任务备份版本，恢复到授权共享中的新目录。':page==='targets'?'统一管理 PBS 连接配置，供多个任务引用。':'检查本地客户端和共享授权状态。'}</p>{!originAllowed&&<GatewayOriginRequired/>}{denied?<Empty title="需要当前飞牛管理员授权" text={workflowMessage(denied)}><button onClick={()=>{setLoading(true);refresh();}}>重新检查</button></Empty>:loadError?<Empty title="任务加载失败" text={workflowMessage(loadError)}><button onClick={()=>{setLoading(true);refresh();}}>重试</button></Empty>:loading?<div className="card detail" role="status" aria-busy="true"><p>正在读取任务与共享授权…</p>{[1,2,3].map(n=><div className="skeleton" key={n}/>)}</div>:<>{['tasks','snapshots'].includes(page)&&(!data.shares.some(s=>s.readable)||shareError)&&<div className="note warning" role="alert">没有可用的共享授权。请在飞牛应用设置中授权共享，并检查当前管理员目录权限后刷新。</div>}{page==='tasks'?tasksPage():page==='snapshots'?snapshotPage():page==='settings'?<SchedulingSettings settings={settings} disabled={disabled||!secure} onDirty={()=>setDirty(true)} onSave={value=>saveConfiguration('settings',value)}/>:page==='targets'?<TargetWorkspace targets={data.targets} tasks={data.tasks} selectedId={selectedTargetId} onSelect={id=>transition(()=>{setTargetSelected(id);setPanel(null);setDirty(false);})} onTask={id=>{choose(id);setPage('tasks');}} onCreate={()=>open('target-create')} onEdit={a=>open('target-edit',{targetId:a.id})} onTest={testSavedTarget} onDelete={a=>open('delete-target',{targetId:a.id})} disabled={disabled} secure={secure}/>:<ConnectionSettings secure={secure} embedded={embedded} tasks={data.tasks} shares={data.shares} cli={data.cli} shareError={shareError} onDenied={invalidateIdentity} onBusy={value=>setBusy(value?'connection':'')} busy={!!busy} onRefresh={()=>refresh({announce:true})}/>}</>}{notice&&<p className="notice" role="status">{notice}</p>}</main>{panel&&!restricted&&<Panel key={panel.kind+(panel.snapshot?.snapshot??'')} title={panelTitle} subtitle={task?.name??'配置来源和 PBS 目标'} onClose={close} busy={!!busy} narrow={narrow}>{panelBody()}</Panel>}</div><footer inert={narrow&&!!panel||undefined}><span>凭据随目标保存在应用私有库 · 不保存在浏览器</span><span className="footer-copyright">Copyright 2026 Timandes White</span><span className="footer-timezone">显示时间：UTC</span></footer>{confirm&&<DiscardDialog onKeep={()=>{pending.current=null;setConfirm(false);}} onDiscard={()=>{const action=pending.current;pending.current=null;setConfirm(false);setDirty(false);action?.();}}/>}</div>;
}
function Empty({title,text,children}){return <section className="card empty"><div className="symbol">▤</div><h3>{title}</h3><p>{text}</p>{children}</section>;}
function snapshotTime(snapshot){const value=snapshot.split('/').at(-1);return <Time value={value}/>;}
function RunList({runs,onSelect,onDelete,disabled}){return <div className="pb-run-history">{runs.length?runs.map(run=><div className="activity" key={run.id}><div><b>{kindName(run.kind)} · {triggerName(run.trigger)}</b> <Badge state={run.state}/>{run.recordOrigin==='legacy'&&<p>旧版本历史，仅供查看。</p>}<p><Time value={run.startedAt}/> → <Time value={run.finishedAt}/></p>{run.detail&&<p>{workflowMessage(run.detail)}</p>}</div><div className="actions"><button className="link" onClick={()=>onSelect(run)}>详情</button><button className="link danger" aria-label="删除运行记录" disabled={disabled||liveRun(run)} onClick={()=>onDelete(run)}>删除</button></div></div>):<p>暂无运行记录。</p>}<p className="caption">最近最多 50 条记录，仅展示脱敏结果。</p></div>;}
export function RunDetail({run,shares=[]}){return <div className="summary"><b>{kindName(run.kind)} · {triggerName(run.trigger)} <Badge state={run.state}/></b><dl className="kv"><dt>执行时目标</dt><dd>{run.targetName??'历史目标未知'}{run.targetSummary&&<p>{run.targetSummary}</p>}</dd><dt>执行身份</dt><dd>{run.executionUid==null?'历史未保存':`UID ${run.executionUid}`}</dd>{[['接收时间',run.requestedAt],['计划时间',run.scheduledAt],['触发时间',run.triggeredAt],['下次计划',run.nextScheduledAt],['本次截止',run.deadlineAt]].map(([label,value])=><React.Fragment key={label}><dt>{label}</dt><dd><Time value={value}/></dd></React.Fragment>)}<dt>开始时间</dt><dd><Time value={run.startedAt}/></dd><dt>结束时间</dt><dd><Time value={run.finishedAt}/></dd>{run.snapshot&&<><dt>快照</dt><dd>{run.snapshot}</dd></>}{run.archive&&<><dt>归档</dt><dd>{run.archive}</dd></>}{run.kind==='restore'&&run.destination&&<><dt>恢复位置</dt><dd>{shares.find(s=>s.id===run.shareId)?.label??'原授权共享'} / {run.destination}</dd></>}</dl>{run.detail&&<ErrorNotice code={run.detail}/>}</div>;}
