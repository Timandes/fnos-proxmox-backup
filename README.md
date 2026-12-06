# Proxmox Backup

飞牛 fnOS 上的第三方 PBS 图形界面。采用 Node.js 22 + Express、React + Vite，计划依赖独立的 [PBS CLI FPK](https://github.com/Timandes/fnos-pbs-client-cli)，不重复分发 PBS 客户端。并非飞牛或 Proxmox 官方产品。

飞牛应用包名为 `proxmox-backup`，计划使用统一网关前缀 `/app/proxmox-backup`。

- [v0.1 规格](docs/proxmox-backup-spec.md)
- [界面原型](design/proxmox-backup-mockup.svg)

当前包含本地模拟原型和首个 fnOS 网关诊断实现，尚无可安装 FPK。模拟原型不执行 CLI，示例状态随页面刷新重置。

```sh
npm ci
npm run build
npm test
npm start
```

本地访问 http://127.0.0.1:4173。原创代码采用 [Apache-2.0](LICENSE)。

## fnOS 网关诊断（开发中）

`npm run build` 分别产出原型 `dist/` 和只读诊断 `dist-fnos/`。fnOS 服务入口为 `proxmox-backup-gateway.mjs`，由非 root 的包用户启动，只监听 `${TRIM_APPDEST}/proxmox-backup.sock`。入口使用 `/app/proxmox-backup/`；管理员可查看本地 CLI 版本，不需要备份服务器地址或凭据。诊断不等于已经验证备份服务器连接。

目前本地测试使用回环 HTTP 和临时测试可执行文件，覆盖网关路由、身份头校验和探测结果。fnOS 实际转发身份头、Unix Socket 权限及已安装 CLI 的 JSON 输出待真机验收。
