import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const launcher=fileURLToPath(new URL('./bin/pb-cli',import.meta.url));

// cliPath is the fixed package dependency in production, never a request field.
export function spawnCli(cliPath,args,options){
  return spawn(launcher,[cliPath,...args],options);
}
