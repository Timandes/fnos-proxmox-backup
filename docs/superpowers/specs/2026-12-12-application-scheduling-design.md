# Proxmox Backup：应用内调度、统一 Task 与 Run

初稿日期：2026-12-12（Asia/Shanghai）。状态：已确认各主要产品规则，包括 Task 固定执行身份、默认创建者 UID；旧任务缺 UID 的兼容细节仍以本轮建议补充，设计尚未整体批准。只修改设计文档，没有修改产品代码或安装依赖。

## 1. 已确认的产品行为

### 1.1 任务、运行与凭据

- 统一 Task，通过 type=backup/restore 区分，所有 Run.taskId 非空且关联 Task；BackupTask/RestoreTask 是类型化视图，不是两套任务主表。
- 保留现有 run/Run、runs 表及现有接口命名，不改名。Task 定义做什么，Run 是一次执行及其持久化运行记录。
- 用户提交恢复时创建恢复 Task，保留定义与历史；手动重试形成新 Run，旧 Run 不覆盖。本轮恢复仅手动执行。
- 每个 Task 有零或一份 schedule JSON，不拆独立计划表；schedule.enabled 是唯一自动执行开关。
- Task 引用 BackupTarget，不复制连接和凭据。手动和定时均复用同一目标凭据，不增加定时专用 Token、非空命名空间或同 Token 仅供单任务等限制。
- Task 保存固定 executionUid，新建任务默认取任务创建者的可信 fnOS UID；手动和定时共用，不因本次点击者或启用者变化而切换。它用于业务 ACL 检查，不改变系统 package 执行账户。
- 所有备份只读取应用已授权共享目录，手动/定时来源边界相同；保留现有新目录恢复、不覆盖约束，不增加系统目录或任意用户提权范围。

### 1.2 时间配置与调度

- 采用应用内 node-cron，不自行实现 cron、日历或计时引擎。
- 简单配置支持每日、每周、每月；月度可选日期或“月底”，该月没有所选日期时跳过，不提前到月底。
- 高级模式直接填写原始 cron，最多做框架原生语法校验，不额外限定五段、分钟精度或频率白名单。
- 可指定 IANA 时区，默认浏览器当前时区；规则保留原配置和时区，具体时间点使用 UTC 保存。
- 夏令时不存在的当地时刻跳过，重复时刻只执行一次。
- 调度到点提交执行请求后即返回，不等待并发名额、备份、清理或 Run 结果；执行层负责运行生命周期。

### 1.3 执行、并发及冲突

- 只限制定时 Run 的并发数，默认 2，可在设置中修改为 1–8；仅定时等待队列 FIFO。调低上限不停止已运行 Run，待数量自然下降再启动等待项。
- 手动 Run 在定时额度外独立执行，不占额、不因额度满而排队；同任务冲突、超时、共享授权和真实资源边界仍适用。
- 同 Task 不能重复同时运行，按稳定 Task.id 判定；execution.overlapPolicy 由用户配置 skip/replace，默认 skip，手动/定时共用，不提供单次临时覆盖。
- skip 保留上一个 Run，本次记跳过。replace 取消旧等待项，或强制终止旧运行项并确认退出后才允许新 Run 真正执行；终止失败不得同时启动。
- 不存在“替换请求继承旧槽位”的额外产品规则。新 Run 根据自身 trigger 适用定时额度；手动新 Run 不占定时额度，定时新 Run 按定时 FIFO/额度执行。

### 1.4 超时、手动运行及故障

- 默认用户超时上限 30 分钟（1800 秒），在任务执行配置中修改；有效预算不能大于同任务实际相邻调度间隔。
- 等待、终止旧 Run 的等待以及整条执行链都消耗本次预算；到期强制停止 worker/CLI，不能只使 Promise 超时。
- 手动 Run 也受调度间隔的时长上限约束，但不强制在下一自动时刻前结束；到点冲突按任务的 skip/replace 处理。
- 关闭计划取消未开始的计划执行，不取消手动 Run；已经开始的备份继续，整次超时仍生效。
- 任意运行失败只失败本次 Run，计划保持启用，下周期重检；不立即自动重试。权限、路径、TLS 检查仍拒绝不满足条件的本次操作。
- 运行期间允许编辑任务/目标执行配置；已运行 Run 用原配置，旧配置等待 Run 取消，计划继续，下次使用新配置。仅名称变化不使执行绑定失效。
- 启用定时不要求先成功手动备份。
- 服务重启不恢复遗留等待项、不重试中断项、不补跑停机期间错过的计划；计划保持启用。

