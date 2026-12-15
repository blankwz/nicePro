# P0 连接字段规范与隔离测试资源清单

日期：2026-12-01

## 1. 数据源连接字段（`nicepro/v1alpha1`）

所有连接敏感值一律使用 `SecretRef`（`env:NAME`、`binding:NAME` 或 `secret:NAME`），禁止明文写入配置或日志。

| 接入类型 | Provider / Transport | 允许 Runtime | 必需连接字段 | 可选连接/选项字段 |
|---|---|---|---|---|
| SQL (`type: sql`) | `sqlite` / `native-file` | `node`（严禁 `workers`） | `fileRef` | `journalMode` (`WAL`/`DELETE`/`TRUNCATE`), `foreignKeys`, `busyTimeoutMs` |
| SQL (`type: sql`) | `postgres` / `tcp` | `node` | `connectionStringRef` | `poolMax`, `connectionTimeoutMs`, `statementTimeoutMs`, `sslMode` |
| SQL (`type: sql`) | `libsql` / `http-remote` | `node` | `urlRef` | `authTokenRef`, `requireRemote` (必须为 `true`), `batchMode`, `timeoutMs` |
| SQL (`type: sql`) | `d1` / `binding` | `workers`（仅 Workers） | `bindingName` | 无 |
| SQL (`type: sql`) | `d1` / `rest` | `node` | `accountIdRef`, `databaseIdRef`, `apiTokenRef` | `capabilityPolicy: require-verified` |
| HTTP (`type: http`) | `connector` (独立 `ConnectorDefinition`) | `node` / `workers` | `connector`, `definition`（文件内含 `baseUrlRef`） | `auth`, `requestPolicy` (`forwardIncomingCookies: false`, `forwardUnmappedHeaders: false`, `writeRetry`) |

## 2. 隔离测试资源清单（P1–P8 专用）

所有测试资源与仓鼠窝生产库、正式域名、现有 R2 桶完全隔离：

| 测试目标 | 资源别名 | 准备与隔离方式 | 清理方式 |
|---|---|---|---|
| SQLite 文件 | `sqlite-local-isolated` | 在 `os.tmpdir()/nicepro-test-*` 或 `tmp/test-sqlite/` 下动态创建临时 `.sqlite` 文件 | 每个测试套件 `afterAll` 删除临时目录 |
| PostgreSQL | `pg-docker-isolated` | P2 提供独立 Docker Compose（专用库名 `nicepro_test`，随机/专用端口，禁止连生产库） | `docker compose down -v` |
| 远程 libSQL (`sqld`) | `libsql-sqld-isolated` | P2 提供独立 `ghcr.io/tursodatabase/libsql-server` 容器，使用 `http://127.0.0.1:<port>` 真实网络协议（禁止 `file:`） | `docker compose down -v` |
| D1 本地模拟 | `d1-local-miniflare` | P3 使用独立测试 `wrangler.test.jsonc` 与本地临时持久化目录 | 删除测试持久化目录 |
| D1 远端专用库 | `d1-remote-dedicated` | 需用户提供专用测试 `NICEPRO_CF_ACCOUNT_ID` / `NICEPRO_D1_TEST_DATABASE_ID` / 受限 `NICEPRO_CF_D1_API_TOKEN`；缺失时记 `NOT_RUN` | 仅清理测试表/测试前缀数据 |
| R2 专用测试桶 | `r2-remote-dedicated` | 需专用测试桶；缺失时记 `NOT_RUN`，严禁使用仓鼠窝现有生产桶 | 按测试前缀清理 |
| 仓鼠窝旧 FastAPI | `hamster-legacy-isolated` | 只读引用 `G:\AICODE\202611_fav`，强制 `HAMSTER_DATA_DIR=<nicePro tmp>`、`PYTHONDONTWRITEBYTECODE=1`、独立端口、测试认证配置 | 停止测试进程并删除临时 `HAMSTER_DATA_DIR` |
