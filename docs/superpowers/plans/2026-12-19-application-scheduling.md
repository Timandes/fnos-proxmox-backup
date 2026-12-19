# Application Scheduling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**实施状态：** Task 1–11 已实现并独立审阅通过；Task 12 在隔离合成数据、源码和实际 FPK 中验收，未安装真实 NAS 应用或迁移用户库。证据见 [调度验收](../../application-scheduling-acceptance.md)。

**Goal:** 将应用升级为统一 Task / Run 模型，使用 node-cron 独立调度，并支持有完整超时预算、定时并发额度及 skip/replace 策略的统一执行器。

**Architecture:** 网关/管理进程是业务 SQLite 的唯一写入者，独立调度子进程只运行 node-cron 并通过私有 IPC 提交非秘密触发。执行器接收后持久化 Run、处理同任务冲突和定时 FIFO，再交给每 Run 的受控进程组执行；短事务不等待实际进程退出。沿用四张业务表，启动时原子迁移 v1→v2，服务控制继续使用既有独立 control.sqlite。

**Tech Stack:** Node.js 22.13.0 / 当前 22.x、ESM、node:sqlite、node-cron 4.6.0（精确锁定）、Express 5、React 19 / Vite 6、Linux x86-64 原生 supervisor、node:test、既有 Playwright 隔离浏览器工具。

**Spec:** [批准的完整设计](../specs/2026-12-12-application-scheduling-design.md)、[E&R / 表变更](../specs/2026-12-12-scheduling-data-model.md)、[DDL 草稿](../specs/2026-12-12-scheduling-schema-v2-draft.sql)、[UI demo](../demos/2026-12-12-scheduling-ui-demo.html)。用户于 2026-12-19 明确批准设计并要求编写计划。

## Global Constraints

- 每个 Task 有零或一份 schedule JSON，不拆独立计划表；schedule.enabled 是唯一自动执行开关。
- 统一 Task，通过 type=backup/restore 区分，所有 Run.taskId 非空且关联 Task；保留 run/Run、runs 命名。本轮恢复仅手动执行。
- 简单配置支持每日、每周、每月；月度可选日期或“月底”，该月没有所选日期时跳过，不提前到月底。高级模式直接填写原始 cron，不额外限定五段、分钟精度或频率白名单。
- 可指定 IANA 时区，默认浏览器当前时区；具体时间点使用 UTC 保存。夏令时不存在的当地时刻跳过，重复时刻只执行一次。
- 调度到点提交执行请求后即返回，不等待并发名额、备份、清理或 Run 结果。禁止保留旧 10 秒全表 tick 作为另一套计时器。
- 只限制定时 Run 的并发数，默认 2，可在设置中修改为 1–8；仅定时等待队列 FIFO。调低上限不停止已运行 Run。手动 Run 在定时额度外独立执行。
- 同 Task 不能重复同时运行；overlapPolicy 默认 skip，可选 replace，手动/定时共用且无单次覆盖。replace 立即停止旧 Run，不先等待新定时名额；必须确认旧进程退出才能启动新操作。
- 默认超时上限 30 分钟（1800 秒）；有效预算不大于实际相邻调度间隔。等待、停止旧 Run 及整条操作链共用预算；到期强制停止受控进程组，不能只 reject Promise。
- Task 固定 executionUid，默认可信创建者 UID，手动/定时共用；旧任务缺身份时首次手动运行/启用定时取当前可信用户 UID 并一次固定。已有可信 ownerUid 按迁移规则保留；UID 0 不视为空。
- 备份只读取应用已授权共享目录；手动与定时共用当前 ACL 核验、Target 凭据和 package 系统账户，不新增提权、专用 Token 或命名空间限制。
- 失败仅失败本次，计划保持启用，不立即重试；编辑期间活动 Run 用原配置，旧配置等待项取消；关闭计划不停止已开始备份或手动 Run。
- 重启不补跑、不恢复等待项、不重试中断项；旧恢复历史保留原 taskId/kind/ID/结果，不反推 Task，不伪造未知身份或时间。
- 业务目录 0700、数据库及 sidecar 0600；凭据不写入 Task、Run、argv、日志或公开响应。最低产品运行时 Node 22.13.0，fnOS >=1.2.0401，x86-64；文件操作验收必须在 Linux。
- 只在本仓库或其内部 worktree 工作；worktree 在执行阶段按 using-git-worktrees 创建，沙箱拒绝时找用户提权，不在项目外兜底。沿用 feature/application-scheduling 的 Git Flow 语义；英文 Conventional Commits，禁止 Co-Authored-By。
- 本计划不授权发布、推送、安装生产 NAS、修改真实用户目录或写真实 PBS；最终真实环境验收使用明确指定的合成目录和测试目标。

## Review Focus

1. 有效旧记录的 `trigger=system`、缺参数恢复及已删历史 Target：升级保留原事实，不能被新校验误拒或重构为可执行任务。归属 Task 2–3 的回归测试。
2. replace、超时、完成回调、关闭计划同时发生：只能有一个本次状态决定者，进程未退出不能释放锁/名额或把成功改成被杀。归属 Task 4、5、7 的竞态测试。
3. 进程死亡和 PID 复用：网关崩溃后 CLI 不能遗留，恢复时不能误杀复用 PID 或其他任务；只发送信号不等于已退出。归属 Task 5、8、12 的真实子进程测试。
4. 秒级密集 cron、DST 回拨整小时、多个不等间隔和长期计时：不可重复派发、误补跑、缩错预算或因 Node 长定时器溢出立即超时。归属 Task 1、7、8 的引擎/时钟测试。
5. 多管理员和配置并发变化：B 触发 A 身份任务仍按 A ACL；旧 UID 只绑定一次；活动 Run 不读取编辑后的凭据；浏览器断开不取消已接收 Run。归属 Task 2、4、6、9–10 的权限/版本/HTTP 测试。

---

## 文件职责与共享接口

本功能的模型、迁移、进程控制和 UI 共同构成一条执行链；使用一个顺序计划，各任务产出可单独测试的边界，不拆成互不连通的子项目。

| 文件 | 职责 |
| --- | --- |
| `proxmox-backup-schedule.mjs`（改）、`proxmox-backup-cron-adapter.mjs`（新） | 保存配置、简单模式编译、唯一 node-cron 时间解释器 |
| `proxmox-backup-model.mjs`、`proxmox-backup-history.mjs`、`proxmox-backup-task-revision.mjs`（改） | Task/Run 校验、历史兼容、前后端一致的版本身份 |
| `proxmox-backup-schema.mjs`、`proxmox-backup-store-upgrade.mjs`（新），store/migration（改） | v2 schema、私有一致性副本、事务迁移及四表读写 |
| `proxmox-backup-run-store.mjs`（新） | 接收序列、幂等、队列、CAS 状态转换；使用同一个 store 数据库连接，不另开业务写库 |
| `native/pb-run.c`、`proxmox-backup-run-process.mjs`（新） | 每 Run supervisor、受控进程组、真实退出确认、启动回收 |
| `proxmox-backup-run-worker.mjs`、`proxmox-backup-operations.mjs`、`proxmox-backup-cli.mjs`（新） | worker 入口、原文件操作链、CLI 私有 FD/环境封装 |
| `proxmox-backup-executor.mjs`（新） | 超时预算、skip/replace、仅定时 FIFO、资源互斥与配置失效 |
| `proxmox-backup-scheduler.mjs`、`proxmox-backup-scheduler-process.mjs`（新） | 独立调度进程入口、注册更新、短 IPC、幂等消费检查点 |
| `proxmox-backup-workflow.mjs`、gateway/service（改） | 统一编排、异步受理 API、进程启动/退出 |
| `src/proxmox-backup-schedule-form.jsx`、`src/proxmox-backup-execution-form.jsx`、`src/proxmox-backup-scheduling-settings.jsx`（新） | UI 三个设置区；不导入后端 cron 包，不持有秘密 |
| app/panels/ui-state/api/automation（改） | 通用任务、恢复 Task 流程、非阻塞操作状态、执行记录 |
| build/check-fpk/check-integrated-fpk/CI（改） | 新模块、ISC 许可和 supervisor 进入实际 FPK 并被抽包验收 |

