# HTTP Management Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans in this session. User has already selected inline implementation and opted out of repeated confirmation.

**Goal:** Remove the HTTPS-only management restriction while keeping authorization, CSRF and PBS TLS boundaries.

**Architecture:** Accept normal HTTP/HTTPS page origins, use an in-memory user/process-bound CSRF token when Fetch Metadata is absent, and consume server-issued task preconditions without Web Crypto.

**Tech Stack:** Existing Node 22.13+, React/Vite, Express, built-in crypto/SQLite and fixed PBS CLI.

**Spec:** `docs/superpowers/specs/2026-12-08-http-management-design.md`

## Global Constraints

- Current development branch only; no main/PR/history rewrite. English Conventional Commits, no Co-Authored-By.
- No new dependencies, root privileges, credential unlock or HTTP switches/warnings.
- Retain CLI FD 3, Socket 0600, gateway umask 0177, CLI 0077 and PBS TLS verification.
- Only synthetic credentials/data; no real key reads, PBS configuration/data changes or real schedules.

## Review Focus

- Non-localhost HTTP has neither Fetch Metadata nor Web Crypto; test the actual built page with both absent.
- Duplicate/opaque/invalid origins and explicit cross-site requests must not bypass guards using a token.
- A token from another user/process must fail; refresh status must allow a legitimate page to recover.
- Invalid server preconditions must stop interaction instead of silently using an empty/stale value.
- Packaged runtime and both protocol browser suites must run from the actual extracted artifact.

### Task 1: Management protocol compatibility

**Files:** Gateway and gateway tests; current app, diagnostics and workflow API; UI tests; browser runner.

**Interfaces:** status returns the X-PB-CSRF response header; X-PB-CSRF is the metadata-free write proof. Existing secure prop denotes a valid non-opaque management origin. Task expectedRevision comes from the server.

- [x] RED: Gateway tests create/edit/delete over HTTP without Fetch Metadata using a status token; wrong/missing/duplicate token, other UID/process, bad Origin, cross-site and non-JSON remain rejected.
- [x] RED: Built non-localhost HTTP configuration browser enables target/task operations with no subtle crypto and no Fetch Metadata.
- [x] GREEN: Implement status token, fallback guard, protocol-neutral UI and server-precondition consumption; update obsolete HTTPS-only assertions.
- [x] Verify full npm test, production builds, HTTP and HTTPS configuration browsers; commit.

### Task 2: Complete isolated acceptance and package

**Files:** Browser runner, CI, actual-FPK checker, package manifest, README/spec/acceptance docs.

**Interfaces:** --http selects a non-localhost HTTP full browser roundtrip. Both modes run against source and extracted FPK. Candidate version 0.3.2.

- [x] Extend full browser checks to HTTP manual/synthetic-scheduled roundtrip, SHA-256, deletes and failures; verify request metadata/token behavior.
- [x] Run both protocol suites in Linux CI and actual FPK acceptance, retain all current negative tests; update version/readback/docs.
- [x] Commit/push current branch; verify Linux Node 22.13/latest and download/read back the same officially packed unsigned FPK; record hash.

### Task 3: Device entry and delivery

**Files:** Sanitized acceptance docs; private device evidence only in LLMKB.

**Interfaces:** Existing authorized app upgrade; synthetic Target create/edit/delete through logged-in desktop; no real PBS credentials.

- [x] Install accepted artifact, verify actual version/account/Socket and desktop requests.
- [x] Verify HTTP desktop synthetic target/task management if a user login is available; otherwise report the precise login blocker and request user handoff.
- [x] Review whole change, record results/limits, commit/push documents and verify final SHA/CI; deliver FPK/hash and clearly scoped device result.
