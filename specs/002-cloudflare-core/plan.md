# 实施方案

## 技术基线与复用决策

沿用本仓库现有 Workers Static Assets SPA、Wrangler、Node 测试和锁文件，不替换框架。Cloudflare 原生资源按用途分工：Workers 运行 API/鉴权，D1 保存身份、账户和账本，R2 保存私有音频对象；外部 AI/TTS 通过小型 OpenAI-compatible HTTP provider 接入，密钥放 Worker secrets，不在 D1 存储。暂不引入支付 SDK、ORM、身份框架或音频队列，避免在本轮没有真实服务配置时增加不可验证的依赖。

复用调查结果：仓库已含 Worker 路由与 Wrangler 本地 D1/R2 占位绑定；Cloudflare 官方 D1 `batch()` 会在一个 SQLite 事务中顺序执行并整体提交/回滚，但 `UPDATE` 未命中并不会使批次失败，因此余额条件必须以可判定的 SQL/约束设计配合结果检查。Workers AI 提供 OpenAI-compatible chat endpoint，可复用 provider 合约；本轮继续保持 provider 可配置以便用户选择其他网络模型。R2 Worker binding 支持私有对象读写；不配置公开 bucket。Cloudflare R2 presigned URL 需要 S3 签名凭证，当前不引入，优先由 Worker 鉴权代理读取对象。

参考：Cloudflare D1 Database 文档（atomic `batch()` 与条件更新注意事项）；Workers AI OpenAI-compatible endpoints；R2 Workers API 与 presigned URL 限制。

## 架构

- `src/worker.js`：API 路由、统一错误、安全响应头和 SPA fallback。
- `src/auth/`：邮箱验证码 HMAC、session 哈希、限流契约和认证路由。
- `src/data/` + `migrations/`：D1 schema、挑战消费、账户/账本原子操作。
- `src/providers/`：注入式 fetch 的 chat stream 与 TTS provider；默认关闭。
- `src/media/`：R2 私有写入/鉴权读取，音频元数据关联用户及保留时间。
- `src/admin/`：管理鉴权、积分调整与账本查询。
- `src/index.html`：将当前骨架页升级为最小可用 UI，并保留路由与错误状态。

## 数据及安全约束

D1 迁移只面向新的本地/专用 Cloudflare database。用户标识、challenge、session、账户、账本、对话元数据、音频元数据分表；不存原始验证码或 session token。所有积分以安全整数记账、校验边界、余额非负。幂等唯一键按用户作用域，写操作和流水同一原子批次；扣款使用条件更新并明确检查结果，不依赖“UPDATE 未命中即回滚”。管理员积分调整必须有审计原因。

TTS provider 只有在运行配置显式声明音色已获授权时才启用；不得以人物姓名作为默认声线或提供克隆第三方公众人物的预置配置。R2 bucket 保持私有，Worker 在读取时检查登录态、所有权和音频过期时间。管理员通过验证过的邮箱 allowlist 或运维管理的 D1 role 授权；积分调整流水记录操作者。日志排除凭证、验证码、对话全文和媒体内容。

## 验证

按功能分层跑 Node 单元测试、D1 本地 migration/integration、静态构建与 Wrangler 本地 smoke test。D1 并发测试验证同一个幂等键并发重复请求只产生一次账变，并验证不同请求争抢余额时余额不为负。所有第三方请求 mock；没有 secrets 的 CI 只运行离线验证。完成后做独立代码/安全审查，不跑类型检查或格式化。

## 部署边界

CI 保持测试-only。首次 Cloudflare 登录和新资源创建待本人完成账号登录后继续；资源使用新的唯一名称，禁止执行任何旧 database 命令。先部署不含真实支付的隔离 preview，验证登录、聊天 mock/配置、音频私有读写和健康检查，再讨论生产域名与线上计费。
