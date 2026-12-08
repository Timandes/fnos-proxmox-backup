# HTTP 管理入口

用户明确要求去掉仅 HTTPS 可操作的限制，并已要求在当前会话直接实施、不反复确认。HTTP 与 HTTPS 飞牛桌面均可管理目标/任务/记录、测试连接、手动备份、读取快照和新目录恢复；不新增开关、协议警告或解锁。HTTP 的浏览器到 NAS 传输不加密；此决定不改变 NAS 到 PBS 的 TLS/指纹校验。

## 方案与选择

只删除提示会保留后端 HTTPS 拒绝、HTTP 缺失 Fetch Metadata 和 Web Crypto 的实际故障。单纯放行缺失安全头也会削弱跨站请求防护。因此采用完整协议兼容：非 opaque 的 HTTP/HTTPS 来源可交互；继续拒绝明确的跨站 Fetch Metadata；缺少该头时必须携带从管理员 status 接口获得的、绑定用户及当前服务进程的防跨站令牌。服务端已提供 expectedRevision，界面使用该值，不在非安全页面调用 Web Crypto。

## 边界

- 保留飞牛管理员身份、同源 JSON、配置版本、共享/ACL、路径/作用域及新目录不覆盖校验；不信任客户端伪造的 forwarded host 来放宽来源。
- status 返回防跨站令牌，前端仅在内存保存并经 `X-PB-CSRF` 提交。令牌不进入 URL、日志或浏览器持久存储；HMAC 绑定网关注入的用户 ID，进程重启即失效，不新增数据库或依赖。
- HTTP 来源必须是规范 HTTP/HTTPS Origin，拒绝 null、重复头、其他协议。现有带 same-origin Fetch Metadata 的客户端仍可工作；明确 cross-site/same-site 不得由令牌绕过。缺少 Metadata 时依赖令牌、JSON 自定义头与浏览器同源读取/CORS 边界。
- 任务只使用后端给出的有效 64 位 expectedRevision；缺少/格式错误时停止加载，旧任务/目标版本失效行为保留。
- 不更改 SQLite 凭据方案、CLI FD 3、Socket 0600、网关 umask 0177、CLI 子进程 0077 或生产定时门槛。
- 仅合成凭据/数据验收；不读取此前仅限旧轮次授权的真实密钥，不改 PBS 证书/ACL/数据。

## 验证

真实非安全 HTTP 主机名页面必须确认 `isSecureContext=false`、无 crypto.subtle、写请求缺少 Sec-Fetch-Site，并完成目标凭据复用、任务编辑、备份→快照→恢复 SHA-256、删除与负例。HTTPS 原闭环同时保留。后端覆盖缺失/重复/错误来源、错误用户或旧进程令牌、跨站、非 JSON、权限和旧版本。Linux Node 22.13+、正式构建和实际解包 FPK 分别验收；设备升级沿现有授权，真实 HTTP 桌面若缺少登录会话则由用户自行登录。
