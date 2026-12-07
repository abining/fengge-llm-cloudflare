# Cloudflare 版部署骨架

## 目标

创建独立于 Node/PostgreSQL 参考版的 Cloudflare 仓库，先交付可由 GitHub Actions 验证的 Worker、SPA 静态资源和 Cloudflare 存储绑定骨架。此阶段不得被描述为可提供完整聊天、收费或用户管理的产品。

## 对照与验收

| 能力 | 本阶段实现 | 验收 |
|---|---|---|
| 独立版本控制 | 自有 Spec Kit 规格、Wrangler 配置和 Git 历史 | Cloudflare 仓库不共享参考仓库历史 |
| 静态页面 | Workers Static Assets SPA 路由 | `/` 与深链接响应 HTML；API 路径不会回退到 SPA |
| 存储绑定 | D1 和 R2 本地绑定占位配置 | 本地 Worker 可启动；配置只使用专用新资源占位，不连接旧数据库 |
| 健康检查 | `/api/health` 报告 binding 是否存在 | 缺绑定返回 503；不声称存储可读写或业务就绪 |
| 自动验证 | Node 单元测试、build 与本地 Worker smoke test | PR CI 运行成功且不需要 secrets |
| 安全边界 | 默认关闭 workers.dev 与 preview URL，不加载身份素材或生产密钥 | 发布树无 `.env`、用户数据、生成媒体或第三方身份资产 |

## 非目标

当前阶段不实现认证、聊天、D1 schema、积分账本、充值/支付、管理后台、TTS/R2 媒体 API，也不为用户提供生产入口。完成这些业务必须进入后续规格并提供并发、幂等和授权测试。
