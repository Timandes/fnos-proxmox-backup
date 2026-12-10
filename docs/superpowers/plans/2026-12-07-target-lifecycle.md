# Target and Application Data Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现已确认的独立目标/凭据管理、任务与记录删除，以及卸载清除应用自身数据。

**Architecture:** 使用应用私有 SQLite 保存 Target、仅持 targetId 的 Task 和级联 Run；现有非 root 网关及固定 CLI 执行链继续承担身份、共享授权与文件边界。用户明确接受 Target secret 明文存于私有库，公共投影排除 secret，执行时在锁内解析引用并经 FD 3 传给 CLI。升级迁移 JSON，卸载使用已确认生命周期与受限目录描述符清理。

**Tech Stack:** Node.js 22.13+ 内置 node:sqlite、Express、React/Vite、现有 C helper 工具链；不新增运行依赖应用、npm 数据库驱动或 root 权限。

**Spec:** [目标与应用数据生命周期设计](../specs/2026-12-07-target-lifecycle-design.md)。用户已确认该文档；执行仍在当前 `feature/fnos-gateway-diagnostics` 分支。

## Global Constraints

- 目标至多 1000、任务至多 1000、运行历史全局至多 500、界面每任务至多 50。
- `${TRIM_PKGVAR}/workflow/` 私有目录 `0700`，数据库及 sidecar `0600`；DELETE journal、FULL 同步、secure_delete、外键开启。
- `install_dep_apps=nodejs_v22:cn.timandes.fnos.pbs-cli`、`run-as=package`、Socket `0600`、网关 umask `0177`、CLI umask `0077` 保持。
- 凭据明文存于应用私有 SQLite；无 root、密钥服务、解锁、浏览器持久凭据、明文日志/argv 或按次密钥输入。
- 仅 Linux 执行文件操作；64 MiB / 4096 项、同文件系统恢复、不覆盖发布、TLS 校验保持；定时不自动启用。
- 使用 PB_ 自定义变量，保留 CLI 原生变量；不读真实密钥、不操作 NAS/PBS，不签名/发布/开 PR/改 main/强推。
- Conventional Commits 英文消息，不含 Co-Authored-By，沿用已有 GitHub 归属身份，不改全局 Git 配置。

## Review Focus

- 多个旧任务的相同目标迁移为一个缺凭据目标：只配置一次，所有任务引用不变，不能读取外部密钥补齐（Task 1/3）。
- 另一标签更换 Target 凭据/主机后旧操作仍点提交：须在取密钥和启动 CLI 前拒绝，不得把旧意图执行到新目标（Task 2/3）。
- 删除最近 Run 或改 Target 名称：历史摘要不能改写，最近结果不能残留已删除行，名称变更不能要求重备份（Task 1/2）。
- 数据库 sidecar/迁移备份和生命周期路径异常：所有应用秘密副本保持私有，卸载不能通过链接/替换/挂载触及共享（Task 1/4）。
- CLI 或 UI 请求失败、共享撤权：不能显示虚假成功、自动重试或携带缓存密钥；原两文件恢复哈希与已有目标保护仍成立（Task 2/3/5）。

---

## File Structure and Interfaces

- 新建 `proxmox-backup-model.mjs`：纯数据校验、Target 公共投影、Task 有效配置身份、旧 JSON 校验；不做 IO。
- 新建 `proxmox-backup-store.mjs`：私有 SQLite、事务、CRUD、历史投影与有界清理；独立于 HTTP/CLI。
- 新建 `proxmox-backup-migration.mjs`：校验旧 JSON、归并目标、临时库发布及迁移备份；不读取任何外部秘密。
- 修改 `proxmox-backup-workflow.mjs`：用 Store 替换 JSON，保留全局锁与原执行/授权边界；Target secret 在锁内获取。
- 修改 `proxmox-backup-gateway.mjs`、`proxmox-backup-task-revision.mjs`：目标/删除路由与复合版本前提，生产不再接收临时操作秘密。
- 新建 `src/proxmox-backup-targets.jsx`；修改 app、panels、ui、ui-state、workflow-api、connection-ui：实现确认原型并共用正式入口。
- 新建 `proxmox-backup-lifecycle.mjs`、`native/pb-cleanup.c` 和 `packages/proxmox-backup/wizard/uninstall`：无 root 的卸载确认、停服与锚定清理；清理在 uninstall_init、包内 helper 尚可用时完成，不假设卸载后 target 仍存在。
- 修改 native build、FPK build/readback/integrated checks、CI 和 README/spec/验收文档：带入实际新模块和 helper，分层记录验证。