共用类型在 model 的 JSDoc 中定义并导出校验器，后续任务不得各自发明字段名：

```text
Task = {id,name,type,targetId,config,schedule:null|Schedule,execution,executionUid:null|number,
        revision,executionRevision,scheduleRevision,expectedRevision}
Schedule = {enabled,mode:'simple'|'cron',timeZone,simple?:{frequency,time,weekDays?,monthDay?},expression?}
ExecutionConfig = {timeoutSeconds:number,overlapPolicy:'skip'|'replace'}
Occurrence = {scheduledAt,triggeredAt,nextScheduledAt,localKey,triggerKey} // UTC时间串；localKey为无offset的当地时刻键
ExecutionRequest = {taskId,trigger:'manual'|'schedule',triggeredByUid:null|number,
                    expectedRevision?:string,scheduleRevision?:number,occurrence?:Occurrence}
Run = {id,taskId,kind,trigger,state,requestSeq,triggerKey,triggeredByUid,executionUid,
       requestedAt,scheduledAt,triggeredAt,nextScheduledAt,deadlineAt,startedAt,finishedAt,
       configurationKey,previousRunId,recordOrigin,detail,...非秘密结果}
Admission = {run,duplicate:boolean,stopRunIds:string[]}
LaunchPlan = {runId,taskId,taskType,config,executionUid,configurationKey,targetConnection,
              credential,remainingMs,runtime?:{cliPath,shareProvider:{socketPath,token},workRoot,checkCliVersion?:boolean}} // 私有内存/管道；严禁直接序列化到Run、日志或调度IPC
RunOutcome = {state:'succeeded'|'failed',detail?:string,result?:object}
```

Run 对外用 camelCase，SQLite 列用 snake_case。旧记录的未知新字段为 null，不能由当前配置猜测。未启动项 startedAt=null；新状态见批准的表变更稿。管理进程唯一写库，不把 SQLite 连接或秘密交给调度进程。

管理 API 的 TaskInput 与完整持久化 Task 有区别：新建 backup 的 config 只提交 `{shareId,source}`，`backupId='gui-'+id`、`archive='data.pxar'` 由服务端生成，编辑时保留既有 backupId；客户端不能借编辑更换远端备份组。restore 的 config 提交完整 snapshot/archive/destinationShareId/destination。新建时 execution 可省略以取默认值；编辑时省略 execution 保留既有执行配置，显式提交才更改。executionUid/recordOrigin/checkpoint 不接受浏览器传值。此处在 Task 2 审阅后按批准设计“仅名称变化不使执行绑定失效”澄清，禁止省略字段意外恢复默认。

## Task 1：锁定 node-cron 与统一时间适配器

**Files:** Modify `package.json`, `package-lock.json`, `proxmox-backup-schedule.mjs`, `proxmox-backup-schedule.test.mjs`; Create `proxmox-backup-cron-adapter.mjs`, `proxmox-backup-cron-adapter.test.mjs`。

**Interfaces:** Consumes Schedule；Produces `parseSchedule(value):Schedule|null`、`compileSchedule(schedule):{expression,timeZone}`、`createCronAdapter({cron}={})`，后者提供 `next(schedule,afterMs):number|null`、`interval(schedule,atMs):{previousMs,nextMs,intervalMs}`、`register(schedule,onOccurrence):{stop(),destroy()}`、`close()`。`next` 严格大于 afterMs；`interval` 找到 previousMs <= atMs < nextMs，包含实际 DST 间隔。

- [x] **Step 1: 写失败测试。** `simple_modes_compile_to_framework_patterns` 断言每天 02:00→`0 0 2 * * *`、周一/周日→`0 0 2 * * 1,0`、月末→`0 0 2 L * *`；`raw_cron_has_no_minute_only_gate` 断言 5/6 段均按框架 validate；`short_month_skips_31st` 断言 2030 年 1 月 31 日后下一次为 3 月 31 日。

  ```js
  assert.equal(compileSchedule({enabled:true,mode:'simple',timeZone:'UTC',simple:{frequency:'monthly',time:'02:00',monthDay:'last'}}).expression, '0 0 2 L * *');
  assert.equal(compileSchedule(parseSchedule({enabled:true,mode:'cron',timeZone:'UTC',expression:'0 */10 * * * *'})).expression, '0 */10 * * * *');
  ```
- [x] **Step 2: 运行失败测试。** `node --test proxmox-backup-schedule.test.mjs proxmox-backup-cron-adapter.test.mjs`；新增适配器未实现而 FAIL，不接受依赖加载失败冒充行为红灯。
- [x] **Step 3: 实现接口并精确锁定 `node-cron: 4.6.0`。** 此时才 `npm install --save-exact node-cron@4.6.0`。简单模式用同一框架编译出的规则，高级保留原式，仅使用框架语法校验。时区用 Intl 核验，不扫 UTC 分钟、不另写 cron 引擎。4.6.0 的公开 getNextRuns 从“现在”计算，不能替代任意 S 的 N：把已核对的 `createTask(...).timeMatcher.getNextMatch(Date)` 限定封装在本适配器，核验方法形状、严格前进并 destroy 临时任务；这是精确版本内部接口依赖，不能使用不存在的 dist 深层导出或复制框架源码。
- [x] **Step 4: 补齐并跑时间契约测试。** `dst_gap_skipped_and_fold_deduped` 覆盖 Europe/Berlin 春季缺失时刻、秋季重复小时的每分钟规则；`interval_at_manual_request_is_actual_enclosing_interval` 验证非等间隔和 DST。查前次时刻采用对“框架 next(t) <= atMs”的单调条件向后扩界、再按秒二分，不逐秒枚举历史；无可用未来点时保留已保存规则并返回明确调度错误，不自动关计划或伪造固定间隔。运行 Step 2 命令 PASS；随后在 Node 22.13.0 / 22.x 都验证打包后的内部接口契约。
- [x] **Step 5: 提交。** 仅添加本任务文件，`git commit -m "feat: add node-cron schedule adapter"`。

## Task 2：统一 Task / Run 校验、固定身份与版本

**Files:** Modify `proxmox-backup-model.mjs`, `proxmox-backup-history.mjs`, `proxmox-backup-task-revision.mjs`, `proxmox-backup-history.test.mjs`; Create `proxmox-backup-model.test.mjs`。

**Interfaces:** Consumes Task 1 `parseSchedule`；Produces `validateTask(body,{allowUnnamed=false,old}={}):{name,type,targetId,config,execution}`、`validateExecution(value):ExecutionConfig`、`validateStoredRun(value,{taskType,legacy=false}={}):Run`、保留 `executionKey(task,target)` / `taskExpected(task,target)` / `taskRevision(task)` 名称。编辑时通过可信 old 继承不可变 type 和被省略的 execution；UID 不从 body 接受，持久化时由可信管理入口提供。

- [x] **Step 1: 写失败测试。** `typed_task_defaults` 断言 timeoutSeconds=1800、overlapPolicy=skip；`restore_run_owns_restore_task_but_snapshot_keeps_source_group` 断言 Run.taskId 属于 restore Task，snapshot 保留源 backupId，不能继续按 `gui-Run.taskId` 校验；`legacy_system_trigger_preserved` 接受 legacy system、拒绝新 system。`checkpoint_and_name_do_not_change_execution_key` 固定版本职责。

  ```js
  assert.deepEqual(validateExecution(undefined), {timeoutSeconds:1800,overlapPolicy:'skip'});
  assert.equal(restoredRun.taskId, restoreTask.id);
  assert.notEqual(restoreTask.id, sourceBackupTask.id);
  assert.equal(restoredRun.snapshot, restoreTask.config.snapshot);
  ```