## 2. 术语与 E&R

当前代码的 Task 只描述备份配置，Run.kind 同时包含 backup/restore；恢复原先借用备份任务的目标和备份组上下文。新设计已确认通用 Task/type，以下是将要实现的模型，不声称当前数据库已经迁移。

```mermaid
erDiagram
    BACKUP_TARGET ||--o{ TASK : "被任务引用"
    TASK ||--o{ RUN : "执行形成"

    BACKUP_TARGET {
        string id PK
        string name
        string connection
        string credential "私有存储，不回显"
        int revision
    }
    TASK {
        string id PK
        string name
        string type "backup或restore"
        string targetId FK "正常任务必填；历史不完整任务可空"
        int executionUid "固定执行身份；旧任务可待兼容绑定"
        json config "类型对应的操作参数"
        json schedule "启用、规则、时区"
        json execution "超时上限、冲突策略"
        string configurationState "ready或legacy_incomplete"
        int revision
        int scheduleRevision
    }
    RUN {
        string id PK
        string taskId FK
        string kind "执行时任务类型快照"
        string trigger "manual或schedule"
        string state
        string requestedAt "UTC"
        string scheduledAt "UTC，手动可空"
        string triggeredAt "UTC，实际调度触发"
        string nextScheduledAt "UTC，可空"
        string deadlineAt "UTC"
        string startedAt "UTC，可空"
        string finishedAt "UTC，可空"
        string configurationKey
        string targetSnapshot "非秘密"
        string previousRunId "冲突历史关联，可空"
        string legacyTaskId "迁移前来源，可空"
        string detail
    }
```

Task 的公共定义包括 id、name、type、targetId、schedule、execution；按类型校验 config：

- backup：shareId、source、backupId、archive。
- restore：snapshot、archive、destinationShareId、destination，以及可选来源备份任务追溯信息。

每个 Run 始终归属唯一 Task。新恢复 Run 归属 type=restore 的 Task；来源备份 Task 仅供追溯，不是 owner，也不参与恢复 Task 的同任务冲突判定。Run.kind 若为历史或兼容而保留，只是执行时类型快照。

恢复任务的单次意图不等于执行后删除，也不等于 Task/Run 一对一；用户手动重试同一任务时创建新 Run。原目标目录已存在时仍拒绝覆盖，不因“重试”而改变。

Task/Target 的秘密不写入 Run，历史保存非秘密配置版本和当时目标摘要。活动 Run 使用启动时已解析配置，文件授权检查仍逐次检查当前权限，不把配置快照当作永久授权。

示例配置（定时每 10 分钟、用户上限为默认 30 分钟，则本周期实际预算不超过 10 分钟）：

```json
{
  "schedule": {
    "enabled": true,
    "mode": "cron",
    "expression": "*/10 * * * *",
    "timeZone": "Asia/Shanghai"
  },
  "execution": {
    "timeoutSeconds": 1800,
    "overlapPolicy": "skip"
  }
}
```

config、execution 的最终列/JSON 映射和 configurationState 的英文拼写由实施计划确定；不能因此创建无 Task 归属的 Run，或让缺参数的历史恢复自动执行。executionUid 已确认属于 Task，旧数据缺字段时按第 7 节兼容，不从 PBS 凭据推导 fnOS 用户身份。

## 3. Approaches：方案与决策

