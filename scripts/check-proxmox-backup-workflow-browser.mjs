/** Isolated Linux browser acceptance of the gateway, workflow and UI extracted from a test FPK. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {constants} from 'node:fs';
import {access, mkdir, mkdtemp, readFile, readdir, rm, writeFile, chmod,realpath,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createServer as http} from 'node:http';
import {createServer as https} from 'node:https';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {isAbsolute, join, relative, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [stagedServer, ...modes] = process.argv.slice(2);
const configurationOnly=modes.includes('--configuration-only'),httpMode=modes.includes('--http');
const crossFilesystem=modes.includes('--cross-filesystem');
assert(modes.every(mode=>['--configuration-only','--http','--cross-filesystem'].includes(mode))&&new Set(modes).size===modes.length,'Unknown browser acceptance mode.');
assert(!crossFilesystem||!configurationOnly&&process.platform==='linux','Cross-filesystem acceptance requires full isolated Linux.');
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
let targetScratch;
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
  if(crossFilesystem)targetScratch=await mkdtemp('/dev/shm/pb-workflow-target-');
  const targetRoot = targetScratch??join(scratch, 'target-share');
  const store = join(scratch, 'fixture-store');
  const stateDir = join(protectedParent, 'state');
  await Promise.all([mkdir(join(sourceRoot, 'source'), {recursive:true}), mkdir(targetRoot,{recursive:true}), mkdir(store)]);
  if(crossFilesystem)assert.notEqual((await stat(targetRoot)).dev,(await stat(scratch)).dev,'Cross-filesystem fixture must use different actual devices.');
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
if(args[0]==='list'){console.log('[]');process.exit(0);}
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
  const httpWriteProofs=[],crossOriginStatuses=[];
  function handler(req,res) {
    if(req.url==='/csrf-boundary-fixture'){res.setHeader('Content-Type','text/html');return res.end('<!doctype html><title>Synthetic cross-origin fixture</title>');}
    // This local fixture alone models the identity injected by fnOS's trusted gateway.
    req.headersDistinct['x-trim-userid']=['1001'];
    req.headersDistinct['x-trim-isadmin']=['true'];
    if(req.method==='POST'&&req.headers.origin?.startsWith('http://pb-desktop.test:'))httpWriteProofs.push({metadata:req.headers['sec-fetch-site'],csrf:typeof req.headers['x-pb-csrf']==='string'&&/^[a-f0-9]{64}$/.test(req.headers['x-pb-csrf'])});
    if(req.method==='POST'&&req.headers.origin?.startsWith('http://pb-attacker.test:'))res.once('finish',()=>crossOriginStatuses.push(res.statusCode));
    app(req,res);
  }
  async function listen(server) {
    servers.push(server);
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    return server.address().port;
  }
  const httpPort = await listen(http(handler));
  const httpsPort = await listen(https({cert,key},handler));
  const httpOrigin = 'http://pb-desktop.test:'+httpPort;
  const httpsOrigin = 'https://127.0.0.1:'+httpsPort;
  const attackerOrigin='http://pb-attacker.test:'+httpPort;
  const appOrigin=httpMode?httpOrigin:httpsOrigin;
  browser = await chromium.launch({executablePath:process.env.PB_CHROMIUM || undefined,args:['--host-resolver-rules=MAP pb-desktop.test 127.0.0.1,MAP pb-attacker.test 127.0.0.1','--no-proxy-server']});
  const context = await browser.newContext({ignoreHTTPSErrors:true});
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  const messages = [];
  page.on('console',message=>messages.push(message.text()));
  page.on('pageerror',error=>messages.push(String(error)));
  const operationChecks=[],targetWrites=[];
  let externalRequests=0;
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(![httpOrigin,httpsOrigin,attackerOrigin].includes(url.origin)){externalRequests++;return route.abort();}
    if(req.method()==='POST'&&url.pathname.endsWith('/schedule')&&req.postDataJSON().enabled){assert.equal(req.postDataJSON().secret,secret);assert.equal(await page.getByLabel('定时专用 Token 密钥',{exact:true}).inputValue(),'');}
    if(req.method()==='POST'&&/\/api\/tasks\/[^/]+\/(backup|snapshots|restore)$/.test(url.pathname)){
      const body=req.postDataJSON();assert(!Object.hasOwn(body,'secret'));assert(!Object.hasOwn(body,'connection'));assert.match(body.expectedRevision,/^[a-f0-9]{64}$/);operationChecks.push(url.pathname);
    }
    if(req.method()==='POST'&&/\/api\/targets(?:\/[^/]+)?$/.test(url.pathname)){
      assert(await page.getByLabel('目标凭据',{exact:true}).count()===0||await page.getByLabel('目标凭据',{exact:true}).inputValue()==='');targetWrites.push(req.postDataJSON());
    }
    return route.continue();
  });
  async function fixtureFetch(route){const url=new URL(route.request().url());if(url.origin===httpOrigin)url.hostname='127.0.0.1';return route.fetch({url:url.href});}
  async function noLeaks(){
    const content=await page.content(),visible=await page.locator('body').innerText();
    assert(![content,visible,page.url(),...messages].some(v=>v.includes(secret)||v.includes(wrongSecret)));
    assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);assert.equal(externalRequests,0);
  }
  async function requiredMarks(){assert.deepEqual(await page.locator('.panel [required]').evaluateAll(fields=>fields.filter(el=>!el.closest('label')?.querySelector('.required-mark')).map(el=>el.getAttribute('aria-label')||el.name)),[]);}
  async function closePanel(){if(await page.locator('.panel').count())await page.getByRole('button',{name:'关闭操作面板',exact:true}).click();}
  async function nav(name){await closePanel();await page.getByRole('button',{name,exact:true}).click();}
  async function saveTarget(){
    const waiting=page.waitForResponse(r=>/\/api\/targets(?:\/[^/]+)?$/.test(new URL(r.url()).pathname)&&r.request().method()==='POST');
    await page.getByRole('button',{name:'保存目标',exact:true}).click();
    if(await page.getByRole('button',{name:'确认更新目标',exact:true}).count())await page.getByRole('button',{name:'确认更新目标',exact:true}).click();
    const response=await waiting;
    assert(response.ok());const {target}=await response.json();assert(!JSON.stringify(target).includes(secret));await page.getByText('备份目标已保存。',{exact:true}).waitFor();return target;
  }
  async function editTarget({name,namespace,credential}={}){
    await nav('备份目标');await page.getByRole('button',{name:'编辑目标',exact:true}).click();
    assert.equal(await page.getByLabel('目标凭据',{exact:true}).count(),0);
    if(name)await page.getByLabel('目标名称',{exact:true}).fill(name);
    if(namespace)await page.getByLabel('任务 Namespace',{exact:true}).fill(namespace);
    if(credential){await page.getByRole('button',{name:'更换凭据',exact:true}).click();await page.getByLabel('目标凭据',{exact:true}).fill(credential);}
    return saveTarget();
  }
  async function editTask(targetPage,{name,source}={}){
    await targetPage.getByRole('button',{name:'备份任务',exact:true}).click();await targetPage.getByRole('button',{name:'编辑任务',exact:true}).click();
    if(name)await targetPage.getByLabel('编辑任务名称',{exact:true}).fill(name);
    if(source)await targetPage.getByLabel('编辑来源相对路径',{exact:true}).fill(source);
    await targetPage.getByRole('button',{name:'下一步',exact:true}).click();assert.equal(await targetPage.locator('.panel input[type=password]').count(),0);await targetPage.getByRole('button',{name:'下一步',exact:true}).click();
  }
  async function finishEdit(targetPage){await targetPage.getByRole('button',{name:'保存修改',exact:true}).click();await targetPage.getByText('任务修改已保存，运行时将重新检查授权。',{exact:true}).waitFor();}
  async function openOperation(kind){await nav(kind==='backup'?'备份任务':'快照与恢复');await page.getByRole('button',{name:kind==='backup'?'立即备份':/^(读取快照|刷新快照)$/}).click();assert.equal(await page.locator('.panel input[type=password]').count(),0);}
  async function operate(kind){
    if(kind!=='restore')await openOperation(kind);
    const [response]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===base+'api/tasks/'+task.id+'/'+kind&&r.request().method()==='POST'),page.locator('.panel').getByRole('button',{name:kind==='backup'?'开始备份':kind==='restore'?'开始恢复':'读取任务快照',exact:true}).click()]);
    const result=await response.json();assert(!JSON.stringify(result).includes(secret));
    if(kind==='snapshots'&&response.ok())await page.getByText('已读取任务快照。',{exact:true}).waitFor();else await page.getByRole('heading',{name:response.ok()?(kind==='backup'?'备份完成':'恢复完成'):'操作未完成',exact:true}).waitFor();
    return {response,result};
  }
  async function restoreAt(destination){
    await closePanel();await page.getByRole('button',{name:'快照与恢复',exact:true}).click();await page.locator('button[data-snapshot]').first().click();
    assert.equal(await page.getByLabel('快照归档',{exact:true}).inputValue(),'');
    assert.equal(await page.getByLabel('恢复目标共享',{exact:true}).locator('option[value="synthetic-source"]').count(),0);
    await requiredMarks();await page.getByLabel('快照归档',{exact:true}).selectOption('data.pxar');await page.getByLabel('恢复目标共享',{exact:true}).selectOption('synthetic-target');await page.getByLabel('新目录相对路径',{exact:true}).fill(destination);await page.getByRole('button',{name:'下一步',exact:true}).click();assert.equal(await page.locator('.panel input[type=password]').count(),0);
  }
  process.umask(0o177);
  await page.goto(httpOrigin+base);await page.getByRole('button',{name:'备份目标',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('main [aria-busy="true"]'));
  assert.deepEqual(await page.evaluate(()=>({secure:isSecureContext,subtle:typeof crypto.subtle})),{secure:false,subtle:'undefined'});
  assert.equal(await page.getByText('当前通过 HTTP 打开，不能输入 PBS 凭据。',{exact:true}).count(),0);
  assert(await page.getByRole('button',{name:'＋ 新建目标',exact:true}).isEnabled());assert.equal(await page.locator('input[type=password]').count(),0);
  await page.route('**/api/status',route=>route.fulfill({json:{mode:'demo',connectsToPBS:false,cli:{state:'missing'}}}));
  await page.reload();await page.getByRole('button',{name:'备份目标',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('main [aria-busy="true"]'));
  assert(await page.getByRole('button',{name:'＋ 新建目标',exact:true}).isDisabled());assert.equal(await page.locator('input[type=password]').count(),0);
  await page.unroute('**/api/status');await page.reload();await page.getByRole('button',{name:'备份目标',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('main [aria-busy="true"]'));
  const attacker=await context.newPage();await attacker.goto(attackerOrigin+'/csrf-boundary-fixture');
  const boundary=await attacker.evaluate(async base=>{
    let read=false,wrote=false;
    try{const r=await fetch(base+'api/status',{credentials:'include'});read=!!r.headers.get('X-PB-CSRF');}catch{}
    try{const r=await fetch(base+'api/targets',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Cross-origin injection',host:'backup.invalid',port:8007,datastore:'synthetic',namespace:'browser/edited',authMethod:'token',tokenId:'tester@pbs!gui',secret:'synthetic-attacker-only'})});wrote=r.ok;}catch{}
    return {read,wrote};
  },httpOrigin+base);
  assert.deepEqual(boundary,{read:false,wrote:false});assert(crossOriginStatuses.every(status=>status===403));assert.equal((await app.locals.workflow.targets()).length,0);await attacker.close();
  await page.goto(appOrigin+base);await page.getByRole('button',{name:'＋ 新建任务',exact:true}).waitFor();assert.equal(await page.locator('.panel').count(),0);assert.equal(await page.locator('form').count(),0);
  await nav('快照与恢复');await page.getByRole('heading',{name:'还没有备份任务',exact:true}).waitFor();
  await nav('备份目标');await page.getByRole('heading',{name:'创建第一个备份目标',exact:true}).waitFor();
  const createButton=page.getByRole('button',{name:'＋ 新建目标',exact:true});await createButton.hover();assert.deepEqual(await createButton.evaluate(el=>[getComputedStyle(el).backgroundColor,getComputedStyle(el).color]),['rgb(18, 61, 168)','rgb(255, 255, 255)']);
  await createButton.click();assert.equal(await page.getByLabel('目标名称',{exact:true}).evaluate(el=>el.required),false);await page.getByLabel('任务主机',{exact:true}).fill('backup.invalid');await page.getByLabel('任务数据存储',{exact:true}).fill('synthetic');await page.getByLabel('任务 Namespace',{exact:true}).fill('browser/fixture');await page.getByLabel('任务令牌标识',{exact:true}).fill('tester@pbs!gui');await page.getByText('TLS 信任：系统 CA / 可选证书指纹',{exact:true}).click();await page.getByLabel('任务证书指纹（SHA-256，可选）',{exact:true}).fill(fingerprint);await page.getByLabel('目标凭据',{exact:true}).fill(secret);
  await requiredMarks();let target=await saveTarget();assert.equal(target.name,'backup.invalid:8007');await noLeaks();await page.reload();await page.getByRole('button',{name:'备份目标',exact:true}).click();await page.getByRole('button',{name:'编辑目标',exact:true}).click();assert.equal(await page.getByLabel('目标凭据',{exact:true}).count(),0);await page.getByLabel('目标名称',{exact:true}).fill('合成资料备份库（已编辑）');target=await saveTarget();assert(!Object.hasOwn(targetWrites.at(-1),'secret'));
  await nav('备份目标');await page.getByRole('button',{name:'编辑目标',exact:true}).click();await page.getByLabel('任务令牌标识',{exact:true}).fill('different@pbs!gui');assert(await page.getByLabel('目标凭据',{exact:true}).evaluate(el=>el.required));await closePanel();await page.getByRole('button',{name:'放弃修改',exact:true}).click();
  target=await editTarget({namespace:'browser/edited'});
  await page.route('**/api/targets/*/test',r=>r.fulfill({status:502,contentType:'application/json',body:JSON.stringify({error:'certificate_untrusted'})}));
  await page.getByRole('button',{name:'测试连接',exact:true}).click();
  const serverLink=page.getByRole('link',{name:'打开 PBS 服务器 ↗',exact:true});await serverLink.waitFor();assert.equal(await serverLink.getAttribute('href'),'https://backup.invalid:8007/');assert.equal(await serverLink.getAttribute('target'),'_blank');assert.equal(await serverLink.getAttribute('rel'),'noopener noreferrer');await noLeaks();
  await page.unroute('**/api/targets/*/test');await closePanel();
  await page.getByRole('button',{name:'测试连接',exact:true}).click();await page.getByText('连接成功，已验证目标存储位置。',{exact:true}).waitFor();assert.equal(await page.locator('input[type=password]').count(),0);await noLeaks();
  await nav('备份任务');await page.getByRole('button',{name:'＋ 新建任务',exact:true}).click();assert.equal(await page.getByLabel('任务名称',{exact:true}).evaluate(el=>el.required),false);await requiredMarks();await page.getByLabel('来源共享',{exact:true}).selectOption('synthetic-source');await page.getByLabel('来源相对路径',{exact:true}).fill('source');await page.getByRole('button',{name:'下一步',exact:true}).click();await requiredMarks();await page.getByLabel('任务备份目标',{exact:true}).selectOption(target.id);assert.equal(await page.locator('.panel input[name=host]').count(),0);await page.getByRole('button',{name:'下一步',exact:true}).click();
  const [created]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===base+'api/tasks'&&r.request().method()==='POST'),page.getByRole('button',{name:'保存任务',exact:true}).click()]);assert.equal(created.status(),201);const {task}=await created.json();assert.equal(task.name,'备份合成来源共享');assert.equal(task.connection,undefined);assert.equal(task.targetId,target.id);await page.getByText('任务已保存，尚未执行备份。',{exact:true}).waitFor();
  target=await editTarget({name:'关联任务的资料备份库'});
  await nav('备份目标');await page.getByRole('button',{name:'删除目标',exact:true}).click();await page.getByText('此目标有关联任务，禁止删除。请先删除任务或修改其目标。',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'确认删除',exact:true}).count(),0);
  await closePanel();await editTask(page,{name:'已编辑任务',source:'edited-source'});await finishEdit(page);assert.equal((await app.locals.workflow.list())[0].backupId,task.backupId);
  // Stale drafts across tabs are cleared on refresh; POST also guards without refresh.
  await editTask(page,{name:'旧草稿'});const other=await context.newPage();await other.goto(appOrigin+base);await editTask(other,{name:'另一标签修改'});await finishEdit(other);await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();assert.equal(await page.locator('.panel').count(),0);await other.close();
  await editTask(page,{name:'不应覆盖'});const fresh=(await app.locals.workflow.list())[0];await app.locals.workflow.updateTarget(1001,target.id,{name:target.name,host:'changed.invalid',port:8007,datastore:'synthetic',namespace:'browser/edited',authMethod:'token',tokenId:'tester@pbs!gui',fingerprint,expectedRevision:target.revision});
  const [stale]=await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname===base+'api/tasks/'+task.id&&r.request().method()==='POST'),page.getByRole('button',{name:'保存修改',exact:true}).click()]);assert.equal(stale.status(),409);await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();
  target=(await app.locals.workflow.targets())[0];target=await app.locals.workflow.updateTarget(1001,target.id,{name:target.name,host:'backup.invalid',port:8007,datastore:'synthetic',namespace:'browser/edited',authMethod:'token',tokenId:'tester@pbs!gui',fingerprint,expectedRevision:target.revision});await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();await page.getByText('任务配置已更新，旧草稿和快照选择已清除，请重新打开操作。',{exact:true}).waitFor();await page.getByText('backup.invalid:8007 · synthetic / browser/edited',{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'编辑任务',exact:true}).click();await page.getByRole('dialog',{name:'编辑任务',exact:true}).waitFor();await page.getByLabel('编辑任务名称',{exact:true}).fill('窄屏草稿');assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await page.keyboard.press('Escape');await page.getByRole('button',{name:'继续编辑',exact:true}).click();await page.keyboard.press('Escape');await page.getByRole('button',{name:'放弃修改',exact:true}).click();await page.setViewportSize({width:1440,height:1000});
  await openOperation('backup');grants[0].readable=false;await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();await page.getByText('所选任务的共享授权已撤回，操作已关闭。',{exact:true}).waitFor();assert(await page.getByRole('button',{name:'立即备份',exact:true}).isDisabled());grants[0].readable=true;await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();await page.getByText('已刷新共享授权与任务状态。',{exact:true}).waitFor();
  await page.route('**/api/targets',async route=>{if(route.request().method()!=='GET')return route.continue();const response=await fixtureFetch(route),result=await response.json();result.targets[0].credentialConfigured=false;return route.fulfill({response,json:result});});await page.reload();await page.getByRole('button',{name:'配置目标凭据',exact:true}).click();assert.equal(await page.getByLabel('目标凭据',{exact:true}).inputValue(),'');await page.unroute('**/api/targets');await closePanel();await page.reload();
  let uncertain=0;await page.route('**/api/tasks/'+task.id+'/backup',route=>{uncertain++;return route.abort('connectionfailed');});await openOperation('backup');await page.getByRole('button',{name:'开始备份',exact:true}).click();await page.locator('.panel').getByText('未收到有效结果。请刷新任务状态，确认上次操作的结果后再操作。',{exact:true}).waitFor();assert.equal(uncertain,1);await page.unroute('**/api/tasks/'+task.id+'/backup');
  await openOperation('backup');await page.route('**/api/status',route=>route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({error:'administrator_required'})}));await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();await page.getByRole('heading',{name:'需要当前飞牛管理员授权',exact:true}).waitFor();assert.equal(await page.locator('.target').count(),0);await page.unroute('**/api/status');await page.reload();await page.getByRole('button',{name:'编辑任务',exact:true}).waitFor();await noLeaks();
  await page.route('**/api/targets',async route=>{const response=await fixtureFetch(route),result=await response.json();result.targets[0].revision--;return route.fulfill({response,json:result});});await page.reload();await page.getByText('任务与目标的版本不同步，请刷新后重新确认。',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'立即备份',exact:true}).count(),0);await page.unroute('**/api/targets');await page.reload();await page.getByRole('button',{name:'编辑任务',exact:true}).waitFor();
  for(const expectedRevision of [undefined,'invalid-version']){
    await page.route('**/api/tasks',async route=>{if(route.request().method()!=='GET')return route.continue();const response=await fixtureFetch(route),result=await response.json();result.tasks[0].expectedRevision=expectedRevision;return route.fulfill({response,json:result});});await page.reload();await page.getByText('任务与目标的版本不同步，请刷新后重新确认。',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'立即备份',exact:true}).count(),0);await page.unroute('**/api/tasks');await page.reload();await page.getByRole('button',{name:'编辑任务',exact:true}).waitFor();
  }
  if(!configurationOnly){
    const backup=await operate('backup');assert.equal(backup.response.status(),200);
    const snapshots=await operate('snapshots');assert.equal(snapshots.result.snapshots.length,1);await restoreAt('verified-copy');assert.equal((await operate('restore')).response.status(),200);
    for(const name of Object.keys(files))assert.equal(hash(await readFile(join(targetRoot,'verified-copy',name))),expectedHashes[name]);
    await restoreAt('verified-copy');assert.equal((await operate('restore')).response.status(),409);for(const name of Object.keys(files))assert.equal(hash(await readFile(join(targetRoot,'verified-copy',name))),expectedHashes[name]);
    // Credential replacement happens only in Target management, not operation forms.
    target=await editTarget({credential:wrongSecret});assert.equal((await operate('backup')).response.status(),502);await noLeaks();target=await editTarget({credential:secret});
    simulatedNow+=1000;assert.equal((await operate('backup')).response.status(),200);await closePanel();
    // The existing encrypted scheduler remains an independent, synthetic-only adapter.
    await page.getByRole('tab',{name:'任务概览',exact:true}).click();await page.getByRole('button',{name:'查看备份计划',exact:true}).click();await page.getByLabel('定时时间',{exact:true}).fill('00:01');await page.getByLabel('定时时区',{exact:true}).fill('UTC');await page.getByLabel('定时专用 Token 密钥',{exact:true}).fill(secret);await page.getByRole('button',{name:'启用定时',exact:true}).click();await page.getByText('每日定时已启用。',{exact:true}).waitFor();await closePanel();simulatedNow=Date.UTC(2030,0,1,0,1);await app.locals.workflow.tick();assert((await app.locals.workflow.runs(task.id)).some(r=>r.trigger==='schedule'&&r.state==='succeeded'));
    await page.getByRole('button',{name:'刷新共享与任务',exact:true}).click();await page.getByText('已刷新共享授权与任务状态。',{exact:true}).waitFor();await operate('snapshots');await restoreAt('verified-scheduled-copy');assert.equal((await operate('restore')).response.status(),200);for(const name of Object.keys(files))assert.equal(hash(await readFile(join(targetRoot,'verified-scheduled-copy',name))),expectedHashes[name]);await nav('备份任务');await page.getByRole('tab',{name:'任务概览',exact:true}).click();await page.getByRole('button',{name:'查看备份计划',exact:true}).click();await page.getByRole('button',{name:'关闭定时',exact:true}).click();await page.getByText('每日定时已关闭。',{exact:true}).waitFor();
    await nav('备份任务');await page.getByRole('tab',{name:'运行记录',exact:true}).click();const runs=await app.locals.workflow.runs(task.id);await page.getByRole('button',{name:'删除运行记录',exact:true}).first().click();await page.getByRole('button',{name:'确认删除',exact:true}).click();await page.getByText('已删除应用记录；用户文件和 PBS 备份均保留。',{exact:true}).waitFor();assert.equal((await app.locals.workflow.runs(task.id)).length,runs.length-1);
    console.log('Synthetic restored SHA-256: '+JSON.stringify(expectedHashes));
  }
  // Task deletion cascades only local history; target deletion then becomes available.
  await nav('备份任务');await page.getByRole('button',{name:'删除任务',exact:true}).click();await page.getByText(/将删除此任务及其 \d+ 条运行记录/).waitFor();await page.getByRole('button',{name:'确认删除',exact:true}).click();await page.getByText('已删除应用记录；用户文件和 PBS 备份均保留。',{exact:true}).waitFor();assert.equal((await app.locals.workflow.list()).length,0);assert.equal((await app.locals.workflow.targets()).length,1);
  await nav('备份目标');await page.getByRole('button',{name:'删除目标',exact:true}).click();await page.getByRole('button',{name:'确认删除',exact:true}).click();await page.getByRole('heading',{name:'创建第一个备份目标',exact:true}).waitFor();assert.equal((await app.locals.workflow.targets()).length,0);await noLeaks();
  if(!configurationOnly){for(const name of Object.keys(files))assert.equal(hash(await readFile(join(targetRoot,'verified-copy',name))),expectedHashes[name]);assert((await readdir(store)).some(n=>n.startsWith('gui-')));assert(aclCalls>=6);assert(operationChecks.length>=8);}
  if(httpMode){assert(httpWriteProofs.length>=5);assert(httpWriteProofs.every(p=>p.metadata===undefined&&p.csrf));console.log('Insecure HTTP proof OK: no Web Crypto, no Fetch Metadata; in-memory CSRF protects writes.');}
  if(crossFilesystem){assert.deepEqual(await readdir(join(targetRoot,'.proxmox-backup-restore')),[]);console.log('Cross-filesystem browser proof OK: distinct real devices, restored file SHA-256, persistent private workspace without operation leftovers.');}
  console.log(configurationOnly?'Configuration browser OK: saved Target credentials, reference-only Tasks, versions, deletes, cross-tab/ACL/admin invalidation, responsive drawers, hover and empty browser storage. File operations intentionally not run.':'Workflow browser OK: actual '+(httpMode?'HTTP':'HTTPS')+' build; saved Target credential reused via FD 3; manual and synthetic encrypted-scheduled backup→snapshots→restore SHA-256; deletion relations; failure redaction and authorization boundaries.');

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
  if(targetScratch)await rm(targetScratch,{recursive:true,force:true});
}
