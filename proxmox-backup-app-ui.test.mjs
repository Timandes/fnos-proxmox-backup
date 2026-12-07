import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

const subject=await import('./src/proxmox-backup-ui-state.mjs').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
const saved={id:'one',name:'Documents',shareId:'shared',source:'Projects',state:'idle',targetId:'target',revision:1,targetRevision:1,connection:{host:'backup.example.com',port:8007,datastore:'main',namespace:'',authMethod:'token',tokenId:'backup@pbs!gui',fingerprint:''}};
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
  assert.equal(subject.canReadSource(saved,[{id:'other',readable:true}]),false);
  assert.equal(subject.canReadSource(saved,[{id:'shared',readable:false},{id:'other',readable:true}]),false);
  assert.equal(subject.canReadSource(saved,[{id:'shared',readable:true}]),true);
});
test('initial production workspace offers navigation without auto-opening forms or an operation panel',async()=>{
  const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
  try{
    const exists=await import('node:fs/promises').then(fs=>fs.access('src/proxmox-backup-app.jsx').then(()=>true,()=>false));
    assert.equal(exists,true,'Production task workspace is missing');
    const {BackupApp}=await vite.ssrLoadModule('/src/proxmox-backup-app.jsx');
    const html=renderToStaticMarkup(React.createElement(BackupApp,{secure:false,embedded:false}));
    assert.match(html,/主导航/);assert.match(html,/备份任务/);assert.match(html,/快照与恢复/);assert.match(html,/连接设置/);
    assert(!html.includes('<form'));assert(!html.includes('type="password"'));assert(!html.includes('aria-label="操作面板"'));
    assert.match(html,/HTTPS/);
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