| 事项 | 比较过的方案 | 已选结论 |
| --- | --- | --- |
| 调度 | 应用内 node-cron、Croner、Bree、系统 cron/timer | 用户选择应用内 node-cron |
| 时间配置 | Task 内 JSON、独立 schedules 表 | 用户选择 Task 内 JSON |
| 任务归属 | 备份 Task 包含各种 Run、两种任务主表、统一 tasks.type | 用户选择统一 Task/type，Run 统一外键 |
| 执行入口 | 手动/定时各自实现、统一执行器 | 统一执行层；仅触发来源及定时额度处理不同 |

使用已发布并锁定的 node-cron 4.x，核对 Node 22.13 最低运行时及真实 API；不只跟随 main 文档。简单表单转换为同一框架解释的规则，所有时间预览和相邻时刻计算使用同一引擎。

调度注册只选择 type=backup 且 schedule.enabled=true 的 ready Task；本轮不增加定时恢复。JSON 不负责计时：启动时注册，保存/关闭/删除时按任务和版本更新内存调度对象，不反复全表扫描判断到点。

可以用 json_extract(schedule,'$.enabled') 查询，结合任务类型做表达式/组合索引，不保存第二份人工同步的 is_scheduled。此前只在本机 Node 22.23.3 内存 SQLite 验证过 JSON 筛选与索引命中，不等于最低版本或 NAS 性能已经验收。

## 4. 调度与执行的边界

建议在同一 FPK 中隔离调度进程：调度进程只运行框架和短 IPC；管理进程负责状态库、接收和执行管理；实际操作在独立 worker/CLI 中运行。此进程布局由实施者负责，不增加另一套系统调度服务。

调度提交非秘密元数据，包括 taskId、配置版本、scheduledAt、nextScheduledAt 和幂等触发标识。执行侧快速确认后，调度立即返回，不等并发名额、旧 Run 退出、文件暂存、CLI 或清理；派发失败有明确记录，不无限等待。

重复传递同一触发标识是幂等接收，不是另一个 Run；不得把重复 IPC 当成 replace 指令去杀自己。不同的真实触发才进入用户冲突策略。框架 running/noOverlap 表示的是短提交回调，不能代替备份的真实运行状态。

不把完整备份直接交给 node-cron background task 的生命周期：它的 stop 可终止工作子进程，而关闭计划必须允许已开始备份继续；文档 executeTimeout 只承诺手动 execute() 等待超时拒绝，不能当作 CLI 已退出保障。

区分四个时间点：scheduledAt（计划）、triggeredAt（框架实际触发）、requestedAt（执行层接收）、startedAt（真正开始）。调度误差、IPC/接收耗时和执行等待分别记录。独立调度避免备份阻塞，但操作系统/事件循环仍非硬实时；误差监测、迟到容忍与框架配置是实施责任，不再让用户另选阈值。

本次 deadline 已确定时，未过截止按剩余预算接收，到达截止即过期，不再加任意 1 秒/60 秒业务丢弃规则；node-cron 原生迟到容忍不能默用成新的用户规则。具体选项及按相邻时刻封顶的语义须验收所锁版本，不自行补写第二套调度循环。

## 5. 执行器：定时额度、冲突与超时

### 5.1 定时额度和手动执行

最大同时定时备份数默认 2，可设 1–8，保存后立即生效。只有 trigger=schedule 占额；只有定时请求因额度满进入 FIFO。提高上限启动更多等待项，降低上限不停止已有运行项。停止中未确认退出的定时进程仍计数。

手动 Run 独立于定时额度，不占额、不进定时 FIFO，也不为其另加全局并发数量限制；但同任务锁、超时、路径授权和真实资源冲突仍适用。例：两个定时 Run 已运行，再手动运行另一任务可出现三个实际备份进程；这不违反定时上限。

替换不继承对方 trigger；手动替换定时项时，旧定时项退出后减少定时计数，新手动项不占额。定时替换手动项时，新定时项仍需定时名额。没有预留/继承“旧槽”的特殊规则。

### 5.2 同任务策略

每个 Task 保存 execution.overlapPolicy，默认 skip，可选 replace；手动/定时读取同一配置，不提供一次性覆盖。相同 Task.id 的前一个 Run 未结束（等待、运行、停止中）时：

