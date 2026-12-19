import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readCliVersion} from './proxmox-backup-cli.mjs';

async function cli(t,body){
  const directory=await mkdtemp(join(tmpdir(),'pb-version-'));
  const path=join(directory,'cli.mjs');
  await writeFile(path,`#!${process.execPath}\n${body}`,{mode:0o700});
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return {path,directory};
}

test('version parser uses fixed argv and returns only supported or unsupported public fields',async t=>{
  for(const [version,state] of [['4.0','ready'],['4.1','unsupported']]){
    const f=await cli(t,`import assert from 'node:assert/strict';assert.deepEqual(process.argv.slice(2),['version','--output-format','json']);assert.equal(process.env.PBS_PASSWORD,undefined);console.log(JSON.stringify({client:{version:${JSON.stringify(version)},release:'11',private:'do-not-return'}}));`);
    assert.deepEqual(await readCliVersion(f.path,{remainingMs:()=>1000}),{state,version:version+'.11'});
  }
  const invalid=await cli(t,`console.log(JSON.stringify({client:{version:'4.0',release:11}}));`);
  assert.deepEqual(await readCliVersion(invalid.path,{remainingMs:()=>1000}),{state:'failed'});
});

test('version helper rechecks the live budget and waits for its CLI child to close',async t=>{
  const f=await cli(t,`import {writeFileSync} from 'node:fs';writeFileSync(process.argv[1]+'.pid',String(process.pid));setInterval(()=>{},1000);`);
  await writeFile(f.path,`#!/bin/sh
printf '%s' "$$" > '${f.path}.pid'
while :; do :; done
`);
  const start=performance.now();
  assert.deepEqual(await readCliVersion(f.path,{remainingMs:()=>1500-(performance.now()-start)}),{state:'timeout'});
  const pid=Number(await readFile(f.path+'.pid','utf8'));
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});

test('version helper handles an already cancelled request without spawning CLI',async t=>{
  const f=await cli(t,`throw Error('must not start');`),controller=new AbortController();controller.abort();
  assert.deepEqual(await readCliVersion(f.path,{signal:controller.signal,remainingMs:()=>1000}),{state:'failed'});
});
