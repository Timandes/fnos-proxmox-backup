import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
test.after(()=>vite.close());
test('saved target scheduling accepts password targets without prior manual success or another secret',async()=>{
 const {ScheduleControls}=await vite.ssrLoadModule('/src/proxmox-backup-automation.jsx');
 const html=renderToStaticMarkup(React.createElement(ScheduleControls,{task:{id:'one',type:'backup',schedule:null},target:{authMethod:'password'},capability:{available:true},secure:true}));
 assert(!html.includes('专用 Token'),'schedule must reuse saved Target credentials');
 assert(html.includes('每月'),'simple scheduling must offer monthly rules');
 assert(html.includes('高级 Cron'),'raw cron mode must be available');
});
test('typed task summary uses restore destination instead of a legacy flat source',async()=>{
 const {TaskSummary}=await vite.ssrLoadModule('/src/proxmox-backup-ui.jsx');
 const html=renderToStaticMarkup(React.createElement(TaskSummary,{task:{id:'r',type:'restore',name:'Restore',config:{destinationShareId:'dest',destination:'new-dir'},executionUid:0},shares:[{id:'dest',label:'恢复区'}]}));
 assert(html.includes('恢复区 / new-dir'));assert(html.includes('UID 0'));
});
import {mount} from './test-fixtures/dom.mjs';
const button=(container,text)=>[...container.querySelectorAll('button')].find(b=>b.textContent===text);
const base={id:'a',name:'Backup A',type:'backup',targetId:'target',config:{shareId:'source',source:'folder'},executionUid:1001,revision:1,targetRevision:1,expectedRevision:'a'.repeat(64),schedule:null,execution:{timeoutSeconds:1800,overlapPolicy:'skip'}};
test('schedule_forms_emit_daily_weekly_monthly_or_raw_cron',async()=>{
 const {ScheduleForm}=await vite.ssrLoadModule('/src/proxmox-backup-schedule-form.jsx');let saved;
 const dom=await mount(ScheduleForm,{task:base,onSave:value=>saved=value});
 try{
 const field=name=>dom.container.querySelector(`[name="${name}"]`),form=()=>dom.container.querySelector('form');
 await dom.submit(form());assert.deepEqual(saved.simple,{frequency:'daily',time:'02:00'});
 await dom.change(field('frequency'),'weekly');await dom.click([...dom.container.querySelectorAll('[name="weekDay"]')][2]);await dom.submit(form());assert.deepEqual(saved.simple.weekDays,[1,3]);
 await dom.change(field('frequency'),'monthly');await dom.submit(form());assert.equal(saved.simple.monthDay,'last');
 await dom.change(field('monthDay'),'31');await dom.submit(form());assert.equal(saved.simple.monthDay,31);
 await dom.click(button(dom.container,'高级 Cron'));await dom.change(field('expression'),'*/5 * * * * *');await dom.submit(form());assert.equal(saved.expression,'*/5 * * * * *');assert(!saved.simple);
 }finally{await dom.close();}
});
test('timezone_defaults_to_browser_only_for_new_config',async()=>{
 const {ScheduleForm}=await vite.ssrLoadModule('/src/proxmox-backup-schedule-form.jsx');
 for(const task of [base,{...base,schedule:{enabled:true,mode:'cron',expression:'0 2 * * *',timeZone:'Europe/Berlin'}}]){
 let saved;const dom=await mount(ScheduleForm,{task,onSave:value=>saved=value});try{await dom.submit(dom.container.querySelector('form'));assert.equal(saved.timeZone,task.schedule?.timeZone??Intl.DateTimeFormat().resolvedOptions().timeZone);}finally{await dom.close();}
 }
});
test('execution defaults and scheduled concurrency submit typed settings without UID override',async()=>{
 const {ExecutionForm}=await vite.ssrLoadModule('/src/proxmox-backup-execution-form.jsx');const {SchedulingSettings}=await vite.ssrLoadModule('/src/proxmox-backup-scheduling-settings.jsx');let saved;
 let dom=await mount(ExecutionForm,{task:{...base,execution:undefined,executionUid:0},onSave:value=>saved=value});try{assert.equal(dom.container.querySelector('input[readonly]').value,'fnOS UID 0');await dom.submit(dom.container.querySelector('form'));assert.deepEqual(saved,{timeoutSeconds:1800,overlapPolicy:'skip'});}finally{await dom.close();}
 dom=await mount(SchedulingSettings,{onSave:value=>saved=value});try{assert.equal(dom.container.querySelector('select').value,'2');assert.equal(dom.container.querySelectorAll('option').length,8);await dom.change(dom.container.querySelector('select'),'8');await dom.submit(dom.container.querySelector('form'));assert.deepEqual(saved,{scheduledConcurrency:8});}finally{await dom.close();}
});
function mockAPI(t,tasks,runs=[],posts=[]){
 t.mock.method(globalThis,'fetch',async(url,options)=>{
 const path=url.replace('./api/','');if(options.method==='POST'){posts.push({path,body:JSON.parse(options.body)});return {ok:true,status:202,json:async()=>({run:{id:'accepted-'+posts.length,taskId:path.split('/')[1],kind:'backup',trigger:'manual',state:'queued'}})};}
 const values={status:{cli:{state:'ready'}},tasks:{tasks},shares:{shares:[]},targets:{targets:[{id:'target',revision:1,credentialConfigured:true}]},scheduling:{available:true,errors:[]},settings:{scheduledConcurrency:2}};
 return {ok:true,headers:{get:()=>null},json:async()=>values[path]??{runs}};
 });
}
test('accepted_run_allows_other_manual_tasks and latest skipped never masks earlier active',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');const posts=[];
 mockAPI(t,[{...base,lastRun:{state:'skipped'},activeRuns:[{id:'old',taskId:'a',trigger:'schedule',state:'running'}]},{...base,id:'b',name:'Backup B'}],[],posts);
 const dom=await mount(BackupApp,{secure:true,embedded:false});try{
 assert(dom.container.textContent.includes('定时运行 1 / 2'));
 assert.equal(button(dom.container,'立即备份').disabled,false,'fixed identity must not be vetoed by actor B shares');
 await dom.click(button(dom.container,'立即备份'));await dom.submit(dom.container.querySelector('form'));await dom.flush();
 assert.equal(posts[0].path,'tasks/a/run');assert(dom.container.textContent.includes('已受理'));assert(!dom.container.textContent.includes('备份成功'));
 await dom.click(button(dom.container,'Backup B'));assert.equal(button(dom.container,'立即备份').disabled,false);
 }finally{await dom.close();}
});
test('restore_retry_uses_restore_task_id and legacy restore is view only',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');const posts=[];
 mockAPI(t,[{...base,id:'r',name:'Restore',type:'restore',config:{snapshot:'host/a/2026-12-01T00:00:00Z',archive:'data.pxar',destinationShareId:'dest',destination:'new'}}],[{id:'legacy',taskId:'r',kind:'restore',state:'failed',recordOrigin:'legacy'}],posts);
 const dom=await mount(BackupApp,{secure:true,embedded:false});try{await dom.click(button(dom.container,'再次执行恢复'));assert.equal(posts[0].path,'tasks/r/run');await dom.click(button(dom.container,'运行记录'));assert(!dom.container.querySelector('[data-retry-run]'));}finally{await dom.close();}
});
test('backend preview supplies all future dates and invalid cron remains a safe backend error',async t=>{
 const {ScheduleForm}=await vite.ssrLoadModule('/src/proxmox-backup-schedule-form.jsx');const calls=[];
 t.mock.method(globalThis,'fetch',async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return {ok:true,json:async()=>({occurrences:['2030-01-01T00:00:00Z']})};});
 const dom=await mount(ScheduleForm,{task:{...base,schedule:{enabled:true,mode:'cron',timeZone:'Europe/Berlin',expression:'arbitrary backend syntax'}}});try{await dom.click(button(dom.container,'预览未来执行时间'));assert.equal(calls[0].url,'./api/scheduling/preview');assert.equal(calls[0].body.schedule.expression,'arbitrary backend syntax');assert.equal(dom.container.querySelector('time').dateTime,'2030-01-01T00:00:00.000Z');}finally{await dom.close();}
});
test('poll refresh preserves dirty schedule and original expectedRevision',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');const tasks=[{...base}],posts=[];mockAPI(t,tasks,[],posts);
 const dom=await mount(BackupApp,{secure:true,embedded:false});try{
 await dom.click([...dom.container.querySelectorAll('[role="tab"]')].find(b=>b.textContent==='定时设置'));
 await dom.change(dom.container.querySelector('[name="timeZone"]'),'Europe/Berlin');
 tasks[0]={...base,name:'Changed elsewhere',revision:2,expectedRevision:'b'.repeat(64)};
 await dom.click(button(dom.container,'刷新共享与任务'));
 assert.equal(dom.container.querySelector('[name="timeZone"]').value,'Europe/Berlin');
 await dom.submit(dom.container.querySelector('form'));assert.equal(posts[0].body.expectedRevision,base.expectedRevision);
 }finally{await dom.close();}
});
test('poll refresh preserves Target draft and submits opening revision',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');let target={id:'target',name:'Target original',host:'backup.example.test',port:8007,datastore:'main',namespace:'',authMethod:'password',username:'operator@pbs',fingerprint:'',credentialConfigured:true,revision:1};let tasks=[{...base,activeRuns:[{id:'running',taskId:'a',state:'running',trigger:'manual'}]}];const posts=[];
 t.mock.method(globalThis,'fetch',async(url,options)=>{const path=url.replace('./api/','');if(options.method==='POST'){posts.push({path,body:JSON.parse(options.body)});return {ok:false,json:async()=>({error:'target_changed'})};}const values={status:{},tasks:{tasks},shares:{shares:[]},targets:{targets:[target]},scheduling:{available:true},settings:{scheduledConcurrency:2}};return {ok:true,headers:{get:()=>null},json:async()=>values[path]??{runs:[]}};});
 const dom=await mount(BackupApp,{secure:true,embedded:false});try{
 await dom.click(button(dom.container,'备份目标'));await dom.click(button(dom.container,'编辑目标'));await dom.change(dom.container.querySelector('[name="name"]'),'My unsaved draft');
 target={...target,name:'Other admin',revision:2};tasks=[{...base,targetRevision:2,expectedRevision:'b'.repeat(64),activeRuns:[{id:'running',taskId:'a',state:'running',trigger:'manual'}]}];
 await dom.flush(()=>new Promise(resolve=>setTimeout(resolve,2600)));
 assert.equal(dom.container.querySelector('[name="name"]').value,'My unsaved draft');assert(dom.container.textContent.includes('未保存草稿保留'),'poll must actually observe the changed server revision');
 await dom.submit(dom.container.querySelector('form'));assert.equal(posts[0].body.expectedRevision,1);assert.equal(posts[0].body.name,'My unsaved draft');
 }finally{await dom.close();}
});
test('execution save submits public backup input without server-owned group or UID',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');const posts=[];
 mockAPI(t,[{...base,config:{...base.config,backupId:'gui-a',archive:'data.pxar'}}],[],posts);
 const dom=await mount(BackupApp,{secure:true,embedded:false});try{await dom.click(button(dom.container,'执行设置'));await dom.submit(dom.container.querySelector('form'));assert.deepEqual(posts[0].body.config,{shareId:'source',source:'folder'});assert.deepEqual(posts[0].body.execution,{timeoutSeconds:1800,overlapPolicy:'skip'});assert(!Object.hasOwn(posts[0].body,'executionUid'));assert(!Object.hasOwn(posts[0].body,'type'),'update rejects immutable type');}finally{await dom.close();}
});
test('typed task wizard submits source or destination settings while preserving restore snapshot',async()=>{
 const {TaskWizard}=await vite.ssrLoadModule('/src/proxmox-backup-panels.jsx');
 for(const task of [base,{...base,type:'restore',config:{snapshot:'host/old/2030-01-01T00:00:00Z',archive:'data.pxar',destinationShareId:'dest',destination:'restored'}}]){
 let saved;const dom=await mount(TaskWizard,{task,shares:[],targets:[{id:'target',name:'PBS'}],onSave:value=>saved=value});try{for(let i=0;i<3;i++)await dom.submit(dom.container.querySelector('form'));assert.equal(saved.type,task.type);assert.deepEqual(saved.config,task.config);assert(!Object.hasOwn(saved,'executionUid'));}finally{await dom.close();}
 }
});
test('Target credential input clears synchronously before pending save and never echoes',async()=>{
 const {TargetForm}=await vite.ssrLoadModule('/src/proxmox-backup-targets.jsx');let saved;
 const dom=await mount(TargetForm,{onSave:body=>{saved=body;assert.equal(dom.container.querySelector('[name="secret"]').value,'');}});try{await dom.change(dom.container.querySelector('[name="secret"]'),'synthetic-secret');await dom.submit(dom.container.querySelector('form'));assert.equal(saved.secret,'synthetic-secret');assert(!dom.container.innerHTML.includes('synthetic-secret'));}finally{if(saved)saved.secret='';await dom.close();}
});
test('failed metadata polling leaves unsaved form mounted and editable',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');let fail=false;
 t.mock.method(globalThis,'fetch',async(url)=>{if(fail)throw new Error('offline');const path=url.replace('./api/','');const values={status:{},tasks:{tasks:[base]},shares:{shares:[]},targets:{targets:[{id:'target',revision:1,credentialConfigured:true}]},scheduling:{available:true},settings:{scheduledConcurrency:2}};return {ok:true,headers:{get:()=>null},json:async()=>values[path]??{runs:[]}};});
 const dom=await mount(BackupApp,{secure:true,embedded:false});try{await dom.click(button(dom.container,'执行设置'));await dom.change(dom.container.querySelector('[name="timeoutSeconds"]'),'3600');fail=true;await dom.click(button(dom.container,'刷新共享与任务'));assert.equal(dom.container.querySelector('[name="timeoutSeconds"]').value,'3600');assert(dom.container.textContent.includes('未保存草稿保留'));}finally{await dom.close();}
});
test('idle observer discovers a background Run and continues after its completion',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');let activeRuns=[],runRows=[],reads=0;const posts=[];
 t.mock.method(globalThis,'fetch',async(url,options)=>{assert.equal(options.method,'GET');posts.push(options.method);const path=url.replace('./api/','');if(path==='tasks')reads++;const values={status:{},tasks:{tasks:[{...base,activeRuns}]},shares:{shares:[]},targets:{targets:[{id:'target',revision:1,credentialConfigured:true}]},scheduling:{available:true},settings:{scheduledConcurrency:2}};return {ok:true,headers:{get:()=>null},json:async()=>values[path]??{runs:runRows}};});
 const dom=await mount(BackupApp,{secure:true,embedded:false});try{
 assert(dom.container.textContent.includes('定时运行 0 / 2'));activeRuns=[{id:'background',taskId:'a',kind:'backup',trigger:'schedule',state:'running'}];runRows=activeRuns;
 await dom.flush(()=>new Promise(resolve=>setTimeout(resolve,2600)));assert(dom.container.textContent.includes('定时运行 1 / 2'),'idle page must discover server-side activity');
 activeRuns=[];await dom.flush(()=>new Promise(resolve=>setTimeout(resolve,2600)));assert(dom.container.textContent.includes('定时运行 0 / 2'));
 activeRuns=[{id:'other',taskId:'a',kind:'backup',trigger:'manual',state:'running'}];await dom.flush(()=>new Promise(resolve=>setTimeout(resolve,2600)));assert(dom.container.textContent.includes('手动运行 1'));assert(reads>=4);assert(posts.every(method=>method==='GET'));
 }finally{await dom.close();}
});
test('restore draft survives shares-only query failure but closes on confirmed revocation',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');let shareMode='ok';const snapshot={snapshot:'host/gui-a/2030-01-01T00:00:00Z',archives:['data.pxar']};
 t.mock.method(globalThis,'fetch',async(url,options)=>{const path=url.replace('./api/','');if(path==='shares'&&shareMode==='fail')return {ok:false,json:async()=>({error:'authorization_unavailable'})};const values={status:{},tasks:{tasks:[{...base,activeRuns:[{id:'observed',taskId:'a',trigger:'manual',state:'running'}]}]},shares:{shares:shareMode==='revoked'?[]:[{id:'dest',label:'Restore destination',writable:true,readable:true}]},targets:{targets:[{id:'target',revision:1,credentialConfigured:true}]},scheduling:{available:true},settings:{scheduledConcurrency:2},'tasks/a/snapshots':{snapshots:[snapshot]}};return {ok:true,headers:{get:()=>null},json:async()=>values[path]??{runs:[]}};});
 const dom=await mount(BackupApp,{secure:true,embedded:false});try{
 await dom.click(button(dom.container,'快照与恢复'));await dom.click(button(dom.container,'读取快照'));await dom.submit(dom.container.querySelector('form'));await dom.click(button(dom.container,'恢复到新目录'));
 await dom.change(dom.container.querySelector('[aria-label="快照归档"]'),'data.pxar');await dom.change(dom.container.querySelector('[aria-label="恢复目标共享"]'),'dest');await dom.change(dom.container.querySelector('[name="destination"]'),'unsaved-new-dir');
 shareMode='fail';await dom.flush(()=>new Promise(resolve=>setTimeout(resolve,2600)));assert.equal(dom.container.querySelector('[name="destination"]')?.value,'unsaved-new-dir','unknown shares must not revoke the draft');assert(dom.container.querySelector('[aria-label="恢复目标共享"]').textContent.includes('Restore destination'));
 shareMode='revoked';await dom.flush(()=>new Promise(resolve=>setTimeout(resolve,2600)));assert(!dom.container.querySelector('[name="destination"]'));assert(dom.container.textContent.includes('共享授权已撤回'));
 }finally{await dom.close();}
});
test('alternate automation submits captured revision and resets baseline only after successful save',async t=>{
 const {TaskAutomation}=await vite.ssrLoadModule('/src/proxmox-backup-automation.jsx');const posts=[];let update;
 t.mock.method(globalThis,'fetch',async(url,options)=>{if(options.method==='POST'){const body=JSON.parse(options.body);posts.push(body);return {ok:true,json:async()=>({task:{...base,expectedRevision:'c'.repeat(64),schedule:body.schedule}})};}return {ok:true,json:async()=>url.endsWith('scheduling')?{available:true}:{runs:[]}};});
 function Harness(){const [task,setTask]=React.useState(base);update=setTask;return React.createElement(TaskAutomation,{task,secure:true});}
 const dom=await mount(Harness);try{
 await dom.change(dom.container.querySelector('[name="timeZone"]'),'Europe/Berlin');await dom.flush(()=>update({...base,expectedRevision:'b'.repeat(64)}));await dom.submit(dom.container.querySelector('form'));assert.equal(posts[0].expectedRevision,base.expectedRevision);
 await dom.submit(dom.container.querySelector('form'));assert.equal(posts[1].expectedRevision,'c'.repeat(64));assert.equal(dom.container.querySelector('[name="timeZone"]').value,'Europe/Berlin');
 }finally{await dom.close();}
});
test('observer shares one in-flight metadata refresh and discards late responses after unmount',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');let statusReads=0,release;const pending=new Promise(resolve=>release=resolve);let delayed=false;
 t.mock.method(globalThis,'fetch',async(url)=>{const path=url.replace('./api/','');if(path==='status'){statusReads++;if(delayed)await pending;}const values={status:{},tasks:{tasks:[base]},shares:{shares:[]},targets:{targets:[{id:'target',revision:1,credentialConfigured:true}]},scheduling:{available:true},settings:{scheduledConcurrency:2}};return {ok:true,headers:{get:()=>null},json:async()=>values[path]??{runs:[]}};});
 const dom=await mount(BackupApp,{secure:true,embedded:false});let closed=false;try{
 delayed=true;await dom.flush(()=>new Promise(resolve=>setTimeout(resolve,2600)));assert.equal(statusReads,2);await dom.click(button(dom.container,'刷新共享与任务'));await dom.flush(()=>new Promise(resolve=>setTimeout(resolve,2600)));assert.equal(statusReads,2,'slow refresh must not accumulate background or manual requests');
 await dom.close();closed=true;release();await new Promise(resolve=>setTimeout(resolve,0));assert.equal(statusReads,2);
 }finally{release();if(!closed)await dom.close();}
});
test('alternate automation starts a fresh Task session when returning with latest metadata',async t=>{
 const {TaskAutomation}=await vite.ssrLoadModule('/src/proxmox-backup-automation.jsx');const posts=[];let update;
 const taskB={...base,id:'b',name:'Backup B',expectedRevision:'b'.repeat(64)};
 const latestA={...base,expectedRevision:'d'.repeat(64),schedule:{enabled:true,mode:'simple',timeZone:'Asia/Tokyo',simple:{frequency:'daily',time:'04:00'}}};
 t.mock.method(globalThis,'fetch',async(url,options)=>{if(options.method==='POST'){const body=JSON.parse(options.body);posts.push(body);return {ok:true,json:async()=>({task:{...base,expectedRevision:'c'.repeat(64),schedule:body.schedule}})};}return {ok:true,json:async()=>url.endsWith('scheduling')?{available:true}:{runs:[]}};});
 function Harness(){const [task,setTask]=React.useState(base);update=setTask;return React.createElement(TaskAutomation,{task,secure:true});}
 const dom=await mount(Harness);try{
 await dom.change(dom.container.querySelector('[name="timeZone"]'),'Europe/Berlin');await dom.submit(dom.container.querySelector('form'));
 await dom.flush(()=>update(taskB));await dom.flush(()=>update(latestA));assert.equal(dom.container.querySelector('[name="timeZone"]').value,'Asia/Tokyo');
 await dom.submit(dom.container.querySelector('form'));assert.equal(posts[1].expectedRevision,latestA.expectedRevision);assert.equal(posts[1].schedule.timeZone,'Asia/Tokyo');
 }finally{await dom.close();}
});
test('late save response from departed Task cannot reset the new Task draft',async t=>{
 const {TaskAutomation}=await vite.ssrLoadModule('/src/proxmox-backup-automation.jsx');let update,release,refreshes=0;const pending=new Promise(resolve=>release=resolve);
 t.mock.method(globalThis,'fetch',async(url,options)=>{if(options.method==='POST'){const body=JSON.parse(options.body);await pending;return {ok:true,json:async()=>({task:{...base,expectedRevision:'c'.repeat(64),schedule:body.schedule}})};}return {ok:true,json:async()=>url.endsWith('scheduling')?{available:true}:{runs:[]}};});
 function Harness(){const [task,setTask]=React.useState(base);update=setTask;return React.createElement(TaskAutomation,{task,secure:true,onRefresh:()=>{refreshes++;}});}
 const dom=await mount(Harness);try{
 await dom.submit(dom.container.querySelector('form'));await dom.flush(()=>update({...base,id:'b',name:'Backup B'}));await dom.change(dom.container.querySelector('[name="timeZone"]'),'America/New_York');
 await dom.flush(()=>release());assert.equal(dom.container.querySelector('[name="timeZone"]').value,'America/New_York');assert.equal(refreshes,0,'departed editing session must not refresh the new Task');
 }finally{release();await dom.close();}
});