- [x] **Step 2: 运行失败测试。** `node --test proxmox-backup-model.test.mjs proxmox-backup-history.test.mjs`，确认新增语义 FAIL。
- [x] **Step 3: 实现通用模型。** backup config 是 shareId/source/backupId/archive；restore config 是完整 snapshot/archive/destinationShareId/destination、可选 sourceTaskId。新 kind 与 Task.type 一致；type 创建后不可更改，legacy 类型例外仅迁移内部使用。修改历史校验器的 startedAt 非空假设和 snapshot-owner 绑定；executionKey 包含类型、执行配置、固定 UID 及 Target.executionRevision，排除名称、运行状态和 checkpoint。
- [x] **Step 4: 运行通过测试。** 增加 `unknown_legacy_identity_is_null_not_zero`、`raw_detail_and_credentials_are_rejected`；前后端 taskRevision 与 taskExpected 使用同一规范字段顺序，运行 Step 2 命令及 `node --test proxmox-backup-app-ui.test.mjs`，PASS。
- [x] **Step 5: 提交。** `git commit -m "refactor: unify typed tasks and run validation"`。

## Task 3：原子 SQLite v2 升级与旧 JSON 首次导入

**Files:** Create `proxmox-backup-schema.mjs`, `proxmox-backup-store-upgrade.mjs`, `proxmox-backup-store-upgrade.test.mjs`; Modify `proxmox-backup-store.mjs`, `proxmox-backup-migration.mjs`, `proxmox-backup-store.test.mjs`, `proxmox-backup-migration.test.mjs`, `proxmox-backup-state-safety.test.mjs`, `proxmox-backup-workflow.test.mjs`, `test-fixtures/state.mjs`（替换引用已删除 manual_at/manual_for 的合成 SQL 夹具，保留实质失败关闭断言）；必要时在 `proxmox-backup-workflow.mjs` 仅增加旧内部 tick 的实际 occurrence 元数据传递，不提前改造执行或放宽新 Run 校验。

**Interfaces:** Consumes Task 2 类型/校验；Produces `upgradeStore({database,stateDir,clock,failpoint}):Promise<{fromVersion,toVersion,backupPath}>`、`readLegacyState(stateDir):Promise<{targets,tasks,runs}>` 的 v2 归一化输出；`createStateStore().init()` 保证任何工作线程或调度注册前完成升级。failpoint 仅测试依赖注入，不能通过请求启用。

- [x] **Step 1: 写失败测试。** 用测试内 v1 DDL 生成私有合成库；`upgrade_preserves_ids_secrets_groups_and_legacy_restore_owner` 比较全部原 Task/Run/Target ID、kind、snapshot、目标摘要与凭据；含 trigger=system、参数不完整恢复、已删历史 Target。`upgrade_failure_rolls_back_v1` 在建表/复制/版本更新前注入失败，断言 user_version=1、行数及内容仍一致。

  ```js
  assert.equal(afterRestore.taskId, beforeRestore.taskId);
  assert.equal(afterRestore.kind, 'restore');
  assert.equal(afterRestore.recordOrigin, 'legacy');
  assert.deepEqual(afterRunIds, beforeRunIds);
  assert.equal(rollbackDatabase.prepare('PRAGMA user_version').get().user_version, 1);
  ```
- [x] **Step 2: 运行失败测试。** `node --test proxmox-backup-store-upgrade.test.mjs proxmox-backup-migration.test.mjs`；应为版本/数据映射断言 FAIL。
- [x] **Step 3: 实现迁移。** 依据批准 DDL 建 v2，legacy 允许 system，native 仍仅 manual/schedule。唯一写者停止后制作 0600 一致性副本，使用 Node 22.13 已有的 SQLite `VACUUM INTO` 到受控私有新路径并核验/同步；不依赖更新 Node 才有的 backup API。短事务重建 tasks/runs、保留 targets/metadata，旧四来源列→config、删除手动成功门槛列；旧恢复不新增 Task。先将残留运行态恢复为 interrupted、等待态取消，再建活动唯一索引，核对外键/完整性/数量，最后 user_version=2 提交。
- [x] **Step 4: 跑兼容与失败测试。** `legacy_json_preserves_schedule_before_normalization` 保留首导入时规则/时区/开关，不能复用原先强制 disabled 的输出；`sqlite_authoritative_over_migrated_json` 不复活旧计划；`upgrade_reopen_is_idempotent`、`wrong_modes_links_and_sidecars_fail_closed`、`unknown_uid_stays_unbound` 全 PASS。运行 `node --test proxmox-backup-store-upgrade.test.mjs proxmox-backup-store.test.mjs proxmox-backup-migration.test.mjs`。
- [x] **Step 5: 提交。** `git commit -m "feat: migrate workflow storage to typed tasks"`。迁移测试只用临时合成库，不打开真实 workflow.sqlite。

## Task 4：Run 接收、持久队列与原子状态转换

**Files:** Create `proxmox-backup-run-store.mjs`, `proxmox-backup-run-store.test.mjs`; Modify `proxmox-backup-store.mjs`, `proxmox-backup-store.test.mjs`；允许在 `proxmox-backup-workflow.mjs` 既有 enable 保存计划处仅透传可信 uid 和 expectedRevision 到 saveSchedule 第三参数，完整工作流改造仍归 Task 9。

**Interfaces:** Consumes Task 3 同一数据库连接；Produces store 方法 `bindExecutionUid(taskId,uid,expectedRevision):Promise<Task>`、`admitRun(request,{now,deadlineAt,configurationKey,executionUid}):Promise<Admission>`、`claimRun(runId,{now}):Promise<Run|null>`、`settleRun(runId,{expectedStates,patch}):Promise<Run>`、`cancelQueued({taskId?,configurationKey?,scheduledOnly?,detail}):Promise<Run[]>`、`listQueuedScheduled():Promise<Run[]>`、`getRun(taskId,runId):Promise<Run>`、`getSettings():Promise<{scheduledConcurrency}>`、`saveSettings({scheduledConcurrency}):Promise<object>`。事务分配 metadata.run_sequence，并原子读/更新 schedule_checkpoint；claim 从同一事务内的 metadata 取当前并发上限，不信任调用方缓存。 既有 `saveSchedule(id,schedule,{executionUid,expectedRevision}={})` 扩展可信服务端第三参数；首次启用绑定身份与保存计划同事务，已有身份不覆盖。首次手动受理/启用先核对绑定前请求版本，再使用绑定后的配置键创建事实，不能把自身绑定误判为请求过期。

- [x] **Step 1: 写失败测试。** `admission_is_idempotent_and_fifo_uses_request_seq`：相同 triggerKey 只一条 Run，回拨 wall clock 不改变 FIFO。`replace_marks_old_stopping_before_new_claim`：旧 running→stopping、新 queued；旧未确认退出时 claim 失败。`concurrent_first_uid_binding_has_one_winner`：绑定后不得切换为后到 UID。

  ```js
  assert.equal(secondAdmission.run.id, firstAdmission.run.id);
  assert.equal(secondAdmission.duplicate, true);
  assert.deepEqual(fifo.map(run=>run.requestSeq), [...fifo.map(run=>run.requestSeq)].sort((a,b)=>a-b));
  assert.equal(await store.claimRun(replacement.id,{now}), null);
  ```
- [x] **Step 2: 运行失败测试。** `node --test proxmox-backup-run-store.test.mjs`，新增原子方法尚未实现，FAIL。
- [x] **Step 3: 实现短事务方法。** 同任务接收合并 skip/replace 判断：skip 写终态 skipped；replace 取消旧 queued、标记旧 running 为 stopping，返回 stopRunIds，由执行器出事务后马上终止。调度与手动接收均使用此入口；重复投递、过期或版本/身份/参数无效不触发替换。新 Run 的 deadline 固定，queued→running 只在配置仍匹配、无同任务 running/stopping 且定时额度可用时提交。只有 schedule 占额，stopping 未退出仍计数；设置严格整数 1–8，默认 2。
- [x] **Step 4: 运行通过测试。** `legacy_null_uid_binds_only_on_explicit_manual_or_enable` 覆盖 UID 0；`native_cannot_write_legacy_origin`、`queued_and_stopping_are_not_pruned`、`stale_completion_does_not_overwrite_success`、`target_edit_cancels_only_old_pending_config`。删除运行中 Task/Run 仍被既有生命周期约束阻止，删除本地记录不触远端。运行本任务及 store/upgrade 测试 PASS。
- [x] **Step 5: 提交。** `git commit -m "feat: persist atomic run admission and scheduled queue"`。

