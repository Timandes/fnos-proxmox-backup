import assert from 'node:assert/strict';
import test from 'node:test';
import {access} from 'node:fs/promises';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

const vite = await createServer({configFile:false, optimizeDeps:{noDiscovery:true,include:[]},
  server:{middlewareMode:true,ws:false}, appType:'custom'});
test.after(() => vite.close());
const exists = await access(new URL('./src/proxmox-backup-automation.jsx', import.meta.url)).then(() => true, () => false);
const subject = exists ? await vite.ssrLoadModule('/src/proxmox-backup-automation.jsx') : {};
const task = {id:'synthetic-task', state:'succeeded', manualBackupAt:'2026-12-06T00:00:00Z',
  connection:{authMethod:'token',namespace:'dedicated-synthetic'}, schedule:{enabled:false}};
function render(name, props) {
  assert.equal(typeof subject[name], 'function', `${name} is missing`);
  return renderToStaticMarkup(React.createElement(subject[name], props));
}

test('automation defaults closed until backend capability verification and offers history refresh', () => {
  const html = render('TaskAutomation', {task,secure:true});
  assert.match(html, /定时/);
  assert.match(html, /刷新运行记录/);
  assert(!html.includes('type="password"'));
  assert(!html.includes('name="secret"'));
  assert(!html.includes('<form'));
});

test('available scheduling requires explicit timezone and a transient dedicated Token field', () => {
  const html = render('ScheduleControls', {task,secure:true,capability:{available:true}});
  for (const label of ['定时时间','定时时区','定时专用 Token 密钥','启用定时']) assert(html.includes(label));
  const input = name => html.match(new RegExp(`<input\\b[^>]*name="${name}"[^>]*>`))?.[0] ?? '';
  assert.match(input('time'), /type="time"/);
  for(const [name,label] of [['time','定时时间'],['timeZone','定时时区'],['secret','定时专用 Token 密钥']])assert(input(name).includes('aria-label="'+label+'"'),'required marks must not change the stable accessible field name');
  assert.match(input('timeZone'), /required=""/);
  assert(!/value="[^"]+"/.test(input('timeZone')));
  assert.match(input('secret'), /type="password"/);
  assert.match(input('secret'), /autoComplete="new-password"/);
  for(const [,label] of html.matchAll(/<label>(.*?)<\/label>/gs))if(label.includes('required=""'))assert.match(label,/>\*<\/span>/);
  assert(!input('secret').includes('value='));
  for (const detail of ['每天','夏令时','首次','60 秒','忙碌','不补跑','重启','停服']) assert(html.includes(detail));
});

test('unavailable or insecure scheduling never renders a credential enablement form', () => {
  for (const reason of ['credential_unavailable','authorization_unavailable','synthetic-sensitive-reason']) {
    const html = render('ScheduleControls', {task,secure:true,capability:{available:false,reason}});
    assert.match(html, /安全凭据服务或权限核验不可用，定时执行保持关闭/);
    assert(!html.includes('type="password"'));
    assert(!html.includes('<form'));
    assert(!html.includes('synthetic-sensitive-reason'));
  }
  const html = render('ScheduleControls', {task,secure:false,capability:{available:true}});
  assert.match(html, /页面来源不可用/);
  assert(!html.includes('<form'));
  assert(!html.includes('name="secret"'));
});

test('manual backup, dedicated Token and explicit namespace are prerequisites to enabling', () => {
  for (const [modified, reason] of [
    [{...task,manualBackupAt:undefined}, /成功手动备份/],
    [{...task,connection:{authMethod:'password',namespace:'dedicated'}}, /专用 Token/],
    [{...task,connection:{authMethod:'token',namespace:''}}, /非空命名空间/],
  ]) {
    const html = render('ScheduleControls', {task:modified,secure:true,capability:{available:true}});
    assert.match(html, /<fieldset\b[^>]*disabled=""/);
    assert.match(html, reason);
  }
  assert.match(render('ScheduleControls', {task,secure:true,disabled:true,capability:{available:true}}),
    /<fieldset\b[^>]*disabled=""/);
});

