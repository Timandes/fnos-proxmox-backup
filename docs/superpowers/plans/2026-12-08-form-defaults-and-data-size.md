# 表单默认值与数据规模 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 完成用户确认的五项表单与人为限额修正。
**Architecture:** 后端统一名称校验，任务使用实时授权共享生成默认值；前端保留既有布局。共用文件系统空间检查取代数据总量限额。
**Tech Stack:** React、Node 22、SQLite、原生 Linux 发布辅助程序。
**Spec:** docs/superpowers/specs/2026-12-08-form-defaults-and-data-size-design.md

## Global Constraints

- 直接在当前开发分支实施，不合并 main、不开 PR；不新增依赖。
- 不读取真实密钥；不改 PBS 证书/ACL、备份数据或启用真实定时。
- 凭据不回显、不进入链接/日志；路径与权限保护保留。

## Review Focus

- 省略、空白、长名称和非法类型；旧任务与目标重启仍可读取。
- 默认任务名称只能来自实时授权共享；授权撤回不创建任务。
- 新窗口链接拒绝 URL 注入，绑定本次测试目标，不泄漏身份或密钥。
- 复制中空间骤降、CLI ENOSPC 应中止且不发布半成品。
- 跨卷多文件发布仍然禁止覆盖，私有权限和竞争保护不退化。

### Task 1: 名称与表单

**Files:** proxmox-backup-model.mjs、proxmox-backup-workflow.mjs、src/proxmox-backup-{ui,targets,panels,app}.jsx、src/proxmox-backup-ui-state.mjs、对应测试与 scripts/check-proxmox-backup-workflow-browser.mjs。
**Interfaces:** validateTask(body,{allowUnnamed:true}) 在授权解析前可返回空白名称，workflow 解析共享后生成名称；持久化只接收已生成名称。ConnectionFields/RequiredMark 保持现有 aria-label。serverUrl(target) 只生成合法 HTTPS 地址。

- [x] 写 API 默认名称、无授权、长名重启与 URL 安全用例；浏览器覆盖可选名称、所有必填 label 和错误链接。
- [x] 运行对应 Node 测试及隔离浏览器，确认缺少默认值/标记/链接而失败。
- [x] 实现后端默认值和 UI 提示、标记及链接。
- [x] Node 和 HTTP/HTTPS 浏览器通过；预期全部通过。

### Task 2: 去掉数据总量限额

**Files:** 新建 proxmox-backup-space.mjs，修改 proxmox-backup-files.mjs、workflow.mjs、errors.mjs、UI 错误文案与说明；file/workflow 测试及 fixture、打包脚本、README。
**Interfaces:** ensureSpace(path,bytes=0) 检查目标文件系统剩余空间并抛 insufficient_space/507；stageSource/publishRestore 外部接口保持不变。

- [x] 将旧固定限额测试改为 >64 MiB / >4096 项成功，保留不安全路径负例；添加空间骤降与 CLI ENOSPC 负例。
- [x] 在隔离 Linux 执行，预期旧代码因 size_limit 拒绝合法数据而失败。
- [x] 流式复制中检查可用空间，CLI 运行中检查暂存卷空间，结束后遍历安全性；实际 ENOSPC/EDQUOT 脱敏。
- [x] 运行 npm test、npm run build、HTTP/HTTPS 浏览器、隔离 Linux 完整测试；预期全通过（按平台记录 skip）。
- [ ] 更新当前行为文档，生成正式工具 FPK 并测试解包产物；核对 SHA-256。
- [ ] 完成一次独立最终审查，修复重要问题；提交、普通推送当前分支并核对 SHA 的 CI。不自动升级真实 NAS。
