import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
const space=await import('./proxmox-backup-space.mjs').catch(()=>({}));
import {classifyCliError,safeDetail} from './proxmox-backup-errors.mjs';

test('available space, rather than input size, controls copying and uses unprivileged availability',async t=>{
 assert.equal(typeof space.ensureSpace,'function');
 let available=2n*1024n*1024n;
 t.mock.method(fs,'statfs',async()=>({bsize:4096n,blocks:10000000n,bavail:available,bfree:10000000n}));
 await space.ensureSpace('/synthetic/private',65*1024*1024);
 available=0n;
 await assert.rejects(space.ensureSpace('/synthetic/private',1),{code:'insufficient_space',status:507,message:'insufficient_space'});
});

test('small filesystems retain a proportional reserve instead of an impossible fixed minimum',async t=>{
 assert.equal(typeof space.ensureSpace,'function');
 t.mock.method(fs,'statfs',async()=>({bsize:4096n,blocks:16384n,bavail:16000n}));
 await space.ensureSpace('/synthetic/private',1024*1024);
});

test('actual disk full and quota failures have safe persistent diagnostics',()=>{
 assert.equal(classifyCliError('restore: No space left on device /private/secret-path'),'insufficient_space');
 assert.equal(classifyCliError('write: Disk quota exceeded'),'insufficient_space');
 assert.equal(safeDetail('insufficient_space'),'insufficient_space');
});
