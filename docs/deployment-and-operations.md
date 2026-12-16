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


## 5. 独立可执行 CLI（`pnpm nicepro` / `node apps/cli/dist/index.js`）

全部命令输出脱敏 JSON；退出码约定：`0` = 成功，`1` = 执行失败，`2` = 参数或用法错误。

```powershell
# 查看完整命令说明
pnpm nicepro --help

# 保存数据源档案（禁止明文密钥参数，密钥一律走 --secret-ref key=env:VAR）
pnpm nicepro profile save pg-main --state ./data/console-state.json --app prompts-vault `
  --provider postgres --transport tcp --dataset prompts-pg-1 `
  --connection sslMode=disable --secret-ref connectionString=env:NICEPRO_PG_DSN

# 真实建连体检并写入 verified 状态
pnpm nicepro profile diagnose pg-main --state ./data/console-state.json
pnpm nicepro doctor --state ./data/console-state.json --profile pg-main

# 为全新空库幂等初始化应用表结构（SQLite / PostgreSQL / libSQL 均支持）
pnpm nicepro db init --state ./data/console-state.json --profile sqlite-local

# 跨库迁移（export -> verify -> plan -> import）
pnpm nicepro migrate export --state ./data/console-state.json --profile sqlite-local --bundle ./tmp/bundle
pnpm nicepro migrate verify ./tmp/bundle
pnpm nicepro migrate plan --state ./data/console-state.json --profile pg-main --bundle ./tmp/bundle --confirm-dataset prompts-pg-1
pnpm nicepro migrate import --state ./data/console-state.json --profile pg-main --bundle ./tmp/bundle --checkpoint ./tmp/import.ckpt.json --init-schema
# 中断后断点续传：
pnpm nicepro migrate import --state ./data/console-state.json --profile pg-main --bundle ./tmp/bundle --checkpoint ./tmp/import.ckpt.json --resume

# 一键校验备份并保留最近 N 份
pnpm nicepro backup --state ./data/console-state.json --profile sqlite-local --out ./data/backups --keep 7

# 仅更新状态文件的激活记录（注意：不会热切换运行中的服务，运行中服务请通过 Console 激活或重启）
pnpm nicepro profile activate pg-main --state ./data/console-state.json --confirm-dataset prompts-pg-1
```


## 6. 生产部署指南（裸 Node / NAS Docker / Cloudflare Workers）

### 6.1 准备部署配置文件 `nicepro.deploy.json`

所有密钥一律使用 `SecretRef`（`env:` / `binding:` / `secret:`），生产模式未配置 `adminTokenRef` 会拒绝启动：

```json
{
  "app": "prompts-vault",
  "mode": "production",
  "stateFile": "./data/console-state.json",
  "listen": { "host": "0.0.0.0", "port": 18888 },
  "files": { "kind": "filesystem", "rootDir": "./data/files" },
  "adminTokenRef": "env:NICEPRO_ADMIN_TOKEN",
  "backup": { "cron": "0 3 * * *", "outDir": "./data/backups", "keep": 7 }
}
```

校验部署配置：

```powershell
pnpm nicepro config validate ./nicepro.deploy.json
```

### 6.2 裸 Node 启动

```powershell
$env:NICEPRO_ADMIN_TOKEN = "replace-with-strong-admin-token"
pnpm nicepro serve --config ./nicepro.deploy.json
```

- 首次启动（尚无激活档案）进入**引导模式**：`/console` 与 `/admin/*` 可用，`/ready` 返回 `503`，业务路由返回 `503`。在 Console 保存档案 → 点击「体检连通性」→ 若为全新空库点击「初始化表结构」（或执行 `pnpm nicepro db init --state ./data/console-state.json --profile <id>`）→ 激活后 `/ready` 自动变为 `200` 且业务接口即可正常读写。
- 可观测性端点：`GET /health`（存活）、`GET /ready`（真实 `describe()` 探活）、`GET /metrics`（需 `nicepro.admin` Bearer 令牌，Prometheus 文本格式）。

### 6.3 NAS / Linux Docker 部署（amd64 & arm64）

```bash
# 1. 在宿主机准备数据目录与配置
mkdir -p ./data/files ./data/backups
# 将 nicepro.deploy.json 放入 ./data/nicepro.deploy.json（stateFile 写 /data/console-state.json）

# 2. 启动 nicePro（单机 SQLite 模式）
export NICEPRO_ADMIN_TOKEN="replace-with-strong-admin-token"
docker compose -f docker-compose.example.yml up -d --build

# 3. 可选：同时启动 PostgreSQL 16
export PG_PASSWORD="replace-with-strong-pg-password"
export NICEPRO_PG_DSN="postgres://nicepro:${PG_PASSWORD}@postgres:5432/nicepro"
docker compose -f docker-compose.example.yml --profile postgres up -d --build
```

### 6.4 Cloudflare Workers + D1 + R2 部署

见 [deploy/workers/README.md](../deploy/workers/README.md) 与模板 [deploy/workers/wrangler.jsonc](../deploy/workers/wrangler.jsonc)。部署前必须运行 `pnpm probe:workers` 确认 0 条 Node/SQLite 违规。

### 6.5 升级、备份恢复与回滚

1. **升级前备份**：`pnpm nicepro backup --state ./data/console-state.json --profile <activeId> --out ./data/backups --keep 7`。
2. **恢复到隔离新库**：`pnpm nicepro migrate verify <backupDir>` → `pnpm nicepro migrate import --state ./data/console-state.json --profile <newId> --bundle <backupDir> --init-schema` → Console 体检并带 `confirmDatasetId` 激活。
3. **回滚原则**：若目标库尚未产生新写入，可在 Console 重新激活旧档案；若目标库已产生新写入，须先导出增量或执行反向迁移，禁止仅切回旧连接造成数据静默丢失。
