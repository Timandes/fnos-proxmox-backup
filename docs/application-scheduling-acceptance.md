# 应用调度隔离验收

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
