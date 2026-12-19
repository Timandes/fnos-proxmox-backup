import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const subject=await import('./proxmox-backup-process.mjs').catch(()=>({}));
test('CLI process uses private 0077 creation permissions while the gateway remains at 0177',async(t)=>{
  assert.equal(typeof subject.spawnCli,'function');
  const root=await mkdtemp(join(tmpdir(),'pb-cli-mask-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const previous=process.umask(0o177);
  try{
    const child=subject.spawnCli(process.execPath,['--input-type=module','--eval',`
      import {mkdir,stat,writeFile} from 'node:fs/promises';
      import {readFileSync} from 'node:fs';
      const root=${JSON.stringify(root)};
      await mkdir(root+'/payload');await mkdir(root+'/payload/nested');
      await writeFile(root+'/payload/nested/file','synthetic');
      const credential=readFileSync(3,'utf8');
      console.log(JSON.stringify({mask:process.umask(),pid:process.pid,dirs:await Promise.all([root+'/payload',root+'/payload/nested'].map(async p=>(await stat(p)).mode&0o777)),file:(await stat(root+'/payload/nested/file')).mode&0o777,credentialOK:credential==='fixture-only\\n'}));
    `],{env:{LC_ALL:'C'},stdio:['ignore','pipe','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',c=>{stdout+=c;});child.stderr.on('data',c=>{stderr+=c;});
    child.stdio[3].end('fixture-only\n');
    const [code]=await once(child,'close');assert.equal(code,0,stderr);
    assert.deepEqual(JSON.parse(stdout),{mask:0o077,pid:child.pid,dirs:[0o700,0o700],file:0o600,credentialOK:true});
    assert.equal(process.umask(),0o177);
  }finally{process.umask(previous);}
});

test('CLI launcher execs the child at the same PID so cancellation kills the actual CLI',{timeout:5000},async()=>{
  assert.equal(typeof subject.spawnCli,'function');
  const child=subject.spawnCli(process.execPath,['--eval','console.log(process.pid);setInterval(()=>{},1000)'],{env:{LC_ALL:'C'},stdio:['ignore','pipe','ignore']});
  let stdout='';child.stdout.on('data',c=>{stdout+=c;});
  try{
    while(!stdout.includes('\n')){assert.equal(child.exitCode,null);await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(Number(stdout.trim()),child.pid);
    child.kill('SIGKILL');const [code,signal]=await once(child,'close');
    assert.equal(code,null);assert.equal(signal,'SIGKILL');
  }finally{child.kill('SIGKILL');}
});

test('run launcher requires Linux before starting native supervision',{skip:process.platform==='linux'},async()=>{
 const {createRunProcessManager}=await import('./proxmox-backup-run-process.mjs');
 await assert.rejects(createRunProcessManager({stateDir:'/unused'}).launch({runId:'test'}),/requires Linux/);
});

test('native pidfd stop pins identity and rejects a stale start time',{skip:process.platform!=='linux'},async()=>{
 const {spawn,spawnSync}=await import('node:child_process');const {readFile}=await import('node:fs/promises');
 const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 const closed=once(child,'close');
 try{
  const text=await readFile(`/proc/${child.pid}/stat`,'utf8');const start=text.slice(text.lastIndexOf(')')+2).split(' ')[19];
  const boot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
  const helper=subject.runSupervisorPath;
  assert.notEqual(spawnSync(helper,['--stop',String(child.pid),'0',boot]).status,0);
  process.kill(child.pid,0);
  assert.equal(spawnSync(helper,['--stop',String(child.pid),start,boot]).status,0);
  const [code,signal]=await closed;assert.equal(code,null);assert.equal(signal,'SIGTERM');
  assert.throws(()=>process.kill(child.pid,0),{code:'ESRCH'});
 }finally{child.kill('SIGKILL');}
});