## Task 5：受控进程组、强制停止与崩溃回收

**Files:** Create `native/pb-run.c`, `proxmox-backup-run-process.mjs`, `proxmox-backup-run-process.test.mjs`, `test-fixtures/run-process.mjs`; Modify `scripts/build-native-helper.mjs`, `proxmox-backup-process.mjs`, `proxmox-backup-process.test.mjs`, `proxmox-backup-native-abi.test.mjs`。

**Interfaces:** Produces `createRunProcessManager({stateDir,workerPath,spawn,clock,monotonicNow}={})`，方法 `launch(plan:LaunchPlan):Promise<RunProcessHandle>`、`recover():Promise<{runId,exited}[]>`、`close():Promise<void>`；Handle 为 `{runId,ready:Promise<void>,result:Promise<RunOutcome>,exited:Promise<void>,terminate(reason):Promise<void>}`。terminate 仅在确认整个受控组退出后 resolve；超时或身份异常不伪报退出。

- [x] **Step 1: 写失败测试。** `kill_reaps_worker_cli_and_grandchild` 用合成进程树持续写私有计数文件，terminate 后三个进程均消失且写入停止；`parent_crash_leaves_no_run_process` 杀掉测试管理父进程并验证组退出；`reused_pid_is_not_signalled` 伪造错误 boot/start-time 身份，不能杀无关进程。Linux 下这些测试不得 skip。

  ```js
  await handle.terminate('run_timeout');
  await handle.exited;
  for (const pid of ownedProcessIds) assert.throws(()=>process.kill(pid,0), {code:'ESRCH'});
  assert.equal(unrelatedProcessStillAlive, true);
  ```
- [x] **Step 2: 运行失败测试。** `node scripts/build-native-helper.mjs` 后 `node --test proxmox-backup-run-process.test.mjs proxmox-backup-process.test.mjs`；确认缺 supervisor 行为 FAIL，Mac 的 Linux 专用测试明确 skip。
- [x] **Step 3: 实现 supervisor 与 manager。** pb-run 为 package 账户原生 supervisor，独立于其受控 worker 进程组；使用父死亡通知/私有管道 EOF、受控 pgid 及子进程回收，在父进程失联时强制停止组。IPC/私有 FD 传 LaunchPlan，秘密不进命令行/env/租约文件；0700 执行目录只存 runId、boot ID、PID/start-time/pgid 等非秘密身份，启动登记与退出解除有握手。不能全机按 CLI 文件名扫杀，不能只 kill JS worker。保持 pb-cli 的 0077 和现有 FD3 契约。
- [x] **Step 4: 运行真实退出测试。** 增加 `stop_before_ready_and_exit_before_ack_are_reaped`、`failed_kill_keeps_lease_and_capacity`、`secret_absent_from_cmdline_env_and_lease`；pid 认证、进程组不存在和组内进程回收都确认后才 resolve exited。每次测试 finally 回收自己的进程/目录；运行 Step 2 与 native ABI 测试 PASS，不能把发出 SIGKILL 当成断言。
- [x] **Step 5: 提交。** `git commit -m "feat: supervise and reap run process groups"`。

## Task 6：把实际备份/恢复操作搬入独立 worker

**Files:** Create `proxmox-backup-cli.mjs`, `proxmox-backup-operations.mjs`, `proxmox-backup-run-worker.mjs`, `proxmox-backup-operations.test.mjs`; Modify `proxmox-backup-workflow.mjs`, `proxmox-backup-files.mjs`，以及 `proxmox-backup-run-process.mjs` / `.test.mjs` 的最小私有 runtime 与本 Run 暂存清理接线。新 worker、publication journal 和跨卷硬停回归集中在 `proxmox-backup-operations.test.mjs`，已有 `proxmox-backup-files.test.mjs` 原样运行；旧 workflow fixture / tests 的 typed owner 与异步入口改造归 Task 9，不为文件清单制造无行为变化的编辑。

**Interfaces:** Consumes LaunchPlan 与 Task 5 supervisor 协议；Produces `executeOperation(plan,{shares,signal,remainingMs}):Promise<RunOutcome>`、`runCli(cliPath,args,connection,{credential,signal,remainingMs,json,cwd,monitorPath,tempDir}):Promise<unknown>`。两个接口 options.remainingMs 均为 `()=>number`，从同一个截止读取剩余；LaunchPlan.remainingMs 则是启动时的数值快照。worker 只接收一份私有启动快照，创建当前共享 provider 并逐路径核验 plan.executionUid，不写业务 SQLite；使用既有 `stageSource` / `publishRestore`。 manager 可选可信 `getRuntime(plan)` 在 launch 时提供新鲜 socket/token 与 cliPath；均走既有私有 payload，不继承秘密 env。manager 必须覆盖 runtime.workRoot 为其 stateDir/runs/<runId>.work，0700，只在真实退出或可信旧 boot 后清理；lease 不持久化任意删除路径。Task 7/9 负责传入可信回调，浏览器不能提供该上下文。

- [x] **Step 1: 写失败测试。** `fixed_task_uid_is_used_for_manual_and_schedule` 对两入口记录 shares.resolve/authorize 的 UID；`worker_keeps_original_target_credentials_after_edit` 挂住合成 CLI 后修改 Target，旧 worker 仍只收到启动时秘密；`restore_uses_snapshot_group_not_restore_task_id` 使用不同 owner ID、真实源备份组，保留新目录拒绝覆盖和跨卷发布行为。

  ```js
  assert.deepEqual([...new Set(observedAclUids)], [plan.executionUid]);
  assert.equal(outcome.result.snapshot, plan.config.snapshot);
  assert.equal(publicOutcomeText.includes(syntheticCredential), false);
  assert.ok(cliBudgets[1] < cliBudgets[0]);
  ```
- [x] **Step 2: 运行失败测试。** `node scripts/build-native-helper.mjs`；`node --test proxmox-backup-operations.test.mjs proxmox-backup-files.test.mjs`，确认新 worker 操作入口 FAIL。
- [x] **Step 3: 提取操作链。** 将原 workflow 的 CLI 私有 HOME/XDG/FD3、备份暂存、快照核对、恢复暂存及原子 publish 移到上述小模块，不重写已经验证的路径/链接/跨卷算法。秘密经 manager→supervisor→worker 私有管道后再进 CLI FD3；结果 IPC 只允许 RUN_DETAILS 与非秘密字段。每个 CLI 只拿当前 remainingMs，不重新获得 30 分钟。清理限定本 Run 私有目录；被硬停止的私有暂存由回收流程清理，不能删除用户共享或远端快照。 跨卷 publish 的私有载荷名可由 runId 派生，使用 workRoot 内 0600 非秘密 publication journal 记录 shareId、相对父路径、固定 UID 及父/workspace/payload 的 dev/ino；先持久化 prepared，再持久化完整载荷身份，才复制。完整身份前仅可删除已验证空目录，禁止递归未知内容。回收须重新授权并沿既有 FD walk 校验各级身份，只清本 Run 私有载荷，不扫描 workspace、不碰最终恢复目录。撤权/身份变化时保留 cleanup pending；进程已确认退出仍为 exited=true，可内部返回 cleanupPending，不能仅因后续清理未完成占用执行锁/定时额度。getRuntime 在恢复时须支持只有 runId 的上下文，不依赖当前 Task/Target 或持久化秘密。
- [x] **Step 4: 验证通过。** `acl_revoked_during_stage_fails_current_run`、`staging_cli_verification_share_one_budget`、`published_output_is_not_claimed_rolled_back_after_crash`、`raw_cli_diagnostics_never_leave_worker`；worker 和 CLI 对超过 Node 单次 timer 上限的剩余预算必须在触发时重查并分段重装，剩余为 0 才停止；用可控时钟测试，不把上限截短成产品时长限制。保持已有文件/空间/链接/跨文件系统回归。运行 operations/files/workflow/process 相关测试 PASS；Mac 不能冒称完成 Linux 文件闭环。
- [x] **Step 5: 提交。** `git commit -m "refactor: isolate backup and restore operations in workers"`。

## Task 7：统一执行器、整次预算与仅定时并发

