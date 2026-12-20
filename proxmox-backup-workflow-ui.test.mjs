import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
import {workflowRequest, credentialOperation, workflowMessage, workflowState} from './src/proxmox-backup-workflow-api.mjs';

test('status CSRF response header is reused only in memory and cleared on failed refresh',async()=>{
 const token='a'.repeat(64);await workflowRequest('status',{},async()=>({ok:true,headers:{get:name=>name==='X-PB-CSRF'?token:null},json:async()=>({cli:{state:'ready'}})}));
 let sent;const transport=async(url,options)=>{sent={url,options};return {ok:true,json:async()=>({tasks:[]})};};
 await workflowRequest('tasks',{method:'POST',secure:true,body:{name:'Synthetic'}},transport);
 assert.equal(sent.options.headers['X-PB-CSRF'],token);assert(!sent.url.includes(token));assert(!sent.options.body.includes(token));
 await assert.rejects(workflowRequest('status',{},async()=>({ok:false,json:async()=>({error:'administrator_required'})})),{code:'administrator_required'});
 await workflowRequest('tasks',{method:'POST',secure:true,body:{}},transport);assert(!Object.hasOwn(sent.options.headers,'X-PB-CSRF'));
});

test('pending read-only status refresh preserves the last valid CSRF token for concurrent writes',async()=>{
 const token='b'.repeat(64),replacement='c'.repeat(64);
 const response=value=>({ok:true,headers:{get:()=>value},json:async()=>({})});
 await workflowRequest('status',{},async()=>response(token));
 let release;const pending=workflowRequest('status',{},()=>new Promise(resolve=>{release=resolve;}));
 let sent;const write=async(url,options)=>{sent=options.headers['X-PB-CSRF'];return response(null);};
 await workflowRequest('tasks',{method:'POST',secure:true,body:{}},write);assert.equal(sent,token);
 release(response(replacement));await pending;
 await workflowRequest('tasks',{method:'POST',secure:true,body:{}},write);assert.equal(sent,replacement);
 let staleRelease;const stale=workflowRequest('status',{},()=>new Promise(resolve=>{staleRelease=resolve;}));
 await workflowRequest('status',{},async()=>response(replacement));staleRelease(response(token));await stale;
 await workflowRequest('tasks',{method:'POST',secure:true,body:{}},write);assert.equal(sent,replacement,'late status response must not replace newer token');
 await assert.rejects(workflowRequest('status',{},async()=>{throw Error('synthetic transport');}),{code:'transport_failed'});
 await workflowRequest('tasks',{method:'POST',secure:true,body:{}},write);assert.equal(sent,undefined,'failed status completion clears token');
 let failOld;const obsolete=workflowRequest('status',{},()=>new Promise((resolve,reject)=>{failOld=reject;})).catch(error=>error);
 await workflowRequest('status',{},async()=>response(replacement));failOld(Error('stale synthetic transport'));assert.equal((await obsolete).code,'transport_failed');
 await workflowRequest('tasks',{method:'POST',secure:true,body:{}},write);assert.equal(sent,replacement,'old failed status must not clear a newer successful token');


});

test('single-operation credentials clear before transport and travel only in JSON POST body', async () => {
  const input = {value: 'synthetic-once-secret'};
  const form = {elements: {namedItem: name => name === 'secret' ? input : null}};
  let request;
  const pending = credentialOperation(form, 'tasks/fixture/backup', {}, true, async (url, options) => {
    assert.equal(input.value, '');
    request = {url, options};
    return {ok: true, json: async () => ({run: {state:'failed'}})};
  });
  assert.equal(input.value, '');
  assert.deepEqual(await pending, {run:{state:'failed'}});
  assert.equal(request.url, './api/tasks/fixture/backup');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.mode, 'same-origin');
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.redirect, 'error');
  assert.deepEqual(JSON.parse(request.options.body), {secret:'synthetic-once-secret'});
});

test('invalid-origin actions clear credential but never contact transport', async () => {
  const input = {value:'synthetic-secret'};
  const form = {elements:{namedItem:() => input}};
  let calls = 0;
  await assert.rejects(credentialOperation(form, 'tasks/a/backup', {}, false, async () => { calls++; }), {code:'secure_context_required'});
  assert.equal(input.value, '');
  assert.equal(calls, 0);
  await assert.rejects(workflowRequest('tasks', {method:'POST', body:{}, secure:false}, async () => { calls++; }), {code:'secure_context_required'});
  assert.equal(calls, 0);
});

