# nicePro 部署、运维、备份恢复与多后端验证指南

## 1. 本地开发与全量验证（Windows / Linux / macOS）

前置依赖：`Node >= 22.0.0 < 23.0.0`、`pnpm@10.28.0`。

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm probe:node
pnpm probe:workers
pnpm audit:drafts
```

## 2. 启动隔离 PostgreSQL 与远程 libSQL (`sqld`) 测试后端

使用独立 [docker-compose.test.yml](../docker-compose.test.yml)（绝不连接任何生产库或仓鼠窝数据目录）：

```bash
docker compose -f docker-compose.test.yml up -d --wait
```

`--wait` 会等待两个容器健康检查通过（`sqld` 镜像不含 wget/curl，健康检查使用 bash `/dev/tcp` 端口探测）。

随后注入测试环境变量并运行真实后端契约矩阵：

```powershell
$env:NICEPRO_PG_DSN = "postgres://nicepro_test:nicepro_test_password@127.0.0.1:55432/nicepro_test"
$env:NICEPRO_LIBSQL_URL = "http://127.0.0.1:18080"
pnpm test
```

> 注意：PG 与 `sqld` 是多个测试文件共用的单一数据库（p6/p7/p8 会建表并 `DROP` 同名表）。设置上述任一变量时，`vitest.config.ts` 自动关闭文件级并行，避免 DDL 竞态（曾复现 `relation "items" does not exist`）。未设置时纯本地用例仍并行运行。

清理隔离测试容器与卷：

```bash
docker compose -f docker-compose.test.yml down -v
```

## 3. Cloudflare Workers + D1 部署与隔离测试

- 测试专用配置位于 [packages/runtime-workers/wrangler.test.jsonc](../packages/runtime-workers/wrangler.test.jsonc)（严禁复用生产 D1/R2 绑定）。
- 产物隔离验证：`pnpm probe:workers` 通过 `esbuild --platform=neutral` 打包并扫描确认 0 条 `better-sqlite3`、`node:fs`、`node:sqlite`、`pg-native` 引用。
- 如需运行真实远端 D1 测试，请在受控环境配置独立测试库凭据：`NICEPRO_CF_ACCOUNT_ID`、`NICEPRO_D1_TEST_DATABASE_ID`、`NICEPRO_CF_D1_API_TOKEN`（最小权限令牌，禁止作为业务客户端 Bearer 令牌分发）。

## 4. NAS 与容器部署注意事项

- **SQLite 活库原则**：SQLite 数据库文件必须位于与 `nicePro` Node 进程同主机的本地持久卷（禁止将活库放在 SMB/NFS 网络共享盘），其他客户端一律通过 HTTP 访问。
- **密钥管理**：所有数据库连接串与令牌仅在服务端通过 `SecretRef`（`env:`、`binding:`、`secret:`）解析；Console 仅开放给拥有 `nicepro.admin` 权限的管理员。
- **备份与跨库迁移**：
  - 同库灾备：SQLite 使用一致性快照/导出；PostgreSQL 使用 `pg_dump`；D1 使用平台备份。
  - 跨库迁移（12 个有向组合）：统一使用 `@nicepro/migration` 版本化数据包（`manifest.json` + 规范排序 NDJSON + SHA-256 附件清单），导入默认暂停历史 Webhook 外发（`webhookReplayPolicy: "paused"`），并通过 `canonicalDigest` 与附件 SHA-256 校验后才允许管理员显式激活目标档案。
  - 回退边界：目标库开放新写入后，不可仅通过切回旧连接地址完成回退，必须先导出增量或执行反向迁移。
