# 应用调度隔离验收

## 随机外层恢复工作区修订（0.2.3）

用户已明确确认：外层工作区每次随机创建，清理清单和重启清理同步调整；验证通过后正常提交、合并 main、推送，保留历史且当前 HEAD 文件保持脱敏。源码修复为 `840eb8d`，版本统一为 0.2.3。本轮在独立 Linux 目录验证源码与实际 FPK，没有升级现用 NAS 应用；下节 0.2.2 的安装与真实 PBS 结果继续作为历史证据。

- 原生 helper 使用 `mkdtemp` 在固定的目标父目录 FD 下创建 `.proxmox-backup-restore-XXXXXX`，每次独立分配，不采用既有固定容器。helper 回传受限 basename，Node 核对名称、所有者、权限和目录身份，并继续固定 FD 操作。
- 新清理清单使用 `version: 2`，记录实际 `workspaceName`、Run、共享、执行 UID 和目录身份；创建载荷及复制内容前先持久化清单。重启重新检查当前授权及所有相关目录身份，仅递归清理匹配的本 Run 载荷，再删除匹配的空随机容器。
- 无版本的旧清单继续按原固定容器规则清理，保留旧容器与其他内容。非法名称、未知版本、权限撤销、替换目录及未知内容均不强行删除；工作区已正常删除时清理可幂等完成。
- 随机分配减少固定名字预占和复用问题，不宣称 mkdir/open 原子来源证明。若在分配随机目录后、首份清单落盘前立即崩溃，可能留下空目录；复制内容从清单落盘后才开始，恢复不会扫描并删除身份不明的随机目录。

新增 8 项行为回归：旧实现 5 项因缺失新行为而有效失败，其余 3 项确认保守边界；修改后 8/8 PASS。受影响文件/操作/进程测试 98 项中 97 PASS、1 非 Linux 分支 SKIP，包含真实 fnOS ACL 合成回归及真实强杀后的清单回收。官方 fnpack 构建完整 484 项：479 PASS、5 条件 SKIP、0 FAIL。

官方未签名测试包 `proxmox-backup-0.2.3-unsigned.fpk` 为 2,367,933 字节，SHA-256 `3a33f669c69daf2873e5e8c921976aad0f1da78c11894ec07babaddf30465865`。来源的 9 个变更文件逐项 SHA-256 与提交一致。原始证据仅在 Git 忽略的 `.superpowers/evidence/2026-12-20-random-workspace/` 保存。

| 本次实际包验证 | 结果 |
| --- | --- |
| current Node 22.23.5，DEFAULT 抽包 | runtime、66/66、调度/执行闭环、HTTPS/HTTP/HTTP 跨卷三种真实浏览器均 PASS |
| minimum Node 22.13.0，DEFAULT 抽包 | runtime、66/66、调度/执行闭环、三种真实浏览器均 PASS |
| 实际包原生 helper 的真实 fnOS ACL 目录聚焦 | 两个 Node 各 1/1 PASS，无 SKIP；正常删除本次随机容器 |
| 源码与产物一致性 | 9 个来源变更文件与 `840eb8d` 相同，FPK 下载摘要匹配 |

同一补充审查席位按用户更新后的方案复审 `d85053c..840eb8d` 及实际包测试入口，未发现新的 Critical、Important 或 Minor，实际包验证完成后可合并。创建后被更名的一般边界按已确认方案记录；本轮没有重新安装应用；实际包测试已结束；全仓公开检查单独见 [公开检查记录](publication-review-2026-12-20.md)。没有将这四项范围限制静默视为已验证。

### 合并后的 CI 兼容性修订

