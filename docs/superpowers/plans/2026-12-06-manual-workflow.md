# Manual workflow implementation plan

> Follow TDD and verification-before-completion; implement the authorized scope in this chat, without deployment or push.

**Goal:** Authorized-share manual backup, task snapshots and restoration to a new directory.
**Architecture:** See `../specs/2026-12-06-manual-workflow-design.md`; credential-free task persistence and per-operation credentials.
**Tech stack:** Node.js 22, Express, React/Vite, CLI 4.0.11 and official fnpack.

## Constraints

Existing feature branch only. No history rewrite, main merge, PR or push. Synthetic isolated services/data only; no live PBS writes or application upgrades. Keep PB_ custom environment names, fixed CLI dependency, private Socket and TLS validation.

## Tasks

- [x] Replace household hosts/domains and internal deployment records in current README/spec/acceptance documents with generic examples.
- [x] Write failing Linux descriptor-anchored file operation tests; implement source staging, ACL checks, no-link/no-overwrite export and limits.
- [x] Write failing workflow/gateway tests; implement fnOS authorization broker, secret-free task persistence, fixed CLI operations, snapshot/group checks, failure and restart states.
- [x] Add HTTPS administrator UI for task creation, manual backup, snapshot listing and restore; clear credential inputs and never use browser persistence.
- [x] Extend FPK packaging to include new modules/resources; test extracted production assets and modules against synthetic fixtures.
- [x] Run full tests/build, independent review, record exact limitations and artifact SHA-256. Do not install or push.

## Validation

See `../../manual-workflow-acceptance.md` for source and extracted-artifact test results, synthetic SHA-256, package digest and unverified real-device requirements. Security review findings were addressed by atomic no-replace publication and monitored restore staging with an explicit non-quota limitation. Browser select-label regression was reproduced against the extracted UI, fixed with explicit accessible names, and the full browser flow passed. No deployment or push occurred.

## Subsequently authorized real-device acceptance

The initial isolated-only deployment boundary above was superseded by explicit user permission for application upgrades and two synthetic files in a dedicated test namespace. PBS certificates, existing ACLs and existing backups remain outside the change scope. No commit or push is authorized for this development stage.

- [x] 0.1.7: O_PATH supports search-only ancestors; regression fails before the fix and passes afterward.
- [x] 0.1.8: CLI child umask 0077, gateway 0177 and Socket 0600; PID and credential FD 3 remain intact.
- [x] 0.1.9: private restore cwd and fixed relative payload; search-only regression and real CLI SHA-256 probe pass without widening permissions.
- [x] 0.1.9: source, extracted backend, both extracted browser checks and independent review pass.
- [x] User approved the 0.1.9 installer prompt; actual desktop restore returned 200/succeeded, existing target returned 409 unchanged, administrator readback matched both SHA-256 values, and temporary data cleanup plus Socket/umask checks passed. See the acceptance record for scope and remaining limits.
