import test from 'node:test';
import assert from 'node:assert/strict';
import * as ui from './src/proxmox-backup-ui-state.mjs';
test('server links contain only a validated HTTPS host and port, including IPv6',()=>{
 assert.equal(typeof ui.serverUrl,'function');
 for(const [host,port,want] of [['backup.example.com',8007,'https://backup.example.com:8007/'],['2001:db8::1',8007,'https://[2001:db8::1]:8007/'],['::ffff:192.0.2.1',8007,'https://[::ffff:c000:201]:8007/'],['127.0.0.1',443,'https://127.0.0.1/']])assert.equal(ui.serverUrl({host,port,secret:'never-in-url',tokenId:'never-in-url'}),want);
 for(const host of ['javascript:alert(1)','evil.example/@good','good@evil.example','https://evil.example','good.example?secret=x','good.example#x','bad\n.example','[::1]'])assert.equal(ui.serverUrl({host,port:8007}),undefined);
 for(const port of [0,65536,'8007',null])assert.equal(ui.serverUrl({host:'backup.example.com',port}),undefined);
 assert.equal(ui.serverUrl(undefined),undefined);
});
