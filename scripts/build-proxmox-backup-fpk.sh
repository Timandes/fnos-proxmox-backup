#!/bin/bash
set -euo pipefail
if [[ $# != 2 && $# != 4 ]]; then
  echo "Usage: $0 /absolute/path/to/fnpack OUTPUT_DIR [KEY_FILE CERT_FILE]" >&2
  exit 2
fi
PB_FNPACK="$(realpath "$1")"
mkdir -p "$2"
PB_OUT="$(realpath "$2")"
PB_FLAGS=(--nosign)
PB_CHECK=()
PB_VARIANT=unsigned
if [[ $# == 4 ]]; then
  PB_FLAGS=(--key "$(realpath "$3")" --cert "$(realpath "$4")")
  [[ -f "${PB_FLAGS[1]}" && -f "${PB_FLAGS[3]}" ]]
  PB_CHECK=(--signed)
  PB_VARIANT=signed
fi
PB_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PB_ROOT"
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 22 ]]
npm ci --ignore-scripts
npm run build
npm test

PB_WORK="$(mktemp -d)"
trap 'rm -rf "$PB_WORK"' EXIT
PB_STAGE="$PB_WORK/proxmox-backup"
cp -R "$PB_ROOT/packages/proxmox-backup" "$PB_STAGE"
PB_SERVER="$PB_STAGE/app/server"
mkdir -p "$PB_SERVER" "$PB_STAGE/app/ui/images"
cp -R "$PB_ROOT/dist-fnos" "$PB_SERVER/"
cp "$PB_ROOT"/{proxmox-backup-service.mjs,proxmox-backup-model.mjs,proxmox-backup-store.mjs,proxmox-backup-migration.mjs,proxmox-backup-lifecycle.mjs,proxmox-backup-gateway.mjs,proxmox-backup-connection.mjs,proxmox-backup-workflow.mjs,proxmox-backup-task-revision.mjs,proxmox-backup-files.mjs,proxmox-backup-space.mjs,proxmox-backup-shares.mjs,proxmox-backup-process.mjs,proxmox-backup-history.mjs,proxmox-backup-errors.mjs,proxmox-backup-schedule.mjs,proxmox-backup-cron-adapter.mjs,proxmox-backup-schema.mjs,proxmox-backup-store-upgrade.mjs,proxmox-backup-run-store.mjs,proxmox-backup-run-process.mjs,proxmox-backup-run-worker.mjs,proxmox-backup-operations.mjs,proxmox-backup-cli.mjs,proxmox-backup-executor.mjs,proxmox-backup-scheduler.mjs,proxmox-backup-scheduler-process.mjs,proxmox-backup-query.mjs,proxmox-backup-query-worker.mjs,package.json,package-lock.json} "$PB_SERVER/"
mkdir -p "$PB_SERVER/bin"
cp "$PB_ROOT/bin/pb-publish" "$PB_SERVER/bin/pb-publish"
cp "$PB_ROOT/bin/pb-cli" "$PB_SERVER/bin/pb-cli"
cp "$PB_ROOT/bin/pb-cleanup" "$PB_SERVER/bin/pb-cleanup"
cp "$PB_ROOT/bin/pb-run" "$PB_SERVER/bin/pb-run"
mkdir -p "$PB_SERVER/licenses"
cp "$PB_ROOT/LICENSE" "$PB_SERVER/licenses/Apache-2.0.txt"
(
  cd "$PB_SERVER"
  npm ci --omit=dev --ignore-scripts
  cp node_modules/node-cron/LICENSE.md licenses/node-cron-ISC.txt
  rm -f package.json package-lock.json node_modules/.package-lock.json
)
python3 - "$PB_STAGE" <<'PY'
import struct
import sys
import zlib
from pathlib import Path
root = Path(sys.argv[1])
def chunk(kind, data):
    return struct.pack('>I',len(data)) + kind + data + struct.pack('>I',zlib.crc32(kind+data))
for size, name in ((64,'ICON.PNG'),(256,'ICON_256.PNG')):
    data = bytearray()
    for y in range(size):
        data.append(0)
        for x in range(size):
            u, v = x / size, y / size
            mark = .27 < u < .37 and .23 < v < .78 or .35 < u < .69 and (.23 < v < .33 or .48 < v < .58) or .60 < u < .70 and .30 < v < .51
            data.extend((255,255,255) if mark else (22,72,205))
    png = b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',size,size,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(data,9))+chunk(b'IEND',b'')
    (root / name).write_bytes(png)
    (root / 'app/ui/images' / f'icon_{size}.png').write_bytes(png)
PY
PB_VERSION="$(sed -n 's/^version=//p' "$PB_STAGE/manifest")"
(
  cd "$PB_WORK"
  "$PB_FNPACK" build --directory "$PB_STAGE" "${PB_FLAGS[@]}"
)
if [[ ! -s "$PB_WORK/proxmox-backup.fpk" ]]; then
  echo "fnpack did not produce a test FPK." >&2
  exit 1
fi
PB_ARTIFACT="$PB_OUT/proxmox-backup-$PB_VERSION-$PB_VARIANT.fpk"
python3 "$PB_ROOT/scripts/check-proxmox-backup-fpk.py" "$PB_WORK/proxmox-backup.fpk" "${PB_CHECK[@]}"
cp "$PB_WORK/proxmox-backup.fpk" "$PB_ARTIFACT"
(cd "$PB_OUT" && sha256sum "$(basename "$PB_ARTIFACT")" > "$(basename "$PB_ARTIFACT").sha256")
printf '%s\n' "$PB_ARTIFACT"
