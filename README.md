# Proxmox Backup

飞牛 fnOS 上的第三方 PBS 图形界面，并非飞牛或 Proxmox 官方产品。使用 Node.js 22.13+ 内置 SQLite、Express、React/Vite，依赖独立的 [PBS CLI FPK](https://github.com/Timandes/fnos-pbs-client-cli)，不重复分发客户端。包名 `proxmox-backup`，网关前缀 `/app/proxmox-backup`，原创代码采用 [Apache-2.0](LICENSE)。

当前正式版本为 **0.2.0**，发布标签 `v0.2.0`，详见 [ChangeLog](CHANGELOG.md) 和 [飞牛发布资料](docs/release/0.2.0.md)。本版新增应用内定时备份、独立恢复任务及执行控制，汇总本轮 0.2.0–0.2.3 开发验收修订，正式版本统一为 0.2.0。历史验收文档保留原编号；已安装较高编号开发版的设备不会自动升级到 0.2.0，本次发布不执行设备降级。

应用采用已确认原 demo 布局：左侧导航、中央列表、按操作展开的右侧面板，首页默认收起。管理员先创建备份目标并保存凭据，再创建仅引用该目标的任务。测试连接、手动备份、快照查询和新目录恢复直接复用目标凭据。目标有任务引用时禁止删除；删除任务级联删除其运行记录；可单独删除运行记录并重算最近结果。以上删除均不影响用户文件或 PBS 备份。

HTTP、HTTPS 飞牛入口均可管理和执行操作，管理员/同源校验保留。0.3.3 移除默认测试共享声明，只使用飞牛应用设置中管理员授权的目录，并在每次操作时复核用户 ACL；没有授权时显示指引并禁止文件操作。升级不删除此前已有共享目录或文件。0.3.4 已通过源码/实际FPK的双协议及跨设备浏览器闭环，并完成真实HTTP桌面升级、手动备份、快照和跨文件系统新目录恢复；两文件SHA-256一致，同名恢复409且文件不变，历史11测试文件保持。目标/任务管理与空授权验收另见0.3.2/0.3.3记录。

凭据以**明文**保存在应用账户私有 SQLite 中，目录 `0700`、数据库及 journal `0600`；不是加密，不防御 root、应用账户被攻破或离线读取。API 不回显秘密，编辑可保留或显式更换凭据。秘密通过 FD 3 传给固定 CLI，不进入 argv、日志、任务字段或浏览器持久存储。无新增 root 权限、主密钥或解锁流程。多个管理员共享本应用数据。

升级单向迁移旧 JSON，归并相同目标，保留任务/备份组/历史身份；旧版本没有保存手动秘密，迁移后需在目标中配置一次。失败不部分导入、不重置坏库；私有旧文件保留作迁移备份，不再回读。不要降级后继续写旧 JSON。

卸载必须在向导明确确认，清除应用专属 var/etc/home/tmp 中的配置、目标凭据、任务、记录、日志、缓存和内部暂存；取消卸载不清理，升级保留数据。用户源文件、恢复至共享的新目录、PBS 数据均保留。停止服务或清理失败会报错，拒绝假装完成。0.3.1 已通过真实 fnOS 卸载取消/清除及同包重装空状态验收，源文件、恢复文件与 PBS 快照保持。

文件操作只支持 Linux，并逐次检查飞牛共享授权及当前管理员 ACL。不设固定备份大小或文件数量上限，暂存与恢复发布检查实际可用空间；拒绝越界、链接和特殊文件。恢复支持跨文件系统，目标必须是尚不存在的新目录，经 `RENAME_NOREPLACE` 原子发布，不覆盖；跨卷及 EXDEV 回退时，在目标父目录随机创建应用所有的 0700 私有工作区；按清单与目录身份清理本次载荷及空工作区，不扫描删除未知内容。发布回执丢失时报告结果待核对，不声称回滚；暂存监测不是硬磁盘配额。使用 TLS，系统 CA 或独立核对的 SHA-256 指纹，无跳过验证选项；当前未启用客户端备份加密。连接测试只证明能查询指定命名空间，不代表有写入/恢复权限。

任务的「定时设置」支持每日、每周、每月指定日或月底，以及原始五段/六段 Cron；时区默认浏览器 IANA 时区，未来三个执行时间由后端计算。无该日期的月份跳过；夏令时不存在的时刻跳过，重复时刻执行一次。恢复创建独立 restore Task，可在其运行记录中查看结果并再次执行；旧恢复历史保持原归属，只读查看。

「应用设置」的定时并发默认为 2，可设 1–8，只有定时执行按 FIFO 等待；调低额度不停止正在运行的任务，手动执行在此额度之外。同任务统一使用 skip（默认跳过本次）或 replace（立即停止旧执行，确认整个进程组退出后再启动本次）。固定执行 UID 不因另一管理员发起而变化，每次仍由当前共享 ACL 决定授权。

「执行设置」超时默认 1800 秒。定时预算从计划时刻起算且不超过相邻调度间隔，手动预算从请求接收起算；排队、停止旧执行、版本检查、备份验证和恢复发布共用预算。开始前耗尽记 expired，开始后超时记 timed_out，并回收受控进程组。202 仅代表已受理，页面持续只读刷新最终 Run 状态。失败不自动重试，重启不补跑、不恢复等待项、不重试中断项；关闭计划不停止已开始的执行。

SQLite v1→v2 在启动时原子迁移并保留私有一致性副本；旧 Task、备份组和历史 ID 保持，不从旧恢复记录合成 Task。v2 写入后禁止旧版继续写库，回退必须先停服务并由管理员核对备份与后续写入，不能直接降级。本轮开发验收已覆盖真实 fnOS 安装、旧目标与凭据迁移及真实 PBS 闭环；随机工作区和后续修订另有双 Node 实际包隔离验证，正式签名包尚不能据此声称完成真机实装，范围见[调度验收](docs/application-scheduling-acceptance.md)。无保留清理、覆盖恢复、VM 或多引擎。

目标名称留空时使用“服务器地址:端口号”，任务名称留空时使用“备份”加授权共享目录名。必填字段标注星号；连接测试失败可打开对应 PBS 的 HTTPS 管理页。空间不足时中止并清理本次未发布暂存，预留可用空间余量为文件系统容量的 1%，最多 256 MiB；运行时检查不等于硬配额。CLI 输出、请求大小与执行超时保护仍保留。

服务以 package 账户运行，只监听私有 Unix Socket（`0600`）；网关 umask `0177`，CLI 子进程 `0077`。fnOS 至少 1.2.0401，依赖应用仍为 `nodejs_v22:cn.timandes.fnos.pbs-cli`。Node 22 内 `node:sqlite` 仍为实验性 API；不支持的运行时明确报错，无第三方驱动/系统 SQLite 回退或隐式下载。

开发与本地只读预览：

```sh
npm ci
npm run build
npm test
npm start
```

本地 HTTP 4173 仅展示只读预览，不调用 CLI 或 PBS。正式交互支持 HTTP/HTTPS 飞牛管理员入口；HTTP 的浏览器到 NAS 链路不加密，NAS 到 PBS 仍验证 TLS。配置浏览器验收只使用本机合成服务：

```sh
npm ci --prefix scripts/browser-tools
scripts/browser-tools/node_modules/.bin/playwright install chromium
PB_PLAYWRIGHT_MODULE="$PWD/scripts/browser-tools/node_modules/playwright" \
  node scripts/check-proxmox-backup-workflow-browser.mjs "$PWD" --configuration-only
```

隔离 Linux 上去掉 `--configuration-only`，运行目标保存、任务引用、备份→快照→恢复、逐文件 SHA-256、失败和删除关系验收；增加 `--http` 验证非 localhost 的普通 HTTP，默认同时保留 HTTPS 回归。Linux push CI 覆盖 Node `22.13.0` 与最新 `22`。开发工具不进入 FPK。

使用 Linux x86-64、Node 22、C 编译器、Python 3 和官方 fnpack 构建未签名测试包：

```sh
./scripts/build-proxmox-backup-fpk.sh /absolute/path/fnpack ./out
```

构建会测试、打包并安全回读；隔离 CI 还对实际解包产物重复后端/浏览器/卸载测试。未签名包仅供测试。传入开发者私钥和证书可构建签名包：

```sh
./scripts/build-proxmox-backup-fpk.sh /absolute/path/fnpack ./out /absolute/path/developer.key /absolute/path/developer.crt
```

CI 沿用 pbs-cli 的 `fpk-release` 环境，需在本仓库配置 `FNPACK_KEY_B64`（私钥的 Base64）和 `FNPACK_CERT_B64`（证书的 Base64）。建议环境仅允许受信任分支和 `v*` 标签。

- Push 和 PR：检查 npm/lockfile/manifest 版本一致，运行双 Node 22 回归，并用固定 SHA-256 的官方 fnpack 1.3.4 构建未签名包、验收实际解包内容。
- 手动运行 `Isolated checks`：验收通过后构建签名包，将 FPK 和 SHA-256 上传为保留 30 天的 Actions artifact，下载链接显示在运行摘要中。
- 发布 GitHub Release：固定检出事件提交，验收通过且标签严格等于 manifest 版本（当前为 `v0.2.0`）后，构建签名包并上传 FPK 和 SHA-256 至该 Release；附件已存在则报错，不覆盖。

签名材料仅在临时目录中解码，退出时清理；缺少密钥、签名记录或校验失败均停止上传。签名记录检查不等于独立密码学验签。CI 不自动安装或部署到 NAS。

[0.3.5 表单与规模验收](docs/0.3.5-forms-and-size-acceptance.md) · [跨文件系统恢复与验收](docs/0.3.4-cross-filesystem-acceptance.md) · [授权共享与验收](docs/0.3.3-authorized-shares-acceptance.md) · [HTTP 入口与验收](docs/0.3.2-http-acceptance.md) · [当前设计](docs/superpowers/specs/2026-12-07-target-lifecycle-design.md) · [0.3.x 分层与真机验收](docs/0.3.0-target-lifecycle-acceptance.md) · [原始界面基准](design/proxmox-backup-mockup.svg)。历史记录：[手动闭环](docs/manual-workflow-acceptance.md)、[0.2.0](docs/first-version-integrated-acceptance.md)、[0.2.1 UI](docs/ui-redesign-acceptance.md)、[0.2.2 真机与重启](docs/0.2.2-real-device-acceptance.md)。旧版真机结论不代表本版验证。
