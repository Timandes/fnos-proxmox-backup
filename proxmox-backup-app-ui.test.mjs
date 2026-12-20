import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

const subject=await import('./src/proxmox-backup-ui-state.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
const saved={id:'one',name:'Documents',shareId:'shared',source:'Projects',state:'idle',targetId:'target',revision:1,targetRevision:1,connection:{host:'backup.example.com',port:8007,datastore:'main',namespace:'',authMethod:'token',tokenId:'backup@pbs!gui',fingerprint:''}};
test('forms mark required fields while target and task names remain optional and errors link safely',async()=>{
 const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
 try{
  const {TargetForm}=await vite.ssrLoadModule('/src/proxmox-backup-targets.jsx');
  const {TaskWizard,RestoreWizard}=await vite.ssrLoadModule('/src/proxmox-backup-panels.jsx');
  const {ErrorNotice}=await vite.ssrLoadModule('/src/proxmox-backup-ui.jsx');
  const render=(Component,props)=>renderToStaticMarkup(React.createElement(Component,props));
  for(const [Component,props,name] of [[TargetForm,{},'目标名称'],[TaskWizard,{},'任务名称']]){
   const html=render(Component,props);
   assert(!html.match(new RegExp('aria-label="'+name+'"[^>]*required')));
   const labels=[...html.matchAll(/<label>(.*?)<\/(?:label)>/g)];
   for(const [,label] of labels)if(/\brequired=""/.test(label))assert.match(label,/>\*<\/span>/,'every required field needs a visible mark');
  }
  const html=render(ErrorNotice,{code:'certificate_untrusted',server:{host:'backup.example.com',port:8007}});
  assert.match(html,/href="https:\/\/backup.example.com:8007\/"/);assert.match(html,/target="_blank"/);assert.match(html,/rel="noopener noreferrer"/);
  assert(!render(ErrorNotice,{code:'cli_failed'}).includes('<a '));
 }finally{await vite.close();}
});
test('normal HTTP production page does not require HTTPS or disable management by protocol',async t=>{
 const previousLocation=globalThis.location,previousWindow=globalThis.window;
 t.after(()=>{if(previousLocation===undefined)delete globalThis.location;else globalThis.location=previousLocation;if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow;});
 globalThis.location={protocol:'http:',href:'http://desktop.example.test:5666/app/proxmox-backup/'};globalThis.window={origin:'http://desktop.example.test:5666'};
 const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
 try{const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');const html=renderToStaticMarkup(React.createElement(BackupApp,{embedded:false}));assert(!html.includes('当前通过 HTTP'));assert(!html.includes('HTTPS 桌面'));assert(!html.includes('role="alert"'));globalThis.window.origin='null';const opaque=renderToStaticMarkup(React.createElement(BackupApp,{embedded:false}));assert.match(opaque,/页面来源不可用/);assert(!opaque.includes('当前通过 HTTP'));}finally{await vite.close();}
});
test('relative scope rejects escape and absolute input without rejecting ordinary folder names',()=>{
  assert.equal(typeof subject.validRelativePath,'function');
  for(const value of ['../outside','/root','folder/../outside','C:\\data','folder\\escape','a\0b'])assert.equal(subject.validRelativePath(value),false,value);
  for(const value of ['', 'Projects','文件/2026','one two'])assert.equal(subject.validRelativePath(value),true,value);
  assert.equal(subject.validRelativePath('',{required:true}),false);
});
test('metadata refresh invalidates stale drafts on rename or scope change, but not a run-state update',()=>{
  assert.equal(typeof subject.mergeMetadata,'function');
  assert.equal(subject.mergeMetadata([saved],[{...saved,state:'succeeded'}],'one').invalidated,false);
  for(const changed of [{...saved,name:'Renamed'},{...saved,source:'different'},{...saved,targetRevision:2}]){
    const result=subject.mergeMetadata([saved],[changed],'one');
    assert.equal(result.invalidated,true);assert.equal(result.selectedId,'one');
  }
  assert.deepEqual(subject.mergeMetadata([saved],[], 'one'),{selectedId:'',invalidated:true});
});
test('source authorization follows the selected grant rather than the presence of some other readable share',()=>{
  assert.equal(typeof subject.canReadSource,'function');
  assert.equal(subject.canReadSource({...saved,type:'backup',config:{shareId:'shared',source:'Projects'}},[{id:'other',readable:true}]),false);
  assert.equal(subject.canReadSource({...saved,type:'backup',config:{shareId:'shared',source:'Projects'}},[{id:'shared',readable:false},{id:'other',readable:true}]),false);
  assert.equal(subject.canReadSource({...saved,type:'backup',config:{shareId:'shared',source:'Projects'}},[{id:'shared',readable:true}]),true);
});
test('initial production workspace offers navigation without auto-opening forms or an operation panel',async()=>{
  const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
  try{
    const exists=await import('node:fs/promises').then(fs=>fs.access('src/proxmox-backup-app.jsx').then(()=>true,()=>false));
    assert.equal(exists,true,'Production task workspace is missing');
    const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');
    const html=renderToStaticMarkup(React.createElement(BackupApp,{secure:false,embedded:false}));
    assert.match(html,/主导航/);assert.match(html,/备份任务/);assert.match(html,/快照与恢复/);assert.match(html,/备份目标/);assert.match(html,/应用状态/);
    assert(!html.includes('<form'));assert(!html.includes('type="password"'));assert(!html.includes('aria-label="操作面板"'));
    assert.match(html,/页面来源不可用/);
  }finally{await vite.close();}
});

test('new task starts with source selection only and restore offers every archive without selecting one implicitly',async()=>{
  const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
  try{
    const exists=await import('node:fs/promises').then(fs=>fs.access('src/proxmox-backup-panels.jsx').then(()=>true,()=>false));
    assert.equal(exists,true,'Task operation panels are missing');
    const {TaskWizard,RestoreWizard}=await vite.ssrLoadModule('/src/proxmox-backup-panels.jsx');
    const shares=[{id:'shared',label:'Authorized',readable:true,writable:true}];
    const html=renderToStaticMarkup(React.createElement(TaskWizard,{shares}));
    assert.match(html,/来源共享/);assert(!html.includes('name="secret"'));assert(!html.includes('name="host"'));
    const restore=renderToStaticMarkup(React.createElement(RestoreWizard,{task:saved,shares,snapshot:{snapshot:'host/one/2026-12-06T00:00:00Z',archives:['first.pxar','second.pxar']}}));
    assert.match(restore,/first.pxar/);assert.match(restore,/second.pxar/);assert(!restore.includes('name="secret"'));
    assert(!restore.includes('<option value="first.pxar" selected'));
  }finally{await vite.close();}
});
test('restore run details identify the actual archive, snapshot and new relative destination',async()=>{
  const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
  try{
    const subject=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');
    assert.equal(typeof subject.RunDetail,'function');
    const html=renderToStaticMarkup(React.createElement(subject.RunDetail,{run:{kind:'restore',trigger:'manual',state:'succeeded',snapshot:'host/one/2026-12-06T00:00:00Z',archive:'data.pxar',shareId:'destination',destination:'Projects-restored'},shares:[{id:'destination',label:'Restore'}]}));
    for(const value of ['host/one/2026-12-06T00:00:00Z','data.pxar','Restore','Projects-restored'])assert(html.includes(value));
  }finally{await vite.close();}
});

test('saved-target operation panels never request a credential and target editing never echoes it',async()=>{
 const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
 try{
  const {OperationPanel}=await vite.ssrLoadModule('/src/proxmox-backup-panels.jsx');
  const target={id:'target',name:'Repository',host:'backup.example.test',port:8007,datastore:'main',namespace:'',authMethod:'token',tokenId:'backup@pbs!gui',credentialConfigured:true,revision:1};
  for(const kind of ['backup','snapshots']){
   const html=renderToStaticMarkup(React.createElement(OperationPanel,{kind,task:saved,targets:[target]}));
   assert(!html.includes('type="password"'));assert.match(html,/已保存/);
  }
  const {TargetForm,TargetWorkspace,DeleteConfirmation}=await vite.ssrLoadModule('/src/proxmox-backup-targets.jsx');
  const html=renderToStaticMarkup(React.createElement(TargetForm,{target:{...target,secret:'must-never-echo'}}));
  assert(!html.includes('must-never-echo'));assert.match(html,/保留已保存/);assert(!html.includes('name="secret"'));assert.match(html,/更换凭据/);
  const empty=renderToStaticMarkup(React.createElement(TargetWorkspace,{targets:[],tasks:[]}));assert.match(empty,/创建第一个备份目标/);
  const blocked=renderToStaticMarkup(React.createElement(DeleteConfirmation,{kind:'target',item:target,tasks:[saved]}));assert.match(blocked,/有关联任务/);assert(!blocked.includes('确认删除'));
  const cascade=renderToStaticMarkup(React.createElement(DeleteConfirmation,{kind:'task',item:saved,runCount:3}));assert.match(cascade,/3 条运行记录/);
 }finally{await vite.close();}
});

test('fixed execution identity cannot be vetoed by current actor shares',()=>{assert.equal(subject.canReadSource({...saved,type:'backup',config:{shareId:'shared'},executionUid:0},[]),true);});