正常合并 `cf04309` 后，[首次远端检查](https://github.com/Timandes/fnos-proxmox-backup/actions/runs/50590378870) 在源码测试阶段失败，不能视为通过：两个 Node 版本均发现监管器 glibc ABI 高于既有 helper，最低 Node 版本另有恢复目标互斥测试过早读取状态。

- 使用官方 Ubuntu `libc6-dev 2.39` 头文件隔离编译，确认旧监管器引用 `__isoc23_strtol` 和 `__isoc23_fscanf`。改为检查整数溢出的十进制 PID 解析后，两项引用消失，新头文件编译结果可链接既有 glibc；原 ABI 上限断言保留，并输出具体版本。
- 非法 PID 回归在旧代码上有效失败，修复后通过。真实进程组、收养后代回收及执行器聚焦回归共 68/68 PASS。停止前的 pidfd、boot ID、进程启动时间核验保持不变。
- 受控延迟终态写入能复现旧测试读到 `queued`、`detail` 为空的问题；修订后的测试明确验证先返回收据，再等待 `failed / operation_busy` 持久化，没有改变执行器生产逻辑。
- 同一审查席位复核本次四文件差异，未发现 Critical、Important 或 Minor。后续实际包和远端检查独立记录，保留首次失败日志。

修订后官方构建源码测试 485 项：480 PASS、5 条件 SKIP、0 FAIL。重新生成的 0.2.3 未签名包为 2,366,986 字节，SHA-256 `5b6ba4c6834b049897e7a0d722c48f5c5598855f8e9c1813bba5e146a72c9ef0`；此前摘要对应前一构建，不能混用。

新包在 Node 22.23.5 和 22.13.0 分别完成 DEFAULT 抽包验收：runtime、67/67 测试（无 SKIP）、真实调度/进程闭环，以及 HTTPS、HTTP、HTTP 跨卷三种浏览器均 PASS。77 个后端模块、原生源码及打包入口的摘要与提交工作树一致。没有补入生产模块、重新安装现用应用或连接真实 PBS。

后续 [CI 检查](https://github.com/Timandes/fnos-proxmox-backup/actions/runs/50591837690) 的最低 Node 作业又暴露重启清理测试的时序假设：目录已空，但最后目录同步及 Run 清理占用尚未释放，立即复用测试 Run ID 被正确拒绝。受控 `fsync` 门闩可稳定复现。测试现在先断言清理未完必须拒绝启动，再有界等待同一 Run 可重新启动；只重试精确的 `Run cleanup is pending`，其他错误立即失败。相关恢复测试同步调整，双 Node 的进程回归各 32/32 PASS，补充复审无 Critical、Important 或 Minor。本轮仅修订测试及记录，生产包仍为上述 `5b6ba4c6…` 构建。

修订测试后的最低 Node 完整源码回归为 479 PASS、6 条件 SKIP、0 FAIL（本轮未设置真实 fnOS ACL 测试目录）；双 Node 的实际包 runtime、67/67 测试及调度闭环再次 PASS。此次使用 `PB_PACKAGE_ONLY=1`，未重复浏览器部分；同一生产包的双 Node 三种浏览器结果见上一轮完整验收。

## 2026-12-20 真机安装、迁移与真实 PBS 验收

当前安装为手动版 **0.2.2**，生产修复提交 `fa3a3e9`，分支 `feature/application-scheduling-implementation`。0.2.0 真机验收暴露两处恢复问题，因此依次正常更新到 0.2.1、0.2.2；没有推送、合并、签名或发布。本节是最新真机结果，下方旧整分支记录仅代表当时的源码/合成包验收。

### 升级路径与数据保护

只读确认验收设备为 fnOS `1.2.0800`、Linux x86-64、应用中心版 `0.1.0`；当时实际库只有 **1 Target、0 Task、0 Run**，不能用旧知识库的 0.3.x 开发验收编号推断现场版本。普通手动覆盖被平台明确拒绝，提示先卸载应用中心版。用户随后明确批准：核验独立备份，卸载应用中心版，安装手动版 0.2.0，恢复并核对原目标及凭据，再继续隔离验收。

卸载前通过 SQLite online backup 制作完整一致副本，核对每张业务表、integrity/FK、原目标及凭据，另存第二份到应用目录以外。两份原始备份最终摘要仍为 `799eb0f8481faf330bb287d381d01031a3d9263fa8e0699ce5b6134d74ad1ba4`；数据库没有下载到本机。恢复时先正常停用新应用，向既有空数据库恢复，保留应用账户 UID/GID 和文件 0600，然后正常启用并完成真实 v1→v2 迁移。原 Target 的 ID、配置、凭据和指纹逐字段完全一致，真实 PBS 连接成功。

后续 0.2.0→0.2.1→0.2.2 均为正常手动更新，没有再次卸载；每次先做一致备份，更新后所有业务表与升级前精确相同。0.2.2 的 41 个实际部署非依赖生产文件/资产逐字节匹配同一 FPK。最后停启应用后再次核对原 Target 全部字段及凭据一致，连接 PBS 成功。

### 真实隔离范围

- 普通 SSH 用户；仅应用本身使用其安装账户身份。未 sudo、改系统配置、重启 NAS 或操作其他应用。
- 唯一获授予应用的用户目录为两个卷上的独立合成测试根；具体真实绝对路径保留在本地知识库和私有验收证据中。
- 原始独立恢复副本另存于应用目录和上述授权根以外的私有恢复目录，没有把该目录授权给应用。fnOS Windows ACL 目录的 POSIX 位可能显示 0000，不能误记为 0700。
- 初始源数据含 69 个普通文件、1,049,367 字节，包含空文件、中文、长文件名、嵌套目录和二进制内容。另建 64 MiB 合成文件，仅用于观察并发；没有改初始 69 个源文件。
- 初始合成符号链接按产品既有规则被拒绝，负例记录保留；仅将该测试链接移至同一测试根的 `unsupported-fixtures/`，随后备份上述 69 个普通文件。没有放宽链接策略。
- PBS 只写入本次三个新建 Task 的独立 `host/gui-<Task ID>` 组，保留测试快照和记录供复核；没有执行 forget/delete，也没有修改 PBS 证书、ACL、命名空间或原有组。

| 测试备份 Task | 新测试备份组 |
| --- | --- |
| `<backup-a-id>` | `host/gui-<backup-a-id>` |
| `<backup-b-id>` | `host/gui-<backup-b-id>` |
| `<backup-c-id>` | `host/gui-<backup-c-id>` |

下表中的 Task/Run/备份组标识均为匿名别名；精确映射只保存在本地私有证据中。

### 实际安装应用的结果

| 验收项 | 结果与证据 |
| --- | --- |
| 保存凭据、真实备份及快照归档 | PASS；复用原 Target，首个成功快照为 `host/gui-<backup-a-id>/2026-12-20T03:16:42Z`，归档 `data.pxar` |
| 同卷恢复 | PASS；Run `<same-restore-run-id>`，源/目标设备号均 64769，69 个文件逐一 SHA-256 匹配初始清单 |
| 跨卷恢复 | PASS；独立 restore Task `<cross-restore-task-id>`，Run `<cross-restore-run-id>`，目标设备号 64768；69 个文件摘要一致 |
| 已有目标拒绝覆盖 | PASS；Run `<existing-target-run-id>` 为 `failed/target_exists`，原源和已恢复文件保持初始摘要 |
| 工作区收尾 | PASS；两个目标侧工作区属于应用账户、权限 0700，最终均为空；执行和查询 lease 目录也均为空 |
| 无应用页面时后端定时 | PASS；关闭应用页面后，03:49:00/03:49:30 UTC 两周期均成功；`triggeredAt-scheduledAt` 分别 16/27 ms。两次有效截止均为下一周期，不能据此承诺最大调度误差 |
| 超时强制停止 | PASS；Run `<timeout-run-id>`，一秒预算到期后为 `timed_out/cli_timeout`，终结时刻为截止后 36 ms；最终无该 Run 的 lease 或活动执行 |
| 同 Task 的 skip | PASS；Run `<skipped-run-id>` 未启动，记录 `skipped/operation_busy`；原 Run 成功 |
| 同 Task 的 replace | PASS；旧 Run `<replaced-run-id>` 于 03:50:27.486 取消，后继 `<replacement-run-id>` 于 27.504 启动并成功，未重叠执行 |
| 定时并发与 FIFO | PASS；上限临时设为 1，03:53:00 三项请求序号 15/16/17 按序启动，前项结束后下一项才开始。第三项因夹具权限拒绝，但没有打乱队列 |
| 手动在定时额度之外执行 | PASS；03:54:30 定时运行 1、等待 2 时，手动恢复于 30.280 启动，与定时 Run 重叠；手动恢复最终按预期 `target_exists`，该负例仍证明执行实际启动 |
| 等待计入本次预算 | PASS；Run `<expired-run-id>` 在等待一秒后 `expired/schedule_missed`，`startedAt=null`，没有启动 CLI |
| 手动和定时使用相同 Task UID 与授权规则 | PASS；所有本次 Task 固定任务创建者 UID。临时撤销仅测试根授权后，手动和多个定时周期均 `failed/authorization_required`、未启动；计划保持启用，恢复同范围授权后下周期成功 |
| 正常停启与持久化 | PASS；先关所有测试计划、确认无活动执行，再通过应用中心正常停启本应用。旧网关退出，新 PID 不同，34 条执行记录不变，数据库完整性/FK正常，目标及凭据一致 |

最终保留 **1 Target、5 个测试 Task、34 条 Run**；全部测试计划关闭、并发恢复默认 2、超时恢复默认 1800 秒、冲突策略为 skip。没有进行整机重启或生产故障注入。

### 真机发现的修复及验证

1. **同设备号仍返回 EXDEV**：实际 app 私有区与用户目录都是设备 64769，合成目录直接 rename 仍返回 errno 18；0.2.0 首次恢复因此失败。0.2.1 仅在明确 `cross_filesystem` 结果后复用既有目标侧私有工作区、不覆盖原子发布、重新授权和同一超时预算。三个聚焦回归有效 RED→GREEN，覆盖成功、目标竞争和撤权；没有采用普通 rename 或直接写共享目录的回退。
2. **Windows ACL 与新工作区权限位**：0.2.1 的 mkdir0700 在实际 fnOS 用户目录下呈现 0000，原严格校验拒绝恢复。0.2.2 在 mkdir 成功分支，核对打开 FD 的 UID/设备及当前目录项 inode 后，对 FD 显式 fchmod0700；正常 EEXIST 分支仍拒绝不合规权限。真实 fnOS 测试目录回归有效 RED→GREEN，使用实际应用账户恢复也成功。上次失败留下的已知空测试工作区按 UID/设备/inode/空内容核对后仅 rmdir，没有自动修改已有工作区。
3. **恢复后的 UI 导航**：恢复受理后选中新 restore Task 的运行记录，从 restore 导航快照时选择其关联 backup。两项 DOM 回归有效 RED→GREEN，并由实际 UI 验证。

首个 64 MiB 并发夹具主动 chmod0700/0600，导致 fnOS 排除继承的应用授权，被正确拒绝。新夹具保留原生继承权限后成功。第一次 0.2.2 抽包浏览器验收因自建截图目录为 0600 而失败，修正仅该私有测试目录为 0700 后通过；保留失败日志，没有把夹具或输出目录失败记作产品通过。

| 最终产物检查 | 结果 |
| --- | --- |
| 0.2.2 官方 fnpack 构建内部完整测试，Node 22.23.5 | 476 条：471 PASS、5 条件 SKIP、0 FAIL；设置 `PB_TRIMACL_TEST_ROOT` 执行了真实 fnOS ACL 回归 |
| 最低 Node 22.13.0，新 native 聚焦回归 | 4/4 PASS，包括实际 TrimACL 和同设备 EXDEV；没有跳过 |
| 0.2.2 current DEFAULT 实际 FPK | runtime、58/58、独立调度/执行链及 HTTPS/HTTP/HTTP 跨卷三种浏览器均 PASS |
| 0.2.2 minimum 实际 FPK | `PB_PACKAGE_ONLY=1`：runtime、58/58、实际调度/文件/进程闭环 PASS；本次 minimum 未重跑浏览器 |
| 0.2.1 current/minimum DEFAULT 实际 FPK | 两者均完成 runtime、58/58、调度及三种浏览器 PASS，属于前一修订产物的证据 |
| 0.2.1→0.2.2 app.tgz 文件差异 | 无增删，只有 `server/bin/pb-publish` 字节变化，前端及其他生产模块未变 |

五个条件 SKIP 仍为两个非 Linux 分支、两个需隔离 root 的挂载场景和一个独立 UID 文件读取探测。没有借普通用户或同 UID 的结果宣称这些权限边界已实测。

最终未签名 FPK：`proxmox-backup-0.2.2-unsigned.fpk`，2,367,028 字节，SHA-256 `5e058510622bfd4d1b3d24f7a611a61a015f06188bc7d30aacb2a7425e61e2ca`。本机忽略证据目录 `.superpowers/evidence/2026-12-19-application-scheduling/nas11-20261220/` 保存三个修订 FPK、原始日志及公开 JSON。公开归档共 43 项（含 42 项内容的逐文件摘要清单），SHA-256 `22ae78ee40fc8b07fa362bc361f4d00708aadc7db1e333d9c4f2b7f65652903d`，本机逐文件复核一致；没有包含数据库或真实凭据。

### 覆盖限制与补充审查状态

- 实际旧库没有 Task/Run，因此旧恢复历史保留、缺 UID 首次绑定和参数不完整迁移由隔离合成 v1 测试证明，不能写成真实旧任务迁移实测。
- 实际应用只做正常停启；强杀后回收、不补跑及不完整身份租约再次崩溃时保守拒绝启动，由实际 FPK 的隔离执行链验证，没有对安装应用或整台 NAS 注入崩溃。
- 未变更真实账号以验证删除、禁用或 UID 复用；未用 root 测试挂载和独立 OS UID 读取。真实 PBS 本轮复用了原密码凭据，未新建 Token 或逐一测试其他认证组合。
- **0.2.2 修订前的历史审查**结论为 With fixes：1 Important、0 Critical、0 Minor。mkdir 成功到 open 之间若被换入同应用 UID 的已有目录，后续 FD/目录项一致不等于已证明它就是本次 mkdir 的 inode，可能改变旧目录权限。没有发现由此读取凭据或覆盖最终恢复目标的证据；用户后来确认的随机工作区方案、补充复审和新验证见文首，不能把旧测试称作绝对来源身份的证明。

## 历史：最终整分支修复验收

最新实现提交为 `984566425bb86936b706057937a66ba591456e25`，基于最终审查基线 `68e50e33d428e8c45a29f8fa60f40da0043d22be`。88 个源码/测试/锁文件的最新排序哈希清单摘要为 `d1e68223cd9b598c478770261c395977031af7e06d6028c4bb5bff15404d7eb5`。本轮同时修复 Run 的目标历史四字段、空任务库并发设置保存、合法长来源名称生成恢复任务，以及两项格式问题。旧记录缺失的历史字段保持未知，不由当前目标回填。

最新官方测试 FPK SHA-256：`11f8cad76157bb81ead63d3badcd40ea5bcd4a8dab01e6a4567a198d9a24172f`；内部 app.tgz：`13828fb42ed9d4bc47c54af30c9de7aabc31c5b740263b8c09980642ed6ce3b8`。29 个实际包生产模块和 3 个构建资产与受测源码构建逐字节相同，客户端现为 `index-BnIUuUPg.js`。此前 `56f429e8…88252a` 包属于 Task12/Fix1 历史证据，不能代表本轮生产字节。

本机未跟踪证据目录为 `.superpowers/evidence/2026-12-19-application-scheduling/final/`，包括新 FPK `proxmox-backup-0.1.0-unsigned.fpk`、`final-evidence.json`、RED/GREEN、官方完整构建、双 Node 默认抽包原始日志、日志哈希清单与真实浏览器截图。它被 Git 忽略，不随 clone 分发；clone 后按下方命令及历史段的工具准备说明重跑。既有历史证据保留。

| 最新检查 | 结果 |
| --- | --- |
| current 22.23.5，官方构建内部完整 npm test | 469 条：464 PASS、5 条件 SKIP、0 FAIL |
| minimum 22.13.0，新增回归聚焦 | 6/6 PASS |
| Run-store 修正 fixture 后 GREEN | 36/36 PASS；先验证原实现 backup/restore 均为有效 RED |
| current DEFAULT 实际 FPK | runtime、58/58、调度及 HTTPS/HTTP/跨卷浏览器均 PASS |
| minimum DEFAULT 实际 FPK | runtime、58/58、调度及 HTTPS/HTTP/跨卷浏览器均 PASS |
| 实际包模块/资产逐字节、空格中文路径运行隔离 | PASS |

五个源码 SKIP 为两个仅非 Linux 分支、两个需要隔离 root 的 bind-mount 场景、一个需要隔离 root 的独立 UID 文件读取探测。核心文件恢复/进程组没有跳过，实际包测试没有 SKIP。最终完整日志未见 DEP0137/FileHandle GC；SQLite/MockTimers ExperimentalWarning 仍为运行时基线。没有 sudo、系统配置改动、真实 NAS 应用安装、用户库迁移、真实共享/PBS 或独立账号生命周期能力证明。

复现本轮聚焦及一次官方构建，再分别在两个 Node 的 PATH 下运行 DEFAULT 抽包（不设 PB_PACKAGE_ONLY）：

```sh
node --test --test-name-pattern='admission_snapshots|empty_task_workspace|generated_restore_name|public_run_target_history' proxmox-backup-run-store.test.mjs proxmox-backup-scheduling-ui.test.mjs proxmox-backup-workflow.test.mjs proxmox-backup-workflow-gateway.test.mjs
node --test proxmox-backup-executor.test.mjs proxmox-backup-cli.test.mjs
bash scripts/build-proxmox-backup-fpk.sh /absolute/verified/fnpack /absolute/isolated/final-output
PB_PLAYWRIGHT_MODULE=/absolute/isolated/playwright bash scripts/check-integrated-fpk.sh /absolute/isolated/final-output/proxmox-backup-0.1.0-unsigned.fpk
git diff --check ca34442358481ed3ac55c580e98cb95163609eb5..HEAD
```

## Task12 / Fix1 历史验收记录

本轮只验证合成 v1 数据库、测试文件、假 CLI 与真实源码/官方 FPK 运行链。没有安装 NAS 应用、迁移真实用户数据库、访问真实共享/PBS 或发布产物。历史版本的真机验收不构成本次证明。

环境为 Linux x86-64、普通 SSH UID 1000、Node 22.23.5 与最低 22.13.0；node-cron 4.6.0、Playwright 1.65.2、官方 fnpack 1.3.4（工具 SHA-256 `f1c8579c161b4dea79cbe193343a32a52b238a77312c73ade7672880408a0269`）。未确认设备当前 fnOS 发行版本。没有 sudo、系统依赖安装、全局安装或用户配置变更。

源码基线为 `000ca2d944a4b7984fe6bda5ca8d537dc11c13c0`，加本任务变更；88 个代码/测试/锁文件的排序哈希清单摘要为 `17330333e8de355276a3446180dcd7dba82b4fa0c40a1c5549d4a80982426320`。实施提交为 `435bcbd1c062bebdde15eb9a4e2891f819a6bd1f`，其代码与此清单逐字节核对。逐文件清单、最终原始日志和真实截图归档在本工作树的本机未跟踪目录 `.superpowers/evidence/2026-12-19-application-scheduling/`；该目录被 Git 忽略，不随提交或 clone 分发，clone 后请按下方命令重新生成验收证据。

Fix1 以 `37ca1e8233efed4f84d164a91ee54462b659be91` 为基线，只补浏览器验收脚本与本文。上述 `17330333…` 是首轮 88 文件快照；Fix1 最新 88 个代码/测试文件清单摘要为 `d8d712494a840936ffbfacc3bec95682b05f86a3cb953314824aca8ea52206b9`，其中仅浏览器脚本哈希变化。29 个生产模块与 3 个构建资产逐字节未变，因此复用同一最终 FPK。补充命令、输出、逐文件清单和真实截图在本机未跟踪证据目录的 `fix1/`，同样不随 clone 分发。

测试 FPK 的本机未跟踪路径为 `.superpowers/evidence/2026-12-19-application-scheduling/proxmox-backup-0.1.0-unsigned.fpk`；它只从授权 NAS 私有测试目录复制并在本机校验，没有加入 Git 或发布。最终测试 FPK SHA-256 为 `56f429e8f1d6b0a8bd995b787afc2be8edb9678a92caf56515e29445ba88252a`，内部 app.tgz 为 `88fd81a7947c4eba4da39c51346f3a2f2bb95f675896117c12d86bd5cf6e4750`。29 个生产模块、3 个真实构建资产与受测源码构建逐字节相同；包内不补源码模块、node_modules 或根 package.json。最终客户端资产为 `index-CRa_YLC2.js`。前一候选包 `2564d8db492f16a6399f669e9cbd0a5b8aba3dc3724cf92e558a31aa8d59b2f5` 在真实 HTTP 验收失败，已淘汰；Task11 的包也不能代表当前客户端修复。

复现命令（从源码根执行，文件和进程均由脚本创建）：

```sh
npm test
npm run build
node scripts/check-proxmox-backup-scheduling.mjs "$PWD"
PB_PLAYWRIGHT_MODULE=/absolute/isolated/playwright node scripts/check-proxmox-backup-workflow-browser.mjs "$PWD"
PB_PLAYWRIGHT_MODULE=/absolute/isolated/playwright node scripts/check-proxmox-backup-workflow-browser.mjs "$PWD" --http
PB_PLAYWRIGHT_MODULE=/absolute/isolated/playwright node scripts/check-proxmox-backup-workflow-browser.mjs "$PWD" --http --cross-filesystem
bash scripts/build-proxmox-backup-fpk.sh /absolute/isolated/fnpack /absolute/isolated/output
PB_PLAYWRIGHT_MODULE=/absolute/isolated/playwright bash scripts/check-integrated-fpk.sh /absolute/isolated/output/proxmox-backup-0.1.0-unsigned.fpk
```

| 检查 | 实际结果 |
| --- | --- |
| 最终 current 源码完整 npm test（官方构建内部） | 458 PASS、5 条件 SKIP、0 FAIL |
| npm run build、官方 fnpack、安全回读 | PASS |
| 双 Node API/DOM focused | 各 31/31 PASS；另各 1/1 验证旧失败响应不能清空新 token |
| current / minimum 源码调度闭环 | PASS；提交后精确归档再验证最低 Node |
| 最终源码 HTTPS / HTTP / HTTP 跨卷真实浏览器 | PASS |
| current 实际 FPK DEFAULT integrated | PASS：runtime、57/57、调度进程/文件闭环、三种浏览器模式 |
| minimum 实际 FPK DEFAULT integrated | PASS：runtime、57/57、调度进程/文件闭环、三种浏览器模式 |
| 实际包空格/中文路径、29 模块/3 资产一致性 | PASS |
| 故障注入敏感性 | 临时 fixture 启动真实存活 Node child，将 PID 加入检测前 owned IDs；原 process.kill 存活 filter 检出并 exit 1，finally kill/reap/ESRCH；正常源码未改 |

五个源码 SKIP 分别为两个仅非 Linux 分支、两个需要隔离 root 的 bind mount 场景及一个独立 UID 文件读取探测。核心进程组和文件恢复没有 SKIP；包内 57 条无 SKIP。真实存活 child 的负向输出与临时 patch 保存在本机证据目录 `task12-negative-live-fixture.log`、`negative-live-fixture.patch`；没有用模块缺失冒充 RED。早先直接改检测结果的自检只证明断言工作，不作为存活检测器的敏感性证据。SQLite/MockTimers 的 ExperimentalWarning 为运行时基线；最终完整日志未见 DEP0137 或 FileHandle GC 警告。

调度脚本从一份 v1 合成库启动：1 Target、1 backup Task、1 legacy restore Run。升级保留三者 ID、原备份组、凭据、恢复记录的原 taskId/kind/结果；不从旧恢复历史反推 Task。一份 0600 的一致性副本仍为 v1，原任务/历史数量均为 1、Target secret 相同。随后真实 node-cron 子进程经私有 IPC 接收调度，执行器启动 native supervisor、worker 和合成 CLI，备份验证后通过真正的 restore 入口新建独立恢复 Task，两个文件逐一 SHA-256 相同。

真实进程验收还覆盖：额度 2→1 保留两个活动 Run，手动 Run 在额度外；三项定时 FIFO 的 requestSeq 与 startedAt/finishedAt 顺序；额度满时 scheduled replace 立即停止旧 manual，replacement 保持 queued；等待耗尽记 expired 且 startedAt=null；执行超时后 CLI 和后代均消失。SIGKILL 合成网关后全部 owned CLI 退出，重启将旧 Run 记 interrupted，跨过错失的 cron 时刻不补跑、不重试；正常 close 也等待 owned 退出。

查询使用独立 query-sessions 原生进程管理器，取消回收及无业务 Run 行有包内测试。另以自有合成不完整 lease 元数据验证：若早期 abort 后、身份尚不完整而网关在后台清理前崩溃，下次恢复拒绝臆造退出证明，保留元数据并 fail closed。不能据此声称每次早期取消都永久阻塞，也不能把此条件限制写成已解决的可用性保证。

真实 Chromium 页面覆盖每日/每周/月末及 31 日保存、原始六段 cron、IANA 时区、后端三个未来时间预览、默认 1800 秒及 skip/replace、固定 UID、202 Run 轮询、新恢复 Task 再执行、旧恢复记录只读、应用设置调低并发、后台 Run 被空闲页面发现、活动 Run 期间脏草稿保留、临时 shares 查询失败保留恢复草稿与确认撤权关闭、320/1024 宽度及键盘放弃确认。跨卷使用新建 `/dev/shm` 私有目录，确认为不同设备并核对恢复文件摘要。截图来自实际构建页面，非 SSR/DOM 字符串。

验收发现并最小修复了两处客户端协议错误：编辑/执行设置误传不可变 type，现仅新建携带 type；持续 status 读取在途清空 CSRF token 导致普通 HTTP 写入 403，现保留有效 token 到最新成功响应替换，失败完成清空，并忽略过期响应。服务端身份/同源/CSRF 校验没有放宽。

尚未验证真实 PBS 互操作、NAS 安装/升级/卸载、真实用户数据库迁移和独立用户生命周期 API 能力；这些不由合成 CLI 或普通 UID 的结果推断。所有清理只涉及脚本自己的子进程、私有 scratch 与新建跨卷目录，远程测试根及证据留给最终审阅。

Fix1 恢复了已加载工作区收到 status 403 后清空目标/面板并显示授权页、8 类 Task/Target 元数据缺失/非法/不同步时禁止操作且无 POST、`/run` 连接失败后显示结果不确定且不重复提交三个客户端边界。跨标签同 Task 修改验证脏执行草稿保留、提交沿用打开时 expectedRevision，并收到真实 409。普通 HTTP 还实际断言至少一次写入且每次没有 Fetch Metadata、有合法内存 CSRF（每次场景观察 23 次写入）。源码 current HTTPS/HTTP/跨卷和 minimum HTTP 均 PASS；实际 FPK 双 Node DEFAULT 完整链各 PASS，含 57/57、无 SKIP、调度和全部三种浏览器模式。每个实际包完整日志有 35 条已执行边界 marker；既有月末/raw Cron/UID/后台 Run/草稿/授权撤回/恢复摘要与布局键盘场景均继续执行。