test('backup and restore editing submit only the public update keys',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');
 for(const task of [base,{...base,type:'restore',config:{snapshot:'host/old/2030-01-01T00:00:00Z',archive:'data.pxar',destinationShareId:'dest',destination:'restored'}}]){
 const posts=[];mockAPI(t,[task],[],posts);const dom=await mount(BackupApp,{secure:true,embedded:false});
 try{await dom.click(button(dom.container,'编辑任务'));for(let i=0;i<3;i++)await dom.submit(dom.container.querySelector('form'));assert.deepEqual(Object.keys(posts[0].body).sort(),['config','expectedRevision','name','targetId']);assert.deepEqual(posts[0].body.config,task.config);}finally{await dom.close();t.mock.restoreAll();}
 }
});

test('empty_task_workspace_saves_scheduled_concurrency_through_BackupApp',async t=>{
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');
 let settings={scheduledConcurrency:2};const posts=[];
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  const path=url.replace('./api/','');
  if(options.method==='POST'){
   posts.push({path,body:JSON.parse(options.body)});settings=posts.at(-1).body;
   return {ok:true,status:200,json:async()=>settings};
  }
  const values={status:{cli:{state:'ready'}},tasks:{tasks:[]},targets:{targets:[]},shares:{shares:[]},scheduling:{available:true},settings};
  return {ok:true,headers:{get:()=>null},json:async()=>values[path]??{runs:[]}};
 });
 const dom=await mount(BackupApp,{secure:true,embedded:false});
 try{
  await dom.click(button(dom.container,'应用设置'));
  await dom.change(dom.container.querySelector('[name="scheduledConcurrency"]'),'6');
  await dom.submit(dom.container.querySelector('form'));
  assert.deepEqual(posts,[{path:'settings',body:{scheduledConcurrency:6}}]);
  assert(dom.container.textContent.includes('设置已保存；已开始执行保留原配置。'));
 }finally{await dom.close();}
});