**Files:** Create `proxmox-backup-executor.mjs`, `proxmox-backup-executor.test.mjs`, `test-fixtures/executor.mjs`; Modify `proxmox-backup-errors.mjs`, `proxmox-backup-errors.test.mjs`；允许 `proxmox-backup-store.mjs` / `.test.mjs`、`proxmox-backup-run-store.mjs` / `.test.mjs` 的最小失败受理与 native 恢复延迟，以及 `proxmox-backup-run-process.mjs` / `.test.mjs` 的私有 launch 错误退出证明标记。

**Interfaces:** Consumes Tasks 1、4–6；Produces `createExecutor({store,cronAdapter,processes,shares,clock,monotonicNow})`，方法 `submit(request):Promise<Run>`、`configurationChanged({taskId?,targetId?}):Promise<void>`、`scheduleDisabled(taskId):Promise<void>`、`settingsChanged():Promise<void>`、`recover():Promise<void>`、`stop():Promise<void>`。submit 只等待受理事务和必要版本/身份校验，绝不等待 predecessor.exited 或本次 result；后台完成后再 settleRun。未绑定的无人值守请求失败本次并保留计划。 admitRun 的可信 options 可带 failureDetail（严格非秘密白名单），只形成 failed 终态且不触发 overlap；仅该路径允许未知 executionUid=null，序列/checkpoint/幂等/版本仍原子处理。有效首次 manual 即使预检失败也固定可信发起者，非法/过期请求不绑定。resolveTask 的可信 allowMissingCredential 选项只供失败受理取得 secret:null，不生成可执行计划。 admitRun 可带可信 requestedAt（原始接收 UTC，缺省兼容 now）和 expired（严格布尔，true 仅能强制 expired，不得以 false 绕过 UTC 截止）；now 为受理当前 UTC，原 deadline 保持，预检耗时/UTC 回拨后的 monotonic 耗尽均不得绑定或替换。submit 在任何 await 前捕获接收 UTC/monotonic；独立预检不占全局串行门，门内只做短状态和 store 事务。FIFO 使用已受理 Run 的 requestSeq，不要求未完成预检的请求占等待队列头。createStateStore({deferNativeRecovery:true}) 延迟 native 活动记录恢复，executor 唯一惰性 recover Promise 先确认全部 OS exited，再调用 store.recoverNativeRuns()；submit 等同一恢复结果，cleanupPending 不阻塞已确认退出。Task9 生产必须显式启用该选项并在就绪前 await。launch 错误的私有 error.exited=true 仅表示该 Run 明确无已释放子进程/既有活动 owner 或整组已证明退出；碰撞与无证明错误不能标安全退出，保持 stopping/锁/额度。 processes.launch(plan,{signal,remainingMs}={}) 的私有 signal 与剩余函数只供 manager 控制，不进入 worker JSON；整个启动阶段扣同一预算，在 spawn/A gate 前重查，payload 仅发新鲜数值。无子进程的上下文获取等待可取消；文件登记不得盲 race 后留下写入者与清理竞争；已有 child 取消沿真实退出证明收尾。claiming 是内存阶段，超时先记意图，领取结果回来后按真实 startedAt/状态选择合法终态并禁止过期再 launch。后台 Promise 失败须固定错误收敛，未证明退出仍保留锁。

- [x] **Step 1: 写失败测试。** `manual_bypasses_two_scheduled_slots` 断言两个定时 running 加一个不同 Task 手动 running，总进程 3、定时计数 2；`queue_time_reduces_launch_budget` 用 S=0、N=600000、U=1800000、等待120000，launch.remainingMs=480000；`replace_kills_now_then_waits_for_capacity` 占满定时额度且旧项为手动，立即调用 terminate，确认退出后新项仍 queued，submit 不等待名额。

  ```js
  assert.equal(processHandles.length, 3);
  assert.equal(scheduledRunningCount, 2);
  assert.equal(delayedLaunch.remainingMs, 480000);
  assert.deepEqual(events.slice(0,2), ['old:terminate','new:queued']);
  ```
- [x] **Step 2: 运行失败测试。** `node --test proxmox-backup-executor.test.mjs`；使用可控 clock/monotonic 和进程 Handle fixture，新增行为 FAIL，不用真实睡眠跑 30 分钟。
- [x] **Step 3: 实现执行器。** deadline 取 S+min(U,N-S)，手动未启用计划取接收时刻+U，有计划按包含请求时刻的实际间隔取 min(U,I) 的持续时长，不截到下一自动时刻。接收时立截止、等待项也装超时监控；启动后以同一剩余预算覆盖整链，替换先停旧项后按自身 trigger 重新领取。定时只按 requestSeq FIFO，手动不设新全局额度；同一真实备份组/恢复目的地冲突使用有明确资源键的短时领取，返回 operation_busy，不变成全局串行锁。
- [x] **Step 4: 跑预算及竞态测试。** `clock_rollback_does_not_extend_budget` 采用 UTC 剩余与 monotonic 剩余的较小值；超过 Node 单次 timer 上限时分段装剩余计时，不能改成产品超时上限。补充缺 UID/凭据失败原子记录、不触替换、首次 manual 失败仍固定可信身份、冷启动未确认退出不终结 DB native 状态，以及 launch 安全错误与无证明错误两种锁/额度行为。 增加真实 store claim 完成但返回暂停时到期，以及慢 runtime 获取跨截止时禁止 spawn/释放操作的回归；新增异步边界用例按阶段展开。覆盖 `expired_before_start_does_not_kill_predecessor`、`skip_keeps_old_run`、`complete_vs_timeout_has_one_terminal_result`、`stop_failure_holds_lock_and_quota`、`limit_2_to_1_keeps_running`、`manual_crosses_next_slot_then_uses_overlap_policy`、`disable_cancels_only_unstarted_scheduled`、`different_tasks_do_not_share_global_busy`，Step 2 命令 PASS。
- [x] **Step 5: 提交。** `git commit -m "feat: separate run execution from scheduled concurrency"`。

## Task 8：独立 node-cron 调度进程与热更新

**Files:** Create `proxmox-backup-scheduler.mjs`, `proxmox-backup-scheduler-process.mjs`, `proxmox-backup-scheduler.test.mjs`; Modify `proxmox-backup-scheduler-integration.test.mjs`；Modify `proxmox-backup-cron-adapter.mjs` / `.test.mjs`，在唯一框架注册路径核验并显式设置本任务要求的 delay/overlap/missed-tolerance 选项。

**Interfaces:** Consumes Task 1 adapter、Task 7 submit；Produces `createSchedulerProcess({onTrigger,onError,spawn}):{start(tasks),sync(tasks),stop(),status()}`，tasks 仅含 id/type/schedule/scheduleRevision/execution.timeoutSeconds/checkpoint；消息为 `replace-config`、`trigger`（ExecutionRequest）、`accepted`（triggerKey/runId 或明确拒绝）。接收侧确认来自它实际创建的 IPC 端点，不暴露 HTTP 自动执行入口。

- [x] **Step 1: 写失败测试。** `scheduler_fires_other_tasks_while_worker_is_blocked` 把执行结果 Promise 永久挂起，多个到点消息仍准时提交；`scheduler_callback_does_not_await_execution_or_kill` 断言回调完成时 predecessor.exited/result 仍 pending；`hot_update_destroys_old_registration` 同一 Task 仅一份有效版本对象。

  ```js
  assert.deepEqual(submitted.map(request=>request.taskId), ['task-a','task-b']);
  assert.equal(blockedExecutionSettled, false);
  assert.equal(registrations.filter(reg=>!reg.destroyed&&reg.taskId==='task-a').length, 1);
  assert.equal(JSON.stringify(submitted).includes(syntheticCredential), false);
  ```
