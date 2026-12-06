# Proxmox Backup：v0.1 规格

状态：0.1.5 已修复正式网关 umask 导致的临时目录权限问题，并在 示例 NAS 的飞牛 HTTPS 桌面通过现有 API Token 验证 CLI 4.0.11 对 示例 PBS `example` 根命名空间的只读连接，HTTP 200 / connected；Socket 保持 0600。连接测试还支持用户密码认证，其完整验收另行执行。[界面原型](../design/proxmox-backup-mockup.svg)。GUI 与 [CLI FPK](https://github.com/Timandes/fnos-pbs-client-cli) 独立构建、独立升级。CLI 签名包已经过维护者真机验证并提交飞牛审核；审核和商店自动依赖安装尚未验证。

手动任务阶段：0.1.9 已在获授权的独立测试命名空间完成两合成文件的真实备份、任务快照及桌面新目录恢复；两文件 SHA-256 一致，已有目标 409 且未变，Socket 0600 和网关 umask 0177 保持。完整范围与限制见 [验收记录](manual-workflow-acceptance.md)。

后续 0.1.10 开发增加已保存任务编辑：只保存名称、来源共享 ID/相对路径和非秘密连接字段；每次运行重新输入凭据。任务 ID/备份组保持，名称修改保留最近结果，执行配置改变则重置为尚未运行并清除旧结果。配置保存检查当前共享授权和相对路径，运行时再次执行目录描述符和逐文件 ACL 检查。不新增任务格式版本，兼容 0.1.9 保存的 JSON。此阶段只做本机/CI 隔离验证，不部署真实设备。

## 1. 用户与范围

面向 fnOS 管理员，从 NAS 授权的共享目录创建文件级备份。首版闭环：配置目标 → 测试 PBS 连接 → 新建手动任务 → 查看运行结果 → 浏览任务快照与归档 → 恢复到授权共享内一个尚不存在的新目录。首版不做计划调度、保留/清理、覆盖恢复、VM 备份或浏览快照文件树。桌面导航和布局沿用原图：左侧备份任务、快照与恢复、连接设置；中间任务和最近结果；右侧恢复面板。

## 2. 包与运行方式

- 仓库：Timandes/fnos-proxmox-backup；原创代码 Apache-2.0。
- 已注册的应用显示名为 `Proxmox Backup`，GUI 包名（`manifest.appname`）为 `proxmox-backup`；首版 x86。
- Node.js 22 + Express，React + Vite；React 静态产物由 Express 提供；应用生命周期由 fnOS 管理。生产不运行 Vite 开发服务器。
- manifest 直接声明 `install_dep_apps=nodejs_v22:cn.timandes.fnos.pbs-cli`。不内嵌 CLI，不调用 apt，不在 GUI 安装脚本下载 DEB，不回退到 PATH 上同名程序。开发机可先手动安装两个依赖。CLI 上架后，在未安装依赖的真机验证应用中心拉取、升级和缺失依赖分别如何表现。
- 服务以 GUI 的专用非 root 用户运行；飞牛统一网关转发到应用安装 target 内 Unix socket，不监听额外 TCP 端口。桌面入口与 `gatewayPrefix` 使用 `/app/proxmox-backup`，静态资源和 API 都放在此前缀下。首个真机验证覆盖桌面入口、静态资源和 API；本地模拟原型仍从 `/` 打开。
- 网关负责验证登录，应用负责权限。0.1.5 只读诊断保持不变；0.1.6 测试版增加管理员手动任务、该任务快照和恢复到新目录接口，详情见 [手动闭环设计](superpowers/specs/2026-12-06-manual-workflow-design.md)。所有生产 API 要求网关提供有效用户 ID 且管理员标志为 true；缺失、格式非法、非管理员均拒绝。限制 Socket 访问并真机检查外部自带身份头不能绕过网关；写操作检查来源并防 CSRF。原型的本地 mock 服务不进 FPK。

## 3. 执行与数据

- CLI 固定使用 `/var/apps/cn.timandes.fnos.pbs-cli/target/bin/proxmox-backup-client`，版本探测和 PBS 连接测试分开。缺失、无法执行或版本不兼容时显示明确指引，不尝试自行安装。首个目标版本是当前 CLI 包内的 4.0.11-1。探测调用本地 `version --output-format json`，不传目标、不继承父进程的仓库或凭据变量；不把版本匹配视为 PBS 连接成功。逐条实测所用命令和 JSON 输出后再宣布更宽版本范围。
- 后端用固定命令与参数数组启动子进程，不经 shell，不提供任意 CLI 字符串输入。连接、备份、列快照、恢复各自做参数校验。PBS 连接测试基于指定命名空间列备份组，留空时不传 `--ns`，查询根命名空间，不以 datastore 全局状态为成功判据。
- 目标配置含地址、端口、datastore、namespace、Auth ID、凭据引用、TLS 信任信息。连接测试支持 API Token 或含 Realm 的用户名＋密码，失败只返回预设错误分类。TLS 使用可信 CA 或由管理员独立确认的指纹，不允许跳过验证；连接测试不保存凭据；后续若增加已保存目标，凭据仅保存在后端私有存储中。连接测试通过文件描述符传给 CLI，不进入命令行参数、日志或浏览器持久化。项目自定义环境变量统一使用 `PB_` 前缀；若 CLI 要求特定变量名（如 `PBS_PASSWORD_FD`），只在启动 CLI 子进程时按上游协议映射，不作为本项目配置项。
- 源与恢复目的地都从已授权共享选择；服务端验证规范路径及授权边界，拒绝越界、链接逃逸和覆盖。首次用声明的临时 data-share 验证 GUI 用户读写，不能把此权限假设推广到任意现有共享。
- GUI 非敏感数据存于应用数据目录；凭据只在单次请求内存中使用，每次运行重新输入，不保存目标密钥。最小对象：目标、任务、运行记录、恢复点。任务运行态：待运行 → 运行中 → 成功／失败；同一任务同时只能有一个运行。记录退出状态和脱敏日志；重启后不要把中断任务标为成功。恢复记录保留原目标、快照和归档的标识。

## 4. 真机验收顺序

1. 先验证点桌面图标能打开 GUI，网关静态资源和 API 正常。管理员可进入；普通用户、缺失用户身份及伪造请求不能执行操作。
2. GUI 自身运行账户执行 CLI version，记录版本；验缺依赖、CLI 升级后仍能运行，以及启停、卸载重装。验临时共享读写，未授权共享不可访问。
3. 在独立测试服务器（示例：`backup.example.com`）预建 `proxmox-backup-test` 命名空间，连接测试只对专用用户和 Token 授予该命名空间的 `DatastoreAudit`；验证空列表成功、错误指纹或无权限的命名空间失败。后续备份验收单独按需授予 `DatastoreBackup`，备份一小目录、恢复到新目录并比对 SHA-256。日志不泄露凭据。
4. CLI 上架后在干净设备复测依赖自动安装；GUI 签名与提审另行处理。代码仓初始化和本地模拟测试不算真机验收。

资料：[飞牛应用依赖](https://github.com/ckcoding/fnnas-docs/blob/55565f67a90327792e2255957f789076d77fdb0c/docs/core-concepts/dependency.md) · [飞牛统一网关](https://github.com/ckcoding/fnnas-docs/blob/55565f67a90327792e2255957f789076d77fdb0c/docs/core-concepts/gateway-registration.md) · [Proxmox 客户端](https://pbs.proxmox.com/docs/backup-client.html) · [PBS 权限](https://pbs.proxmox.com/docs/user-management.html)

## 5. 0.1.9 测试阶段边界

最小闭环已经隔离合成服务及实际解包浏览器验证。真实测试另获明确授权：专用命名空间的合成备份、任务快照及 0.1.9 桌面新目录恢复已成功，管理员读回两文件 SHA-256 一致。共享授权来自系统声明和开放 API，每次按用户 UID 校验 ACL；文件操作只在 Linux 实现。备份输入/恢复发布限制为 64 MiB、4096 项，恢复暂存监控并非硬配额。原子不覆盖发布依赖随包 Linux helper；跨文件系统恢复拒绝。当前不启用客户端加密，不承诺所有权、ACL 或完整元数据保真。既有 0.1.5 的泛化真机结论仅覆盖只读连接。后续其他真实 PBS 写入与应用升级仍须遵循明确授权范围。