后续任务消费的公共形状：Target 为 `{id,name,host,port,datastore,namespace,authMethod,tokenId?,username?,fingerprint,revision,executionRevision,credentialConfigured,taskCount}`，无 secret；Task 为 `{id,name,shareId,source,targetId,backupId,archive,revision,targetRevision,state,lastRun?,schedule,manualBackupAt?}`，无 connection/secret；Run 延续固定字段，增加执行时 `{configurationKey,targetId,targetRevision,targetName,targetSummary}` 非秘密历史信息。

Task 的 `expectedRevision` 为共享序列化函数的 SHA-256，包含 Task 的配置 revision 与当前 Target 的 revision，不含运行态或秘密；Target 的 `expectedRevision` 是它的正整数 revision。名称修改递增一般 revision，执行字段或 secret 更新才递增 executionRevision；手动成功配置标记不受名称影响。

### Task 1: Private SQLite store and one-way migration

**Files:** Create `proxmox-backup-model.mjs`, `proxmox-backup-store.mjs`, `proxmox-backup-migration.mjs`, `proxmox-backup-store.test.mjs`, `proxmox-backup-migration.test.mjs`; modify `package.json` Node engines floor.

**Interfaces:** `createStateStore({stateDir,clock=Date.now,historyLimit=500})` returns async `init()`, `close()`, `listTargets()`, `createTarget(body)`, `updateTarget(id,body)`, `deleteTarget(id,expectedRevision)`, `listTasks()`, `createTask(body)`, `updateTask(id,body)`, `deleteTask(id,expectedRevision)`, `listRuns(taskId)`, `upsertRun(run)`, `deleteRun(taskId,runId,expectedRevision)`, `resolveTarget(id)`, `resolveTask(id)`.

Public methods return only the above public shapes. Internal `resolveTarget/resolveTask` return `{target,secret}` / `{task,target,secret,configurationKey}` for the executor; never pass them to a response. `configurationKey` identifies execution fields/revisions, excluding names and secret bytes. Missing stored credentials use `credential_missing`, while public projections remain readable.

- [x] **Step 1 — RED:** Add tests `targets restrict deletion and tasks cascade runs`, `stored secret survives reopen but is absent from all public projections`, `target rename preserves current success while connection or secret changes invalidate it`, and `deleting latest matching run recomputes summary`. Assert SQL foreign-key failures roll back without partial changes; FK cannot be bypassed through another Store method.
- [x] **Step 2 — RED:** Add migration tests for two tasks with equal canonical connection → one Target, same task/backup/run IDs, no secret, missing-credential projection; legacy run without target summary stays unknown; corrupt/orphan history fails with original bytes unchanged; reopening SQLite never reimports stale JSON.
- [x] **Step 3 — VERIFY RED:** Run `node --test proxmox-backup-store.test.mjs proxmox-backup-migration.test.mjs`; confirm failures arise from absent store/migration, not fixture syntax.
- [x] **Step 4 — IMPLEMENT:** Use schema v1 at `workflow.sqlite`, parameterized statements, explicit BEGIN/COMMIT/ROLLBACK and required PRAGMAs. Validate uid/mode/type/nlink and directory identity; pin the directory for IO. Use bounded no-follow reads for legacy JSON, accepting only the existing documented valid retained owner-only modes; build a private temporary SQLite file and publish only after complete validation/sync. Keep old JSON as private migration backups, but no longer read them after SQLite exists. Do not repair exposed files, reset damaged stores, or generate missing secrets.
- [x] **Step 5 — GREEN:** Run the two suites. Add negative tests for SQL injection-like names, unsupported schema, symbolic/hard links, replacement races, group/other access and rollback journal modes. Linux CI must include an independent non-owner uid attempting DB reads; label a platform skip honestly when a local machine cannot create that fixture.
- [x] **Step 6 — COMMIT:** `feat(storage): add private SQLite state and legacy migration`.

### Task 2: Target-bound execution, public APIs and deletion

**Files:** Modify `proxmox-backup-workflow.mjs`, `proxmox-backup-gateway.mjs`, `proxmox-backup-task-revision.mjs`, `proxmox-backup-connection.mjs`, existing workflow/gateway/state-safety/scheduler tests; create `proxmox-backup-targets.test.mjs` and `proxmox-backup-targets-gateway.test.mjs`.

