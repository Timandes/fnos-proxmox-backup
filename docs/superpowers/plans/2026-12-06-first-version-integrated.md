# First Version Integrated Implementation Plan

> Use TDD, independent review and one final integrated acceptance. The user explicitly requested implementation through delivery without incremental test-package handoffs.

**Goal:** Preserve the validated manual workflow and add bounded persistent run history, safe actionable failures and opt-in daily scheduling.

**Architecture:** Extend the existing task service with a pure timezone calculator, encrypted credential-vault interface, durable run records and the same backup execution path. HTTP/UI remain administrator-only. Production scheduling fails closed unless independent protected key provisioning, authoritative minimum Token-scope verification and current administrator authorization are available; this package must not invent or simulate those production integrations.

## Scope and decisions

- This request supersedes the previous first-version exclusion of scheduling. Still exclude retention/pruning, overwrite restore, VM, multiple engines and unrelated projects.
- Daily schedule: explicit IANA timezone and HH:mm, off by default. Require a successful manual backup of the unchanged configuration before enabling. Only dedicated Token authentication in a nonempty test namespace; reject sharing a scheduled Token between tasks.
- Scheduler stores non-secret schedule/owner/next-run metadata. Before each run, recheck administrator identity, Token scope, task binding, share authorization and descriptor-anchored file ACLs. Source/target edits disable scheduling and invalidate its credential binding.
- At each due occurrence, persist advancement first. No catch-up queue or retries: >=60 seconds late means missed; occupied executor means skipped/blocked. On restart, record missed past occurrences once and compute the next future occurrence. Stop aborts active scheduled operations; running history becomes interrupted on restart. DST gaps skip that date; folds use the first occurrence only.
- Manual credentials remain single-operation only. A separate explicit schedule setup request may provision a verified dedicated Token into authenticated AES-256-GCM ciphertext bound to task ID, owner, source and full target. Master keys must come from an independent trusted backend provider, never generated beside ciphertext or loaded from user files/env/argv. No provider, no authoritative scope checker or no current-role checker means scheduling unavailable, never plaintext fallback.
- fnOS system credential-service/key provisioning and authoritative PBS least-privilege checks are not established in this isolated-only authorization. The installed package defaults to unavailable and exposes that limit. Synthetic providers verify encryption and the complete scheduler path; they are constructor injections in isolated fixtures only, never an environment feature switch.
- History: maximum 500 records, private atomic file, strict fields and stable error codes only; no CLI output, connection credentials or absolute paths. Old task JSON remains compatible; restart marks unfinished runs interrupted.
- No real NAS/PBS access, writes, installation, permissions/certificate changes, real schedule activation, signing, publication, PR or main changes. Normal development-branch commits and push are authorized.

## Tasks

- [x] TDD independent run-history/error classifier, timezone calculator and credential-vault modules.
- [x] TDD workflow integration: history, manual-success prerequisite, configuration-bound schedule setup, tick/disable/restart/stop and reauthorization.
- [x] Administrator gateway endpoints and user entry: schedule status, explicit setup/disable, timezone/next-run, durable history and stable failure guidance.
- [x] Integrated synthetic tests: manual and simulated-time schedule backup → snapshots → restore → per-file SHA-256; scope/key/ACL failures, missed/busy/restart/upgrade, browser storage and credential non-disclosure.
- [x] Linux Node22 CI, actual official fnpack build once for final candidate, archive readback and extracted backend/browser acceptance; download final FPK and SHA-256.
- [x] Independent review, local full suite/build, normal commit/push; verify remote SHA and that SHA's CI. Report isolated Linux, browser/simulated service and unverified real fnOS/PBS separately.

The three independent modules are delegated to separate agents with file ownership; gateway/workflow/UI/packaging integration remains on the primary agent.

## Delivery evidence

Source and actual extracted FPK acceptance passed in [CI run 47640936274](https://github.com/Timandes/fnos-proxmox-backup/actions/runs/47640936274), build commit d26c2ae0460d01907864475ac1a4aeac3577f972. Source Linux: 145 passed/1 skipped/0 failed; extracted backend: 122 passed/1 skipped/0 failed; both full browser flows passed. See `../../first-version-integrated-acceptance.md` for package SHA-256, limits and the explicit production key/scope/current-role integration blocker. The framework and isolated acceptance are delivered; real scheduling remains unavailable.
