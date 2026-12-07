import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createApp} from './proxmox-backup-server.mjs';
test('Express serves the built React preview and a clearly mocked status endpoint',async()=>{
 const server=createApp().listen(0,'127.0.0.1');
 await once(server,'listening');
 try {
   const root='http://127.0.0.1:'+server.address().port;
   const res=await fetch(root+'/api/status');
   assert.equal(res.status,200);
   assert.deepEqual(await res.json(),{mode:'demo',client:'未探测',connectsToPBS:false,cli:{state:'missing'}});
   assert.deepEqual(await (await fetch(root+'/api/tasks')).json(),{tasks:[]});
   assert.deepEqual(await (await fetch(root+'/api/targets')).json(),{targets:[]});
   assert.deepEqual(await (await fetch(root+'/api/shares')).json(),{shares:[]});
   assert.equal((await fetch(root+'/api/tasks',{method:'POST'})).status,404);
   const html=await (await fetch(root)).text();
   const asset=html.match(/src="\.\/(assets\/[^"]+)"/)?.[1];
   assert.ok(asset);
   assert.equal((await fetch(root+'/'+asset)).status,200);
 } finally {await new Promise(resolve=>server.close(resolve));}
});