- skip：前一个保持，本次记录跳过及 previousRunId。
- replace：取消前一个等待项，或强制终止其进程组；确认旧进程退出后，才允许本次按自身触发来源开始/等待。旧结果保留，说明被替换；本次预算在终止等待期间仍消耗。

终止失败或新项已到截止时不启动本次。同任务检查、领取和状态转换必须防竞态，不能让两个触发都认为自己可运行；短事务不跨越进程退出等待。旧 Run 已自然成功的竞态不得改成“被杀死”。同一实际备份组或恢复目的地的资源互斥单独处理，不能只因 Task.id 不同就忽略冲突。

### 5.3 整次超时

用户超时上限 U 默认 1800 秒，任务配置可修改。定时计划本次 S 和紧邻下一次 N，由框架按时区得到实际 UTC 时间：I=N-S，T=min(U,I)，deadlineAt=S+T。月度、多个不等间隔 cron、DST 均逐次计算，不能假定固定 24 小时。

接收时固定截止，排队、等待旧 Run 退出、授权、暂存、CLI 上传与快照核对都消耗同一预算；不能每个 CLI 命令各获得 U。到期向本次受控 worker/CLI 进程组强制终止，确认退出后才释放同任务锁和定时额度；只 reject Promise、设置 aborted 或只终止 JS worker 不够。计时不能因系统时间回拨延长。

手动没有启用计划时，预算为 U，从请求时刻开始计时；有启用计划时，同样按当前实际相邻间隔 I 限制时长 min(U,I)，但不再把截止额外截到下一自动时刻。下一自动触发若与手动仍冲突，执行器按用户 skip/replace 处理。关闭计划不取消手动 Run。

未启动就过期与已启动后超时要能区分；两者都保留记录。信号发送不冒称已经退出，CLI 成功但记录未落盘不冒称成功或已回滚 PBS 写入。

## 6. 编辑、故障、重启与历史

- 运行时可编辑来源、目标或凭据；运行中 Run 使用已解析配置，旧配置等待 Run 取消并记录原因，计划继续，下一触发用新配置。只改名称不取消执行。
- 任何执行失败仅失败本次，不自动停用计划，也不立即重试；到下一周期重新检查。文件授权/TLS 等仍拒绝不符合要求的当次操作。
- 关闭计划取消未开始的自动 Run，已开始继续；手动 Run 不受关闭计划影响，超时及 replace 仍可独立终止。
- 服务启动恢复残留运行项为 interrupted，遗留等待项不恢复；不补跑、不自动重试，计划保持启用。未来已消费检查点不回退，避免时间回拨后重复派发。
- 进程异常退出必须核对仍存活的 worker/CLI；未确认退出不复用同任务执行权。独立进程不等于退出后可以遗留 CLI。
- 保留 Run ID、历史结果和非秘密执行目标摘要；活动/停止未确认项不参与常规裁剪。删除本地 Task/Run 不删除 PBS 快照或用户文件。

## 7. 权限统一：固定 Task 身份及旧任务兼容

用户指出自动只是定时触发，权限应与手动一致。这个原则写入设计：不得为自动执行另加一套 Token、命名空间、管理员降权暂停或路径授权规则。两种入口应进入同一执行器和同一授权检查函数。

区分三个概念：

1. 触发/管理权限：手动请求通过 fnOS 网关管理员身份、同源和 CSRF 检查；调度由受信任内部入口提交已启用 Task。Run 可记录发起者用于审计，自动的发起者是系统调度。
2. 系统执行身份：两者都使用既有 package 账户启动 worker/CLI，不切换为浏览器用户、不新增 root 提权。
3. 业务权限与 PBS 身份：两者都核验应用共享授权及所选执行身份对真实路径的当前 ACL，PBS 均使用 Task 引用的 Target 凭据。

用户已采纳 Task 固定 executionUid，默认创建者 UID，手动/定时共用。新建时从可信网关身份取得创建者 UID 并保存，Run.triggeredByUid 单独记录发起者用于审计；后来的普通编辑、点击运行或启用计划不覆盖已有执行身份。例如任务绑定 A，B 手动触发或到点自动触发均按 A 的文件 ACL 检查，B 能否发起由任务管理授权判断。这不是 setuid 或进程提权。

