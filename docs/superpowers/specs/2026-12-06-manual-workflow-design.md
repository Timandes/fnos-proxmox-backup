# 手动备份、任务快照与恢复

初始阶段在现有开发分支实现管理员最小闭环，仅运行隔离服务和合成文件。后续 0.1.9 真实验收另获明确授权，结果见 [验收记录](../../manual-workflow-acceptance.md)。0.1.10 的任务编辑阶段获准普通提交和推送，但只做本机/CI 隔离验证，不接触真实设备、不部署、不合并 main、不创建 PR。

## 方案与边界

复用现有网关、CLI 4.0.11 与 TLS 校验，增加共享授权适配器、私有任务存储、受限 CLI 执行器和任务页面。不会接受浏览器传来的绝对路径或共享根目录。来源为系统声明的 data-share 和开放 API 返回的共享授权目录；每次访问通过开放 API 检查管理员 UID 的文件 ACL。API 缺失、授权撤销或路径不安全时拒绝操作。

凭据只在单次操作内存和 CLI FD 3 中存在，每次操作重新输入。任务 JSON 不含 secret，只保存非敏感连接字段、来源共享 ID/相对路径、固定归档 data.pxar、独立随机备份组 gui-<UUID>、运行结果。服务启动后将残留 running 标为 interrupted，不自动重试。全服务一次只运行一个工作操作。

来源先复制到应用私有暂存区，然后 CLI 备份该副本。目录通过 Linux /proc/self/fd 锚定遍历，拒绝符号链接、硬链接和特殊文件；每个文件检查调用用户读取权限。恢复先落应用私有暂存区，校验并复制为私有干净目录后，经固定目录描述符和随包 Linux helper 调用 renameat2(RENAME_NOREPLACE) 原子发布。已有目标（包括空目录和符号链接）均拒绝，不对共享中的已有条目 open/chmod，不使用覆盖式回退；跨文件系统恢复安全拒绝。备份输入和恢复发布最多 64 MiB、4096 项。恢复暂存每 25ms 检查体积/条目并在超限时终止子进程，但这不是硬磁盘配额，可能短时超限；启动前要求 256 MiB 可用空间。该实现针对 Linux fnOS；非 Linux 环境安全拒绝文件操作。

只使用 TLS 传输和已有证书信任/指纹。本阶段明确 --crypt-mode none，不创建、持久化或假定存在客户端加密密钥；界面说明未启用客户端加密。CLI 标准输出/错误均有大小和超时限制，不作为日志或响应返回。

## API（均位于 /app/proxmox-backup/api）

所有接口要求可信网关管理员身份；POST 还要求 same-origin HTTPS JSON。失败返回 {error: <稳定代码>}，不返回原始异常。

- GET /shares -> {shares:[{id,label,readable,writable}]}；不暴露内部绝对路径。
- GET /tasks -> {tasks:[task]}。
- POST /tasks {name,shareId,source,connection} -> 201 {task}。connection 为现有连接表单去掉 secret 的字段。
- POST /tasks/:id {name,shareId,source,connection} -> {task}。完整非秘密配置更新，要求同样的管理员/HTTPS/JSON 校验与当前共享授权；任务 ID、备份组、状态和运行记录不能由请求覆盖。运行期间拒绝编辑。更改来源或连接清除最近结果并重置 idle，只改名称则保留结果；任务 ID/备份组稳定。
- POST /tasks/:id/backup {secret} -> {run}。
- POST /tasks/:id/snapshots {secret} -> {snapshots:[{snapshot,archives:['data.pxar']}]}；只列该任务的备份组，归档由 snapshot files 校验。
- POST /tasks/:id/restore {secret,snapshot,archive,shareId,destination} -> {run}；archive 仅允许该快照中的 data.pxar。

Task: {id,name,shareId,source,connection,archive,backupId,state,lastRun?}；state 为 idle/running/succeeded/failed/interrupted。Run: {id,kind,state,startedAt,finishedAt?,detail?,snapshot?,archive?,destination?}。任务 ID 与备份组由服务端生成，浏览器不能覆盖。运行状态存于应用数据目录；中断/失败不显示成功，不自动重试。

任务编辑复用原 JSON 结构，0.1.9 旧任务无需迁移。保存只校验相对路径格式和当前来源共享授权，不读取来源内容或联系 PBS；运行时重新检查授权、目录边界、链接和逐文件 ACL。编辑先原子写入成功，再替换内存任务；失败保留原配置。多个编辑标签页采用最后成功保存的完整配置，不提供合并。编辑表单不含凭据，编辑时隐藏运行表单；保存后清除浏览器中的快照选择，避免用旧连接选择恢复。

## 验证

测试必须先红后绿：两个合成文件经备份/快照/恢复后 SHA-256 一致；缺共享授权、ACL 拒绝、路径越界/链接、已有目标、错组快照/归档、CLI 失败、并发与重启中断、凭据不出现在 argv/输出/持久状态。测试 FPK 解包后使用其中的服务模块和前端产物再验收。合成 CLI 或 PBS 协议夹具的结果不等同于真实 PBS 备份验收，分别记录。
