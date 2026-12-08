# Tasks

## 基础层

- [x] [T201] 建立 D1 schema 与账户/账本原子数据层：`migrations/0001_initial.sql`、`src/data/`；覆盖挑战/session 生命周期、整数范围、幂等和余额条件。
- [x] [T202] 完成数据层测试：`src/data/*.test.js`；覆盖重放、过期、幂等和并发/余额不足，使用 D1 本地模拟验证事务语义。
- [x] [T203] 增加邮箱 OTP 与 session 模块：`src/auth/`；HMAC 摘要、短期一次性挑战、限频、通用响应和安全 cookie。
- [x] [T204] 实现 OpenAI-compatible 对话 provider：`src/providers/chat.js`；流式解析、超时、长度上限、错误规整、默认禁用。
- [x] [T205] 实现经授权音色的 TTS provider：`src/providers/tts.js`；默认关闭、授权标记门禁、二进制响应校验。

## 用户功能

- [x] [T206] 实现 Worker API 路由与 SPA 页面：`src/worker.js`、`src/index.html`；邮箱登录、会话、账户、流式对话与稳定错误状态。
- [x] [T207] 实现私有 R2 媒体访问：`src/media/`；服务端生成对象 key、用户所有权校验、过期/清理处理、私有读取。
- [x] [T208] 实现最小管理员积分与审计控制：Worker 管理 API；邮箱 allowlist、原因必填、幂等写入、操作者审计与账本查询。
- [x] [T209] 实现并验证禁止项和滥用边界：OTP/对话限频、输入限制、错误日志脱敏、CORS/安全响应头。

## 验收与发布

- [x] [T210] 增加 D1 本地 migration/integration 与 Worker smoke tests，更新 `package.json`、Wrangler 配置和 GitHub CI。
- [x] [T211] 运行测试、构建、依赖审计和本地 Worker 验证；修复发现的问题，不做格式化/类型检查。
- [x] [T212] 独立审查 schema 幂等/并发、授权语音、私有音频、敏感数据和开源许可；问题修复后复验。
- [x] [T213] 在隔离新 D1/R2 部署 preview 并核对健康检查；核心 API 返回 200，且只绑定专用预览 D1/R2。邮箱 OTP secrets 与 GitHub 部署 token 尚未接好。只有所有验收项满足后评估生产发布。不得连接、导入或修改旧资源。
- [x] [T214] 按 Fish Audio REST 协议增加 TTS provider 与 mock 测试；仅允许固定 MP3 响应，并继续要求显式音色授权标记。验证未获授权时不发起上游请求。
- [x] [T215] 将邮箱 OTP 与聊天 provider 凭证配置为隔离预览 Worker Secrets，设置聊天模型参数，并按旧版配置为新注册用户入账 10 个欢迎积分。保持 Fish TTS 音色授权关闭。
- [ ] [T216] 使用隔离预览邮箱和测试用户完成真实 OTP 投递、会话注册及一次聊天请求；确认模型网关和邮件服务真实可用，测试后仅保留隔离预览测试数据。**尚未验收：**2026-12-08 本机及浏览器访问预览 `workers.dev` 均在 TLS 握手前失败，Worker tail 连接也被重置；没有发出本轮验证码请求，也没有把配置状态当作端到端成功。