- [x] **Step 2: 运行失败测试。** `node --test proxmox-backup-scheduler.test.mjs proxmox-backup-scheduler-integration.test.mjs`，新隔离 IPC 行为 FAIL。
- [x] **Step 3: 实现短调度回调。** fork 内仅注册启用 backup，使用 node-cron，不运行操作或等待执行结果。scheduledAt/triggeredAt 来自框架上下文；N 从同一 adapter 对 S 计算。显式配置 `maxRandomDelay:0`，不借 noOverlap 执行任务级冲突；missedExecutionTolerance 设为足够覆盖本次预算的框架容忍（固定 Number.MAX_SAFE_INTEGER，由框架仍按相邻间隔封顶），执行器以已定 deadline 拒绝过期，不新增 1 秒/60 秒业务阈值。IPC 发送失败明确记非秘密故障，不无限缓存触发，不把旧版本重新注册。
- [x] **Step 4: 验证消费与重启。** `restart_registers_only_future_occurrences`、`replayed_trigger_does_not_replace_itself`、`fold_repeated_hour_each_minute_runs_once`、`wall_clock_rollback_does_not_replay`：checkpoint 使用 UTC 高水位和同一计划版本的当地时刻高水位，不能仅比较“上一个 localKey 是否相等”。保存后 sync 新版本；关闭只 destroy 注册并通知执行器取消未启动自动项。调度子进程退出后管理层报告异常，以有界退避持续重新握手同步未来注册，不补跑宕机时段；不设每 start 仅重启一次的生命周期上限，最多一个重启 timer/child，退避上限30秒，健康稳定后重置，stop 必须取消待重启并防旧回调复活。每端点最多256个短受理在途为私有 IPC 资源边界，非执行并发/持久队列上限；溢出必须以固定 code 与 task/version/occurrence 明确报告，不静默丢弃、改 enabled 或缓存重试。运行 Step 2 命令 PASS。
- [x] **Step 5: 提交。** `git commit -m "feat: dispatch schedules from an isolated cron process"`。

## Task 9：工作流、异步 API 与服务生命周期接线

**Files:** Create `proxmox-backup-query.mjs`, `proxmox-backup-query-worker.mjs`, `proxmox-backup-query.test.mjs`；允许 connection/cli 的必要小范围提取以复用既有查询分类； Modify `proxmox-backup-workflow.mjs`, `proxmox-backup-gateway.mjs`, `proxmox-backup-service.mjs`, `proxmox-backup-run-worker.mjs`, `proxmox-backup-cli.mjs`（复用 CLI 版本白名单解析；需要时新增 `proxmox-backup-cli.test.mjs`）, `test-fixtures/workflow.mjs`, `test-fixtures/state.mjs`（仅旧 fixture 的 typed 输入桥接，不向生产 API 放开 flat 输入）, `proxmox-backup-workflow.test.mjs`, `proxmox-backup-workflow-gateway.test.mjs`, `proxmox-backup-gateway.test.mjs`, `proxmox-backup-lifecycle.test.mjs`, `proxmox-backup-targets-gateway.test.mjs`, `proxmox-backup-state-safety.test.mjs`, `proxmox-backup-targets.test.mjs`, `proxmox-backup-connection.test.mjs`（迁移旧 tick/vault/flat 测试合同及合成入口依赖清单，保留目录/DB身份变化失败关闭、凭据投影/版本/cascade）, `proxmox-backup-scheduler-integration.test.mjs`, `proxmox-backup-executor.mjs` / `.test.mjs`（仅停止时等待已拥有 launch/completion 与 settle/timer 的明确收尾，修复进程退出后才排入 tail 的竞态，不以固定延时或强制 exit 掩盖）, `proxmox-backup-scheduler.mjs` / `.test.mjs`（stop 返回真实 child exit Promise，仍同步停止派发，供 lifecycle 在发出执行停止后等待）；允许 `proxmox-backup-store.mjs` / `.test.mjs`、`proxmox-backup-run-store.mjs` / `.test.mjs`、`proxmox-backup-schedule.mjs` / `.test.mjs` 的最小旧时序兼容清理、skip 历史关联修正，以及 errors 映射补齐。旧时序/凭据门槛测试随实际生产入口迁移，不削弱新记录类型或当前 ACL 校验。

**Read/Run unchanged:** `proxmox-backup-lifecycle.mjs` 的卸载流程继续委托更新后的 service stop；`proxmox-backup-service.test.mjs` 既有精确 gateway 身份、control、socket 与旧日志权限合同原样运行。这里不为文件清单制造无行为变化的改动；Task 11 仍拥有该 service test 的打包入口扩充。

**Existing CLI compatibility gate:** 保留现有 CLI 4.0.11 执行门槛，不能仅在 status 显示 unsupported 而允许直接 API 启动操作。生产完整业务 plan 的可信 runtime 设置私有 `checkCliVersion:true`，由既有 business run-worker 在 executeOperation 前核实版本；与后续 CLI 位于同一 Run supervisor 组，使用 min(2500ms,本 Run 实时剩余预算)，取消/到期必须证明该版本进程及 descendants 退出后才结算/释放。`cli.mjs` 的 readCliVersion 复用固定 argv 和白名单解析，status query-worker 使用同一 helper；不另开业务 version query session。版本不满足时本次 Run 以 cli_unavailable 失败，计划保持启用。query manager runtime 与仅 runId 的回收上下文不依赖当前版本，不加该私有开关，避免递归/阻断安全回收。开关不进入 Task/Run/env/公开 DTO，不能由浏览器或 scheduler 提供。此位置修正整链预算优先于此前 getRuntime 嵌套查询方案。

**Query lifecycle clarification:** 移除全机 CLI 扫杀后，状态版本、目标测试与快照查询也必须由本应用证明回收；复用同一 supervisor / process manager 的独立 query-sessions 私有目录和 query worker，不写业务 Task/Run、不占定时额度、不复制一套进程身份/回收引擎。仅接受可信固定查询种类，结果按现有业务字段解析/白名单输出，秘密走私有 FD；启动/停止也等待该实例真实退出。Task 11 将这两个新增生产模块一并打包。

**Interfaces:** createWorkflow 保持 create/update/targets/runs 等管理方法，新增 `run(uid,taskId,body):Promise<Run>`、`getRun(taskId,runId):Promise<Run>`、`settings()`、`updateSettings(body)`、`previewSchedule({schedule}):Promise<{occurrences:string[]}>`（接收后端当前时间后的三个 UTC 发生点）。`restore(uid,sourceBackupTaskId,body):Promise<{task,run}>` 是创建真实 restore Task 再 submit 的兼容入口，不在源 Task 下产生新 restore Run。`init/stop/close` 依序编排 store、processes、executor、scheduler；删除 tick 与 credentials/authorizeScheduled 双入口依赖。

API 输入明确为：`POST /tasks` 的 body `{name,type,targetId,config,execution?}`；编辑 `/tasks/:id` 的 body `{name,targetId,config,execution?,expectedRevision}`，省略 execution 保留旧值；手动 `/tasks/:id/run` 与兼容 `/backup` 的 body `{expectedRevision}`。已有备份快照恢复 `/tasks/:sourceBackupTaskId/restore` 保持 body `{snapshot,archive,shareId,destination,expectedRevision}`，服务端将 shareId 映射为新 restore config.destinationShareId。重试则调用新 restore Task 的 `/run`；不再次调用源备份 Task 的 `/restore` 来冒充同 Task 重试。所有路径均在现有 PB_PREFIX+'/api' 下。

- [x] **Step 1: 写失败测试。** `accepted_manual_run_survives_http_disconnect` 返回前阻塞 worker，断言 HTTP 202 已收到且关闭页面不取消 Run；`restore_submission_creates_typed_owner` 断言返回新 restore Task 和其 Run、源 Task 历史未新增恢复；`enable_legacy_task_binds_current_trusted_uid_once`、`admin_b_triggers_task_as_uid_a`，CSRF 和可信网关头仍必须通过。

  ```js
  assert.equal(response.status, 202);
  assert.equal(response.body.run.taskId, response.body.task.id);
  assert.equal(response.body.task.type, 'restore');
  assert.notEqual(response.body.task.id, sourceBackupTask.id);
  assert.equal(workerAbortedAfterClientClose, false);
  ```
