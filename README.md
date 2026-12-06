# Proxmox Backup

飞牛 fnOS 上的第三方 PBS 图形界面。采用 Node.js 22 + Express、React + Vite，计划依赖独立的 [PBS CLI FPK](https://github.com/Timandes/fnos-pbs-client-cli)，不重复分发 PBS 客户端。并非飞牛或 Proxmox 官方产品。

飞牛应用包名为 `proxmox-backup`，计划使用统一网关前缀 `/app/proxmox-backup`。

- [v0.1 规格](docs/proxmox-backup-spec.md)
- [界面原型](design/proxmox-backup-mockup.svg)

当前包含本地模拟原型和可手动安装的 fnOS 开发版 FPK。模拟原型不执行 CLI，示例状态随页面刷新重置。

```sh
npm ci
npm run build
npm test
npm start
```

本地访问 http://127.0.0.1:4173。原创代码采用 [Apache-2.0](LICENSE)。

## fnOS 网关诊断（开发中）

`npm run build` 分别产出原型 `dist/` 和只读诊断 `dist-fnos/`。fnOS 服务入口为 `proxmox-backup-gateway.mjs`，由非 root 的包用户启动，只监听 `${TRIM_APPDEST}/proxmox-backup.sock`。入口使用 `/app/proxmox-backup/`；管理员可查看本地 CLI 版本，不需要备份服务器地址或凭据。诊断报告的是 CLI 自报版本（例如 `4.0.11`），不展示 Debian 包的修订号（例如 `-1`）。诊断不等于已经验证备份服务器连接。

本地测试使用回环 HTTP 和临时测试可执行文件，覆盖网关路由、身份头校验和探测结果。0.1.5 已在 NAS-11 验证管理员桌面入口、CLI 4.0.11 和 Socket `0600`，并完成真实 PBS 只读连接测试；伪造身份头等攻击场景的真机验收仍待单独执行。

### 打诊断 FPK

在 Linux x86-64 上用 Node.js 22、Python 3 和飞牛官方 fnpack 构建：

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

2026-12-06 15:44（Asia/Shanghai）真机验收：NAS-11 已安装 0.1.5，部署源码哈希与构建产物一致。通过飞牛 HTTPS 桌面内嵌应用，以现有 API Token 和经 PBS 管理通道独立核对的证书指纹，查询 `pbs-2.timandes.net:8007` 的 `main`、根命名空间（表单留空）。`POST /app/proxmox-backup/api/connection/test` 返回 HTTP 200、`{"state":"connected"}`，页面显示连接成功，无错误详情，密钥输入框自动清空。测试后临时目录已清理，非 root 包用户和 `umask 0177`、Socket `0600` 均保持；未修改 PBS 证书、权限或备份数据。该验收只证明备份组列表可读，不涵盖写入或恢复。


开发者验收：从待发 FPK 解出 `app.tgz` 中的 `server/`，在装有 Playwright、Chromium 和 OpenSSL 的 Linux 上运行 `node scripts/check-proxmox-backup-browser.mjs /解包目录/server /CLI路径/proxmox-backup-client`。该回归测试只访问本机的模拟飞牛网关和 PBS HTTPS 接口，用真实 CLI 4.0.11 检查密钥输入、提交、成功/失败处理和 HTTP 输入保护。可用 `PB_CHROMIUM` 指定已安装的 Chromium。
