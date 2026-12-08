# Cross-filesystem Restore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restore validated backups into new directories on any authorized writable filesystem and accept the real desktop roundtrip.

**Architecture:** Keep CLI restoration private. Use the existing native publisher as a descriptor-holding session for a 0700 workspace on the target filesystem, copy with the existing checked Node walker, reauthorize, then publish with RENAME_NOREPLACE.

**Tech Stack:** Node 22.13+, Linux native C helper, React, fnpack 1.3.4.

**Spec:** `docs/superpowers/specs/2026-12-08-cross-filesystem-restore-design.md`

## Global Constraints

- Existing development branch only, no PR/main/history rewrite; user explicitly chose inline work and ordinary push.
- No root or dependency/privilege additions; Socket0600, workspace0700, files0600; PB_ custom names.
- 64 MiB/4096 entries, no links/special files, no overwrite; preserve all existing directories/files.
- PBS TLS, certificate, ACL unchanged; credentials only authorized runtime/UI/SQLite, never argv/log/repo/browser persistence; no real schedule.

## Review Focus

- Parent moved out of authorization: recheck actual pinned path before publication.
- Workspace path replaced: hold its FD and never cleanup the shared name.
- Failed helper/ack loss: no fallback copy to final directory; preserve committed target and report uncertainty.
- Restricted umask/search-only ancestors: native creates private workspace correctly without widening old permissions.
- Existing/stale workspace: reject symlinks, wrong owner/mode/device; clean only this operation's payload.

### Task 1: Descriptor-held cross-filesystem publication

**Files:** `native/pb-publish.c`, `proxmox-backup-files.mjs`, `proxmox-backup-files.test.mjs`.
**Interfaces:** Preserve `publishRestore(root, relative, restored, authorize, options)` result; add internal publisher session `--session <random-payload> <target>` with inherited parent FD4/5, workspace FD6, stdout `ready` / `result N`, stdin `P` commit.

- [ ] Write failing real Linux tests on `/dev/shm` for two-file hashes/modes, workspace reuse/swap, existing target, revocation, unsafe source, limits and helper failure/ack loss. Run in own isolated NAS temporary directory with no app or PBS access; observe RED.
- [ ] Extend helper session and Node publication, preserving same-filesystem path. Native workspace is created0077/0700, opened nofollow, never chmodded; persistent private root stays, only fresh payload gets cleaned.
- [ ] Run isolated Linux file suite and full local suite, record GREEN; commit implementation after UI/integration update below.

### Task 2: UI and actual FPK validation

**Files:** UI limit copy/tests, browser acceptance script, CI, integrated FPK script, manifest/checker fixture, README/spec.
**Interfaces:** Browser `--cross-filesystem` places targetRoot on distinct `/dev/shm` while real packaged service/state stays on runner filesystem.

- [ ] Add Linux source and extracted FPK browser cross-filesystem run through the normal backup/snapshot/restore entry, assert two SHA-256 and failed operations preserve originals.
- [ ] Remove obsolete same-filesystem UI restriction, bump0.3.4, document persistent private target workspace and scope.
- [ ] Complete full local tests/build, isolated Linux tests and one independent whole-change review. Ordinary push current branch; dispatch official FPK CI, verify actual extracted artifact before deploying.

### Task 3: Real desktop acceptance

**Files:** Acceptance document, private knowledge record only for device details.
**Interfaces:** Existing admin-authorized source and destination; real secrets read once after approved install and passed to official Target UI, never returned from tools.

- [ ] Upgrade same accepted0.3.4 FPK via desktop after actual per-action legal waiver confirmation. Preserve old directory/file hash baselines.
- [ ] Save approved Target credentials, test connection, create Task referencing target and synthetic source, manually backup, list snapshot/archive, restore to absent new directory on distinct target filesystem, verify per-file SHA-256 and existing-target rejection without alteration.
- [ ] Verify no real schedule, private modes, counts/history; record boundaries honestly. Commit/push sanitized acceptance, verify remote SHA/CI, retain user desktop result.