test('enabled schedules show timezone and next run while busy tasks cannot be disabled', () => {
  const enabled = {...task,schedule:{enabled:true,time:'02:00',timeZone:'Asia/Shanghai',nextRunAt:'2026-12-06T18:00:00.000Z'}};
  const html = render('ScheduleControls', {task:enabled,secure:true,capability:{available:true}});
  assert.match(html, /Asia\/Shanghai/);
  assert.match(html, /2026-12-06T18:00:00.000Z/);
  assert.match(html, /02:00:00（Asia\/Shanghai）/);
  assert.match(html, /关闭定时/);
  assert(!html.includes('name="secret"'));
  assert.match(html, /不取消/);
  const busy = render('ScheduleControls', {task:{...enabled,state:'running'},secure:true,capability:{available:false}});
  assert.match(busy, /<button\b[^>]*disabled=""[^>]*>关闭定时/);
  assert.match(busy, /等待当前操作结束/);
});

test('history renders safe states, trigger labels and fixed diagnostic messages', () => {
  const html = render('RunHistory', {runs:[
    {id:'one',kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2026-12-06T01:00:00Z',finishedAt:'2026-12-06T01:01:00Z'},
    {id:'two',kind:'restore',trigger:'schedule',state:'failed',startedAt:'2026-12-06T02:00:00Z',detail:'target_exists'},
    {id:'three',kind:'synthetic-sensitive-kind',trigger:'synthetic-sensitive-trigger',state:'synthetic-sensitive-state',
      startedAt:'synthetic-sensitive-time',detail:'synthetic-sensitive-error',destination:'synthetic-sensitive-destination'},
    {id:'four',kind:'backup',trigger:'system',state:'skipped',startedAt:'2026-12-06T03:00:00Z'},
  ]});
  for (const value of ['备份','恢复','手动','定时','系统','成功','失败','跳过','目标已存在']) assert(html.includes(value));
  assert.match(html, /dateTime="2026-12-06T01:00:00.000Z"/);
  assert(!html.includes('synthetic-sensitive'));
  assert(!html.includes('undefined'));
});

test('history renders a bounded list and an explicit empty state', () => {
  const runs = Array.from({length:70}, (_,id) => ({id:String(id),kind:'backup',trigger:'manual',state:'succeeded',startedAt:'2026-12-06T01:00:00Z'}));
  const html = render('RunHistory', {runs});
  assert.equal((html.match(/<li\b/g) ?? []).length, 50);
  assert.match(render('RunHistory', {runs:[]}), /暂无运行记录/);
});

test('schedule submission sends only selected local time and clears Token before transport', async t => {
  assert.equal(typeof subject.saveTaskSchedule, 'function');
  const fields = {secret:{value:'synthetic-dedicated-secret'},time:{value:'02:30'},timeZone:{value:'Asia/Shanghai'}};
  const form = {elements:{namedItem:name => fields[name]}};
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls += 1;
    assert.equal(fields.secret.value, '');
    assert.equal(url, './api/tasks/fixture%2Ftask/schedule');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), {enabled:true,time:'02:30',timeZone:'Asia/Shanghai',secret:'synthetic-dedicated-secret'});
    return {ok:true,json:async () => ({task:{...task,schedule:{enabled:true}}})};
  });
  const result = await subject.saveTaskSchedule(form, {...task,id:'fixture/task'}, true);
  assert.equal(result.task.schedule.enabled, true);
  assert.equal(calls, 1);
  fields.secret.value = 'synthetic-rejected-secret';
  await assert.rejects(subject.saveTaskSchedule(form, task, false), {code:'secure_context_required'});
  assert.equal(fields.secret.value, '');
  assert.equal(calls, 1);
});
