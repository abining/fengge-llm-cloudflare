# 实施方案

使用官方 Cloudflare Workers Static Assets、D1 和 R2 绑定及固定版本 Wrangler。Worker 仅处理健康检查与未知 API 路由，其他请求交给 SPA 资源。资源 ID、bucket 和 database 名称保持明确占位，并禁用公开 workers.dev/preview URL，直到业务功能和 Cloudflare 账户配置经过审查。

GitHub Actions 在 PR 与主分支 push 上运行锁文件安装、Node 测试、静态资源构建和 Wrangler 本地 smoke test。工作流不部署、不需要凭据。此阶段先验证仓库和运行边界，不把旧 Node 服务或 PostgreSQL 迁入 Workers。
