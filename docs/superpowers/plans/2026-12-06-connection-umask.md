# Connection umask fix implementation plan

> **For agentic workers:** Execute the authorized fix in this chat, following test-driven-development and verification-before-completion.

**Goal:** Upgrade example-nas to GUI 0.1.5 and verify a read-only connection to example-pbs, datastore example, root namespace.

**Architecture:** Keep the gateway's umask 0177 and Socket mode 0600. Explicitly set each newly created, private connection directory (HOME, config and cache) to 0700 before using it; do not change the process-wide umask.

**Tech Stack:** Node.js 22, Express, node:test, fnpack, fnOS.

**Spec:** User's authorized repair request and `docs/proxmox-backup-spec.md`.

## Global constraints

- No PBS certificate, permission or backup data changes.
- No credential output, persistence or commits.
- Keep the existing feature branch; no worktree or unrelated changes needed.

## Review focus

- Restrictive umask must not make the temporary HOME or its children unusable.
- Temporary directories must remain owner-only and be removed after both success and CLI failure.
- Production Socket must remain 0600 and unauthenticated requests must remain rejected.

## Task 1: Regression and minimal fix

- [x] Add a subprocess regression under umask 0177 exercising the real connection module, directory modes, root namespace arguments and cleanup.
- [x] Run it before the fix and observe EACCES.
- [x] Explicitly chmod private connection directories to 0700; leave the gateway and Socket policy unchanged.
- [x] Add a production-entry Socket permission check and run the full suite and build. macOS and Linux: 14/14 passed; fresh review found no blockers.

## Task 2: Package and desktop acceptance

- [x] Bump the FPK manifest to 0.1.5, build with official fnpack 1.3.4 and read back the unsigned local diagnostic package, matching the existing 0.1.4 installation mode.
- [x] User completed the application center upgrade; verified manifest 0.1.5, deployed source hashes, non-root package user, umask 0177 and Socket mode 0600.
- [x] From the fnOS desktop, used the existing Token and independently checked certificate fingerprint to query example with namespace blank; HTTP 200 and connected at 2026-12-06 15:44 Asia/Shanghai.
- [x] Recorded validation in README and the code specification without credentials; retained FPK and checksum under `an external build-output directory`.

## Validation evidence

- Packaged source hashes matched the tested deployment.
- Desktop query returned HTTP 200 / connected against a test datastore at the root namespace.
- Temporary directories were removed and the credential field cleared.
- Socket mode remained 0600 and process umask remained 0177.
- No certificate, authorization or backup-data changes were part of the connection-test acceptance.