核对现有代码后，没有找到一个可以原样沿用的固定 defaultUid：正式手动调用始终传入当前可信网关用户 UID；旧隔离定时逻辑使用 schedule.ownerUid；process.getuid() 是应用进程账户，不是任务创建者。测试里的 1000 也不是生产默认值。因此不能把“保留默认 UID 逻辑”解释为自动使用某个硬编码数字。

作者建议不做升级时的全量猜测回填，而采用缺字段时的一次性兼容绑定：

1. executionUid 已有合法值：始终使用，不再回退。空值判断不能把合法 UID 0 当成缺失。
2. 若历史计划本身保存了经过格式/来源校验的 ownerUid，迁移时可将这一已存执行身份绑定到 Task；不能用最近访问页面的人或 PBS 账号推断。
3. 其余旧任务缺 UID 时，在管理员首次明确手动运行或启用定时的请求中，沿用旧手动流程的可信请求 UID，并原子写回 executionUid；后续手动/定时均使用保存值。只是查看或改名称不会抢先绑定。
4. 启用定时与补绑定在同一保存操作中完成，不能先注册一个没有执行身份的定时任务。若遇到无人值守触发且既无 Task UID、也无可信旧 ownerUid，则本次不执行，明确提示需要管理员通过任务操作完成绑定，不猜测 root、1000 或应用进程 UID；计划不因失败被静默改为关闭。

该兼容策略中的“首次交互 UID”是作者对用户 xxx 占位值的具体建议，不是声称项目已有一个固定兜底常量，也未假称用户已确认全部兼容细节。它只发生在缺字段时，不是在 ACL 拒绝后换另一个用户继续执行。并发的首次操作须只绑定一次，后到请求读取同一已保存身份或收到明确版本冲突。

账号变化检查若需要增加，放在统一执行授权层，对手动/定时一致；失败只阻止本次，保持计划。当前已经有按 UID 查路径 ACL 的能力；稳定账号身份、删除/禁用/UID 复用检测不能凭空宣称接入。普通任务执行不再使用“自动按启用者、手动按点击者”的两套身份默认。

## 8. 凭据事实与“旧定时密文”纠正

正式版本目标凭据位于私有 SQLite targets.secret，是明文；目录 0700、数据文件/sidecar 0600，按 package 属主校验。API 不回显，CLI 用 FD 传密，秘密不进入 argv、原始日志、Task 或 Run。不能把权限保护称为加密。

早期 proxmox-backup-credentials.mjs 提供独立 vault，隔离测试注入 keyProvider 和权限核验器；正式入口没有接入这些服务，生产定时保持不可用。它不是 BackupTarget 的存储方式，也不能当成用户已拥有的另一份定时凭据。

此前“旧定时密文不主动删除”把测试/旧设想混进正式升级设计，表述不准确，删除该生产迁移项。本轮不读取或迁移测试合成 vault，不把明文 Target 凭据叫密文。统一模型继续直接复用 Target，不为定时复制秘密或引入独立密钥设施。

## 9. 升级方案：SQLite v1 → 统一 Task v2

用户已要求统一 Task 时考虑升级。以下是可供实施计划展开的迁移方案，不执行真实升级或读取用户生产数据。

### 9.1 执行边界与事务

