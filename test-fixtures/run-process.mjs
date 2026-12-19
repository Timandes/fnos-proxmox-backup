import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
const mode=process.argv[2];
if(mode==='manager'){
 const {createRunProcessManager}=await import('../proxmox-backup-run-process.mjs');
 const plan=JSON.parse(readFileSync(3,'utf8'));
 const spawnOverride=plan.config.gate?(...args)=>{const child=spawn(...args);const write=child.stdio[3].write.bind(child.stdio[3]);child.stdio[3].write=(data,...rest)=>data==='A'?true:write(data,...rest);return child;}:undefined;
 const manager=createRunProcessManager({stateDir:process.argv[3],workerPath:new URL(import.meta.url).pathname,spawn:spawnOverride});
 await manager.launch(plan);
}else if(mode==='descendant'){
 const [file,depth]=process.argv.slice(3);
 appendFileSync(file,`${process.pid}\n`);
 if(Number(depth)>0)spawn(process.execPath,[new URL(import.meta.url).pathname,'descendant',file,String(Number(depth)-1)],{stdio:'ignore'});
 setInterval(()=>appendFileSync(`${file}.ticks`,'x'),20);
}else{
 const plan=JSON.parse(readFileSync(3,'utf8'));
 writeFileSync(plan.config.pidFile,`${process.pid}\n`);
 if(plan.config.exitEarly)process.exit(0);
 spawn(process.execPath,[new URL(import.meta.url).pathname,'descendant',plan.config.pidFile,'1'],{stdio:'ignore',detached:!!plan.config.detached});
 if(plan.config.sendResult||plan.config.finish)writeFileSync(4,JSON.stringify({type:'result',outcome:{state:'succeeded'}})+'\n');
 if(!plan.config.noReady)writeFileSync(4,JSON.stringify({type:'ready'})+'\n');
 if(plan.config.finish)setTimeout(()=>process.exit(0),150);
 setInterval(()=>appendFileSync(`${plan.config.pidFile}.ticks`,'w'),20);
}
