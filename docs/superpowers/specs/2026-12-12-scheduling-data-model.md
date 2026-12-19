# 应用内调度：E&R 与数据库变更稿

本稿展开[完整设计](2026-12-12-application-scheduling-design.md)已确认的行为，用户于 2026-12-19 批准设计。v2 结构及升级映射已实现并在隔离合成 v1 库验收；未迁移真实用户数据库，完整验收范围见 [验收记录](../../application-scheduling-acceptance.md)。字段布局、运行状态枚举、索引属于明确列出的实现选择，并非新增产品规则。

## 最新 E&R

```mermaid
erDiagram
    TARGETS ||--o{ TASKS : "一个目标可被多个任务引用"
    TASKS ||--o{ RUNS : "一个任务产生多次执行记录"

    TARGETS {
        TEXT id PK
        TEXT name
        TEXT connection "JSON：连接配置"
        TEXT secret "既有私有凭据，不复制到任务或Run"
        INTEGER revision
        INTEGER execution_revision
    }
    TASKS {
        TEXT id PK
        TEXT name
        TEXT type "backup或restore"
        TEXT target_id FK
        INTEGER execution_uid "固定执行身份；旧任务可暂空"
        TEXT config "JSON：按type保存完整操作参数"
        TEXT schedule "可空JSON：零或一个计划"
        TEXT execution "JSON：超时、skip或replace"
        INTEGER revision
        INTEGER execution_revision
        INTEGER schedule_revision
        TEXT schedule_checkpoint "可空JSON：调度消费进度"
    }
    RUNS {
        TEXT id PK
        TEXT task_id FK
        TEXT kind "实际backup或restore"
        TEXT trigger "新manual或schedule；旧system保留"
        TEXT state
        INTEGER request_seq UK "接收顺序；旧记录可空"
        TEXT trigger_key UK "自动触发幂等键；手动可空"
        INTEGER triggered_by_uid "手动发起者；自动或旧记录可空"
        INTEGER execution_uid "本次实际使用身份；旧记录可空"
        TEXT requested_at "接收时间UTC"
        TEXT scheduled_at "计划时间UTC，可空"
        TEXT triggered_at "调度回调时间UTC，可空"
        TEXT next_scheduled_at "相邻下次计划时间UTC，可空"
        TEXT deadline_at "固定截止UTC；旧记录可空"
        TEXT started_at "真正开始，可空"
        TEXT finished_at "结束时间UTC，可空"
        TEXT configuration_key
        TEXT previous_run_id "被跳过或替换的旧Run ID，可空"
        TEXT record_origin "native或legacy"
        TEXT body "JSON：非秘密结果、配置及目标摘要"
    }
    METADATA {
        TEXT key PK
        INTEGER value "并发上限、序列、既有迁移标记"
    }
```

- **Target 是连接和凭据；Task 是可执行的完整定义；Run 是一次执行记录。** Run 不反向生成 Task。
- `schedule` 是 Task 的可选扩展配置，不是额外实体；不增加 `is_scheduled`，只读 `schedule.enabled`。恢复 Task 本轮没有 schedule。
- 所有 Run 必须有 Task。新 Run 的 `kind` 必须与 Task.type 一致；旧恢复历史保留其原 backup Task 关联及实际 `kind=restore`，仅标记 `record_origin=legacy`，不改写历史。
- `previous_run_id` 仅作历史追溯，刻意不设外键，避免删除历史记录时阻断清理；Run 的历史目标也只存当时摘要，不关联当前目标做反向推断。
- `schedule_checkpoint` 是运行时消费进度，不是第二份时间规则；用于重启、时钟回拨、DST 重复当地时刻的去重。更新它不算用户编辑，不递增配置版本。
- 全局整数设置复用现有 `metadata`，不增加设置表、计划表或队列表；等待队列就是持久化的 Run 状态。

## 四张表的变更

| 表 | 当前 v1 | 拟定 v2 |
| --- | --- | --- |
| `targets` | 目标、连接 JSON、凭据、两种版本 | 结构及 ID 均不变，仍是凭据唯一来源 |
| `tasks` | 只描述备份；来源与归档为专用列 | 通用任务，新增 type、execution_uid、config、execution、schedule_revision、schedule_checkpoint |
| `runs` | 主要字段在 body JSON；started_at 非空，状态较少 | 提升调度/队列/冲突所需字段；started_at 可空；保留 body 存非秘密详情及旧记录 |
| `metadata` | key/value 整数，已有迁移标记 | 结构不变，新增 scheduled_concurrency=2 与 run_sequence=0 |

