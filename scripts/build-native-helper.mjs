import {spawnSync} from 'node:child_process';
import {mkdirSync,chmodSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

if(['linux','darwin'].includes(process.platform)){
  const root=fileURLToPath(new URL('../',import.meta.url));
  mkdirSync(new URL('../bin/',import.meta.url),{recursive:true,mode:0o700});
  for(const name of process.platform==='linux'?['pb-cli','pb-publish','pb-cleanup','pb-run']:['pb-cli']){
    const result=spawnSync(process.env.PB_CC||'cc',['-std=c11','-O2','-Wall','-Wextra','-Werror','native/'+name+'.c','-o','bin/'+name],{cwd:root,stdio:'inherit',shell:false});
    if(result.error||result.status!==0)throw new Error('Unable to build the private CLI/publish helpers.');
    chmodSync(new URL('../bin/'+name,import.meta.url),0o700);
  }
}