- 在服务启动、注册调度和派发 worker 之前完成迁移；已有服务/worker 必须停止且不再写库，不复制仍有活动事务的数据库。
- 校验私有目录、文件类型/链接、属主、权限、旧 schema、完整性与外键。先保留受同等私有权限保护的一致性 v1 副本，不能打印凭据或把备份放到用户共享。
- 在事务中构建 v2 结构、迁移数据、核对记录数/身份/外键及 schema；全部通过后更新 user_version 并提交。失败回滚，不重置空库、不部分导入、不用旧 JSON 当损坏新库的替代真相。
- 已成功迁移后重复启动不重复生成 Task。支持旧 JSON 首次导入，但必须改造该规范化路径：现有 readLegacyState() 返回 Task 时统一把 schedule 设为关闭，不能不加调整地先调用它再声称保留原时间/时区/开关。首次导入须在归一化为 v2 前校验并保留原计划；旧 JSON 没有保存的目标秘密不能伪造。
- 当前 SQLite v1 已存在时，以库内现状为权威，不回读 .migrated 等历史 JSON 去复活曾被关闭的旧计划。历史文件保留规则沿用既有生命周期，不新增用户数据清理。
- v2 写入后不支持旧版继续写 v1；失败时保留 v1 状态与备份，成功后的降级不能假装兼容。备份方法须兼容最低 Node 22.13。

### 9.2 目标与备份任务

- Target 保持原 ID、连接、凭据及版本，不为新 Task 复制第二份秘密。
- 旧 Task 转为 type=backup，保持原 Task ID、backupId、归档、来源和 Target 引用，远端 PBS 备份组/快照身份不变。
- 旧备份 Run 保持 ID、taskId、历史状态、时间、snapshot、目标摘要等；旧的“成功手动备份才能定时”标记不再作为启用条件。
- 旧时间配置转换为新 simple/cron 数据，保留时区及开关；原来关闭的计划不因升级启用。正式版本没有开放定时；遇到非正式旧 enabled 数据时按最终 P10 身份及有效配置核验，不猜测授权或秘密。
- 新增默认值为定时并发 2、超时上限 1800 秒、overlapPolicy=skip；这些不构成补跑或自动执行一次。未能可靠计算的 nextRunAt 由框架按恢复规则重建，而不是修改原始时间规则。

### 9.3 旧恢复 Run 的归属

- 为每个旧 kind=restore Run 建立对应 type=restore 的 Task，将该 Run 的 taskId 迁到新 Task，保持 Run ID、结果、时间、真实 snapshot 和恢复目的地；保存 legacyTaskId 追溯原备份 Task。
- 一个旧恢复 Run 对应一个迁移映射，事务及唯一来源标识保证重启/重试不重复创建。迁移不合并语义不明的不同恢复请求，也不因为旧创建上限而截断已有数据。
- 只使用旧记录能够证明的历史参数。不能直接借原备份 Task 后来修改过的 Target、来源或凭据来伪造当时恢复定义；历史 Target 已删除或已改变时，不自动绑定当前其他目标。
- 旧失败/中断恢复可能没有完整 snapshot/destination/目标信息：保留完整旧记录，仍关联一份恢复 Task，但标为 legacy_incomplete、默认不可执行。Target 引用无法确认时可以为空；该例外仅用于迁移历史，不放宽新建 ready Task 的必填校验。
- 管理员显式补齐/确认历史恢复参数后才允许新 Run，不凭历史成功记录自动重跑。已有 Run 不改成新操作结果，Run.kind 仅保留历史类型快照。
- 不按新恢复 Task ID 推导旧 snapshot 的备份组；恢复 snapshot 必须保持原 PBS 标识。更新 validator，不能沿用“snapshot 组必须等于恢复 Task 的 gui-<id>”这一旧备份 Task 假设。

### 9.4 身份兼容与验收

P10 的固定身份和创建者默认已确认。迁移不凭空补旧创建者；有可信旧 ownerUid 可按第 7 节绑定，其余保留 executionUid 空值直到首次明确任务操作完成兼容绑定。迁移新建的历史 RestoreTask 也不是由运行迁移的 package 账户“创建的人类任务”，不能误把进程 UID 当其执行身份。无需另开全量回填流程或重新输入 Target 秘密；第 7 节首次交互兜底是本轮具体建议。

验收包括当前 v1、历史 JSON、失败/中断及参数不完整恢复、已删除/修改历史 Target、重复启动、迁移断电/回滚、最大旧规模、敏感文件权限、全部 Run ID 与结果保持，以及新 Run 只能关联对应类型 Task。迁移不访问真实共享内容，不调用 PBS，不创建远端备份或恢复文件。

## 10. 确认进度