### tasks 字段明细

| 操作 | 字段 | 说明 |
| --- | --- | --- |
| 保留 | id、name、target_id、revision、execution_revision | 保留旧任务与远端备份组身份；Target 外键仍 RESTRICT |
| 新增 | type | `backup` / `restore`，创建后不改变类型 |
| 新增 | execution_uid | 新建默认可信创建者 UID；旧任务空值按已确认的首次操作绑定逻辑处理；UID 0 不视为空 |
| 新增 | config | JSON 对象，按类型保存操作参数，见下例 |
| 调整 | schedule | 可空 JSON；备份 Task 零或一个计划；恢复为 NULL；enabled 是唯一开关 |
| 新增 | execution | JSON，默认 `timeoutSeconds=1800`、`overlapPolicy=skip` |
| 新增 | schedule_revision | 改时间规则/时区/开关时递增，用于废弃旧注册和旧等待请求 |
| 新增 | schedule_checkpoint | 已消费计划时刻及当地时刻键，含对应 scheduleRevision；由同一框架产生，不另写日历引擎 |
| 移入 config | share_id、source、backup_id、archive | 分别映射 shareId、source、backupId、archive；保持旧值 |
| 移除 | manual_at、manual_for | 不再要求成功手动备份才能开启计划；原成功记录仍保留在 runs |

版本职责：`revision` 用于编辑并发；`execution_revision` 标识会改变操作的配置；`schedule_revision` 标识计划注册。名称变化不使执行失效。Target 的 execution_revision 继续参与配置绑定。

```json
{
  "backupConfig": {
    "shareId": "photos",
    "source": "Family",
    "backupId": "gui-原任务ID",
    "archive": "data.pxar"
  },
  "restoreConfig": {
    "snapshot": "host/gui-原任务ID/2026-12-12T02:00:00Z",
    "archive": "data.pxar",
    "destinationShareId": "restore",
    "destination": "Family-20261212",
    "sourceTaskId": "可选，仅追溯用"
  },
  "execution": {"timeoutSeconds": 1800, "overlapPolicy": "skip"},
  "simpleSchedule": {
    "enabled": true,
    "mode": "simple",
    "timeZone": "Asia/Shanghai",
    "simple": {"frequency": "monthly", "time": "02:00", "monthDay": "last"}
  },
  "cronSchedule": {
    "enabled": true,
    "mode": "cron",
    "timeZone": "Asia/Shanghai",
    "expression": "*/10 * * * *"
  }
}
```

简单模式 weekly 额外保存 `weekDays`（1=周一，7=周日），monthly 保存 `monthDay`（1–31 或 `last`）。每日不保存周/月差异字段。表达式编译及月底支持须由锁定框架验证；UI 不宣称已完成。上例仅展示 JSON 字段形状，不是 Task 一次保存两份 config/schedule。

### runs 字段及状态

- `id/task_id/configuration_key/body` 保留；`kind/trigger/finished_at` 等从旧 body 提升为列，便于查询。
- 新增上图中的时间、身份、request_seq、trigger_key、previous_run_id、record_origin。旧记录不知道的时间和身份保留 NULL，不伪造。旧 body 的历史结果保留。
- `started_at` 改为可空：等待或被跳过的执行确实没有启动。历史排序用 `COALESCE(requested_at, started_at)`，不能靠伪造 started_at 来延续旧排序。
- 状态枚举：`queued` 等待执行、`running` 运行、`stopping` 等待确认进程退出；终态为 `succeeded/failed/interrupted/skipped/cancelled/timed_out/expired`。`expired` 表示开始前预算耗尽，`timed_out` 表示开始后超时；接口中文统一叫“执行记录”。
- 手动 Run 不进定时 FIFO；若 replace 尚在等待旧进程退出，也可处于 queued，但不能把这种等待计入定时名额。
- 新 Run 记录本次 execution_uid 和固定截止，不随 Task 后续改动重算；body 的配置摘要不包含凭据。对旧 Run，不从当前配置反推当时身份或目标。
- 编写计划时补查到当前历史校验器还允许 `trigger=system`。这些有效旧值也必须原样保留；DDL 对 legacy 允许 system，对 native 仍只允许 manual/schedule，不能因遗漏旧枚举而使整个升级失败。

## 查询、唯一性与并发

参考 DDL 见 [schema-v2-draft.sql](2026-12-12-scheduling-schema-v2-draft.sql)。它是**空库结构草稿，不是可直接对生产运行的迁移脚本**。

