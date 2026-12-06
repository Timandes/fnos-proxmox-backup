# Proxmox Backup

飞牛 fnOS 上的第三方 PBS 图形界面。采用 Node.js 22 + Express、React + Vite，依赖独立的 [PBS CLI FPK](https://github.com/Timandes/fnos-pbs-client-cli)，不重复分发 PBS 客户端。并非飞牛或 Proxmox 官方产品。

飞牛应用包名为 `proxmox-backup`，使用统一网关前缀 `/app/proxmox-backup`。

- [v0.1 规格](docs/proxmox-backup-spec.md)
- [界面原型](design/proxmox-backup-mockup.svg)

当前正式界面沿用已确认的原型布局：左侧导航、中间任务、按操作展开的右侧面板。默认首页不展示表单。本地和 fnOS 使用同一套 React 界面；原设计图保留作为设计基准。

```sh
npm ci
npm run build
npm test
npm start
```

本地访问 http://127.0.0.1:4173，仅展示无共享、无任务的只读预览，不调用 CLI 或连接 PBS。完整交互使用隔离 HTTPS 网关验收；正式运行由 fnOS 提供管理员身份与共享授权。原创代码采用 [Apache-2.0](LICENSE)。

## fnOS 网关诊断（开发中）

`npm run build` 将同一任务工作区分别构建至本地 `dist/` 和 fnOS `dist-fnos/`。fnOS 服务入口为 `proxmox-backup-gateway.mjs`，由非 root 的包用户启动，只监听 `${TRIM_APPDEST}/proxmox-backup.sock`。入口使用 `/app/proxmox-backup/`；管理员可查看本地 CLI 版本，不需要备份服务器地址或凭据。诊断报告的是 CLI 自报版本（例如 `4.0.11`），不展示 Debian 包的修订号（例如 `-1`）。诊断不等于已经验证备份服务器连接。

本地测试使用回环 HTTP 和临时测试可执行文件，覆盖网关路由、身份头校验和探测结果。0.1.5 已在测试 NAS 验证管理员桌面入口、CLI 4.0.11 和 Socket `0600`，并完成真实 PBS 只读连接测试；伪造身份头等攻击场景的真机验收仍待单独执行。

### 打诊断 FPK

在 Linux x86-64 上用 Node.js 22、C 编译器（cc）、Python 3 和飞牛官方 fnpack 构建：

```bash
./scripts/build-proxmox-backup-fpk.sh /绝对路径/fnpack ./out
```

默认生成未签名诊断包，仅用于有权手动安装测试包的设备。如果飞牛要求签名，可在本地把开发者私钥和证书的路径作为第三、四个参数。不要把私钥提交到仓库。打包脚本会测试代码、只打入 fnOS 生产构建和运行依赖，然后回读 FPK 检查清单、入口和包内容。

真机先安装 Node.js 22 和 Proxmox Backup Client，再手动安装诊断包；此时不验证商店拉取 CLI 的能力。0.1.1 已在真机验证管理员入口与 CLI 版本探测。用管理员打开应用，应看到本地 CLI 诊断状态；普通账号不能直接读诊断 API。若应用打不开，先查应用日志和网关，勿放宽 Socket 权限。如安装界面要求签名，用签名包重试，不关闭校验。

仓库根目录的 Apache 2.0 许可证随包保留在 `app/server/licenses/Apache-2.0.txt`，而非 FPK 根目录的安装协议位置。

### 连接测试（0.1.5 开发版）

在飞牛桌面以管理员身份打开应用，填写 PBS 地址、端口（默认 8007）、Datastore、命名空间（留空为根）和凭据（API Token ID＋密钥，或含 Realm 的用户名＋密码）。测试账号及 Token 可在所需路径上授予只读的 `DatastoreAudit`，不需要授予备份写入权限。若 PBS 用自签名证书，请从可信管理渠道取得服务器的 SHA-256 指纹；仅在系统 CA 无法验证时使用该指纹。请通过可信 HTTPS 访问飞牛界面（默认端口 5667）。HTTP 下不显示凭据表单；如果内嵌入口阻止表单提交，用「在浏览器新标签页打开」。

测试只执行指定命名空间的备份组列表查询，不保存连接配置或密钥，不执行备份、恢复、删除或清理。失败后可展开错误详情，查看分类提示与诊断代码；不返回 CLI 原始日志。成功表示 Token 能查询它有权看到的组，不代表能写入或能恢复。

0.1.5 修复正式网关 `umask 0177` 使临时目录缺少执行权限、测试在 CLI 启动前返回 502 的问题。连接测试显式将自己新建的 HOME、config 和 cache 目录设为 `0700`，不改变全局 umask；网关 Socket 保持 `0600`。回归覆盖该 umask 下根命名空间查询、临时目录权限及成功／失败后的清理，并启动正式入口验证 Socket 权限和匿名请求拒绝。

既有 0.1.5 真机验收结论（设备、地址和存储标识已泛化）：部署源码与构建产物一致；通过飞牛 HTTPS 桌面内嵌应用，以现有 API Token 和独立核对的证书指纹查询测试存储根命名空间，连接测试返回 HTTP 200 / connected。页面显示成功、无错误详情，密钥输入框清空、临时目录清理，非 root 包用户、umask 0177 与 Socket 0600 均保持。未改变测试服务器证书、授权或备份数据。该结论只覆盖只读连接。


开发者验收：从待发 FPK 解出 `app.tgz` 中的 `server/`，在装有 Playwright、Chromium 和 OpenSSL 的 Linux 上运行 `node scripts/check-proxmox-backup-browser.mjs /解包目录/server /CLI路径/proxmox-backup-client`。该回归测试只访问本机的模拟飞牛网关和 PBS HTTPS 接口，用真实 CLI 4.0.11 检查密钥输入、提交、成功/失败处理和 HTTP 输入保护。可用 `PB_CHROMIUM` 指定已安装的 Chromium。


### 手动闭环（0.1.9 测试版）

管理员可以从服务端返回的已授权共享创建任务，手动备份、读取该任务的快照，并恢复到授权共享内尚不存在的新目录。任务与最近运行结果存于 `${TRIM_PKGVAR}/workflow/`，不保存密码或 Token 密钥；每次操作重新输入凭据，提交后清空。运行中重启将记录为中断，不自动重试。

应用声明 `proxmox-backup/test-data` 共享和 `trim.file.sharedAccess`、`trim.file.userAcl` 两个 scope。后端经飞牛私有 API Socket 每次重新查询共享授权，并按网关用户 UID 检查实际路径 ACL。管理员可在应用设置中授权已有目录；授权 API、scope 或 token 不可用时停止操作。浏览器只使用共享 ID 与相对路径，不接收系统绝对路径。系统要求提高至 fnOS 1.2.0401；共享授权接口已在独立获授权的真实测试中验证。

文件操作仅支持 Linux。备份先复制至私有暂存区，拒绝符号链接、硬链接、特殊文件与越界；备份输入和恢复发布上限为 64 MiB / 4096 项。恢复在应用私有区执行并监控暂存体积，超限终止且不发布；监测不是硬磁盘配额，可能短时超限，启动前要求至少 256 MiB 可用空间。恢复校验后由随包 helper 使用 `renameat2(RENAME_NOREPLACE)` 原子发布，不打开或覆盖已有目标；不支持跨文件系统恢复，也不使用覆盖式回退。

手动链显式使用 `--crypt-mode none`，只验证 TLS 传输，不启用备份客户端加密。凭据通过 FD 3 传给固定 CLI，不进入 argv、任务 JSON、浏览器持久存储或原始日志。CLI 输出只用于有界 JSON 解析和固定分类，页面和运行记录不返回原文。0.2.0 增加下述受保护条件下的日定时；仍无删除/清理、覆盖恢复、多引擎或任意命令接口。

隔离验收与真实 PBS 验收分别记录。真实测试已另获授权，仅使用专用命名空间及合成文件；备份、任务快照和 0.1.9 桌面新目录恢复均返回 HTTP 200，管理员读回两文件 SHA-256 一致，已有目标返回 409 且哨兵未变。网关 umask 0177 和 Socket 0600 保持。未改 PBS 证书、既有 ACL 或已有备份。

完整隔离检查、合成文件校验值、测试包 SHA-256 与尚未验证项见 [验收记录](docs/manual-workflow-acceptance.md)。

0.1.7 修复真实 fnOS 受保护父目录仅允许遍历时的错误拒绝：路径锚定改用 Linux `O_PATH`，保留 `O_DIRECTORY | O_NOFOLLOW`，实际源目录/文件仍在读取时校验权限。不会为穿越父目录额外要求枚举权限，不改共享 ACL，也不放宽 Socket 权限。

0.1.8 修复 CLI 恢复继承 Socket umask 的问题。随包的非特权启动器只在 CLI 子进程设置 `0077` 后 `execv` 固定依赖路径，保留 PID 和 FD 3；网关仍为 `0177`、Socket 仍为 `0600`。CLI 自建的嵌套目录可安全使用 `0700`，新文件保持仅所有者可读写。Unix 源码测试需要 C 编译器来构建启动器。

0.1.9 修复真实 CLI 恢复时额外读取受保护祖先目录的问题：恢复子进程以服务端新建的私有暂存目录为工作目录，仅接收固定相对目标 `payload`；监测和原子发布仍使用规范绝对路径。不放宽祖先或共享权限。回归覆盖祖先 `0111`、网关 `0177` 下的恢复与 SHA-256 校验。

### 已保存任务编辑（0.1.10 开发版）

选择已保存任务后点「编辑任务」，可修改来源和非秘密连接配置，取消则丢弃未保存内容。保存不会执行备份，手动运行时仍需重新输入凭据。任务 ID 和备份组保持；只改名称保留最近结果，修改来源或连接后显示「尚未运行」，清除旧结果和页面快照选择。授权已撤销或路径越界的修改会被拒绝，运行时再次验证共享和文件边界。旧 0.1.9 任务可直接加载，无需迁移。

推送到开发分支会触发 Linux / Node 22 CI：构建、完整回归和真实构建页面的合成 HTTPS 浏览器闭环。只使用临时共享、合成 CLI 和合成凭据，不配置部署、NAS/PBS 或签名密钥，不安装 FPK。

本机可以复现配置页面验收：

```sh
npm ci
npm run build
npm test
npm ci --prefix scripts/browser-tools
scripts/browser-tools/node_modules/.bin/playwright install chromium
PB_PLAYWRIGHT_MODULE="$PWD/scripts/browser-tools/node_modules/playwright" \
  node scripts/check-proxmox-backup-workflow-browser.mjs "$PWD" --configuration-only
```

Linux 上去掉 `--configuration-only`，同一浏览器脚本还会运行编辑后的来源和命名空间备份、快照、新目录恢复、已有目标拒绝和两文件 SHA-256 校验。测试工具独立锁定，不进入运行时 FPK。

### 首版整体候选（0.2.0）

本次首版增加每任务显式启用的每日定时、明确 IANA 时区与下次执行、最多 500 条持久运行记录和认证/权限/TLS/网络的脱敏失败提示。定时默认关闭，当前配置成功手动备份后才可申请启用；错过、忙碌不补跑，重启不追补，失败后暂停。来源或目标改变会关闭定时并使原凭据绑定失效。

**生产定时尚不可用。** 没有经验证的系统独立密钥服务、PBS 最小权限检查和当前管理员身份适配时，安装包拒绝启用，不保存明文、不读取现有用户密钥。受保护密文库与完整调度链在隔离环境以独立合成密钥/权威模拟核验测试；这不等于完成真实 fnOS/PBS 集成。手动密码与 Token 继续仅用于单次操作，定时须单独明确提交专用 Token，绑定任务/拥有者/来源/完整目标，受 AES-256-GCM 保护。

整体验收只运行本机与 Linux CI、临时合成共享及模拟服务。最终测试 FPK 由官方 fnpack 生成并回读，随后对实际解包后端和构建页面再验收。不会自动升级 NAS、启用真实定时或发布到应用商店。

具体测试数、最终包校验值、分层证据与生产缺项见 [0.2.0 首版整体验收](docs/first-version-integrated-acceptance.md)。


### 任务工作区重设计（0.2.1）

正式入口采用原 demo 的导航与任务列表，首页默认收起操作面板。新建/编辑按“来源 → PBS 目标 → 确认”组织；备份、快照查询使用单次凭据；新目录恢复分位置与确认两步。连接测试、CLI 状态和共享授权位于连接设置，运行记录位于所选任务详情。HTTP 不显示秘密输入，定时保持现有安全能力检查，不增加生产定时集成。

已有任务的编辑、备份、快照查询、恢复和计划变更要求携带当前非秘密配置的 SHA-256 前提。网关拒绝缺少前提的旧页面，后端在执行锁内比对；配置已变时返回 409 / task_changed，不启动 CLI、不覆盖配置。升级后保留的旧浏览器页面须刷新。配置变化或共享授权撤回会清除旧面板/快照；载入任务的连接表单按配置版本重建并清空秘密。

[已确认交互设计](docs/superpowers/specs/2026-12-06-ui-redesign-design.md) · [实施与验收](docs/ui-redesign-acceptance.md)。只改进现有能力的呈现，不解除 64 MiB / 4096 项、同文件系统恢复和生产定时未集成等边界。