test('metadata GET is available without a secure action context', async () => {
  const actual = await workflowRequest('shares', {}, async (url, options) => {
    assert.equal(url, './api/shares');
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    return {ok:true, json:async () => ({shares:[]})};
  });
  assert.deepEqual(actual, {shares:[]});
});

test('server errors and invalid JSON never expose arbitrary response strings', async () => {
  await assert.rejects(workflowRequest('tasks', {}, async () => ({ok:false,json:async () => ({error:'raw synthetic-secret internal-path',message:'sensitive'})})), {code:'unknown'});
  await assert.rejects(workflowRequest('tasks', {}, async () => ({ok:false,json:async () => ({error:'target_exists'})})), {code:'target_exists'});
  await assert.rejects(workflowRequest('tasks', {}, async () => ({ok:false,json:async () => ({error:'cross_filesystem'})})), {code:'cross_filesystem'});
  await assert.rejects(workflowRequest('tasks', {}, async () => { throw new Error('synthetic-secret'); }), {code:'transport_failed'});
  await assert.rejects(workflowRequest('tasks', {}, async () => ({ok:true,json:async () => {throw new Error('sensitive');}})), {code:'transport_failed'});
  assert(!workflowMessage('raw synthetic-secret internal-path').includes('synthetic-secret'));
});

test('failed and interrupted runs remain visibly distinct from success', () => {
  assert.match(workflowState('failed'), /失败/);
  assert.match(workflowState('interrupted'), /中断/);
  assert.match(workflowState('succeeded'), /成功/);
  assert(!workflowState('malicious success text').includes('success'));
});

test('alternate workflow delegates to production workspace without old credential forms',async()=>{
 const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
 try{const {ManualWorkflow}=await vite.ssrLoadModule('/src/proxmox-backup-workflow.jsx');const html=renderToStaticMarkup(React.createElement(ManualWorkflow,{secure:false}));assert.match(html,/页面来源不可用/);assert.match(html,/主导航/);assert(!html.includes('专用 Token'));assert(!html.includes('type="password"'));}finally{await vite.close();}
});

test('task summary uses actual run state and stable detail while hiding arbitrary errors', async () => {
  const vite = await createServer({configFile:false, optimizeDeps:{noDiscovery:true,include:[]}, server:{middlewareMode:true, ws:false}, appType:'custom'});
  try {
    const {RunSummary} = await vite.ssrLoadModule('/src/proxmox-backup-workflow.jsx');
    const failed = renderToStaticMarkup(React.createElement(RunSummary, {task:{state:'failed',lastRun:{kind:'restore',state:'failed',detail:'target_exists'}}}));
    assert.match(failed, /失败/);
    assert.match(failed, /目标已存在/);
    assert(!failed.includes('成功'));
    const crossFilesystem = renderToStaticMarkup(React.createElement(RunSummary, {task:{state:'failed',lastRun:{kind:'restore',state:'failed',detail:'cross_filesystem'}}}));
    assert.match(crossFilesystem, /原子发布/);
    const uncertain = renderToStaticMarkup(React.createElement(RunSummary, {task:{state:"failed",lastRun:{kind:"restore",state:"failed",detail:"publication_uncertain"}}}));
    assert.match(uncertain, /结果.*待核对/);
    assert(!uncertain.includes("已回滚"));
    const interrupted = renderToStaticMarkup(React.createElement(RunSummary, {task:{state:'interrupted',lastRun:{kind:'backup',state:'interrupted',detail:'synthetic-secret raw internal error'}}}));
    assert.match(interrupted, /中断/);
    assert(!interrupted.includes('synthetic-secret'));
    assert(!interrupted.includes('成功'));
  } finally {
    await vite.close();
  }
});

test('alternate task editor delegates typed source settings and preserves saved fixed-identity source',async()=>{
 const vite=await createServer({configFile:false,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,ws:false},appType:'custom'});
 try{const {TaskEditor}=await vite.ssrLoadModule('/src/proxmox-backup-workflow.jsx');const html=renderToStaticMarkup(React.createElement(TaskEditor,{task:{id:'saved',type:'backup',name:'Saved',config:{shareId:'old',source:'old/folder'},executionUid:1001},shares:[]}));assert(html.includes('Saved'));assert(html.includes('old/folder'));assert(html.includes('value="old"'));assert(!html.includes('name="secret"'));assert(!html.includes('name="host"'));}finally{await vite.close();}
});
