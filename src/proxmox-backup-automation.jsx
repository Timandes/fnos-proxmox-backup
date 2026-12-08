import React, {useEffect, useState} from 'react';
import {RequiredMark} from './proxmox-backup-ui.jsx';
import {credentialOperation, workflowMessage, workflowRequest, workflowState} from './proxmox-backup-workflow-api.mjs';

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

function enablementReason(task,target=task.connection) {
  if (!task.manualBackupAt) return '请先使用当前配置完成一次成功手动备份，再启用定时。';
  if (target?.authMethod !== 'token') return '定时执行只支持专用 Token，请修改任务连接并重新完成手动备份。';
  if (typeof target?.namespace !== 'string' || !target.namespace.trim()) {
    return '定时执行需要专用 Token 与非空命名空间，以便核验最小权限和任务作用域。';
  }
  return '';
}

export function ScheduleControls({task, target, capability, disabled = false, secure, onSubmit, onDisable}) {
  const schedule = task.schedule ?? {enabled:false};
  const busy = disabled || task.state === 'running';
  const reason = enablementReason(task,target);
  return <div className="pb-schedule-controls">
    <h4>每日定时备份</h4>
    <p>默认关闭；启用后每天按明确选择的时区执行一次。夏令时跳过不存在的当地时间；重复时刻仅取首次。</p>
    <p>错过时间达到 60 秒或任务忙碌时跳过，不补跑；重启不追补。停服会中断正在执行的操作，请检查运行记录后手动重试。</p>
    <p>定时仅使用明确授权的最小权限专用 Token，并在每次运行时复核管理员权限、共享路径和任务作用域。
      手动操作的密码与 Token 不会被复用或保存为定时凭据。</p>
    {!secure && <p role="alert">当前页面来源不可用，请从飞牛桌面重新打开应用。</p>}
    {!capability && <p role="status">正在核验安全凭据服务与权限…</p>}
    {capability && capability.available !== true && <p role="status">安全凭据服务或权限核验不可用，定时执行保持关闭。</p>}
    {schedule.enabled ? <>
      <p>已启用：每天 {schedule.time} · 时区：{schedule.timeZone}</p>
      <p>下次执行：<RunTime value={schedule.nextRunAt} timeZone={schedule.timeZone} /></p>
      <p>关闭定时不取消已经开始的操作；请等待当前操作结束后再关闭。</p>
      <button type="button" disabled={busy || !secure} onClick={onDisable}>关闭定时</button>
    </> : <>
      <p>定时状态：已关闭。</p>
      {secure && capability?.available === true && <>
        {reason && <p role="status">{reason}</p>}
        <form method="post" autoComplete="off" aria-label="启用每日定时" onSubmit={onSubmit}>
          <fieldset disabled={busy || !!reason}>
            <label>定时时间<RequiredMark/><input name="time" aria-label="定时时间" type="time" defaultValue="02:00" required /></label>
            <label>定时时区<RequiredMark/><input name="timeZone" aria-label="定时时区" placeholder="例如 Asia/Shanghai 或 UTC" required maxLength="100" /></label>
            <label>定时专用 Token 密钥<RequiredMark/><input name="secret" aria-label="定时专用 Token 密钥" type="password" autoComplete="new-password"
              spellCheck={false} autoCapitalize="none" required maxLength="256" /></label>
            <button type="submit">启用定时</button>
          </fieldset>
        </form>
      </>}
    </>}
  </div>;
}

// The uncontrolled password input is emptied synchronously by credentialOperation;
// neither the component state nor the saved task receives the Token secret.
export function saveTaskSchedule(form, task, secure) {
  return credentialOperation(form, 'tasks/' + encodeURIComponent(task.id) + '/schedule', {
    enabled:true,
    time:form.elements.namedItem('time').value,
    timeZone:form.elements.namedItem('timeZone').value,
  }, secure);
}

export function TaskAutomation({task, disabled = false, secure, onRefresh}) {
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
      if (active) setCapability({available:result?.available === true});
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
      setRuns(Array.isArray(result?.runs) ? result.runs : []);
    } catch (error) {
      setStatus(workflowMessage(error.code));
    } finally {
      setHistoryBusy(false);
    }
  }

  async function changeSchedule(event, enabled) {
    event?.preventDefault();
    const form = event?.currentTarget;
    if (!secure || disabled || saving || task.state === 'running'
        || (enabled && (capability?.available !== true || enablementReason(task)))) {
      const input = form?.elements?.namedItem('secret');
      if (input) input.value = '';
      return;
    }
    const operation = enabled ? saveTaskSchedule(form, task, secure)
      : workflowRequest(taskPath + '/schedule', {method:'POST',secure,body:{enabled:false}});
    setSaving(true);
    setStatus('正在保存定时设置…');
    try {
      await operation;
      setStatus(enabled ? '每日定时已启用。' : '每日定时已关闭。');
      if (onRefresh) await onRefresh();
      await refreshRuns();
    } catch (error) {
      setStatus(workflowMessage(error.code));
    } finally {
      setSaving(false);
    }
  }

  return <section className="pb-task-automation" aria-label="任务定时与运行记录">
    <ScheduleControls task={task} secure={secure} disabled={disabled || saving}
      capability={capability} onSubmit={event => changeSchedule(event, true)}
      onDisable={() => changeSchedule(null, false)} />
    <p role="status" aria-live="polite">{status}</p>
    <button type="button" disabled={historyBusy || saving} onClick={refreshRuns}>刷新运行记录</button>
    <RunHistory runs={runs} />
  </section>;
}
