import express from 'express';
import {createWorkflow} from './proxmox-backup-workflow.mjs';
import {createShareProvider} from './proxmox-backup-shares.mjs';
import {execFile} from 'node:child_process';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

const PB_PREFIX = '/app/proxmox-backup';
const PB_CLI_PATH = '/var/apps/cn.timandes.fnos.pbs-cli/target/bin/proxmox-backup-client';
const PB_SOCKET_NAME = 'proxmox-backup.sock';
const PB_DIST = fileURLToPath(new URL('./dist-fnos', import.meta.url));

function singleHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}
function managementOrigin(value){
  try{const origin=new URL(value);return ['http:','https:'].includes(origin.protocol)&&origin.origin===value;}catch{return false;}
}

function requireAdmin(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const uid = singleHeader(req, 'x-trim-userid');
  const admin = singleHeader(req, 'x-trim-isadmin');
  if (!/^(0|[1-9][0-9]{0,9})$/.test(uid ?? '') || Number(uid) > 0xfffffffe ||
      (admin !== 'true' && admin !== 'false')) {
    return res.status(401).json({error: 'invalid_gateway_identity'});
  }
  if (admin !== 'true') return res.status(403).json({error: 'administrator_required'});
  next();
}

function localVersion(cliPath, timeout) {
  return new Promise((resolve) => {
    execFile(cliPath, ['version', '--output-format', 'json'], {
      shell: false, env: {LC_ALL: 'C'}, timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024,
    }, (error, stdout) => {
      if (error) {
        if (error.code === 'ENOENT') return resolve({state: 'missing'});
        if (error.code === 'EACCES') return resolve({state: 'not-executable'});
        if (!error.code && error.signal === 'SIGKILL' && error.killed) return resolve({state: 'timeout'});
        return resolve({state: 'failed'});
      }
      try {
        const {client} = JSON.parse(stdout);
        const {version: majorMinor, release: patch} = client;
        if (typeof majorMinor !== 'string' || !/^\d{1,4}\.\d{1,4}$/.test(majorMinor) ||
            typeof patch !== 'string' || !/^\d{1,8}$/.test(patch)) {
          return resolve({state: 'failed'});
        }
        // Proxmox encodes major.minor and patch separately; the Debian revision is not reported.
        const version = majorMinor + '.' + patch;
        const state = version === '4.0.11' ? 'ready' : 'unsupported';
        return resolve({state, version});
      } catch {
        return resolve({state: 'failed'});
      }
    });
  });
}

