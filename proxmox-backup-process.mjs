import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const launcher=fileURLToPath(new URL('./bin/pb-cli',import.meta.url));

// cliPath is the fixed package dependency in production, never a request field.
export function spawnCli(cliPath,args,options){
  return spawn(launcher,[cliPath,...args],options);
}

// Fixed package supervisor; private descriptors are supplied by the run manager.
export const runSupervisorPath=fileURLToPath(new URL('./bin/pb-run',import.meta.url));
export function spawnRunSupervisor(nodePath,workerPath,options,spawnProcess=spawn){
  return spawnProcess(runSupervisorPath,[nodePath,workerPath],options);
}