test('accepted_restore_opens_its_task_execution_records', async t => {
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');
 const snapshot={snapshot:'host/gui-a/2030-01-01T00:00:00Z',archives:['data.pxar']};
 const restore={...base,id:'r',name:'Restore from A',type:'restore',expectedRevision:'b'.repeat(64),config:{snapshot:snapshot.snapshot,archive:'data.pxar',destinationShareId:'dest',destination:'new-copy',sourceTaskId:'a'}};
 const run={id:'restore-run',taskId:'r',kind:'restore',trigger:'manual',state:'queued'};
 let tasks=[base];
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  const name=url.replace('./api/','');
  if(options.method==='POST'&&name==='tasks/a/restore'){
   tasks=[base,restore];
   return {ok:true,status:202,json:async()=>({task:restore,run})};
  }
  const values={status:{},tasks:{tasks},targets:{targets:[{id:'target',revision:1,credentialConfigured:true}]},shares:{shares:[{id:'dest',label:'Restore destination',readable:true,writable:true}]},scheduling:{available:true},settings:{scheduledConcurrency:2},'tasks/a/snapshots':{snapshots:[snapshot]},'tasks/r/runs':{runs:[run]}};
  return {ok:true,headers:{get:()=>null},json:async()=>values[name]??{runs:[]}};
 });
 const dom=await mount(BackupApp,{secure:true,embedded:false});
 try{
  await dom.click(button(dom.container,'快照与恢复'));
  await dom.click(button(dom.container,'读取快照'));
  await dom.submit(dom.container.querySelector('form'));
  await dom.click(button(dom.container,'恢复到新目录'));
  await dom.change(dom.container.querySelector('[aria-label="快照归档"]'),'data.pxar');
  await dom.change(dom.container.querySelector('[aria-label="恢复目标共享"]'),'dest');
  await dom.change(dom.container.querySelector('[name="destination"]'),'new-copy');
  await dom.submit(dom.container.querySelector('form'));
  await dom.submit(dom.container.querySelector('form'));
  await dom.flush();
  assert.equal(dom.container.querySelector('main h1').textContent,'备份任务');
  assert.equal(dom.container.querySelector('tr[aria-selected="true"] .task-link').textContent,'Restore from A');
  assert.equal(dom.container.querySelector('[role="tab"][aria-selected="true"]').textContent,'运行记录');
  assert(dom.container.textContent.includes('执行请求已受理'));
 }finally{await dom.close();}
});

test('snapshots_navigation_from_restore_selects_its_source_backup', async t => {
 const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');
 const restore={...base,id:'r',name:'Restore from A',type:'restore',config:{snapshot:'host/gui-a/2030-01-01T00:00:00Z',archive:'data.pxar',destinationShareId:'dest',destination:'new-copy',sourceTaskId:'a'}};
 const posts=[];
 mockAPI(t,[restore,{...base,id:'b',name:'Backup B'},base],[],posts);
 const dom=await mount(BackupApp,{secure:true,embedded:false});
 try{
  await dom.click(button(dom.container,'快照与恢复'));
  assert.equal(dom.container.querySelector('[aria-label="当前任务"]')?.value,'a');
  assert(!dom.container.textContent.includes('还没有备份任务'));
  assert.equal(posts.length,0,'navigation does not start a backup or restore');
 }finally{await dom.close();}
});
