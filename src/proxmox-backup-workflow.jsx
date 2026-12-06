import React, {useEffect, useState} from 'react';
import {credentialOperation, workflowMessage, workflowRequest, workflowState} from './proxmox-backup-workflow-api.mjs';
import './proxmox-backup-workflow.css';
import {TaskAutomation} from './proxmox-backup-automation.jsx';

function RunTime({value}) {
  const date = new Date(value);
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

function Credential({kind, method}) {
  return <label>{kind}凭据（{method === 'password' ? '密码' : 'Token 密钥'}）
    <input name="secret" type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none" maxLength="256" required />
  </label>;
}

function TaskForm({task, shares, disabled, onSubmit, onCancel}) {
  const connection = task?.connection ?? {};
  const [authMethod, setAuthMethod] = useState(connection.authMethod ?? 'token');
  const label = text => (task ? '编辑' : '') + text;
  const sourceId = shares.some(share => share.id === task?.shareId && share.readable) ? task.shareId : '';
  return <form aria-label={task ? '编辑备份任务' : '创建备份任务'} autoComplete="off" method="post" onSubmit={onSubmit}>
      <fieldset disabled={disabled} className="pb-workflow-fields">
        <label>{label('任务名称')}<input name="name" defaultValue={task?.name ?? ''} maxLength="60" required /></label>
        <label>{label('来源共享')}<select aria-label={label('来源共享')} name="shareId" defaultValue={sourceId} required>
          <option value="" disabled>选择已授权可读共享</option>
          {shares.filter(share => share.readable).map(share => <option key={share.id} value={share.id}>{share.label}</option>)}
        </select></label>
        <label>{label('来源相对路径')}<input name="source" defaultValue={task?.source ?? ''} placeholder="留空＝所选共享根目录" maxLength="1024" /></label>
        <label>{label('任务主机')}<input name="host" defaultValue={connection.host ?? ''} placeholder="backup.example.com" maxLength="253" required /></label>
        <label>{label('任务端口')}<input name="port" type="number" defaultValue={connection.port ?? 8007} min="1" max="65535" required /></label>
        <label>{label('任务数据存储')}<input name="datastore" defaultValue={connection.datastore ?? ''} maxLength="32" required /></label>
        <label>{label('任务 Namespace')}<input name="namespace" defaultValue={connection.namespace ?? ''} placeholder="留空使用根位置" maxLength="230" /></label>
        <label>{label('任务认证类型')}<select aria-label={label('任务认证类型')} name="authMethod" value={authMethod} onChange={event => setAuthMethod(event.target.value)}>
          <option value="token">API Token</option><option value="password">用户名＋密码</option>
        </select></label>
        {authMethod === 'token'
          ? <label>{label('任务令牌标识')}<input key="token" name="tokenId" defaultValue={connection.tokenId ?? ''} placeholder="tester@pbs!gui" maxLength="162" required /></label>
          : <label>{label('任务账户（含 Realm）')}<input key="password" name="username" defaultValue={connection.username ?? ''} placeholder="tester@pbs" maxLength="97" required /></label>}
        <label>{label('任务证书指纹（SHA-256，可选）')}<input name="fingerprint" defaultValue={connection.fingerprint ?? ''} placeholder="仅填写从 PBS 控制台核对的指纹" maxLength="95" /></label>
        <button type="submit">{task ? '保存修改' : '保存任务'}</button>
        {task && <button type="button" onClick={onCancel}>取消编辑</button>}
      </fieldset>
    </form>;
}

function CreateTask({shares, disabled, onCreate}) {
  return <details className="pb-task-create" open>
    <summary>创建备份任务</summary>
    <p>任务保存来源与连接设置。每次备份、读取快照和恢复都需要重新输入凭据。</p>
    <TaskForm shares={shares} disabled={disabled} onSubmit={onCreate} />
  </details>;
}

export function TaskEditor({task, shares, disabled, onSave, onCancel}) {
  return <div className="pb-task-editor">
    <h4>编辑备份任务</h4>
    <p>更改来源或连接后，任务状态重置为尚未运行。这里只保存配置；运行时需重新输入凭据。</p>
    <TaskForm task={task} shares={shares} disabled={disabled} onSubmit={onSave} onCancel={onCancel} />
  </div>;
}

export function ManualWorkflow({secure}) {
  const [shares, setShares] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('正在读取共享授权与任务…');
  const [snapshots, setSnapshots] = useState(null);
  const [snapshotId, setSnapshotId] = useState('');
  const [archive, setArchive] = useState('');
  const [editing, setEditing] = useState(false);
  const task = tasks.find(item => item.id === selectedId);
  const disabled = !!busy || loading || tasks.some(item => item.state === 'running');
  const selectedSnapshot = snapshots?.find(item => item.snapshot === snapshotId);

  function receiveMetadata(shareResult, taskResult) {
    const fresh = taskResult.tasks.find(item => item.id === selectedId);
    if (task && (!fresh || task.name !== fresh.name || task.shareId !== fresh.shareId ||
        task.source !== fresh.source || JSON.stringify(task.connection) !== JSON.stringify(fresh.connection))) {
      // Another tab may have saved a different scope. A refresh must not pair
      // that configuration with old snapshot choices or an obsolete draft.
      setEditing(false);
      setSnapshots(null);
      setSnapshotId('');
      setArchive('');
    }
    setShares(shareResult.shares);
    setTasks(taskResult.tasks);
    setSelectedId(previous => taskResult.tasks.some(item => item.id === previous) ? previous : taskResult.tasks[0]?.id ?? '');
  }

  useEffect(() => {
    let active = true;
    Promise.all([workflowRequest('shares'), workflowRequest('tasks')]).then(([shareResult, taskResult]) => {
      if (!active) return;
      receiveMetadata(shareResult, taskResult);
      setStatus('');
    }).catch(error => {
      if (active) setStatus(workflowMessage(error.code));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function refresh() {
    const [shareResult, taskResult] = await Promise.all([workflowRequest('shares'), workflowRequest('tasks')]);
    receiveMetadata(shareResult, taskResult);
  }

  async function refreshClicked() {
    setLoading(true);
    try {
      await refresh();
      setStatus('已刷新共享授权与任务状态。');
    } catch (error) {
      setStatus(workflowMessage(error.code));
    } finally {
      setLoading(false);
    }
  }

  async function createTask(event) {
    event.preventDefault();
    if (!secure || disabled) return;
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    const {name, shareId, source, ...connection} = fields;
    connection.port = Number(connection.port);
    setBusy('create');
    setStatus('正在保存任务…');
    try {
      const result = await workflowRequest('tasks', {method:'POST', secure, body:{name, shareId, source, connection}});
      setTasks(previous => [...previous, result.task]);
      selectTask(result.task.id);
      setStatus('任务已保存，尚未执行备份。');
    } catch (error) {
      setStatus(workflowMessage(error.code));
    } finally {
      setBusy('');
    }
  }

  function selectTask(id) {
    setEditing(false);
    setSelectedId(id);
    setSnapshots(null);
    setSnapshotId('');
    setArchive('');
    setStatus('');
  }

  async function saveEdit(event) {
    event.preventDefault();
    if (!task || disabled || !secure) return;
    const {name, shareId, source, ...connection} = Object.fromEntries(new FormData(event.currentTarget));
    connection.port = Number(connection.port);
    setBusy('edit');
    setStatus('正在保存任务修改…');
    try {
      const {task: saved} = await workflowRequest('tasks/' + encodeURIComponent(task.id), {method:'POST', secure, body:{name, shareId, source, connection}});
      setTasks(previous => previous.map(item => item.id === saved.id ? saved : item));
      selectTask(saved.id);
      setStatus('任务修改已保存，运行时将重新检查授权。');
    } catch (error) {
      setStatus(workflowMessage(error.code));
    } finally {
      setBusy('');
    }
  }

  async function operate(event, kind) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!task || disabled || !secure) {
      form.elements.namedItem('secret').value = '';
      return;
    }
    const body = kind === 'restore' ? {
      snapshot:snapshotId, archive,
      shareId:form.elements.namedItem('shareId').value,
      destination:form.elements.namedItem('destination').value,
    } : {};
    // Credentials stay in this one request helper; never put them in React state.
    const operation = credentialOperation(form, 'tasks/' + encodeURIComponent(task.id) + '/' + kind, body, secure);
    setBusy(kind);
    setStatus(kind === 'snapshots' ? '正在读取该任务的快照…' : '正在执行操作，请等待服务端结果…');
    if (kind !== 'restore') {
      setSnapshots(null);
      setSnapshotId('');
      setArchive('');
    }
    try {
      const result = await operation;
      if (kind === 'snapshots') {
        setSnapshots(result.snapshots);
        setStatus(result.snapshots.length ? '已读取该任务的快照，请选择快照和归档。' : '该任务暂无可恢复的快照。');
      } else {
        const run = result.run;
        setTasks(previous => previous.map(item => item.id === task.id ? {...item, state:run.state, lastRun:run} : item));
        setStatus((kind === 'backup' ? '备份' : '恢复') + '结果：' + workflowState(run.state) + '。' + (run.detail ? workflowMessage(run.detail) : ''));
      }
    } catch (error) {
      setStatus(workflowMessage(error.code));
    } finally {
      try { await refresh(); } catch { setStatus(previous => previous + ' 无法刷新任务状态，请稍后手动刷新。'); }
      setBusy('');
    }
  }

  return <section className="pb-workflow" aria-labelledby="pb-workflow-heading">
    <h2 id="pb-workflow-heading">手动备份与恢复</h2>
    <p>管理员可从已授权的共享目录备份，并恢复到已授权共享内尚不存在的新目录。</p>
    <div className="pb-workflow-notice">
      <p>备份输入和恢复发布单次最多 64 MiB、4096 个文件条目；拒绝符号链接、硬链接和特殊文件。恢复暂存有运行时监测，但不是硬磁盘配额；超限终止，不发布恢复目录。</p>
      <p>恢复通过原子操作发布到尚不存在的新目录，失败不覆盖原有目录。当前测试版仅支持恢复到与应用数据目录同一文件系统的共享。</p>
      <p>使用 TLS 传输；本阶段未启用备份客户端加密。手动凭据仅用于单次操作，提交后立即清空，不保存在浏览器中。定时专用 Token 须另行明确配置；安全服务不可用时拒绝启用。</p>
    </div>
    <div className="pb-workflow-toolbar"><button type="button" onClick={refreshClicked} disabled={loading || !!busy}>刷新共享与任务</button></div>
    <p role="status" className="pb-workflow-status">{status}</p>
    <div className="pb-shares">
      <h3>已授权共享</h3>
      {shares.length ? <ul>{shares.map(share => <li key={share.id}>{share.label}（{share.readable ? '可读' : '不可读'} · {share.writable ? '可写' : '不可写'}）</li>)}</ul>
        : !loading && <p>暂无可用共享；请检查应用共享授权和管理员目录权限。</p>}
    </div>
    {!secure && <p role="alert">手动备份与恢复操作需要可信的 HTTPS 浏览器标签页。当前仅可查看任务元数据。</p>}
    {secure && <CreateTask shares={shares} disabled={disabled || !shares.some(share => share.readable)} onCreate={createTask} />}
    <div className="pb-task-workspace">
      <h3>任务与运行记录</h3>
      {tasks.length ? <label>当前任务<select aria-label="当前任务" value={selectedId} disabled={!!busy} onChange={event => selectTask(event.target.value)}>
        {tasks.map(item => <option key={item.id} value={item.id}>{item.name} · {workflowState(item.state)}</option>)}
      </select></label> : !loading && <p>还没有备份任务。</p>}
      {task && <div key={task.id}>
        <p>来源：{shares.find(share => share.id === task.shareId)?.label ?? '共享授权不可用'} / {task.source || '（根目录）'}</p>
        <p>连接：{task.connection.host}:{task.connection.port} · {task.connection.datastore} · 命名空间：{task.connection.namespace || '根命名空间'}</p>
        <RunSummary task={task} />
        <TaskAutomation task={task} disabled={disabled} secure={secure} onRefresh={refresh} />
        {secure && !editing && <button type="button" disabled={disabled} onClick={() => setEditing(true)}>编辑任务</button>}
        {secure && editing && <TaskEditor task={task} shares={shares} disabled={disabled} onSave={saveEdit} onCancel={() => {setEditing(false);setStatus('已取消修改。');}} />}
        {secure && !editing && <div className="pb-operation-grid">
          <form method="post" autoComplete="off" onSubmit={event => operate(event, 'backup')}>
            <fieldset disabled={disabled}>
              <legend>手动备份</legend>
              <p>将当前来源备份为该任务的独立快照。</p>
              <Credential kind="备份" method={task.connection.authMethod} />
              <button type="submit" className="primary">{busy === 'backup' ? '备份中…' : '立即备份'}</button>
            </fieldset>
          </form>
          <form method="post" autoComplete="off" onSubmit={event => operate(event, 'snapshots')}>
            <fieldset disabled={disabled}>
              <legend>任务快照</legend>
              <p>只读取当前任务备份组中的快照与归档。</p>
              <Credential kind="快照" method={task.connection.authMethod} />
              <button type="submit">{busy === 'snapshots' ? '读取中…' : '读取任务快照'}</button>
            </fieldset>
          </form>
          <form method="post" autoComplete="off" onSubmit={event => operate(event, 'restore')}>
            <fieldset disabled={disabled || !snapshots?.length}>
              <legend>恢复到新目录</legend>
              <label>任务快照<select aria-label="任务快照" value={snapshotId} required onChange={event => { setSnapshotId(event.target.value); setArchive(''); }}>
                <option value="" disabled>先读取并选择快照</option>
                {snapshots?.map(item => <option key={item.snapshot} value={item.snapshot}>{item.snapshot}</option>)}
              </select></label>
              <label>快照归档<select aria-label="快照归档" value={archive} required onChange={event => setArchive(event.target.value)}>
                <option value="" disabled>选择归档</option>
                {selectedSnapshot?.archives.map(item => <option key={item} value={item}>{item}</option>)}
              </select></label>
              <label>恢复目标共享<select aria-label="恢复目标共享" name="shareId" defaultValue="" required>
                <option value="" disabled>选择已授权可写共享</option>
                {shares.filter(share => share.writable).map(share => <option key={share.id} value={share.id}>{share.label}</option>)}
              </select></label>
              <label>新目录相对路径<input name="destination" placeholder="例如 restore-check/new-copy" maxLength="1024" required /></label>
              <Credential kind="恢复" method={task.connection.authMethod} />
              <button type="submit" disabled={!snapshotId || !archive || !shares.some(share => share.writable)}>{busy === 'restore' ? '恢复中…' : '恢复到新目录'}</button>
            </fieldset>
          </form>
        </div>}
      </div>}
    </div>
  </section>;
}