**Interfaces:** Workflow consumes Task 1 Store. Add `targets()`, `createTarget(uid,body)`, `updateTarget(uid,id,body)`, `deleteTarget(uid,id,body)`, `testTarget(uid,id,body,signal)`, `deleteTask(uid,id,body)`, `deleteRun(uid,taskId,runId,body)`; retain task `create/update/list/runs/backup/snapshots/restore` methods but task configuration accepts only targetId and execution bodies accept no secret or connection.

HTTP contract (all paths under `/app/proxmox-backup/api/`): GET `targets` → `{targets}`; POST `targets` → 201 `{target}`; POST `targets/:id` → `{target}`; POST `targets/:id/test` → existing safe `{state,detail?}`; POST `targets/:id/delete`, `tasks/:id/delete`, `tasks/:id/runs/:runId/delete` → `{deleted:true}`. Existing task operation routes stay. Target mutation/test uses integer expectedRevision; task mutation/operation/run deletion uses task expectedRevision hash. Reference conflict uses `target_in_use` with whitelisted `{id,name}` associated tasks; other new fixed errors include `target_not_found`, `target_changed`, `credential_missing`, `runtime_unsupported` and `run_not_found`.

- [x] **Step 1 — RED:** Extend real synthetic CLI fixture: create Target once with secret, create two Task references, run backup/snapshots/restore with reference/version only; assert CLI receives the secret through FD 3 and never argv. Editing Target changes both effective targets; Task persistence and responses contain no connection copies.
- [x] **Step 2 — RED:** Test stale Task version after target host/secret replacement rejects before secret acquisition/CLI, running lock blocks deletes and target edits, target FK conflict is 409 with safe refs, delete Task removes its Runs but not Target/PBS fixture, and delete Run cannot leave a cached lastRun. Test old operation bodies carrying secret/connection are rejected instead of silently honored.
- [x] **Step 3 — VERIFY RED:** Run `node --test proxmox-backup-targets.test.mjs proxmox-backup-targets-gateway.test.mjs`; observe specific missing-method/contract failures.
- [x] **Step 4 — IMPLEMENT:** Replace workflow JSON state access with Store calls and use existing exclusive lock around lookup, revision check, secret read, CLI execution and outcome persistence. Keep `runCli`, path guards, restore private cwd and RENAME_NOREPLACE behavior. Supply a controlled temp directory from TRIM_PKGTMP (fixture default under stateDir), including connection probe HOME; no new global untracked temporary content. Persist running records before starting and mark interrupted after restart.
- [x] **Step 5 — GREEN:** Adapt existing fixtures from ad hoc task connection/request secrets to stored Target credentials; translate JSON-specific persistence assertions to Store/SQLite without removing security scenarios. Keep independent legacy encrypted scheduling provider/scope tests, adapt scheduling state fixtures to SQLite, and prevent production scheduling from using Target plaintext credentials as a bypass. Restore current CLI failure, timeout, share withdrawal, link/path, size and restart regressions. Run `npm test`.
- [x] **Step 6 — COMMIT:** `feat(targets): reuse stored credentials and enforce deletion relationships`.

### Task 3: Approved target workspace and credential-free operations

**Files:** Create `src/proxmox-backup-targets.jsx`; modify `src/proxmox-backup-app.jsx`, `src/proxmox-backup-panels.jsx`, `src/proxmox-backup-ui.jsx`, `src/proxmox-backup-ui-state.mjs`, `src/proxmox-backup-workflow-api.mjs`, `src/proxmox-backup-connection-ui.jsx`, `src/proxmox-backup-app.css`, relevant UI tests and `scripts/check-proxmox-backup-workflow-browser.mjs`.

**Interfaces:** Target form submits flat connection/name plus secret only on create/replacement. Task wizard submits `{name,shareId,source,targetId}`. All labels resolve Target from `data.targets`, not a derived Task.connection. Task request helper sends versions only; restore adds `{snapshot,archive,shareId,destination}`. Dirty secret inputs remain uncontrolled and are cleared before any await or navigation. Application status retains local CLI/shared-access information; connection probing belongs to saved Target.