| 索引 / 约束 | 用途 |
| --- | --- |
| tasks_enabled_schedule(type, json_extract(schedule,'$.enabled')) | 筛选启用的备份计划，schedule 用 JSON 不妨碍查询 |
| runs_task_time(task_id, COALESCE(requested_at,started_at) DESC, id DESC) | 包含未启动记录的任务历史 |
| runs_schedule_fifo(request_seq)，仅自动 queued | 定时队列按服务端接收次序 FIFO，免受系统时钟回拨干扰 |
| trigger_key UNIQUE | 同一次自动触发重复投递只接收一次；手动为 NULL |
| request_seq UNIQUE | 接收序列，由 metadata.run_sequence 在短事务里分配；旧记录可空 |
| 每 Task 至多一个 running/stopping | 实际操作进程不重叠，stopping 未退出仍占用 |
| 每 Task 至多一个 queued | replace 取消旧等待项；可同时存在正在停止的旧项和等待其退出的新项 |

`skip/replace`、定时名额领取、request_seq 分配、配置版本核对要在统一执行器的短事务中决定，索引不能代替业务状态机。不能在等待进程退出时持有数据库事务。新 Task 与新 Run 类型一致由统一写入口和约束守卫校验；`legacy` 只由迁移器写，外部 API 不可指定。

`trigger_key` 绑定 Task、计划版本及本次 occurrence；DST 重复当地时间还需统一消费检查点去重，不能只比较 UTC。关闭/重启不补跑；框架产生未来时刻，SQLite 不负责计算 cron。

## v1 → v2 升级映射

1. 在调度与 worker 启动前停止旧写入，核验旧库并制作同权限的一致性副本。
2. 事务内建新结构；targets 与 metadata 的既有值原样保留，新增设置缺省值，不覆盖已有合法设置。
3. 旧 tasks 保持 ID、目标和备份组，写 `type=backup`，来源四列组合为 config；execution 填已确认默认值。schedule 保留原时区/规则/开关并转换格式。
4. 已有可信 ownerUid 的旧计划可迁到 execution_uid；其余保留 NULL，首次手动运行或启用定时时用当前可信用户 UID 绑定。不得猜测 root、1000 或 package UID。
5. 旧 runs 保持 ID、task_id、真实 kind 和历史结果，标记 legacy。旧恢复 Run 仍关联原任务，不生成恢复 Task。未知新字段留空。
6. 启动恢复把残留运行项记为 interrupted；遗留等待项取消，不恢复队列、不补跑。历史 running/stopping 不作为活跃进程锁直接带进新服务。
7. 核对数量、ID、历史内容、外键、完整性和权限，通过后设置 user_version=2 并提交；失败整体回滚。

当前 SQLite 已存在时以它为准，不回读旧 JSON 复活已关闭计划。仅首次 JSON 导入时改造旧 importer，避免它原先“无条件关闭 schedule”的归一化破坏原配置。升级不连接 PBS，不搬运共享文件，不复制第二份凭据。

## UI demo 对照

可离线打开的[交互预览](../demos/2026-12-12-scheduling-ui-demo.html)与本稿一起保存。示例浏览器状态不写入产品库。

预览包含任务列表、备份/恢复类型、简单每日/每周/每月、高级原始 cron、时区、30 分钟默认超时、skip/replace、执行记录、定时并发设置，以及快照创建恢复 Task 的入口。全部为本地示例状态；“立即执行”等操作只模拟记录，不运行后端、计时器或备份。

界面布局是本次供评审的提案。它沿用现有左导航与任务详情结构，不代表增加尚未确认的产品权限或调度规则。

本轮已验证：草稿 DDL 在内存 SQLite 建库、外键和类型守卫、每 Task 活跃/等待唯一性、旧恢复历史兼容、计划筛选索引命中；浏览器检查月度/月末/时区保存、高级原始表达式保存、skip/replace、手动独立执行、降低并发保留运行项、恢复创建 Task 后形成 Run。离线页面在 320px 和 1024px 下无页面横向溢出，宽表在自身容器横向滚动；浏览器未记录脚本错误。该结果不替代真实迁移、框架、NAS 或 PBS 验收。

实现补充：公开 Task.activeRuns 从 Run 状态派生，不新增物理列或表。checkCliVersion 只存在私有 worker runtime，不接受 UI 传入或持久化。参考 DDL 与 proxmox-backup-schema.mjs 保持同一任务/记录结构；metadata.migration_pending 新空库初值为 1，旧 v1 升级保留其值。
