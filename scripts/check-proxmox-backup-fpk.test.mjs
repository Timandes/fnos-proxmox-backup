import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,mkdir,readdir,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const checker=fileURLToPath(new URL('./check-proxmox-backup-fpk.py',import.meta.url));
const sourceVersion=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version;
const fixtureBuilder=String.raw`
import io,json,sys,tarfile
from pathlib import Path
out=Path(sys.argv[1]);option=json.loads(sys.argv[2])
def regular(name,data,mode=0o600):
 if isinstance(data,str):data=data.encode()
 return (name,data,mode,tarfile.REGTYPE,'')
def pack(members):
 out=io.BytesIO()
 with tarfile.open(fileobj=out,mode='w:gz') as tar:
  for name,data,mode,kind,link in members:
   info=tarfile.TarInfo(name);info.size=len(data);info.mode=mode;info.type=kind;info.linkname=link
   tar.addfile(info,io.BytesIO(data))
 return out.getvalue()
elf=bytearray(20);elf[:6]=b'\x7fELF\x02\x01';elf[18:20]=b'\x3e\x00'
app=[regular('ui/config',json.dumps({'.url':{'proxmox-backup.main':{'gatewayPrefix':'/app/proxmox-backup','url':'/app/proxmox-backup','gatewaySocket':'proxmox-backup.sock','allUsers':False}}})),regular('server/licenses/Apache-2.0.txt','Apache License'),regular('server/dist-fnos/index.html','<main>fixture</main>'),regular('server/dist-fnos/assets/index.js','测试连接 CLI 版本探测'),regular('server/node_modules/express/package.json','{"name":"express"}')]
for size in (64,256):app.append(regular('ui/images/icon_'+str(size)+'.png',b'\x89PNG\r\n\x1a\n'))
for name in ('gateway','connection','workflow','files','space','shares','process','history','errors','schedule','task-revision','model','store','migration','lifecycle','service','cron-adapter','schema','store-upgrade','run-store','run-process','run-worker','operations','cli','executor','scheduler','scheduler-process','query','query-worker'):
 if name!=option.get('missing'):app.append(regular('server/proxmox-backup-'+name+'.mjs','export const fixture=true;'))
for name in ('pb-cli','pb-publish','pb-cleanup','pb-run'):
 if name==option.get('missing'):continue
 app.append(regular('server/bin/'+name,(b'bad' if name=='pb-run' and option.get('bad_elf') else bytes(elf))+(b'GLIBC_9.99' if name=='pb-cleanup' and option.get('newer_abi') else b''),0o755 if name=='pb-run' and option.get('bad_mode') else 0o700))
app.append(regular('server/node_modules/node-cron/package.json',json.dumps({'name':'node-cron','version':option.get('cron_version','4.6.0'),'license':option.get('cron_license','ISC')})))
if option.get('missing')!='cron-license':app.append(regular('server/licenses/node-cron-ISC.txt','ISC License\nCopyright (c) 2016 Lucas Merencia\nPermission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.\nTHE SOFTWARE IS PROVIDED'))
if option.get('bad_app'):
 name,kind=option['bad_app'];app.append((name,b'unsafe',0o777,{'file':tarfile.REGTYPE,'symlink':tarfile.SYMTYPE,'hardlink':tarfile.LNKTYPE,'fifo':tarfile.FIFOTYPE}[kind],'../../outside'))
manifest='appname=proxmox-backup\nversion='+option['version']+'\ndisplay_name=Proxmox Backup\nplatform=x86\ninstall_dep_apps=nodejs_v22:cn.timandes.fnos.pbs-cli\nos_min_version=1.2.0401\ndesktop_applaunchname=proxmox-backup.main\n'
resource={'api-scope':['trim.file.sharedAccess','trim.file.userAcl']}
if option.get('declared_share'):resource['data-share']={'shares':[{'name':'proxmox-backup/test-data'}]}
outer=[regular('manifest',manifest),regular('config/privilege','{"defaults":{"run-as":"package"}}'),regular('config/resource',json.dumps(resource)),regular('cmd/main','#!/bin/sh\n',0o700),regular('ICON.PNG',b'\x89PNG\r\n\x1a\n'),regular('ICON_256.PNG',b'\x89PNG\r\n\x1a\n'),regular('app.tgz',pack(app))]
for name in ('uninstall_init','uninstall_callback'):outer.append(regular('cmd/'+name,'#!/bin/sh\n',0o700))
if option.get('missing')!='wizard':outer.append(regular('wizard/uninstall',json.dumps([{'stepTitle':'Clear','items':[{'type':'radio','field':'PB_UNINSTALL_CONFIRM','options':[{'label':'Delete','value':'delete'}],'rules':[{'required':True}]}]}])))
if option.get('bad_outer'):
 name,kind=option['bad_outer'];outer.append((name,b'unsafe',0o777,{'file':tarfile.REGTYPE,'symlink':tarfile.SYMTYPE,'hardlink':tarfile.LNKTYPE,'fifo':tarfile.FIFOTYPE}[kind],'../../outside'))
out.write_bytes(pack(outer))
`;
async function fixture(t,options={}){
  const root=await mkdtemp(join(tmpdir(),'pb-fpk-check-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const fpk=join(root,'synthetic.fpk');execFileSync('python3',['-c',fixtureBuilder,fpk,JSON.stringify({version:sourceVersion,...options})]);
  return {root,fpk};
}
const check=(fpk,...args)=>spawnSync('python3',[checker,fpk,...args],{encoding:'utf8'});

test('reads back the complete production module set and safely extracts it for execution',async t=>{
  const {root,fpk}=await fixture(t),destination=join(root,'app');
  const result=check(fpk,'--extract-app',destination);assert.equal(result.status,0,result.stderr);
  assert.equal(await readFile(join(destination,'server/proxmox-backup-history.mjs'),'utf8'),'export const fixture=true;');
  assert.equal(await readFile(join(destination,'server/dist-fnos/index.html'),'utf8'),'<main>fixture</main>');
});

test('rejects a package missing any new production backend module',async t=>{
  for(const missing of ['history','errors','schedule','task-revision','store','model','migration','lifecycle','pb-cleanup','wizard','service','space']){
    const {fpk}=await fixture(t,{missing});assert.notEqual(check(fpk).status,0,missing+' is required');
  }
});

test('rejects unsafe outer tar paths, duplicate entries and nonregular files',async t=>{
  for(const bad_outer of [['../outside','file'],['/absolute','file'],['a/../outside','file'],['./manifest','file'],['link','symlink'],['link','hardlink'],['pipe','fifo']]){
    const {fpk}=await fixture(t,{bad_outer});assert.notEqual(check(fpk).status,0,JSON.stringify(bad_outer));
  }
});

test('validates all nested members before creating an extraction directory',async t=>{
  for(const bad_app of [['../outside','file'],['/absolute','file'],['a/../outside','file'],['./server/proxmox-backup-gateway.mjs','file'],['server/link','symlink'],['server/link','hardlink'],['server/pipe','fifo']]){
    const {root,fpk}=await fixture(t,{bad_app}),destination=join(root,'app');
    assert.notEqual(check(fpk,'--extract-app',destination).status,0,JSON.stringify(bad_app));
    await assert.rejects(access(destination),{code:'ENOENT'});assert.deepEqual(await readdir(root),['synthetic.fpk']);
  }
});

test('refuses extraction into an existing directory',async t=>{
  const {root,fpk}=await fixture(t),destination=join(root,'app');await mkdir(destination);
  assert.notEqual(check(fpk,'--extract-app',destination).status,0);assert.deepEqual(await readdir(destination),[]);
});

test('cannot silently disable archive safety checks with Python optimization',async t=>{
  const {root,fpk}=await fixture(t,{bad_app:['../outside','file']}),destination=join(root,'app');
  const result=spawnSync('python3',[checker,fpk,'--extract-app',destination],{encoding:'utf8',env:{...process.env,PYTHONOPTIMIZE:'1'}});
  assert.notEqual(result.status,0);await assert.rejects(access(destination),{code:'ENOENT'});await assert.rejects(access(join(root,'outside')),{code:'ENOENT'});
});


test('rejects runtime databases, journals and credential artifacts inside the package',async t=>{
 for(const name of ['server/workflow.sqlite','server/workflow.sqlite-journal','server/tasks.json.migrated','server/private.key','server/cache/credentials.json']){
  const {fpk}=await fixture(t,{bad_app:[name,'file']});assert.notEqual(check(fpk).status,0,name);
 }
});


test('rejects a cleanup helper with a newer runtime ABI than the existing native helpers',async t=>{
 const {fpk}=await fixture(t,{newer_abi:true});assert.notEqual(check(fpk).status,0);
});

test('rejects an installable package that would create a default test share', async t => {
  const {fpk}=await fixture(t,{declared_share:true});
  assert.notEqual(check(fpk).status,0);
});

const schedulingModules=['cron-adapter','schema','store-upgrade','run-store','run-process','run-worker','operations','cli','executor','scheduler','scheduler-process','query','query-worker'];
test('fpk_contains_every_scheduler_worker_module',async t=>{
 for(const missing of schedulingModules){const {fpk}=await fixture(t,{missing});assert.notEqual(check(fpk).status,0,missing+' must be packaged');}
 const build=await readFile(new URL('./build-proxmox-backup-fpk.sh',import.meta.url),'utf8');
 for(const module of schedulingModules)assert(build.includes('proxmox-backup-'+module+'.mjs'),module+' must be explicitly copied');
});
test('fpk_contains_linux_pb_run_and_node_cron_isc',async t=>{
 for(const options of [{missing:'pb-run'},{bad_elf:true},{bad_mode:true},{missing:'cron-license'},{cron_version:'4.5.0'},{cron_license:'MIT'}]){
  const {fpk}=await fixture(t,options);assert.notEqual(check(fpk).status,0,JSON.stringify(options));
 }
});


test('rejects a package whose version differs from the source version',async t=>{
  for(const version of [sourceVersion==='0.1.0'?'0.2.0':'0.1.0','invalid-version']){
    assert.notEqual(version,sourceVersion);
    const {fpk}=await fixture(t,{version});
    assert.notEqual(check(fpk).status,0,version);
  }
});
