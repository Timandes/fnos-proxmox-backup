/** Isolated Linux browser acceptance of the gateway, workflow and UI extracted from a test FPK. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {constants} from 'node:fs';
import {access, mkdir, mkdtemp, readFile, readdir, rm, writeFile, chmod,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createServer as http} from 'node:http';
import {createServer as https} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {isAbsolute, join, relative, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [stagedServer, mode] = process.argv.slice(2);
const configurationOnly=mode==='--configuration-only';
assert(mode===undefined||configurationOnly,'Unknown browser acceptance mode.');
assert(stagedServer, 'Pass the extracted app/server directory.');
assert(configurationOnly||process.platform==='linux','Full file acceptance needs Linux; use --configuration-only to check task forms on another platform.');
const extracted = resolve(stagedServer);
if(!configurationOnly)await access(join(extracted, 'bin', 'pb-publish'), constants.X_OK).catch(() => {
  throw new Error('The extracted server/bin/pb-publish helper must exist and be executable.');
});
const {chromium} = createRequire(import.meta.url)(process.env.PB_PLAYWRIGHT_MODULE || 'playwright');
const {createGatewayApp} = await import(pathToFileURL(join(extracted, 'proxmox-backup-gateway.mjs')));
const {createCredentialVault}=await import(pathToFileURL(join(extracted,'proxmox-backup-credentials.mjs')));
const scratch = await mkdtemp(join(tmpdir(), 'pb-workflow-browser-'));
const protectedParent = join(scratch, 'search-only');
const servers = [];
let browser;
const fixtureUmask=process.umask();
let page;
const secret = 'synthetic-browser-once-secret';
const wrongSecret = 'synthetic-browser-rejected-secret';
const redact = value => [secret,wrongSecret].reduce((text,credential)=>text.replaceAll(credential,'[REDACTED]'),String(value));
const within = (root, candidate) => {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

try {
  const sourceRoot = join(scratch, 'source-share');
  const targetRoot = join(scratch, 'target-share');
  const store = join(scratch, 'fixture-store');
  const stateDir = join(protectedParent, 'state');
  await Promise.all([mkdir(join(sourceRoot, 'source'), {recursive:true}), mkdir(targetRoot), mkdir(store)]);
  await mkdir(stateDir,{recursive:true,mode:0o700});
  await chmod(protectedParent,0o111);
  const files = {'a.txt':Buffer.from('Synthetic browser backup\n'), 'b.bin':Buffer.from([0, 1, 2, 17, 128, 254, 255])};
  for (const [name, contents] of Object.entries(files)) await writeFile(join(sourceRoot, 'source', name), contents);
  await mkdir(join(sourceRoot,'edited-source'));
  for(const [name,contents] of Object.entries(files))await writeFile(join(sourceRoot,'edited-source',name),contents);
  const expectedHashes = Object.fromEntries(Object.entries(files).map(([name, contents]) => [name, hash(contents)]));
  const fingerprint = 'AB:'.repeat(31) + 'CD';
  const cliPath = join(scratch, 'synthetic-cli.mjs');
  // This executable is a filesystem fixture, never a PBS client. All its writes
  // are confined to scratch; the real extracted service validates file safety.
  await writeFile(cliPath, `#!${process.execPath}
import assert from 'node:assert/strict';
import {appendFileSync,cpSync,existsSync,mkdirSync,readFileSync,writeFileSync,openSync,closeSync,constants} from 'node:fs';
import {isAbsolute,join,relative,resolve} from 'node:path';
const args=process.argv.slice(2),scratch=${JSON.stringify(scratch)},store=${JSON.stringify(store)};
const expected=${JSON.stringify(secret)},wrong=${JSON.stringify(wrongSecret)};
const inside=(root,p)=>{const r=relative(root,p);return r===''||r!=='..'&&!r.startsWith('../')&&!isAbsolute(r);};
assert(inside(scratch,store));
assert(!args.some(a=>a.includes(expected)||a.includes(wrong)));
assert(!Object.values(process.env).some(v=>v.includes(expected)||v.includes(wrong)));
const audit=row=>appendFileSync(join(store,'audit.jsonl'),JSON.stringify(row)+'\\n');
if(JSON.stringify(args)===JSON.stringify(['version','--output-format','json'])||JSON.stringify(args)===JSON.stringify(['--version'])){
 audit({kind:'version',argv:args});
 console.log(JSON.stringify({client:{version:'4.0',release:'11'}}));
 process.exit(0);
}
assert.equal(process.env.PBS_PASSWORD_FD,'3');
assert.equal(process.umask(),0o077);
assert.equal(process.env.PBS_PASSWORD,undefined);
assert.equal(process.env.PBS_FINGERPRINT,${JSON.stringify(fingerprint.toLowerCase())});
const credential=readFileSync(3,'utf8').replace(/\\n$/,'');
const authorized=credential===expected;
audit({kind:args[0],action:args[1],argv:args,credentialFD:3,authorized});
if(!authorized){console.error(credential+' '+expected+' synthetic private CLI diagnostic');console.log(credential);process.exit(7);}
const flag=name=>{assert(args.includes(name));return args[args.indexOf(name)+1];};
assert.equal(flag('--repository'),'tester@pbs!gui@backup.invalid:8007:synthetic');
assert.equal(flag('--ns'),'browser/edited');
const snapshotFile=join(store,'snapshot.json');
const getRow=()=>JSON.parse(readFileSync(snapshotFile,'utf8'));
const snapshot=row=>'host/'+row['backup-id']+'/'+new Date(row['backup-time']*1000).toISOString().replace('.000Z','Z');
const common=['--repository','tester@pbs!gui@backup.invalid:8007:synthetic','--ns','browser/edited'];
if(args[0]==='backup'){
 const id=flag('--backup-id'),time=Number(flag('--backup-time'));
 assert.match(id,/^gui-[a-f0-9-]{36}$/);assert(Number.isSafeInteger(time)&&time>0);
 assert(args[1].startsWith('data.pxar:'));assert(isAbsolute(args[1].slice('data.pxar:'.length)));
 assert.deepEqual(args,['backup',args[1],...common,'--backup-type','host','--backup-id',id,'--backup-time',String(time),'--crypt-mode','none']);
 const target=join(store,id,String(time),'files');assert(inside(scratch,target));
 mkdirSync(join(store,id,String(time)),{recursive:true});
 cpSync(args[1].slice('data.pxar:'.length),target,{recursive:true,errorOnExist:true,force:false});
 writeFileSync(snapshotFile,JSON.stringify({'backup-type':'host','backup-id':id,'backup-time':time}));
}else if(args[0]==='snapshot'&&args[1]==='list'){
 const row=existsSync(snapshotFile)?getRow():null;
 assert.match(args[2],/^host\\/gui-[a-f0-9-]{36}$/);
 assert.deepEqual(args,['snapshot','list',args[2],...common,'--output-format','json']);
 if(row)assert.equal(args[2],'host/'+row['backup-id']);
 console.log(JSON.stringify(row?[row]:[]));
}else if(args[0]==='snapshot'&&args[1]==='files'){
 assert.equal(args[2],snapshot(getRow()));
 assert.deepEqual(args,['snapshot','files',args[2],...common,'--output-format','json']);
 console.log(JSON.stringify([{filename:'data.pxar.didx',size:17,'crypt-mode':'none'}]));
}else if(args[0]==='restore'){
 const row=getRow();assert.equal(args[1],snapshot(row));assert.equal(args[2],'data.pxar');
 assert(inside(scratch,resolve(args[3])));assert(!existsSync(args[3]));
 let parent=isAbsolute(args[3])?'/':'.';
 for(const part of args[3].split('/').slice(0,-1).filter(Boolean)){
  parent=join(parent,part);closeSync(openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY));
 }
 assert.deepEqual(args,['restore',args[1],'data.pxar',args[3],...common,'--crypt-mode','none','--ignore-ownership','true']);
 cpSync(join(store,row['backup-id'],String(row['backup-time']),'files'),args[3],{recursive:true,errorOnExist:true,force:false});
}else{throw new Error('Unsupported synthetic CLI invocation');}
`, {mode:0o700});

  const grants = [
    {id:'synthetic-source', label:'合成来源共享', path:sourceRoot, readable:true, writable:false},
    {id:'synthetic-target', label:'合成恢复共享', path:targetRoot, readable:true, writable:true},
  ];
  const denied = () => Object.assign(new Error('authorization_required'), {code:'authorization_required',status:403});
  let aclCalls = 0;
  const shares = {
    async list(uid) { assert.equal(uid,1001); return grants.map(grant => ({...grant})); },
    async resolve(uid,id,mode) {
      assert.equal(uid,1001);
      const grant=grants.find(item=>item.id===id);
      if (!grant || !['read','write'].includes(mode) || !grant[mode==='read'?'readable':'writable']) throw denied();
      return {...grant};
    },
    async authorize(uid,path,mode) {
      assert.equal(uid,1001);
      const grant=grants.find(item=>within(item.path,path));
      if (!grant || !['read','write'].includes(mode) || !grant[mode==='read'?'readable':'writable']) throw denied();
      aclCalls++;
    },
  };
  const keyPath = join(scratch,'key.pem');
  const certPath = join(scratch,'cert.pem');
  execFileSync('openssl',['req','-new','-newkey','rsa:2048','-x509','-nodes','-days','1',
    '-subj','/CN=localhost','-keyout',keyPath,'-out',certPath],{stdio:'ignore'});
  const [cert,key] = await Promise.all([readFile(certPath),readFile(keyPath)]);
  let simulatedNow=Date.UTC(2030,0,1);
  const credentials=createCredentialVault({stateDir:join(await realpath(scratch),'synthetic-vault'),keyProvider:async()=>Buffer.alloc(32,11),verifyTokenScope:async({binding})=>binding.connection.namespace==='browser/edited'});
  let app = createGatewayApp({cliPath,stateDir,shares,operationTimeout:10000,clock:()=>simulatedNow,credentials,authorizeScheduled:async uid=>uid===1001});
  const base = '/app/proxmox-backup/';
  function handler(req,res) {
    // This local fixture alone models the identity injected by fnOS's trusted gateway.
    req.headersDistinct['x-trim-userid']=['1001'];
    req.headersDistinct['x-trim-isadmin']=['true'];
    app(req,res);
  }
  async function listen(server) {
    servers.push(server);
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    return server.address().port;
  }
  const httpPort = await listen(http(handler));
  const httpsPort = await listen(https({cert,key},handler));
  const httpOrigin = 'http://127.0.0.1:'+httpPort;
  const httpsOrigin = 'https://127.0.0.1:'+httpsPort;
  browser = await chromium.launch({executablePath:process.env.PB_CHROMIUM || undefined});
  const context = await browser.newContext({ignoreHTTPSErrors:true});
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  const messages = [];
  page.on('console',message=>messages.push(message.text()));
  page.on('pageerror',error=>messages.push(String(error)));
  const operationChecks = [];
  let expectedCredential = secret;
  let scheduleCredentialCleared=false;
  const labels = {backup:'备份凭据（Token 密钥）',snapshots:'快照凭据（Token 密钥）',restore:'恢复凭据（Token 密钥）'};
  let externalRequests = 0;
  await context.route('**/*',async route=>{
    const request=route.request();
    const url=new URL(request.url());
    if (![httpOrigin,httpsOrigin].includes(url.origin)) { externalRequests++; return route.abort(); }
    const match=url.pathname.match(/^\/app\/proxmox-backup\/api\/tasks\/[^/]+\/(backup|snapshots|restore)$/);
    if(url.pathname.endsWith('/schedule')&&request.method()==='POST'&&request.postDataJSON().enabled===true){
      scheduleCredentialCleared=await page.getByLabel('定时专用 Token 密钥',{exact:true}).inputValue()==='';
      assert.equal(request.postDataJSON().secret,secret);
    }
    if (match && request.method()==='POST') {
      const kind=match[1];
      assert.match(request.postDataJSON().expectedRevision,/^[a-f0-9]{64}$/);
      operationChecks.push({
        kind,
        cleared:await page.getByLabel(labels[kind],{exact:true}).count()===0 || await page.getByLabel(labels[kind],{exact:true}).inputValue()==='',
        credentialMatches:request.postDataJSON().secret===expectedCredential,
        credentialInUrl:[secret,wrongSecret].some(value=>request.url().includes(value)),
      });
    }
    return route.continue();
  });
  async function noLeaks() {
    const visible=await page.locator('body').innerText();
    const content=await page.content();
    assert(![visible,content,page.url(),...messages].some(text=>text.includes(secret)||text.includes(wrongSecret)), 'The browser exposed a synthetic operation credential.');
    assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
    assert.equal(externalRequests,0,'Only local fixture requests are allowed.');
  }

  async function openOperation(kind) {
    if(await page.locator('.panel').count())await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();
    if(kind==='backup'){
      await page.getByRole('button',{name:'备份任务',exact:true}).click();
      await page.getByRole('button',{name:'立即备份',exact:true}).click();
    }else if(kind==='snapshots'){
      await page.getByRole('button',{name:'快照与恢复',exact:true}).click();
      await page.getByRole('button',{name:/^(读取快照|刷新快照)$/}).click();
    }
  }
  async function operate(kind,button,credential=secret) {
    if(kind!=='restore')await openOperation(kind);
    expectedCredential=credential;
    const field=page.getByLabel(labels[kind],{exact:true});
    await field.fill(credential);
    const [response]=await Promise.all([
      page.waitForResponse(response=>new URL(response.url()).pathname===base+'api/tasks/'+task.id+'/'+kind&&response.request().method()==='POST'),
      page.locator('.panel').getByRole('button',{name:kind==='backup'?'开始备份':kind==='restore'?'开始恢复':'读取任务快照',exact:true}).click(),
    ]);
    assert.deepEqual(operationChecks.at(-1),{kind,cleared:true,credentialMatches:true,credentialInUrl:false});
    const result=await response.json();
    assert(!JSON.stringify(result).includes(secret)&&!JSON.stringify(result).includes(wrongSecret));
    if(kind==='snapshots'&&response.ok())await page.getByText(result.snapshots.length?'已读取任务快照。':'查询成功，此任务暂无快照。',{exact:true}).waitFor();
    else await page.getByRole('heading',{name:response.ok()?kind==='backup'?'备份完成':'恢复完成':'操作未完成',exact:true}).waitFor();
    return {response,result};
  }
  async function restoreAt(snapshot,destination){
    if(await page.locator('.panel').count())await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();
    await page.getByRole('button',{name:'快照与恢复',exact:true}).click();
    await page.locator('button[data-snapshot]').first().waitFor();
    const choices=page.locator('button[data-snapshot]');
    const ids=await choices.evaluateAll(nodes=>nodes.map(node=>node.dataset.snapshot));
    await choices.nth(ids.indexOf(snapshot)).click();
    assert.equal(await page.getByLabel('恢复目标共享',{exact:true}).locator('option[value="synthetic-source"]').count(),0);
    await page.getByLabel('快照归档',{exact:true}).selectOption('data.pxar');
    await page.getByLabel('恢复目标共享',{exact:true}).selectOption('synthetic-target');
    await page.getByLabel('新目录相对路径',{exact:true}).fill(destination);
    await page.getByRole('button',{name:'下一步',exact:true}).click();
  }
  async function editTask(targetPage,{name,source,namespace}={}){
    await targetPage.getByRole('button',{name:'备份任务',exact:true}).click();
    await targetPage.getByRole('button',{name:'编辑任务',exact:true}).click();
    if(name!==undefined)await targetPage.getByLabel('编辑任务名称',{exact:true}).fill(name);
    if(source!==undefined)await targetPage.getByLabel('编辑来源相对路径',{exact:true}).fill(source);
    await targetPage.getByRole('button',{name:'下一步',exact:true}).click();
    if(namespace!==undefined)await targetPage.getByLabel('编辑任务 Namespace',{exact:true}).fill(namespace);
    await targetPage.getByRole('button',{name:'下一步',exact:true}).click();
  }
  process.umask(0o177);
  await page.goto(httpOrigin+base);
  await page.getByRole('heading',{name:'备份任务',exact:true}).waitFor();
  await page.getByText('当前通过 HTTP 打开，不能输入 PBS 凭据。',{exact:true}).waitFor();
  assert.equal(await page.locator('input[type=password]').count(),0);
  assert.equal(await page.locator('form').count(),0);
  await page.getByRole('button',{name:'连接设置',exact:true}).click();
  assert.equal(await page.locator('input[type=password]').count(),0);
  await noLeaks();
  await page.goto(httpsOrigin+base);
  await page.getByRole('button',{name:'＋ 新建任务',exact:true}).waitFor();
  assert.equal(await page.locator('form').count(),0,'Task homepage must not automatically open forms.');
  assert.equal(await page.locator('.panel').count(),0);
  await page.getByRole('button',{name:'快照与恢复',exact:true}).click();
  await page.getByRole('heading',{name:'还没有备份任务',exact:true}).waitFor();
  await page.getByRole('button',{name:'备份任务',exact:true}).click();
  await page.getByRole('button',{name:'＋ 新建任务',exact:true}).click();
  await page.getByLabel('任务名称',{exact:true}).fill('合成文件浏览器验收');
  await page.getByLabel('来源共享',{exact:true}).selectOption('synthetic-source');
  await page.getByLabel('来源相对路径',{exact:true}).fill('source');
  await page.getByRole('button',{name:'下一步',exact:true}).click();
  await page.getByLabel('任务主机',{exact:true}).fill('backup.invalid');
  await page.getByLabel('任务端口',{exact:true}).fill('8007');
  await page.getByLabel('任务数据存储',{exact:true}).fill('synthetic');
  await page.getByLabel('任务 Namespace',{exact:true}).fill('browser/fixture');
  await page.getByLabel('任务令牌标识',{exact:true}).fill('tester@pbs!gui');
  await page.getByText('TLS 信任：系统 CA / 可选证书指纹',{exact:true}).click();
  await page.getByLabel('任务证书指纹（SHA-256，可选）',{exact:true}).fill(fingerprint);
  await page.getByRole('button',{name:'下一步',exact:true}).click();
  const [created]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===base+'api/tasks'&&r.request().method()==='POST'),
    page.getByRole('button',{name:'保存任务',exact:true}).click(),
  ]);
  assert.equal(created.status(),201);
  const {task}=await created.json();
  await page.getByText('任务已保存，尚未执行备份。',{exact:true}).waitFor();
  await page.reload();
  await page.getByRole('button',{name:'编辑任务',exact:true}).click();
  assert.equal(await page.getByLabel('编辑任务名称',{exact:true}).inputValue(),task.name);
  assert.equal(await page.locator('.panel input[type=password]').count(),0);
  await page.getByLabel('编辑来源相对路径',{exact:true}).fill('../outside');
  await page.getByRole('button',{name:'下一步',exact:true}).click();
  await page.getByText('请填写共享内的有效相对路径。',{exact:true}).waitFor();
  assert.equal(JSON.parse(await readFile(join(stateDir,'tasks.json'),'utf8'))[0].source,'source');
  await page.getByRole('button',{name:'取消编辑',exact:true}).click();
  await page.getByRole('button',{name:'继续编辑',exact:true}).click();
  assert.equal(await page.getByLabel('编辑来源相对路径',{exact:true}).inputValue(),'../outside');
  await page.getByRole('button',{name:'取消编辑',exact:true}).click();
  await page.getByRole('button',{name:'放弃修改',exact:true}).click();
  await editTask(page,{name:'已编辑合成任务',source:'edited-source',namespace:'browser/edited'});
  const [edited]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===base+'api/tasks/'+task.id&&r.request().method()==='POST'),
    page.getByRole('button',{name:'保存修改',exact:true}).click(),
  ]);
  const editedTask=(await edited.json()).task;
  assert.equal(editedTask.id,task.id);assert.equal(editedTask.backupId,task.backupId);
  assert.equal(editedTask.connection.namespace,'browser/edited');
  await page.getByText('任务修改已保存，运行时将重新检查授权。',{exact:true}).waitFor();
  await page.reload();
  await page.getByRole('button',{name:'编辑任务',exact:true}).waitFor();
  const fixtureRow={'backup-type':'host','backup-id':task.backupId,'backup-time':1700000000};
  await writeFile(join(store,'snapshot.json'),JSON.stringify(fixtureRow));
  const beforeRemoteEdit=await operate('snapshots','读取任务快照');
  assert.equal(beforeRemoteEdit.response.status(),200);
  await page.getByRole('button',{name:'备份任务',exact:true}).click();
  await page.getByRole('button',{name:'编辑任务',exact:true}).click();
  await page.getByLabel('编辑任务名称',{exact:true}).fill('Unsaved first-tab draft');
  const otherPage=await context.newPage();await otherPage.goto(httpsOrigin+base);
  async function changeOtherNamespace(namespace){
    await editTask(otherPage,{namespace});
    const [response]=await Promise.all([
      otherPage.waitForResponse(r=>new URL(r.url()).pathname===base+'api/tasks/'+task.id&&r.request().method()==='POST'),
      otherPage.getByRole('button',{name:'保存修改',exact:true}).click(),
    ]);assert.equal(response.status(),200);
    await otherPage.getByText('任务修改已保存，运行时将重新检查授权。',{exact:true}).waitFor();
  }
  await changeOtherNamespace('browser/changed');
  await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();
  await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();
  assert.equal(await page.locator('.panel').count(),0);
  await page.getByRole('button',{name:'快照与恢复',exact:true}).click();
  assert.equal(await page.locator('button[data-snapshot]').count(),0);
  await changeOtherNamespace('browser/edited');
  await page.getByRole('button',{name:'备份任务',exact:true}).click();
  await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();
  await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();
  await otherPage.close();await noLeaks();

  // Rejected writes must be visible inside the active panel, including narrow drawers.
  const taskEndpoint=base+'api/tasks/'+task.id;
  await editTask(page,{name:'Rejected edit'});
  await page.route('**/api/tasks/'+task.id,route=>route.request().method()==='POST'?route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:'invalid_task'})}):route.continue());
  await page.getByRole('button',{name:'保存修改',exact:true}).click();
  await page.locator('.panel').getByText('任务信息不完整或格式不正确。',{exact:true}).waitFor();
  await page.unroute('**/api/tasks/'+task.id);
  await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();
  await page.getByRole('button',{name:'放弃修改',exact:true}).click();

  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'编辑任务',exact:true}).click();
  await page.getByRole('dialog',{name:'编辑任务',exact:true}).waitFor();
  await page.getByLabel('编辑任务名称',{exact:true}).fill('这是一个用于检查窄屏布局和键盘焦点的任务名称');
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Narrow UI overflows horizontally.');
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'继续编辑',exact:true}).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'放弃修改',exact:true}).click();
  assert.equal(await page.locator('.panel').count(),0);
  await page.setViewportSize({width:1440,height:1000});

  // Multiple archives require an explicit choice; the chosen archive survives confirmation.
  await page.getByRole('button',{name:'快照与恢复',exact:true}).click();
  await page.route('**/api/tasks/'+task.id+'/snapshots',route=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({snapshots:[{snapshot:'host/'+task.backupId+'/2023-11-14T22:13:20Z',archives:['data.pxar','second.pxar']}]})}));
  await page.getByRole('button',{name:/^(读取快照|刷新快照)$/}).click();
  await page.getByLabel(labels.snapshots,{exact:true}).fill(secret);
  await page.locator('.panel').getByRole('button',{name:'读取任务快照',exact:true}).click();
  await page.getByText('已读取任务快照。',{exact:true}).waitFor();
  await page.locator('button[data-snapshot]').first().click();
  assert.equal(await page.getByLabel('快照归档',{exact:true}).inputValue(),'');
  await page.getByLabel('快照归档',{exact:true}).selectOption('second.pxar');
  await page.getByLabel('恢复目标共享',{exact:true}).selectOption('synthetic-target');
  await page.getByLabel('新目录相对路径',{exact:true}).fill('multi-archive-copy');
  await page.getByRole('button',{name:'下一步',exact:true}).click();
  await page.locator('.panel').getByText('second.pxar',{exact:true}).waitFor();
  await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();
  await page.getByRole('button',{name:'放弃修改',exact:true}).click();
  await page.unroute('**/api/tasks/'+task.id+'/snapshots');

  // A loaded connection form follows configuration revisions, never retaining a credential.
  await page.getByRole('button',{name:'连接设置',exact:true}).click();
  await page.getByLabel('从任务载入非秘密配置',{exact:true}).selectOption(task.id);
  await page.getByLabel('Token 密钥',{exact:true}).fill(secret);
  const originalConfig={name:editedTask.name,shareId:editedTask.shareId,source:editedTask.source,connection:editedTask.connection};
  const {tokenId:unusedToken,...passwordConnection}=editedTask.connection;
  await app.locals.workflow.update(1001,task.id,{...originalConfig,connection:{...passwordConnection,authMethod:'password',username:'changed@pbs'}});
  await page.getByRole('button',{name:'刷新共享授权',exact:true}).click();
  await page.getByLabel('密码',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('密码',{exact:true}).inputValue(),'');
  assert.equal(await page.getByLabel('用户名（含 Realm）',{exact:true}).inputValue(),'changed@pbs');
  await app.locals.workflow.update(1001,task.id,originalConfig);
  await page.getByRole('button',{name:'刷新共享授权',exact:true}).click();
  await page.getByLabel('Token 密钥',{exact:true}).waitFor();

  // Revoking only the selected source still blocks operations when other grants remain.
  await openOperation('backup');await page.getByLabel(labels.backup,{exact:true}).fill(secret);
  grants[0].readable=false;
  await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();
  await page.getByText('所选任务的共享授权已撤回，操作已关闭。',{exact:true}).waitFor();
  assert.equal(await page.locator('.panel').count(),0);
  assert(await page.getByRole('button',{name:'立即备份',exact:true}).isDisabled());
  grants[0].readable=true;
  await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();
  await page.getByText('已刷新共享授权与任务状态。',{exact:true}).waitFor();

  // Lost transport never automatically repeats a possibly accepted write.
  let uncertainWrites=0;
  await page.route('**/api/tasks/'+task.id+'/backup',route=>{uncertainWrites++;return route.abort('connectionfailed');});
  await openOperation('backup');
  await page.getByLabel(labels.backup,{exact:true}).fill(secret);
  await page.getByRole('button',{name:'开始备份',exact:true}).click();
  await page.locator('.panel').getByText('未收到有效结果。请刷新任务状态，确认上次操作的结果后再操作。',{exact:true}).waitFor();
  assert.equal(uncertainWrites,1);await page.unroute('**/api/tasks/'+task.id+'/backup');
  await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();

  // Current administrator revocation drops the workspace and transient credential field.
  await openOperation('backup');await page.getByLabel(labels.backup,{exact:true}).fill(secret);
  await page.route('**/api/status',route=>route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({error:'administrator_required'})}));
  await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();
  await page.getByRole('heading',{name:'需要当前飞牛管理员授权',exact:true}).waitFor();
  assert.equal(await page.locator('input[type=password]').count(),0);
  assert.equal(await page.locator('.target').count(),0);
  await page.unroute('**/api/status');await page.reload();
  await page.getByRole('button',{name:'编辑任务',exact:true}).waitFor();await noLeaks();

  // A late revocation after a successful save must not republish a success notice.
  await editTask(page,{name:'Saved before administrator revocation'});
  await page.route('**/api/status',route=>route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({error:'administrator_required'})}));
  await page.getByRole('button',{name:'保存修改',exact:true}).click();
  await page.getByRole('heading',{name:'需要当前飞牛管理员授权',exact:true}).waitFor();
  assert.equal(await page.locator('.notice').count(),0,'Stale success notice must not survive administrator revocation.');
  await page.unroute('**/api/status');await page.reload();
  await page.getByRole('button',{name:'编辑任务',exact:true}).waitFor();

  // The atomic server precondition protects stale confirmation without a manual refresh.
  await app.locals.workflow.update(1001,task.id,originalConfig);
  await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();
  await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();
  await openOperation('backup');await page.getByLabel(labels.backup,{exact:true}).fill(secret);
  await app.locals.workflow.update(1001,task.id,{...originalConfig,connection:{...editedTask.connection,host:'changed.invalid'}});
  const [staleBackup]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===taskEndpoint+'/backup'&&r.request().method()==='POST'),
    page.getByRole('button',{name:'开始备份',exact:true}).click(),
  ]);
  assert.equal(staleBackup.status(),409);assert.deepEqual(await staleBackup.json(),{error:'task_changed'});
  await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();
  await editTask(page,{name:'Stale edit must not overwrite'});
  await app.locals.workflow.update(1001,task.id,{...originalConfig,connection:{...editedTask.connection,host:'changed-again.invalid'}});
  const [staleEdit]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===taskEndpoint&&r.request().method()==='POST'),
    page.getByRole('button',{name:'保存修改',exact:true}).click(),
  ]);
  assert.equal(staleEdit.status(),409);
  await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();
  assert.equal((await app.locals.workflow.list())[0].connection.host,'changed-again.invalid');
  await app.locals.workflow.update(1001,task.id,originalConfig);
  await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();
  await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();
  await noLeaks();

  if(configurationOnly){
    const persisted=await readFile(join(stateDir,'tasks.json'),'utf8');
    assert(!persisted.includes(secret)&&!persisted.includes('"secret"'));
    console.log('Task configuration browser OK: HTTPS built UI create, reload, invalid edit rejection, cancel, save, stable identity, no credential fields or browser persistence. File operations intentionally not run.');
  }else{
  await writeFile(join(sourceRoot,'source','a.txt'),'Original source must not be backed up after editing.\n');

  const backup=await operate('backup','立即备份');
  assert.equal(backup.response.status(),200);
  assert.equal(backup.result.run.state,'succeeded');
  await page.getByRole('heading',{name:'备份完成',exact:true}).waitFor();
  const snapshots=await operate('snapshots','读取任务快照');
  assert.equal(snapshots.response.status(),200);
  assert.equal(snapshots.result.snapshots.length,1);
  assert.deepEqual(snapshots.result.snapshots[0].archives,['data.pxar']);
  const snapshot=snapshots.result.snapshots[0].snapshot;
  assert(snapshot.startsWith('host/'+task.backupId+'/'));
  await restoreAt(snapshot,'verified-copy');
  const restore=await operate('restore','恢复到新目录');
  assert.equal(restore.response.status(),200);
  assert.equal(restore.result.run.state,'succeeded');
  await page.getByRole('heading',{name:'恢复完成',exact:true}).waitFor();
  await page.locator('.panel').getByText('已恢复到 合成恢复共享 / verified-copy，原有目录未更改。',{exact:true}).waitFor();
  const restored=join(targetRoot,'verified-copy');
  assert.deepEqual((await readdir(restored)).sort(),['a.txt','b.bin']);
  async function checkHashes() {
    for (const name of Object.keys(files)) {
      assert.equal(hash(await readFile(join(restored,name))),expectedHashes[name]);
      assert.equal(hash(await readFile(join(sourceRoot,'edited-source',name))),expectedHashes[name]);
    }
  }
  await checkHashes();
  await noLeaks();

  await restoreAt(snapshot,'verified-copy');
  const exists=await operate('restore','恢复到新目录');
  assert.equal(exists.response.status(),409);
  assert.deepEqual(exists.result,{error:'target_exists'});
  await page.locator('.panel').getByText('恢复目标已存在，请选择尚不存在的新目录。',{exact:true}).waitFor();
  await checkHashes();
  assert.deepEqual((await readdir(restored)).sort(),['a.txt','b.bin']);

  const failed=await operate('backup','立即备份',wrongSecret);
  assert.equal(failed.response.status(),502);
  assert.deepEqual(failed.result,{error:'cli_failed'});
  await page.locator('.panel').getByText('CLI 执行失败，请检查连接、证书、凭据和服务器权限。',{exact:true}).waitFor();
  await noLeaks();
  const persisted=await readFile(join(stateDir,'tasks.json'),'utf8');
  assert(!persisted.includes(secret)&&!persisted.includes(wrongSecret)&&!persisted.includes('"secret"'));
  const storedTasks=JSON.parse(persisted);
  assert.equal(storedTasks[0].state,'failed');
  assert.equal(storedTasks[0].lastRun.detail,'cli_failed');

  // Explicit opt-in uses a synthetic, independently held key and authoritative
  // fixture verifier. The packaged production server supplies neither adapter.
  await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();
  await page.getByRole('tab',{name:'任务概览',exact:true}).click();
  await page.getByRole('button',{name:'查看备份计划',exact:true}).click();
  await page.getByLabel('定时时间',{exact:true}).fill('00:01');
  await page.getByLabel('定时时区',{exact:true}).fill('UTC');
  await page.getByLabel('定时专用 Token 密钥',{exact:true}).fill(secret);
  const [scheduled]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===base+'api/tasks/'+task.id+'/schedule'&&r.request().method()==='POST'),
    page.getByRole('button',{name:'启用定时',exact:true}).click(),
  ]);
  assert.equal(scheduled.status(),200);assert(scheduleCredentialCleared);
  assert.equal((await scheduled.json()).task.schedule.nextRunAt,'2030-01-01T00:01:00.000Z');
  await page.getByText('每日定时已启用。',{exact:true}).waitFor();
  simulatedNow+=60000;
  await app.locals.workflow.tick();
  await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();
  await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();
  await page.getByText('已刷新共享授权与任务状态。',{exact:true}).waitFor();
  await page.getByRole('tab',{name:'运行记录',exact:true}).click();
  const scheduledRuns=await app.locals.workflow.runs(task.id);
  assert(scheduledRuns.some(r=>r.trigger==='schedule'&&r.state==='succeeded'));
  await page.locator('.pb-run-history').getByText(/备份 ·.*定时/).waitFor();
  const scheduledSnapshots=await operate('snapshots','读取任务快照');
  await restoreAt(scheduledSnapshots.result.snapshots[0].snapshot,'verified-scheduled-copy');
  const scheduledRestore=await operate('restore','恢复到新目录');
  assert.equal(scheduledRestore.response.status(),200);
  for(const name of Object.keys(files))assert.equal(hash(await readFile(join(targetRoot,'verified-scheduled-copy',name))),expectedHashes[name]);
  await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();
  await page.getByRole('button',{name:'备份任务',exact:true}).click();
  await page.getByRole('tab',{name:'任务概览',exact:true}).click();
  await page.getByRole('button',{name:'查看备份计划',exact:true}).click();
  const [disabledSchedule]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname===base+'api/tasks/'+task.id+'/schedule'&&r.request().method()==='POST'),
    page.getByRole('button',{name:'关闭定时',exact:true}).click(),
  ]);
  assert.equal(disabledSchedule.status(),200);
  await page.getByText('每日定时已关闭。',{exact:true}).waitFor();
  assert(!(await readFile(join(stateDir,'runs.json'),'utf8')).includes(secret));
  assert(!(await readFile(join(stateDir,'tasks.json'),'utf8')).includes(secret));
  await noLeaks();
  const audit=await readFile(join(store,'audit.jsonl'),'utf8');
  assert(!audit.includes(secret)&&!audit.includes(wrongSecret));
  const calls=audit.trim().split('\n').map(line=>JSON.parse(line));
  for (const kind of ['version','backup','snapshot','restore']) assert(calls.some(call=>call.kind===kind),'Missing synthetic CLI operation: '+kind);
  assert(calls.some(call=>call.kind==='backup'&&call.authorized===false));
  assert(calls.filter(call=>call.kind!=='version').every(call=>call.credentialFD===3));
  assert(aclCalls>=6,'File operations must consult the fixture share ACL.');
  assert.equal(operationChecks.length,9);
  assert.equal(process.umask(),0o177);
  // Reopen the same saved tasks with the exact production defaults: no key,
  // no authoritative scope adapter and no current-role adapter are supplied.
  // Model fnOS reinstall preserving history bytes but adding owner execute.
  const retainedRunIds=(await app.locals.workflow.runs(task.id)).map(run=>run.id).sort();
  await chmod(join(stateDir,'runs.json'),0o700);
  app=createGatewayApp({cliPath,stateDir,shares,operationTimeout:10000});
  await page.reload();
  await page.getByRole('button',{name:'定时暂不可用 ⓘ',exact:true}).click();
  await page.getByText('安全凭据服务或权限核验不可用，定时执行保持关闭。',{exact:true}).waitFor();
  assert.equal(await page.getByRole('form',{name:'启用每日定时',exact:true}).count(),0);
  assert.equal((await app.locals.workflow.scheduling()).available,false);
  assert.equal((await (await import('node:fs/promises')).stat(join(stateDir,'runs.json'))).mode&0o7777,0o600);
  assert.deepEqual((await app.locals.workflow.runs(task.id)).map(run=>run.id).sort(),retainedRunIds);
  assert(await page.getByRole('button',{name:'立即备份',exact:true}).isVisible());
  await noLeaks();
  console.log('Workflow browser OK: built HTTPS UI/gateway/workflow; persisted edit and two-tab invalidation; manual and simulated-time scheduled backup/snapshots/restore with per-file SHA-256; explicit schedule enable/disable; durable history; failure redaction; FD 3; empty browser storage; HTTP forms blocked.');
  console.log('Synthetic restored SHA-256: '+JSON.stringify(expectedHashes));
  }
} catch (error) {
  if (page && !page.isClosed()) {
    try {
      const diagnostic=await page.evaluate(()=>({
        protocol:location.protocol,
        opaqueOrigin:window.origin==='null',
        workflowForms:document.querySelectorAll('.pb-workflow form').length,
        shares:document.querySelector('.pb-shares')?.innerText ?? '',
        status:document.querySelector('.pb-workflow-status')?.innerText ?? '',
        selects:Array.from(document.querySelectorAll('.pb-workflow select'),select=>({
          name:select.getAttribute('aria-label'),
          disabled:select.matches(':disabled'),
          optionCount:select.options.length,
        })),
        // Only rendered fixture text, never form input values, HTML or request bodies.
        text:document.body.innerText.slice(0,16000),
      }));
      console.error('Synthetic workflow browser diagnostics: '+redact(JSON.stringify(diagnostic)));
    } catch {
      console.error('Synthetic workflow browser diagnostics unavailable.');
    }
  }
  // Playwright failure call logs may mention the text passed to fill().
  if (error instanceof Error) {
    error.message=redact(error.message);
    if (error.stack) error.stack=redact(error.stack);
    throw error;
  }
  throw new Error(redact(error));
} finally {
  process.umask(fixtureUmask);
  await browser?.close();
  await Promise.all(servers.map(server=>new Promise(resolve=>{
    server.closeAllConnections();
    server.close(resolve);
  })));
  await chmod(protectedParent,0o700).catch(()=>{});
  await rm(scratch,{recursive:true,force:true});
}
