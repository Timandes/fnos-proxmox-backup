import React, {useEffect, useRef, useState} from 'react';
import {ScheduleForm} from './proxmox-backup-schedule-form.jsx';
import {workflowMessage, workflowRequest, workflowState} from './proxmox-backup-workflow-api.mjs';

function RunTime({value, timeZone = 'UTC'}) {
  const date = typeof value === 'string' ? new Date(value) : new Date(NaN);
  return Number.isFinite(date.getTime())
    ? <time dateTime={date.toISOString()}>{date.toLocaleString('zh-CN', {timeZone})}（{timeZone}）</time> : '—';
}

function labelFor(labels, key, fallback) {
  return Object.hasOwn(labels, key) ? labels[key] : fallback;
}

export function RunHistory({runs = []}) {
  const history = Array.isArray(runs) ? runs.filter(run => run && typeof run === 'object').slice(0, 50) : [];
  return <div className="pb-run-history">
    <h4>运行记录</h4>
    <p>显示最近最多 50 条记录；仅展示脱敏结果，不显示原始日志。</p>
    {history.length ? <ol>{history.map((run, index) => <li key={run.id ?? index}>
      <p>{labelFor({backup:'备份',restore:'恢复'}, run.kind, '操作')} ·
        {labelFor({manual:'手动',schedule:'定时',system:'系统'}, run.trigger, '来源未知')} ·
        <strong>{run.state === 'skipped' ? '已跳过' : workflowState(run.state)}</strong></p>
      <p>开始时间：<RunTime value={run.startedAt} />
        {run.finishedAt && <> · 结束时间：<RunTime value={run.finishedAt} /></>}</p>
      {run.detail && <p>{workflowMessage(run.detail)}</p>}
    </li>)}</ol> : <p>暂无运行记录。</p>}
  </div>;
}

export function ScheduleControls({task,disabled=false,secure,capability,onSave,onCancel,onDirty}) {
 if(task.type==='restore')return null;
 return <section className="pb-schedule-controls"><h4>定时设置</h4>{capability?.errors?.filter(e=>!e.taskId||e.taskId===task.id).map((e,i)=><p role="status" key={i}>{workflowMessage(e.code)}</p>)}{!secure?<p role="alert">当前页面来源不可用，请从飞牛桌面重新打开应用。</p>:<><ScheduleForm task={task} disabled={disabled} secure={secure} onSave={onSave} onCancel={onCancel} onDirty={onDirty}/>{capability?.available===false&&<p role="status">{workflowMessage('schedule_unavailable')}</p>}</>}</section>;
}

export function TaskAutomation(props){return <TaskAutomationSession key={props.task.id} {...props}/>;}

function TaskAutomationSession({task, disabled = false, secure, onRefresh}) {
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const [savedBaseline,setSavedBaseline]=useState(null),[formGeneration,setFormGeneration]=useState(0);
  const [capability, setCapability] = useState(null);
  const [runs, setRuns] = useState([]);
  const [saving, setSaving] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [status, setStatus] = useState('');
  const taskPath = 'tasks/' + encodeURIComponent(task.id);

  useEffect(() => {
    let active = true;
    setCapability(null);
    workflowRequest('scheduling').then(result => {
      if (active) setCapability(result);
    }).catch(error => {
      if (active) {
        setCapability({available:false});
        setStatus(workflowMessage(error.code));
      }
    });
    return () => { active = false; };
  }, [task.id]);

  useEffect(() => {
    let active = true;
    setRuns([]);
    setHistoryBusy(true);
    workflowRequest(taskPath + '/runs').then(result => {
      if (active) setRuns(Array.isArray(result?.runs) ? result.runs : []);
    }).catch(error => {
      if (active) setStatus(workflowMessage(error.code));
    }).finally(() => { if (active) setHistoryBusy(false); });
    return () => { active = false; };
  }, [task.id, task.lastRun]);

  async function refreshRuns() {
    setHistoryBusy(true);
    try {
      const result = await workflowRequest(taskPath + '/runs');
      if(mounted.current)setRuns(Array.isArray(result?.runs) ? result.runs : []);
    } catch (error) {
      if(mounted.current)setStatus(workflowMessage(error.code));
    } finally {
      if(mounted.current)setHistoryBusy(false);
    }
  }

  async function changeSchedule(schedule,expectedRevision) {
    if(!secure||disabled||saving)return;
    setSaving(true);
    try{const result=await workflowRequest(taskPath+'/schedule',{method:'POST',secure,body:{schedule,expectedRevision}});if(!mounted.current)return;setSavedBaseline(result.task);setFormGeneration(n=>n+1);setStatus('定时设置已保存。');await onRefresh?.();if(mounted.current)await refreshRuns();}
    catch(error){if(mounted.current)setStatus(workflowMessage(error.code));}finally{if(mounted.current)setSaving(false);}
  }

  return <section className="pb-task-automation" aria-label="任务定时与运行记录">
    <ScheduleControls key={task.id+':'+formGeneration} task={savedBaseline?.id===task.id?savedBaseline:task} secure={secure} disabled={disabled || saving}
      capability={capability} onSave={changeSchedule} />
    <p role="status" aria-live="polite">{status}</p>
    <button type="button" disabled={historyBusy || saving} onClick={refreshRuns}>刷新运行记录</button>
    <RunHistory runs={runs} />
  </section>;
}
