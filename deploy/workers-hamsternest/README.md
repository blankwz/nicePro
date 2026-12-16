# 仓鼠窝（HamsterNest）Cloudflare Workers + D1 + R2 独立部署模板

> **安全原则**：本模板仅供部署到**全新独立**的 Cloudflare D1 数据库与 R2 桶，严禁直接填写你现有线上 `hamster-nest-db` 或 `hamster-nest-files` 的真实 ID，避免覆盖正在服务的旧线上环境。

## 1. 部署前隔离检查

在仓库根目录执行：

```bash
pnpm build
pnpm probe:workers
```

确认 `deploy-workers-hamsternest` 探针 `ok: true` 且 `violations: []`（零 `better-sqlite3`、`node:fs`、`provider-factory` 等 Node 专属依赖）。

## 2. 创建全新云端资源

```bash
npx wrangler d1 create nicepro-hamsternest-db
npx wrangler r2 bucket create nicepro-hamsternest-files
```

将 `wrangler.jsonc` 中的 `REPLACE_WITH_YOUR_NEW_D1_DATABASE_ID` 与桶名替换为新创建的资源（不要提交真实 ID 到 Git 仓库），并写入管理员密钥：

```bash
cd deploy/workers-hamsternest
npx wrangler secret put NICEPRO_ADMIN_TOKEN
```

## 3. 部署与数据导入

1. 先部署新 Worker：`npx wrangler deploy`
2. 通过 `nicepro migrate import`（配合 D1 REST 档案）或受控只读快照将迁移包导入新建的 D1，并同步附件至新建的 R2 桶。
3. 核对新 Worker 的 `GET /api/items`、`GET /api/inbox`、`GET /api/tasks` 与原线上数量及抽样内容一致后，再逐一切换客户端指向新域名；原线上环境全程保留可秒级回滚。
