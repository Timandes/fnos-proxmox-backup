#!/bin/bash
set -euo pipefail
umask 077
if [[ $# != 1 ]]; then
  echo "Usage: $0 TEST_FPK" >&2
  exit 2
fi
[[ "$(uname -s)" == Linux ]] || { echo "Integrated FPK acceptance requires isolated Linux." >&2; exit 1; }
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 22 ]]

PB_FPK="$(realpath "$1")"
PB_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PB_WORK="$(mktemp -d)"
trap 'rm -rf "$PB_WORK"' EXIT

# Validate every member before creating the private extraction directory.
python3 "$PB_ROOT/scripts/check-proxmox-backup-fpk.py" "$PB_FPK" --extract-app "$PB_WORK/app" --extract-package "$PB_WORK/package"
PB_SERVER="$PB_WORK/app/server"
mkdir -p "$PB_SERVER/packages/proxmox-backup"
cp -R "$PB_WORK/package/cmd" "$PB_WORK/package/wizard" "$PB_SERVER/packages/proxmox-backup/"
mkdir -p "$PB_SERVER/test-fixtures"
for PB_FIXTURE in workflow state run-process; do
  cp "$PB_ROOT/test-fixtures/$PB_FIXTURE.mjs" "$PB_SERVER/test-fixtures/"
done
cp "$PB_ROOT/scripts/check-proxmox-backup-packaged-runtime.mjs" "$PB_SERVER/"
(
  cd "$PB_SERVER"
  node ./check-proxmox-backup-packaged-runtime.mjs "$PB_SERVER"
)
# Copy tests and synthetic fixtures only; never supplement production modules or dependencies.
PB_TESTS=()
for PB_MODULE in cron-adapter cli query run-process workflow publication-cleanup; do
  PB_TEST="proxmox-backup-$PB_MODULE.test.mjs"
  cp "$PB_ROOT/$PB_TEST" "$PB_SERVER/"
  PB_TESTS+=("$PB_TEST")
done
(cd "$PB_SERVER" && node --test "${PB_TESTS[@]}")
node "$PB_ROOT/scripts/check-proxmox-backup-scheduling.mjs" "$PB_SERVER"
if [[ "${PB_PACKAGE_ONLY:-0}" == 1 ]]; then
  echo 'Package runtime PASS; browser explicitly NOT VALIDATED.'
  exit 0
fi
[[ -n "${PB_PLAYWRIGHT_MODULE:-}" ]] || { echo "Set PB_PLAYWRIGHT_MODULE to the locked isolated Playwright module." >&2; exit 1; }
node "$PB_ROOT/scripts/check-proxmox-backup-workflow-browser.mjs" "$PB_SERVER"
node "$PB_ROOT/scripts/check-proxmox-backup-workflow-browser.mjs" "$PB_SERVER" --http
node "$PB_ROOT/scripts/check-proxmox-backup-workflow-browser.mjs" "$PB_SERVER" --http --cross-filesystem
printf '%s\n' 'Extracted FPK backend and browser acceptance OK'
