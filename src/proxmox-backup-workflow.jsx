import React from 'react';
import {workflowMessage, workflowState} from './proxmox-backup-workflow-api.mjs';
import './proxmox-backup-workflow.css';
import {BackupApp} from './proxmox-backup-app.jsx';
import {TaskWizard} from './proxmox-backup-panels.jsx';
import {Limits} from './proxmox-backup-ui.jsx';

function RunTime({value}) {
  const date = value?new Date(value):new Date(NaN);
  return Number.isFinite(date.getTime()) ? <time dateTime={date.toISOString()}>{date.toLocaleString('zh-CN')}</time> : '—';
}

export function RunSummary({task}) {
  const run = task.lastRun;
  return <div className="pb-run-summary" aria-live="polite">
    <p>任务状态：<strong>{workflowState(task.state)}</strong></p>
    {run && <>
      <p>最近{run.kind === 'backup' ? '备份' : run.kind === 'restore' ? '恢复' : '操作'}：<strong>{workflowState(run.state)}</strong></p>
      <p>开始时间：<RunTime value={run.startedAt} />{run.finishedAt && <> · 结束时间：<RunTime value={run.finishedAt} /></>}</p>
      {run.detail && <p role="status">{workflowMessage(run.detail)}</p>}
    </>}
  </div>;
}

export function TaskEditor(props){return <TaskWizard {...props}/>;}

export function ManualWorkflow({secure}){return <><Limits/><BackupApp secure={secure}/></>;}
