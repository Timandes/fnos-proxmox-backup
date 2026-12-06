# Saved Task Editing Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task by task. The user requested immediate implementation on the existing branch; no additional design or execution approval is pending.

**Goal:** Administrators can save, edit and manually run persisted backup tasks without storing operation credentials.

**Architecture:** Extend the existing credential-free task JSON, gateway and React workflow. Reuse the validated CLI, share authorization, snapshot and restore chain. Keep task IDs and backup groups stable; reset the latest result when execution configuration changes.

**Tech Stack:** Node.js 22, Express, React/Vite, native private helpers, synthetic CLI and Chromium.

**Spec:** `../../proxmox-backup-spec.md` and `../specs/2026-12-06-manual-workflow-design.md`.

## Global Constraints

- Existing feature branch only; no main changes, PR, force push or deployment. Normal commit/push is authorized after verification.
- No real NAS/PBS access, writes, installation, configuration, signing or publication. CI uses no deployment/signing secrets.
- Keep CLI dependency, TLS validation, administrator gateway, Socket 0600 and gateway umask 0177.
- Credentials are entered for each manual operation, passed only through FD 3, never saved or logged. Custom variables use PB_; native CLI variables retain their upstream names.
- No scheduler, pruning, overwrite restore or additional engines.

## Decisions

Use `POST /api/tasks/:id` with the same complete non-secret configuration as task creation; response is `{task}`. Reuse HTTPS same-origin JSON guards. Reject caller-supplied identity, state, history, secret or backup-group fields. Resolve the current source-share grant on save/edit; relative-path validation runs on save, descriptor-anchored path and per-file ACL checks run again during backup. Saving configuration does not read source contents or contact PBS.

Keep the current unversioned 0.1.9 JSON compatible. Name-only edits retain the latest result; source/share/connection changes set state to idle and remove the old result. The backup group remains stable and snapshot requests use only the saved repository/namespace. Reject edits while an operation is running. Persist edits atomically before publishing them in memory. This is a full-form update; concurrent browser editors use last successfully saved configuration.

The selected task exposes an explicit edit form and cancel/save controls. No secret fields appear there. Hide operation forms while editing and clear snapshot selection when configuration is saved. Creation and editing share field rendering; unavailable shares require a fresh authorized choice.

## Review Focus

- Existing 0.1.9 tasks survive load/edit/restart and still run through the same chain.
- Unauthorized, malformed, traversing or secret-bearing updates leave the previous task intact.
- Editing during a run returns operation_busy; failed persistence leaves in-memory and persisted task unchanged.
- Changed repository/namespace cannot reuse browser snapshot selection or caller-supplied scope fields.
- Browser refresh, selection, cancel and failed save preserve correct task identity without storing credentials.

## Tasks

### 1. Persisted edit API

Files: `proxmox-backup-workflow.mjs`, `proxmox-backup-gateway.mjs` and their tests.

- [x] Write update/load/authorization/validation/busy/atomic-write regression tests; run them and confirm failure before implementation.
- [x] Add `workflow.update(uid,id,body)` and the guarded POST route using shared configuration validation.
- [x] Verify old and edited tasks, stable IDs, reset behavior, credential rejection and unchanged state on failed saves.

### 2. User entry point

Files: `src/proxmox-backup-workflow.jsx`, UI tests and `scripts/check-proxmox-backup-workflow-browser.mjs`.

- [x] Extend the synthetic HTTPS browser flow with persisted reload, edit/cancel/invalid save and edited manual backup before the existing snapshot/restore SHA-256 checks; observe the missing editor fail.
- [x] Implement shared task fields, editor and saved-task selection behavior.
- [x] Verify no credential fields in configuration, no browser persistence, correct failure messages and snapshot invalidation.

### 3. Push CI and delivery

Files: `.github/workflows/ci.yml`, browser test tool lockfile, README and acceptance documentation.

- [x] Add read-only Linux/Node22 push CI: dependency install, build, all tests, isolated browser workflow with locked Playwright/Chromium. No production credentials or FPK installation.
- [x] Run local build/full tests and independent review; use CI for Linux-only descriptor checks and the real built UI entry point.
- [x] Commit with an existing verified GitHub identity, push normally to the current branch, confirm remote SHA and CI result. Record anything not verified; no FPK is required for this code-only stage.

## Local verification before push

Update, gateway and editor regressions failed before implementation and pass afterward. The built HTTPS page passes create/reload/invalid edit/cancel/save with empty credential inputs and browser storage. Independent review identified stale snapshot/draft selection after another tab changed scope; the two-tab regression failed before the fix and passed after configuration-aware refresh invalidation. Linux-only file execution is verified by the push CI full browser mode; macOS uses explicit configuration-only mode. No real device or FPK deployment is part of this stage.

Code commit `645ad3510a5a3e40e61d1b94b3b339f9215f462c` was normally pushed and matched the remote branch SHA. [Push CI run](https://github.com/Timandes/fnos-proxmox-backup/actions/runs/47636983344) passed: 66 tests passed, 1 non-Linux check skipped, 0 failures; the full built HTTPS browser flow also passed. See `../../saved-task-editing-acceptance.md` for limits and local results.