- [x] **Step 1 — RED:** Browser fixture creates Target with one synthetic secret, creates Task by selection, tests connection directly, backs up, reads snapshots, restores to new directory; assert no password input exists in those operation panels and both file SHA-256 values match. Include migrated Target without credential → clear edit link, not a dead button or repeated operation prompt.
- [x] **Step 2 — RED:** UI tests cover retain/replace secret without echo, auth identity change requires replacement, target ref list prohibits delete, Task confirmation includes cascading Run count, Run deletion recomputes last result, no-target/no-task/no-run empty states, HTTP/admin restrictions and clearing old target/snapshot drafts after cross-tab changes.
- [x] **Step 3 — VERIFY RED:** Run updated UI unit tests with `node --test proxmox-backup-app-ui.test.mjs proxmox-backup-workflow-ui.test.mjs`; build and run the browser `--configuration-only` fixture to confirm old UI fails new contracts.
- [x] **Step 4 — IMPLEMENT:** Preserve original demo nav/list/right-panel structure and initial closed panel. Implement targets list/detail/form/test, tasks referencing targets, separate deletion confirmation dialogs and error display. Store only credentialConfigured in client metadata; do not put synthetic review controls into production. Match confirmed primary enabled hover `#123da8` / white, leave disabled hover unchanged. Busy requests disable conflict actions; uncertain POST outcomes do not retry automatically.
- [x] **Step 5 — GREEN:** Run `npm run build`, UI suites and configuration browser command; then full Linux browser roundtrip. Verify target save response omission, DOM clearing, empty localStorage/sessionStorage, no credential in operation requests, historic target summaries, responsive drawer focus/Escape and saved result identities after auth loss.
- [x] **Step 6 — COMMIT:** `feat(ui): manage targets and delete tasks and runs`.

### Task 4: Explicit uninstall and bounded package-user cleanup

**Files:** Create `proxmox-backup-lifecycle.mjs`, `proxmox-backup-lifecycle.test.mjs`, `native/pb-cleanup.c`, `packages/proxmox-backup/wizard/uninstall`; modify `packages/proxmox-backup/cmd/uninstall_init`, `uninstall_callback`, `main`, `scripts/build-native-helper.mjs` and lifecycle safety fixtures.

**Interfaces:** Lifecycle module exports `validateUninstallContext(env)` → canonical validated application roots and `uninstallApplication({env,stopService})` → completion or fixed failure. Requires `TRIM_APPNAME=proxmox-backup`, `TRIM_APP_STATUS=UNINSTALL`, `PB_UNINSTALL_CONFIRM=delete`. The documented fnOS wizard uses a required radio confirmation with only the value `delete`, no default selection and no retain-data option; tips explain clear/preserve boundary. Field name deliberately uses PB_ per project rule. Do not print env values or file contents.

