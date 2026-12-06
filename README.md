# Proxmox Backup

飞牛 fnOS 上的第三方 PBS 图形界面。采用 Node.js 22 + Express、React + Vite，计划依赖独立的 [PBS CLI FPK](https://github.com/Timandes/fnos-pbs-client-cli)，不重复分发 PBS 客户端。并非飞牛或 Proxmox 官方产品。

飞牛应用包名为 `proxmox-backup`，计划使用统一网关前缀 `/app/proxmox-backup`。

- [v0.1 规格](docs/proxmox-backup-spec.md)
- [界面原型](design/proxmox-backup-mockup.svg)

当前是模拟原型，不是可安装 FPK，不接触真实 PBS、CLI、凭据或文件。示例状态随页面刷新重置。

```sh
npm ci
npm run build
npm test
npm start
```

本地访问 http://127.0.0.1:4173。原创代码采用 [Apache-2.0](LICENSE)。
