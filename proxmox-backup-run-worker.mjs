import {readFileSync,writeSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {executeOperation} from './proxmox-backup-operations.mjs';
import {readCliVersion,startBudgetTimer} from './proxmox-backup-cli.mjs';
import {createShareProvider} from './proxmox-backup-shares.mjs';

const send=value=>writeSync(4,JSON.stringify(value)+'\n');
try {
  const plan=JSON.parse(readFileSync(3,'utf8'));
  const start=performance.now(),remainingMs=()=>plan.remainingMs-(performance.now()-start);
  const {socketPath,token}=plan.runtime.shareProvider;
  const shares=createShareProvider({socketPath,getToken:()=>token});
  send({type:'ready'});
  const controller=new AbortController();
  const cancelDeadline=startBudgetTimer(remainingMs,()=>controller.abort());
  try {
    let outcome;
    if(plan.runtime.checkCliVersion){
      const versionDeadline=performance.now()+Math.min(2500,remainingMs());
      const version=await readCliVersion(plan.runtime.cliPath,{
        signal:controller.signal,
        remainingMs:()=>Math.min(remainingMs(),versionDeadline-performance.now()),
      });
      if(controller.signal.aborted||!(remainingMs()>0))outcome={state:'failed',detail:'cli_timeout'};
      else if(version.state!=='ready')outcome={state:'failed',detail:'cli_unavailable'};
    }
    outcome??=await executeOperation(plan,{shares,signal:controller.signal,remainingMs});
    send({type:'result',outcome});
  } finally {
    cancelDeadline();
  }
}catch{
  try{send({type:'result',outcome:{state:'failed',detail:'cli_failed'}});}catch{}
}