- [x] **Step 2: 运行失败测试。** `node --test proxmox-backup-workflow-gateway.test.mjs proxmox-backup-gateway.test.mjs proxmox-backup-service.test.mjs`；新增异步受理/通用归属断言 FAIL。
- [x] **Step 3: 接线 API 与权限。** 新 `POST /api/tasks/:id/run`→202 `{run}`、`GET /api/tasks/:id/runs/:runId`→`{run}`、`GET/POST /api/settings`→`{scheduledConcurrency}`、`POST /api/scheduling/preview`（body `{schedule}`）→`{occurrences}`；预览复用 adapter，不绑定 UID、不创建 Run。现有 `/backup` 路径保留为 backup run 受理，`/restore`→202 `{task,run}`，snapshots 继续查询返回；计划保存 body 为 `{expectedRevision,schedule}`，新建/编辑使用 Task/config/execution。移除全局 exclusive/busy，仅保留短管理事务；目标测试/快照查询不占定时额度，也不阻塞调度。已接收执行不继承 HTTP res.close 的 abort；查询或未受理请求仍可取消。
- [x] **Step 4: 接线生命周期并验证。** start 先迁移、核对并回收受控进程、终结遗留项，再启动调度和监听就绪；停服务先拒绝新的手动/自动受理并停止派发，再停止/确认全部本应用执行组，最后关库；关闭单个 schedule 与停整个服务不能混用。替换当前 service 按全部 CLI 路径扫杀的逻辑，保持 control.sqlite、pidfile、Socket0600 及 package 用户。自动/手动共用 shares 当前 ACL；只查证已有账号生命周期 API 能力，不凭空新增禁用/UID 复用的产品规则。运行本任务测试及 `node --test proxmox-backup-workflow.test.mjs proxmox-backup-lifecycle.test.mjs` PASS。
- [x] **Step 5: 提交。** `git commit -m "feat: expose asynchronous task runs and scheduling settings"`。

## Task 10：接入真实任务、定时配置及执行记录 UI

**Files:** Create `src/proxmox-backup-schedule-form.jsx`, `src/proxmox-backup-execution-form.jsx`, `src/proxmox-backup-scheduling-settings.jsx`, `proxmox-backup-scheduling-ui.test.mjs`；需要时新增共享 `test-fixtures/dom.mjs`；Modify `package.json`, `package-lock.json`（仅精确 devDependency `happy-dom:21.0.4`，可信本地 DOM 事件测试，不进入生产包或应用 runtime imports）；Modify `proxmox-backup-store.mjs` / `.test.mjs`（仅派生只读 publicTask.activeRuns，无新持久化/写库/endpoint）；Modify `src/proxmox-backup-app.jsx`, `src/proxmox-backup-app.css`, `src/proxmox-backup-panels.jsx`, `src/proxmox-backup-targets.jsx`（仅移除旧关闭计划/手动成功说明、typed 关联 Task 展示和保持编辑起始 revision 的集成）, `src/proxmox-backup-ui.jsx`, `src/proxmox-backup-ui-state.mjs`, `src/proxmox-backup-workflow-api.mjs`, `src/proxmox-backup-automation.jsx`, `src/proxmox-backup-workflow.jsx`, `proxmox-backup-app-ui.test.mjs`, `proxmox-backup-automation-ui.test.mjs`, `proxmox-backup-workflow-ui.test.mjs`。

**Active read model:** `publicTask.activeRuns` 从已有 runRows 筛选持久态 queued/running/stopping，返回已有脱敏 Run DTO；包括旧配置仍运行的记录，不能只看最新 skipped 或当前 configurationKey。它只派生读取，不写 Task/DB、不改变 taskExpected/executionKey、不新增 endpoint。UI 全局手动/定时/等待计数使用该 Task 列表投影，选中任务历史按需拉取，避免每轮对所有 Task 分别请求 runs。持久态没有 starting，不把执行器内存 phase 发明为新 Run 状态。