export function createGatewayApp({cliPath = PB_CLI_PATH, timeout = 2500, stateDir, tempDir, shares = createShareProvider(), operationTimeout = 600000,credentials,clock,authorizeScheduled} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.enable('case sensitive routing');
  app.enable('strict routing');
  const csrfKey=randomBytes(32);
  const csrfFor=req=>createHmac('sha256',csrfKey).update(singleHeader(req,'x-trim-userid')).digest();
  const validCsrf=req=>{const token=singleHeader(req,'x-pb-csrf');return typeof token==='string'&&/^[a-f0-9]{64}$/.test(token)&&timingSafeEqual(Buffer.from(token,'hex'),csrfFor(req));};

  app.use(PB_PREFIX, requireAdmin);
  app.get(PB_PREFIX, (_req, res) => res.redirect(308, PB_PREFIX + '/'));
  app.get(PB_PREFIX + '/api/status', async (req, res) => {
    res.set('X-PB-CSRF',csrfFor(req).toString('hex'));
    res.json({cli: await localVersion(cliPath, timeout)});
  });
  const workflow = createWorkflow({cliPath, stateDir, tempDir, shares, timeout: operationTimeout,credentials,clock,authorizeScheduled,
    ensureCli: async () => (await localVersion(cliPath, timeout)).state === 'ready'});
  app.locals.workflow=workflow;
  const errors = new Map([
    ['target_not_found',404],['target_changed',409],['target_in_use',409],['credential_missing',409],['runtime_unsupported',503],['run_not_found',404],['invalid_task',400],['invalid_connection',400],['invalid_path',400],['unsafe_path',400],
    ['snapshot_not_allowed',400],['archive_not_allowed',400],['task_not_found',404],['task_changed',409],
    ['authorization_required',403],['authorization_unavailable',503],['workflow_unavailable',503],
    ['platform_unsupported',503],['cli_unavailable',503],['cli_failed',502],['cli_timeout',504],
    ['operation_busy',409],['target_exists',409],['filesystem_denied',403],['size_limit',413],['insufficient_space',507],
    ['operation_interrupted',409],['storage_unavailable',503],
    ['cross_filesystem',409],
    ['invalid_schedule',400],['manual_backup_required',409],['credential_unavailable',503],['token_scope_unverified',403],
    ['cli_auth_failed',502],['cli_permission_denied',502],['cli_tls_failed',502],['cli_connect_failed',502],
  ]);
  const action = fn => async (req,res) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close',abort);
    try {
      const value = await fn(req,Number(singleHeader(req,'x-trim-userid')),controller.signal);
      if (!controller.signal.aborted) res.status(value.status ?? 200).json(value.body);
    } catch(error) {
      const code = errors.has(error.code) ? error.code : 'cli_failed';
      if (!controller.signal.aborted) res.status(errors.get(code)).json({error:code,...(code==='target_in_use'?{tasks:error.tasks.map(({id,name})=>({id,name}))}:{})});
    } finally { res.off('close',abort); if(req.body&&typeof req.body==='object'&&Object.hasOwn(req.body,'secret'))req.body.secret=''; }
  };
  const json = [
    (req,res,next) => {
      // Fetch Metadata is normally absent on non-localhost HTTP. Such pages
      // prove same-origin access with the user/process token from status.
      const metadata=req.headersDistinct['sec-fetch-site'],token=req.headersDistinct['x-pb-csrf'],csrfValid=validCsrf(req);
      if(!managementOrigin(singleHeader(req,'origin'))||
        (metadata&&singleHeader(req,'sec-fetch-site')!=='same-origin')||
        (token&&!csrfValid)||(!metadata&&!csrfValid))return res.status(403).json({error:'same_origin_required'});
      if(!req.is('application/json'))return res.status(415).json({error:'json_required'});
      next();
    }, express.json({limit:'4kb',inflate:false}),
  ];
  app.get(PB_PREFIX+'/api/shares',action(async(_req,uid)=>({body:{shares:(await shares.list(uid)).map(({id,label,readable,writable})=>({id,label,readable,writable}))}})));
  app.get(PB_PREFIX+'/api/targets',action(async()=>({body:{targets:await workflow.targets()}})));
  app.get(PB_PREFIX+'/api/tasks',action(async()=>({body:{tasks:await workflow.list()}})));
  app.get(PB_PREFIX+'/api/scheduling',action(async()=>({body:await workflow.scheduling()})));
  app.get(PB_PREFIX+'/api/tasks/:id/runs',action(async(req)=>({body:{runs:await workflow.runs(req.params.id)}})));
  const precondition=(req,res,next)=>{
    if(typeof req.body?.expectedRevision==='string'&&/^[a-f0-9]{64}$/.test(req.body.expectedRevision))return next();
    if(req.body&&typeof req.body==='object'&&Object.hasOwn(req.body,'secret'))req.body.secret='';
    res.status(409).json({error:'task_changed'});
  };
  const targetPrecondition=(req,res,next)=>Number.isSafeInteger(req.body?.expectedRevision)&&req.body.expectedRevision>0?next():res.status(409).json({error:'target_changed'});
  app.post(PB_PREFIX+'/api/targets',...json,action(async(req,uid)=>({status:201,body:{target:await workflow.createTarget(uid,req.body)}})));
  app.post(PB_PREFIX+'/api/targets/:id',...json,targetPrecondition,action(async(req,uid)=>({body:{target:await workflow.updateTarget(uid,req.params.id,req.body)}})));
  app.post(PB_PREFIX+'/api/targets/:id/test',...json,targetPrecondition,action(async(req,uid,signal)=>{const body=await workflow.testTarget(uid,req.params.id,req.body,signal);return {status:body.state==='connected'?200:body.state==='connection_timeout'?504:502,body};}));
  app.post(PB_PREFIX+'/api/targets/:id/delete',...json,targetPrecondition,action(async(req,uid)=>({body:await workflow.deleteTarget(uid,req.params.id,req.body)})));
  app.post(PB_PREFIX+'/api/tasks/:id/delete',...json,precondition,action(async(req,uid)=>({body:await workflow.deleteTask(uid,req.params.id,req.body)})));
  app.post(PB_PREFIX+'/api/tasks/:id/runs/:runId/delete',...json,precondition,action(async(req,uid)=>({body:await workflow.deleteRun(uid,req.params.id,req.params.runId,req.body)})));
  app.post(PB_PREFIX+'/api/tasks/:id/schedule',...json,precondition,action(async(req,uid)=>({body:{task:await workflow.configureSchedule(uid,req.params.id,req.body)}})));
  app.post(PB_PREFIX+'/api/tasks',...json,action(async(req,uid)=>({status:201,body:{task:await workflow.create(uid,req.body)}})));
  app.post(PB_PREFIX+'/api/tasks/:id',...json,precondition,action(async(req,uid)=>({body:{task:await workflow.update(uid,req.params.id,req.body)}})));
  for (const kind of ['backup','snapshots','restore']) {
    app.post(PB_PREFIX+'/api/tasks/:id/'+kind,...json,precondition,action(async(req,uid,signal)=>({body:{[kind==='snapshots'?'snapshots':'run']:await workflow[kind](uid,req.params.id,req.body,signal)}})));
  }
  app.use(PB_PREFIX+'/api', (err,_req,res,_next)=>res.status(err.status===413?413:400).json({error:'invalid_task'}));
  app.use(PB_PREFIX + '/api', (_req, res) => res.status(404).json({error: 'not_found'}));
  app.use(PB_PREFIX, express.static(PB_DIST));
  app.use((_req, res) => res.status(404).json({error: 'not_found'}));
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Only the fnOS service entry point opens the socket. The HTTP factory is used by local tests.
  const target = process.env.TRIM_APPDEST;
  if (process.getuid?.() === 0 || !target || !isAbsolute(target)) {
    console.error('Run the gateway as the fnOS package user with an absolute TRIM_APPDEST.');
    process.exitCode = 1;
  } else {
    // Default private until gateway-account access is verified on fnOS; never listen on TCP.
    process.umask(0o177);
    const app=createGatewayApp({tempDir:process.env.TRIM_PKGTMP,stateDir:process.env.TRIM_PKGVAR ? join(process.env.TRIM_PKGVAR,'workflow') : undefined});
    const timer=setInterval(()=>app.locals.workflow.tick().catch(()=>{}),10000);
    timer.unref();
    const server = app.listen(join(target, PB_SOCKET_NAME), (error) => {
      if (error) {
        console.error('Unable to bind the private gateway socket: ' + (error.code || 'unknown'));
        process.exitCode = 1;
      }
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {clearInterval(timer);app.locals.workflow.stop();server.close(()=>app.locals.workflow.close().catch(()=>{}));});
  }
}
