# Task workspace UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 让正式飞牛入口使用用户确认的原 demo 布局及完整任务交互。

**Architecture:** React 工作区统一入口；页面、按需面板、共享字段按职责拆分。复用现有同源 API、单次凭据传递和安全后端，不新增后端持久配置模型。

**Tech Stack:** React 19、Vite 6、Node 22、现有 Express 网关；Node test 与 Playwright。

**Spec:** `docs/superpowers/specs/2026-12-06-ui-redesign-design.md`

## Global Constraints

- 当前开发分支内实现，不改 main、不创建 PR、不操作真实 NAS/PBS。
- 首页默认收起右侧面板；左侧导航、中间任务、右侧操作面板。
- 单次最多 64 MiB / 4096 项；新目录恢复、同一文件系统，不提供覆盖或清理。
- 单次秘密只经 JSON POST/FD 3，不存 React 任务状态、浏览器持久存储、日志或 argv；HTTP 不渲染秘密输入。
- 生产定时无可信集成时保持不可用；测试夹具中的可用能力保留既有回归。
- 项目自定义配置 PB_；固定 CLI、网关、TLS、Socket 权限不变。

## Review Focus

- 多标签页改配置：刷新关闭旧草稿/快照，不能混用目标（Task 2 浏览器）。
- 请求中失去管理员权限：清空页面敏感输入及旧工作区，不显示成功（Task 2/3 浏览器）。
- POST 网络不确定：不能自动重试写操作，先刷新状态（Task 2 浏览器故障注入）。
- 多归档快照：明确选择归档，恢复确认保留任务与快照绑定（Task 3 浏览器）。
- 窄屏长名称：抽屉焦点约束、Escape/未保存退出、无横向溢出（Task 4 浏览器）。

---

### Task 1: 统一正式工作区入口和状态规则

**Files:** 新增 `src/proxmox-backup-app.jsx`、`src/proxmox-backup-ui-state.mjs`、`proxmox-backup-app-ui.test.mjs`；修改 `src/proxmox-backup.jsx`。

**Interfaces:** `BackupApp({secure?, embedded?})`；纯函数 `taskRevision(task)`、`validRelativePath(value,{required?})`、`mergeMetadata(previous,tasks,selectedId)` 返回选中项及失效标志。依赖现有 `workflowRequest`。

- [x] 先加失败测试：首页任务导航，无表单/面板；HTTP 无凭据；配置变化失效，状态变化不丢草稿；越界相对路径失败。
- [x] 执行 `node --test proxmox-backup-app-ui.test.mjs` 确认失败。
- [x] 实现工作区入口与纯状态函数；本地和 fnOS 使用同一正式入口，原 demo 图保留为设计基准。
- [x] 重跑目标测试、`npm run build`。

### Task 2: 按需任务面板与安全操作

**Files:** 新增 `src/proxmox-backup-panels.jsx`、`src/proxmox-backup-ui.jsx`；修改 app 和 `scripts/check-proxmox-backup-workflow-browser.mjs`。

**Interfaces:** `TaskWizard({task,shares,disabled,onSave,onDirty,onCancel})` 保存现有任务 POST 字段；`OperationPanel({kind,task,onSubmit,onCancel,disabled})` 使用原生非受控 secret 输入；`Panel({title,onClose,busy,children})`。

- [x] 改浏览器入口断言为任务主页并验证默认无表单，先运行配置验收确认旧 UI 失败。
- [x] 实现三步新建/编辑、任务表和详情页签、未保存确认、单次凭据备份与结果面板。
- [x] 适配已有创建、重载、非法编辑、取消、正常编辑、跨标签变更回归；增加授权失效、网络不确定结果验证。
- [x] 配置浏览器验收通过；权限与路径最终仍由服务端复核。

### Task 3: 快照、恢复、连接和历史

**Files:** 新增 `src/proxmox-backup-connection-ui.jsx`；修改 panels、app 与浏览器脚本、`scripts/check-proxmox-backup-browser.mjs`。

**Interfaces:** `ConnectionSettings({secure,embedded,tasks,shares,onDenied,onBusy})` 复用连接 API；`RestoreWizard({task,snapshot,shares,onSubmit,onDirty,onCancel})` 提交所选 snapshot/archive/shareId/destination；历史复用现有脱敏映射。

- [x] 在浏览器验收里先声明快照独立页、恢复两步、错误返回、更换归档等断言，确认新断言失败。
- [x] 实现读取快照的单次授权、快照列表和明确归档选择、新目录恢复及记录详情。
- [x] 将 CLI 状态、只读连接测试、共享授权移入连接页；HTTP 隐藏凭据；连接失败仅白名单内容。
- [x] 适配并保留两文件 SHA-256、目标已存在、CLI 失败、模拟定时完整闭环和生产定时关闭的回归。

### Task 4: 视觉、可访问性及整体交付

**Files:** 新增 `src/proxmox-backup-app.css`；修改浏览器测试、README、网关产物断言；新增 `docs/ui-redesign-acceptance.md`。

**Interfaces:** 原 demo 视觉基准，1050px 抽屉、650px 全宽；桌面 complementary，抽屉与确认框 dialog/焦点约束；关闭恢复焦点；运行中不提供取消或虚假百分比。

- [x] 浏览器加入窄屏长名称、键盘焦点、Escape/未保存、空列表/加载失败/多归档/权限撤回断言，确认对应失败。
- [x] 完成视觉和交互细节，修复回归；不将预览工具打入产品。
- [x] Node 22 完整 `npm test`、`npm run build`；运行真实构建的隔离配置及 Linux 文件闭环浏览器验收。可用时生成未签名包并验实际解包产物，否则明确平台限制。
- [x] 独立审阅最终变更并处理问题，记录实际执行结果及未验证项。按既有授权普通提交/推送，核对远端 SHA 与对应 CI；不发布、不开 PR。

## 计划自检

设计中的页面、面板退出、凭据生命周期、已有能力边界和异常均有对应任务。只增加 UI 状态与组件，不改文件/凭据/调度执行后端。用户已直接授权实现，本次在当前会话顺序执行，不再重复询问执行方式。

完成记录：代码 a85166e；本机 154 项 / 118 通过 / 36 Linux 跳过，Linux 154 项 / 153 通过 / 1 跳过；配置/完整文件/实际解包浏览器及官方未签名 FPK 均通过。详见 `docs/ui-redesign-acceptance.md`。
