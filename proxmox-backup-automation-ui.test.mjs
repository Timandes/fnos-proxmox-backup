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

test('automation delegates to unified forms using saved target credentials',()=>{
 const html=render('ScheduleControls',{task:{...task,schedule:null},secure:true,capability:{available:true}});
 assert(html.includes('每日'));assert(html.includes('每周'));assert(html.includes('每月'));assert(html.includes('高级 Cron'));assert(!html.includes('type="password"'));assert(!html.includes('专用 Token'));
 const unavailable=render('ScheduleControls',{task:{...task,schedule:null},secure:true,capability:{available:false}});assert(unavailable.includes('已保存计划保持原状'));
 const insecure=render('ScheduleControls',{task,secure:false});assert(insecure.includes('页面来源不可用'));assert(!insecure.includes('<form'));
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