**DOM test scope:** 现有仓库只有 React SSR 静态测试，没有 DOM fixture/dependency；精确开发依赖 Happy DOM 支持真实组件挂载/事件提交断言。测试禁用自动脚本求值和外部资源加载，显式 unmount/window.close 并还原 globals；它不是实际浏览器验收。Node 22.13 与当前22均须核验，Task12仍运行真实浏览器。包构建 npm ci --omit=dev 不安装该依赖。[官方21.0.4元数据](https://raw.githubusercontent.com/capricorn86/happy-dom/v21.0.4/packages/happy-dom/package.json) 的 engines 为 >=20。

**Interfaces:** `ScheduleForm({task,disabled,onSave,onCancel})` 提交 Schedule；`ExecutionForm({task,disabled,onSave,onCancel})` 提交 ExecutionConfig；`SchedulingSettings({settings,onSave,disabled})` 提交 `{scheduledConcurrency}`。workflowRequest 保持签名并支持 202；UI 按 getRun/runs 刷新，不用前端定时触发备份。旧备用页面统一消费新数据或委托上述组件，不留另一套“只支持每日 / 定时不可用”逻辑。

- [x] **Step 1: 写失败测试。** `schedule_forms_emit_daily_weekly_monthly_or_raw_cron` 断言 monthDay=last/31、weekDays 和原始 6 段式；`timezone_defaults_to_browser_only_for_new_config` 不覆盖既有计划时区；`accepted_run_allows_other_manual_tasks` 不因一个 Run 正在执行全局锁死 UI；`restore_retry_uses_restore_task_id` 断言新 Run 沿用 restore Task，旧历史没有直接重跑按钮。

  ```js
  assert.equal(submittedSchedule.simple.monthDay, 'last');
  assert.equal(submittedSchedule.timeZone, 'Europe/Berlin');
  assert.equal(submittedExecution.timeoutSeconds, 1800);
  assert.equal(otherTaskRunButton.disabled, false);
  ```
- [x] **Step 2: 运行失败测试。** `node --test proxmox-backup-scheduling-ui.test.mjs proxmox-backup-app-ui.test.mjs proxmox-backup-automation-ui.test.mjs`，新组件/状态断言 FAIL。
- [x] **Step 3: 按批准 demo 接入。** 任务显示 backup/restore，详情有概览、定时设置（仅 backup）、执行设置、执行记录；30 分钟默认、skip/replace、固定 UID 只读、定时并发 1–8。Cron 语法错误由后端框架返回，前端不增自制 parser；预览时间由同一后端 adapter 给出，不造下一时刻。展示 scheduled/triggered/requested/started/deadline 的真实值，未开始显示“—”。执行状态用新枚举及中文原因，不把 HTTP 202 显示为成功完成。
- [x] **Step 4: 验证版本/权限/交互。** 保持脏草稿确认、目标/共享撤权处理和旧历史查看；依据服务端 Task 固定身份的执行检查解释结果，不用当前点击者 shares 列表偷偷替换执行 UID。Task 编辑、Target 编辑、计划启停与长 Run 同时存在时不误取消活动项，手动/定时计数分开。运行 Step 2、`node --test proxmox-backup-workflow-ui.test.mjs` 和 `npm run build` PASS，后续 Task 12 在真实构建页面验证 320px/1024px、键盘、HTTP/HTTPS。
- [x] **Step 5: 提交。** `git commit -m "feat: add typed task scheduling and run controls"`。

## Task 11：实际 FPK 包含调度、worker、supervisor 与许可

**Files:** Create `scripts/check-proxmox-backup-packaged-runtime.mjs`；Modify `scripts/build-proxmox-backup-fpk.sh`, `scripts/check-proxmox-backup-fpk.py`, `scripts/check-proxmox-backup-fpk.test.mjs`, `scripts/check-integrated-fpk.sh`。Read/Run unchanged：`packages/proxmox-backup/cmd/main`（已有 umask077 后 exec 更新后的 service controller）, `proxmox-backup-service.test.mjs`（既有控制/身份/Socket/日志合同；实际抽包启动由新 runtime 脚本验收）。

**Interfaces:** 沿用 `bash scripts/build-proxmox-backup-fpk.sh /absolute/path/to/fnpack OUTPUT_DIR`、`bash scripts/check-integrated-fpk.sh TEST_FPK`；新增 `node scripts/check-proxmox-backup-packaged-runtime.mjs SERVER_DIR` 从实际抽包目录验证生产导入、依赖隔离、cron/native/service 合同。旧 browser 脚本仍用 tick/vault/同步200，更新由 Task12 负责；Task11 可显式 `PB_PACKAGE_ONLY=1` 运行仅包验证并明确浏览器尚未验证，默认 integrated 继续要求浏览器。Task12须恢复/验证默认完整 HTTP/HTTPS 链，最终 CI 不设置该只验证包的开关。只扩充包内文件/许可及可执行 ABI 验证，不更改真实 package 身份、端口/Socket、安装权限或版本发布策略。

- [x] **Step 1: 写失败测试。** `fpk_contains_every_scheduler_worker_module` 断言源模块集合完整；`fpk_contains_linux_pb_run_and_node_cron_isc` 检查 helper 是 Linux x86-64、0700、依赖精确版本与许可文本，不能用源码工作区 node_modules 补包内缺失。

  ```js
  assert.equal(packagedCronVersion, '4.6.0');
  assert.equal(packagedHelperMode & 0o777, 0o700);
  assert.equal(packagedHelperMachine, 'x86-64');
  assert.equal(packagedCronLicense, 'ISC');
  ```
- [x] **Step 2: 运行失败测试。** `node --test scripts/check-proxmox-backup-fpk.test.mjs`；当前复制清单缺新模块/helper 应 FAIL。
- [x] **Step 3: 更新构建和抽包检查。** 显式列入 Task 1–9 新模块、bin/pb-run、`server/licenses/node-cron-ISC.txt`，许可从精确锁定的已安装包复制；保持 npm ci --omit=dev。包内 package.json 被现有脚本删除后仍验证 .mjs/依赖导入可用。service main 继续以 package 用户控制私有服务，启动/停止调用新的统一 lifecycle；不得保留旧 tick 或另一份独立定时 vault。早期 vault 若仍作为独立模块保留测试，生产不得调用它或删除用户文件。
- [x] **Step 4: 验证真实测试包。** Linux 下用已有官方 fnpack 构建到私有临时输出目录，运行现有抽包检查；确认新模块、node-cron 内部适配契约、native helper 都从抽出的 app/server 加载并 PASS。本任务不增加手工版本号、不签名、不推送或发布。
- [x] **Step 5: 提交。** `git commit -m "build: package scheduler workers and run supervisor"`。

## Task 12：跨进程、构建 UI 与升级闭环验收

**Files:** Create `scripts/check-proxmox-backup-scheduling.mjs`, `docs/application-scheduling-acceptance.md`; Modify `scripts/check-proxmox-backup-workflow-browser.mjs`, `.github/workflows/ci.yml`, `README.md`，以及本计划和已批准的 scheduling design/data-model/schema-v2-draft 文档（只更新实现/隔离验收状态与实际模型一致性，不改已确认产品决策）；Modify `scripts/check-proxmox-backup-packaged-runtime.mjs`（修复已审查的 URL.pathname 对空格/中文路径编码错误，使用 fileURLToPath）。必要时只修改本任务测出问题所属文件，不借验收扩产品范围。

**Interfaces:** 新命令 `node scripts/check-proxmox-backup-scheduling.mjs SERVER_DIR`；SERVER_DIR 为源码根或抽包 app/server，所有测试目标/源文件/数据库/进程都是脚本创建的合成数据。浏览器工具沿用 `PB_PLAYWRIGHT_MODULE`，支持已有 HTTP/HTTPS 参数。

- [x] **Step 1: 编写端到端失败用例。** `upgrade_then_schedule_backup_and_manual_restore` 从 v1 合成库升级，真实 node-cron 秒级触发、合成 CLI 备份、快照核对、独立 restore Task 恢复后逐文件摘要一致；`stop_or_crash_reaps_all_owned_processes` 杀掉合成网关，重启不重试/不补跑且旧进程全部消失；`manual_and_fifo_replace_share_budget` 在实际进程中复现额度、立即替换和等待过期。秒级规则只用于测试，不触真实 PBS。

  ```js
  assert.deepEqual(restoredFileDigests, sourceFileDigests);
  assert.equal(restoredRun.taskId, restoreTask.id);
  assert.equal(remainingOwnedProcesses.length, 0);
  assert.deepEqual(restartedRuns.filter(run=>run.triggerKey===missedTriggerKey), []);
  ```
- [x] **Step 2: 单独运行并确认验证有效。** `node scripts/check-proxmox-backup-scheduling.mjs "$PWD"`；临时注入未回收进程/错误截止的 fixture，脚本必须非零退出，再移除注入。测试 finally 限定清理自己的目录/进程，不要求真实 NAS 凭据。
- [x] **Step 3: 更新 CI 与构建浏览器闭环。** 继续 Node 22.13.0 / 22 矩阵、Linux 非 root 文件验收。新增脚本对源码与实际抽包各跑一次；浏览器场景验证简单/高级保存、月末/时区、202 状态刷新、固定 UID、restore Task、新旧历史、调低上限、手动额度外执行和草稿编辑。用可控引擎时钟测试 DST，不修改宿主时区/系统时钟，不把源码静态字符串测试当成浏览器验证。
- [x] **Step 4: 运行最终检查并记录证据。** `npm test`、`npm run build`、新 scheduling 脚本、既有 HTTP/HTTPS/跨卷浏览器脚本、测试 FPK 抽包验收均 PASS；`git diff --check` 无输出。验收文档记录版本、命令、真实 PASS/SKIP、迁移回滚与历史数量核对、进程回收证据和未测 NAS 范围。README 说明设置、同任务策略、超时从计划/请求起算、重启不补跑及升级后不支持旧版写 v2。
- [x] **Step 5: 提交并交付。** `git commit -m "test: verify scheduling migration and execution lifecycle"`。报告工作树状态与剩余真实环境验收边界；未经明确指令不推送、创建 Release、安装 NAS 或操作真实 PBS。

## 实施前已核对的技术依据

- 实施前 `proxmox-backup-store.mjs` user_version=1；`proxmox-backup-history.mjs` 允许旧 system 来源且按 owner Task ID 校验 snapshot；`proxmox-backup-migration.mjs` 会强制关闭 schedule；gateway 主入口每 10 秒 tick，workflow 有全局 busy，service 会按同账户 CLI 路径扫描。这些都在对应任务中显式替换或兼容。
- [node-cron 4.6.0 包元数据](https://github.com/node-cron/node-cron/blob/v4.6.0/package.json)确认精确版本、Node >=20、ISC，以及仅根导出和打包 dist；本项目最低 Node 22.13 不因此降低。
- [4.6.0 inline task](https://github.com/node-cron/node-cron/blob/v4.6.0/src/tasks/inline-scheduled-task.ts)核对了 timeMatcher 及公开预览起点的差异；[TimeMatcher](https://github.com/node-cron/node-cron/blob/v4.6.0/src/time/time-matcher.ts)核对任意日期的下一匹配；计划要求对真实 npm 包补契约测试，不把源码检查当成最低运行时已验收。
- [node-cron 变更记录](https://github.com/node-cron/node-cron/blob/v4.6.0/CHANGELOG.md)与[框架 runner](https://github.com/node-cron/node-cron/blob/v4.6.0/src/scheduler/runner.ts)用于核对月底、迟到容忍与回调边界；应用仍负责持久化去重、预算和真实操作进程退出。
- 运行环境与发布基线取自 `/Users/timandes/Documents/LLMKB/records/fnos-proxmox-backup-v010-release-20261211.md` 及仓库 CI；知识记录不作为生产操作授权。

## 自检与执行交接

本计划已完成 Tasks 1–12 的实施和各任务独立复审；完整设计第 1–11 节及 Review Focus 五类输入均已有对应实现与行为验证。源码与官方测试 FPK 的隔离验收、准确 PASS/SKIP、校验值和未验真实环境边界见 docs/application-scheduling-acceptance.md。各任务复选框记录已完成工作；最终整分支交叉审阅在任务复审后进行，不能据此声称生产部署或真实 PBS 互通已经验证。

本轮已采用 **Subagent-driven** 执行：在仓库内独立 worktree 顺序实施，每任务完成后独立审阅并修复，最后进行整分支审阅。原始方案比较和实施前技术依据保留为历史背景；当前交付为本地实现分支与隔离测试包，未推送、发布或安装真实 NAS 应用。