| 项目 | 本轮状态 |
| --- | --- |
| P1 / P2 / P3 | JSON、简单周期及月度日期/月底、原生 cron、DST 已确认；误差控制由实施者负责 |
| P4 | 默认定时并发 2、设置可改 1–8、定时 FIFO、调低不终止活动项已确认；手动独立于额度此前已确认 |
| P5a/b/c | 统一 Task/type、Run 外键、默认 skip/可选 replace、手动/定时共用且无单次覆盖、按需恢复 Task/手动重试/仅手动恢复均已确认 |
| P6 | 默认超时改为 30 分钟；按任务修改并受实际间隔上限约束 |
| P7 | 手动按间隔限制时长、不额外截到下一时刻、冲突按策略、关闭计划不取消手动 Run 已确认 |
| P8 | 本次失败、计划保留、下周期重检、不立即重试已确认 |
| P9 | 运行时可编辑、活动用原配置、旧等待取消、计划继续、下一次用新配置已确认 |
| P10 | Task 固定 executionUid、默认创建者 UID、手动/定时共用已确认；旧任务有可信 ownerUid 则沿用，其余首次手动运行/启用时取可信请求 UID 并写回，是本轮提出的兼容建议 |
| P11a | 复用 Target 凭据、不另存定时秘密及无额外专用 Token/命名空间限制已确认 |
| P11b | 已补技术升级方案；目标凭据为明文，删除虚构生产定时密文迁移项。历史原值保留及不猜测缺失参数为迁移约束；旧任务身份不猜测全量回填，按第 7 节兼容建议处理 |

不重复征求已确认项许可；当前不进入实施，待兼容细节收敛及设计整体批准后再调用 writing-plans。

## 11. 验证与参考

后续验证重点：

- 同一 node-cron 引擎的每日/周/月、月底与短月、用户原始 cron、时区/UTC/DST、配置热更新；调度不等待执行。
- 手动不占定时额度、定时 FIFO/动态并发、同任务 skip/replace、派发幂等及并发竞态、终止后真实退出。
- 30 分钟默认值、可变间隔预算、等待与整链路超时、手动跨下一自动时刻、停止后无遗留 CLI。
- 活动配置快照与当前授权分离、运行时编辑、故障不关闭计划、关闭/重启与不补跑、不自动重试。
- 统一 Task 与历史恢复归属、不可执行的不完整历史 Task、旧 Run ID/真实快照不变、事务迁移与回滚、数据最大规模。
- 同一授权执行层处理手动/自动，只触发身份有别；秘密不进入 API/日志/argv。源码、真实 FPK 和 NAS 分层验收，合成结果不冒称真实系统验证。
- 新 Task 使用创建者 UID、已有 Task 身份不被其他点击者覆盖、旧身份一次绑定、并发首次请求不分叉、缺无人值守身份不执行，以及 UID 0 不被错误当空值。

当前仍只有设计及此前内存 SQLite 查询能力探测，没有安装框架、修改产品库、部署 NAS 或向 PBS 写入。

参考：

- 当前 workflow/store/migration/history/model/credentials 源码、已确认目标生命周期设计，以及知识库 records/fnos-proxmox-backup-v010-release-20261211.md。
- [node-cron 发布](https://github.com/node-cron/node-cron/releases)、[调度选项](https://www.nodecron.com/scheduling-options.html)、[生命周期](https://www.nodecron.com/task-lifecycle.html)、[事件](https://www.nodecron.com/event-listening.html)、[后台任务](https://www.nodecron.com/background-tasks.html)。
- [SQLite JSON](https://www.sqlite.org/json1.html)、[表达式索引](https://www.sqlite.org/expridx.html)、[Node 定时器](https://nodejs.org/api/timers.html)。

此前完整稿已经独立审阅，发现旧 JSON 导入器会重置 schedule，已要求改造首次导入路径且不回读历史文件复活已关闭计划。随后用户确认 Task 固定身份和默认创建者 UID；本轮补入查证后的旧 UID 来源及一次性兼容绑定建议。设计尚未整体批准，审阅不代表已实施或已获批准。