Directory identity derives from trusted per-app `/var/apps/proxmox-backup/{var,etc,home,tmp}` mappings and corresponding TRIM variables; resolve mapping then pin/compare the actual inode. The native cleanup helper receives only fixed validated root directory FDs from Node, recursively uses openat/fstatat/unlinkat with O_NOFOLLOW, checks st_dev, and refuses nonmatching roots/mounts. No external rm/find/sqlite commands or root mode. Unit fixtures create equivalent app mappings under an isolated fixture base passed directly to the validator; production does not expose a bypass environment switch. Callback checks must remain self-contained after the platform removes target/home/etc/tmp; they cannot import the removed lifecycle module. The required wizard structure follows the [fnOS documentation mirror](https://github.com/ckcoding/fnnas-docs/blob/main/docs/core-concepts/wizard.md).

- [x] **Step 1 — RED:** Tests invoke actual uninstall_init with fixture env and synthetic app data (SQLite, journals, legacy backups, HOME/cache/log/tmp), then model platform removal of target/home/etc/tmp and invoke actual uninstall_callback. Missing confirmation/cancel and non-UNINSTALL lifecycle preserve all bytes. Stop failure prevents every deletion. Confirmed uninstall clears only application roots; recreate service and assert empty initial targets/tasks/runs. Callback must succeed without relying on removed modules and fail if retained var still contains application data.
- [x] **Step 2 — RED:** Add source/restored-share/remote-fixture sentinels, outside symlinks, root/empty/relative/unrelated env paths, directory replacement and nested mount (where available) negatives. Assert no PBS CLI is spawned. Never use real TRIM paths in tests.
- [x] **Step 3 — VERIFY RED:** Run `node --test proxmox-backup-lifecycle.test.mjs`; observe unchanged no-op callbacks fail intended clear tests, without deleting outside synthetic root.
- [x] **Step 4 — IMPLEMENT:** In uninstall_init, validate complete confirmed cleanup context and stop/await existing app before deletion; all helpers are still installed at this stage. Run pinned native cleanup after stop; unlink symlinks themselves, never follow them or TRIM_DATA_SHARE_PATHS. Preserve root dirs/mappings owned by platform, clear owned contents. Callback only checks retained-data outcome and lifecycle confirmation with self-contained code, without re-creating logs/locks in cleared roots. If cleanup fails report fixed error and nonzero status; do not claim success or restart service over half-cleaned state. Upgrade callbacks never call cleanup.
- [x] **Step 5 — GREEN:** Build native helpers with existing compiler and warnings-as-errors; rerun lifecycle suite under umask0177 as non-root. Validate wizard JSON schema/required confirmation and use actual packaged lifecycle scripts in integration, not reimplemented mocks. Report real fnOS wizard execution remains unverified until a separately authorized device run.
- [x] **Step 6 — COMMIT:** `feat(lifecycle): clear private application data on confirmed uninstall`.

### Task 5: Full package acceptance, documentation and delivery

**Files:** Modify `scripts/build-proxmox-backup-fpk.sh`, `scripts/check-proxmox-backup-fpk.py`, `scripts/check-integrated-fpk.sh`, `.github/workflows/ci.yml`, `packages/proxmox-backup/manifest`, README/spec/acceptance docs; add `docs/0.3.0-target-lifecycle-acceptance.md`.

**Interfaces:** Native build emits `bin/pb-cli`, `bin/pb-publish`, `bin/pb-cleanup` on Linux, mode0700; FPK includes new Store/model/migration/lifecycle modules, helper and uninstall wizard, but no DB or runtime credentials. Manifest version0.3.0; Node dependency app list and package identity unchanged. Package back-end checks include store/migration/target/lifecycle test files alongside adapted existing suites.

- [x] **Step 1 — RED:** Readback tests reject an FPK missing SQLite modules, cleanup helper, mandatory confirmation wizard, or containing app DB/journal/credential artifacts. No insecure signature bypass or implicit tool download. Existing pack content checks retain dependencies/privilege/socket constraints.
- [x] **Step 2 — IMPLEMENT:** Update explicit package module/helper lists and extracted test list. CI matrix runs Node `22.13.0` and `22`, build/tests and actual built HTTPS browser. Only the `22` matrix entry on workflow_dispatch runs official fnpack, builds one unsigned package, checks SHA, extracts it and repeats backend/browser/lifecycle checks against packaged modules/helpers, without rebuilding replacements inside extracted output.
- [x] **Step 3 — VERIFY:** Run `npm run build`, `npm test`, configuration browser locally; run Linux complete browser/permissions/cleanup via isolated CI. Have one fresh reviewer inspect whole change against approved design and Review Focus; resolve concrete defects with reproducing tests.
- [x] **Step 4 — VERIFY PACKAGE:** Run official `scripts/build-proxmox-backup-fpk.sh` and `scripts/check-integrated-fpk.sh` on isolated Linux. Download final FPK outside Git and recheck `.sha256`/readback. Check git diff for household names, addresses, real paths, credentials, prototype controls, extra dependencies and privilege changes.
- [x] **Step 5 — DOCS/COMMIT:** Record exact source/CI/package SHA, passing/skipped counts, JSON migration behavior, plaintext privacy boundary and actual-unverified fnOS/PBS limits; do not claim real uninstall or new real PBS acceptance. Use `docs: record target lifecycle acceptance` and ensure current branch only.
- [x] **Step 6 — DELIVER:** Ordinary push to authorized existing development branch only, verify remote head and that head's CI; no PR/main/tag/release. Report implementation, tests, FPK location/SHA and unverified device items. If signing, real installer, privilege or environment prevents a check, report the concrete blocker without presenting it as passed.

## Self-review

All design sections map to Tasks 1–5: relations/migration/private file access (1), execution/preconditions/security (2), confirmed user entry points (3), exact uninstall boundaries (4), package and layered delivery (5). Each Review Focus line has named negative tests above. Interface names and public shapes are shared here; runtime secrets occur only in explicit Target mutation inputs and internal resolve outputs. Existing JSON/scheduler-specific tests must be translated to new storage, not disabled to obtain a green run.

Execution proposal: **Native** in this session, because Store, effective revisions, workflow state and UI contracts are tightly coupled; use a fresh whole-branch reviewer before final package acceptance. Implemented in the approved current-session execution; layered acceptance and the unsigned artifact are recorded in docs/0.3.0-target-lifecycle-acceptance.md.
