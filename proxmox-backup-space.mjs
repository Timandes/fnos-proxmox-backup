import fs from 'node:fs/promises';

// Leave at most 256 MiB, or 1% on small filesystems. This is free-space
// protection, not a limit on the total input size or a hard filesystem quota.
export async function ensureSpace(path,bytes=0){
  const info=await fs.statfs(path,{bigint:true});
  const reserve=info.blocks*info.bsize/100n;
  if(info.bavail*info.bsize<BigInt(bytes)+(reserve<268435456n?reserve:268435456n)){
    throw Object.assign(new Error('insufficient_space'),{code:'insufficient_space',status:507});
  }
}
