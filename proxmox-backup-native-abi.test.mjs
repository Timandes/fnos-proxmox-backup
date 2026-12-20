import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const linux={skip:process.platform!=='linux'?'Native ELF ABI check requires isolated Linux':false};
const versions=bytes=>[...bytes.toString('latin1').matchAll(/GLIBC_(\d+)\.(\d+)/g)].map(m=>Number(m[1])*1000+Number(m[2]));
test('cleanup adds no newer glibc symbol requirement than the existing native launch and publish helpers',linux,async()=>{
 const baseline=Math.max(...versions(await readFile('bin/pb-cli')),...versions(await readFile('bin/pb-publish')));
 const cleanup=Math.max(...versions(await readFile('bin/pb-cleanup')));
 assert(cleanup<=baseline,`Cleanup requires newer glibc ABI (${cleanup}) than existing helpers (${baseline})`);
});

test('run supervisor adds no newer glibc symbol requirement than existing helpers',linux,async()=>{
 const baseline=Math.max(...versions(await readFile('bin/pb-cli')),...versions(await readFile('bin/pb-publish')));
 const supervisor=Math.max(...versions(await readFile('bin/pb-run')));
 assert(supervisor<=baseline,`Run supervisor requires newer glibc ABI (${supervisor}) than existing helpers (${baseline})`);
});
