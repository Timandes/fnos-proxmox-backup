import {mkdtemp,chmod,rm} from 'node:fs/promises';
import {join,relative,isAbsolute} from 'node:path';
import {parseConnection} from './proxmox-backup-connection.mjs';
import {runCli} from './proxmox-backup-cli.mjs';
import {stageSource,publishRestore,assertRelative} from './proxmox-backup-files.mjs';
import {ensureSpace} from './proxmox-backup-space.mjs';
import {fail} from './proxmox-backup-model.mjs';
import {safeDetail} from './proxmox-backup-errors.mjs';

// The caller owns this root; every temporary HOME/payload stays below it.
export async function executeOperation(plan,{shares,signal,remainingMs}={}) {
 let stage;
 try {
  const uid=plan.executionUid;
  if(!Number.isSafeInteger(uid)||uid<0)fail('authorization_required',403);
  const {config,runtime}=plan;
  const connection=parseConnection({...plan.targetConnection,secret:plan.credential});
  if(!connection)fail('credential_missing',409);
  const checkpoint=()=>{if(signal?.aborted)fail('operation_interrupted',409);if(!(remainingMs()>0))fail('cli_timeout',504);};
  const authorize=(path,access)=>{checkpoint();return shares.authorize(uid,path,access);};
  const args=['--repository',connection.repository,...(connection.namespace?['--ns',connection.namespace]:[])];
  const cli=(a,extra={})=>{checkpoint();return runCli(runtime.cliPath,a,connection,{credential:plan.credential,signal,remainingMs,tempDir:runtime.workRoot,...extra});};
  checkpoint();
  stage=await mkdtemp(join(runtime.workRoot,'operation-'));await chmod(stage,0o700);
  if(plan.taskType==='backup'){
   const grant=await shares.resolve(uid,config.shareId,'read');
   const source=await stageSource(grant.path,config.source,stage,authorize,{signal});checkpoint();
   const time=Math.floor(Date.now()/1000),snapshot='host/'+config.backupId+'/'+new Date(time*1000).toISOString().replace('.000Z','Z');
   await cli(['backup','data.pxar:'+source.sourcePath,...args,'--backup-type','host','--backup-id',config.backupId,'--backup-time',String(time),'--crypt-mode','none']);
   const rows=await cli(['snapshot','list','host/'+config.backupId,...args,'--output-format','json'],{json:true});
   if(!rows.some(row=>row['backup-type']==='host'&&row['backup-id']===config.backupId&&row['backup-time']===time))fail('cli_failed',502);
   const files=await cli(['snapshot','files',snapshot,...args,'--output-format','json'],{json:true});
   if(!files.some(file=>file.filename==='data.pxar.didx'))fail('cli_failed',502);
   return {state:'succeeded',result:{snapshot,archive:'data.pxar'}};
  }
  if(plan.taskType!=='restore')fail('invalid_task');
  assertRelative(config.destination);
  const match=/^host\/([^/]+)\/(.+)$/.exec(config.snapshot);
  if(!match||!Number.isFinite(Date.parse(match[2])))fail('snapshot_not_allowed');
  if(config.archive!=='data.pxar')fail('archive_not_allowed');
  const rows=await cli(['snapshot','list','host/'+match[1],...args,'--output-format','json'],{json:true});
  if(!rows.some(row=>row['backup-type']==='host'&&row['backup-id']===match[1]&&row['backup-time']*1000===Date.parse(match[2])))fail('snapshot_not_allowed');
  const files=await cli(['snapshot','files',config.snapshot,...args,'--output-format','json'],{json:true});
  if(!files.some(file=>file.filename==='data.pxar.didx'))fail('archive_not_allowed');
  const grant=await shares.resolve(uid,config.destinationShareId,'write');
  await ensureSpace(stage);checkpoint();const payload=join(stage,'payload');
  await cli(['restore',config.snapshot,'data.pxar','payload',...args,'--crypt-mode','none','--ignore-ownership','true'],{monitorPath:payload,cwd:stage});
  await publishRestore(grant.path,config.destination,payload,(path,access)=>{
   checkpoint();const p=relative(stage,path);
   return access==='read'&&(p===''||!p.startsWith('..')&&!isAbsolute(p))?Promise.resolve():authorize(path,access);
  },{signal,...(plan.runId?{publication:{runId:plan.runId,workRoot:runtime.workRoot,shareId:config.destinationShareId,executionUid:uid}}:{})});
  // Publication is committed: never claim an already-published tree was rolled back.
  return {state:'succeeded',result:{snapshot:config.snapshot,archive:config.archive,shareId:config.destinationShareId,destination:config.destination}};
 }catch(error){return {state:'failed',detail:safeDetail(error.code)};}
 finally{if(stage)await rm(stage,{recursive:true,force:true}).catch(()=>{});}
}
