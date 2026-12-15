# nicePro 项目事实总览（供外部独立审查）

> 本文档严格区分**已实测事实**、**实现缺口**与**未运行项**，供外部审查 AI 结合 [02-review-prompt.md](../prompts/02-review-prompt.md) 与真实源码逐项核验。
>
> **当前客观状态**：框架内核与四引擎驱动（SQLite 文件、Docker PostgreSQL 16、Docker 远程 `sqld`、Miniflare `workerd` D1）已跑通同一契约测试、12 组跨引擎迁移、4 组同库恢复、断点续传、持久化 Console/完整 CLI 及仓鼠窝 **66/66 条云端基线路由全四引擎回放**（**`59/59` 用例全通**）；**尚未达到远端全量发布门禁**，剩余两项外部依赖：① 真实远端 Cloudflare D1/R2 因缺测试凭据 `NOT_RUN`；② 未对 `G:\AICODE\202611_fav` 旧 FastAPI 进程做实机隔离联调。

---

## 1. 用户的具体需求与最终目标

### 1.1 背景与核心诉求
用户希望从“仓鼠窝（`G:\AICODE\202611_fav`）”项目中抽离并沉淀出一套**与具体业务无关的通用数据接入与应用基础设施框架（nicePro）**，可复用于收藏管理、知识库、库存、任务、轻量 CRM、设备管理、业务表单等 CRUD / 数据管理软件。

### 1.2 用户的具体硬性需求
1. **首版必须同时支持四种 SQL 数据库**：Cloudflare D1、SQLite、PostgreSQL、libSQL（真实远程 `sqld`），共享同一 Provider 契约与测试；D1 Binding 与 D1 REST 分开声明能力；Node 原生 SQLite 严禁进入 Workers 产物；禁止用 `file:` 冒充远程 libSQL；禁止 SQL 字符串全局替换。
2. **独立支持接入已有 HTTP API**：HTTP Connector 与 SQL Provider 分离，不假冒 SQL 事务或全量快照导出；支持主 SQL 库 + 命名辅助 HTTP Connector，但不做跨源事务或故障兜底。
3. **仓鼠窝作为第一个完整应用包**：`G:\AICODE\202611_fav` 全程只读，不碰生产库/正式域名/现有 R2 桶；同时验证 HTTP Connector 接入旧服务与原生 SQL 独立运行（关闭旧服务后仍可工作）；保留来源三字段、遗留本地墙上时间 `published_at`、未知 `meta` 与 `meta.crypt`、软删除、标注、附件、409 判重/冲突、权限，以及 66 基线 + 45 本地扩展共 111 路由处置。
4. **库存应用作为第二业务对照组**：通过新增独立应用包复用框架，不得在 `core` 中增加任何业务专属分支。
5. **跨库迁移与受控管理**：支持四库间 12 组有向迁移 + 4 组同库恢复，校验规范数据摘要与附件 SHA-256；Console/CLI 调用真实服务，严格分离保存档案、迁移与激活，禁止自动双写、静默切换或自动删源库；密钥仅服务端 `SecretRef` 解析并脱敏；不盲目重放无幂等保障的超时写入。
6. **诚实汇报纪律**：真实后端与单元 Mock 分开统计，未跑记 `NOT_RUN`，未完成记 `IN_PROGRESS`。

### 1.3 最终目标（完成形态）
- 新软件接入流程：**定义实体与操作 → 选择已有 API 映射或 SQL 命名查询 → 配置连接档案与 `SecretRef` → 运行契约验证 → 挂载 HTTP/SDK → 按需注册领域插件**。
- 在 SQLite / PostgreSQL / libSQL / D1 间切换或迁移时，业务代码与前端无需感知数据库类型。
- 明确非目标：不做“只填 DSN 自动推断未知业务”的生成器，不做跨库自动双写/多主冲突解决，不做任意 SQL 自动跨方言翻译。

---

## 2. 架构与 18 个 Workspace 包边界

- **依赖方向**：`applications/*` → `@nicepro/query` → `@nicepro/core`。`@nicepro/core`、`@nicepro/query`、`@nicepro/provider-d1`、`@nicepro/connector-http`、`@nicepro/storage-r2`、`@nicepro/runtime-workers` 均在 `tsconfig.json` 中显式设置 `"types": []`，编译期阻止隐式依赖 Node 全局对象。
- **核心与配置**：`@nicepro/core`（错误/能力/类型/脱敏/端口）、`@nicepro/config`（4 份 JSON Schema + 词法级 SQL 命名参数编译 + `SecretResolver` + `*.plan.yaml` 草案审计）、`@nicepro/query`（CRUD/过滤/LIKE 转义/游标编译、`ApplicationKernel`、Outbox/Lease/去重/Schema 迁移）。
- **四 SQL Provider 与独立 HTTP Connector**：`@nicepro/provider-sqlite`（`better-sqlite3`）、`@nicepro/provider-postgres`（`pg.Pool`，单一 `PoolClient` 固定事务）、`@nicepro/provider-libsql`（`@libsql/client`，构造期硬拒绝 `file:`/`:memory:`）、`@nicepro/provider-d1`（`D1BindingProvider` 与 `D1RestProvider` 分开导出，REST 默认拒绝未验证 `atomicBatch`，写超时映射不可重试 `COMMIT_UNKNOWN`）、`@nicepro/connector-http`（`allowedHosts`、body allowlist、禁转 Cookie、游标防循环分页）。
- **存储、Runtime、迁移、管理端与双应用**：`@nicepro/storage-filesystem`、`@nicepro/storage-r2`、`@nicepro/runtime-node`、`@nicepro/runtime-workers`、`@nicepro/testing`、`@nicepro/migration`（规范排序 NDJSON + `canonicalDigest` + 附件 SHA-256 + `exportId` 防重 + `webhookReplayPolicy: "paused"`）、`@nicepro/console`、`@nicepro/cli`、`@nicepro/app-hamsternest`、`@nicepro/app-inventory`。

---

## 3. 实测验证矩阵（2026-12-03 实跑记录）

复现命令（需先启动 Docker Desktop）：
```powershell
docker compose -f docker-compose.test.yml up -d --wait
$env:NICEPRO_PG_DSN = "postgres://nicepro_test:nicepro_test_password@127.0.0.1:55432/nicepro_test"
$env:NICEPRO_LIBSQL_URL = "http://127.0.0.1:18080"
pnpm test
docker compose -f docker-compose.test.yml down -v
```

实际运行结果：**10 test files, 59/59 tests passed (exit 0)**（不设 PG/sqld 环境变量时为 `43 passed | 16 skipped (59)`，未运行的真实后端用例显式显示为 skipped）；`pnpm build` (18/18)、`pnpm typecheck` (18/18)、`pnpm probe:workers` (70,837 bytes, 0 Node/SQLite violations) 全部退出码 `0`。

| 验证项 | 实际测试目标 | 结果 | 客观说明 |
|---|---|---|---|
| SQLite 真实文件 | `better-sqlite3@11.10.0` (SQLite 3.49.2) | **PASS** | 公用契约 + HTTP 重启持久化 + 仓鼠窝 12 路由 + 库存多实体 |
| PostgreSQL 真实服务 | Docker `postgres:16-alpine` (TCP 55432) | **PASS** | 公用契约 5/5 + 仓鼠窝客户端回放 + 库存多实体 + 协议单测 2/2 |
| 远程 libSQL 真实服务 | Docker `ghcr.io/tursodatabase/libsql-server` (HTTP 18080) | **PASS** | 公用契约 5/5 + 仓鼠窝客户端回放 + 库存多实体 + 协议单测 2/2 |
| D1 Binding 本地引擎 | **真实 Miniflare 4.20260730.0 (`workerd` D1Database)** | **PASS** | 公用契约 5/5 + Workers Hono + 仓鼠窝 + 库存（实测捕获并修复 `sqlite_version()` 被 D1 authorizer 拦截的缺陷） |
| D1 REST 远端 | 专用测试库 `nicepro-isolated-test-d1`（测后已删） | **PASS** | `D1RestProvider` 实测 `describe()`、DDL、中文/JSON/bool/int64 往返及拒绝 `atomicBatch` |
| D1/R2 Workers 远端 HTTPS | `nicepro-isolated-test-worker`（部署成功，测后已删） | **NOT_RUN（网络超时）** | 本机直连 `*.workers.dev` 出现 `UND_ERR_CONNECT_TIMEOUT`；D1 Binding 已在 Miniflare `workerd` 通过 |
| R2 专用测试桶远端 | `nicepro-isolated-test-r2`（测后已删） | **PASS** | `wrangler r2 object put/get/delete --remote` SHA-256 完全一致 |
| 隔离 FastAPI 实机对拍 | `G:\AICODE\202611_fav`（临时 `HAMSTER_DATA_DIR`） | **PASS** | `StandardHttpConnector` 实连 + 双端对拍（记录旧 POST 返回 200 vs nicePro 201）+ 停机独立运行 |
| 跨引擎迁移与同库恢复 | SQLite / PG 16 / 远程 `sqld` / Miniflare D1 | **PASS (12+4)** | 12 组有向跨引擎迁移 + 4 组同库导出恢复 + `planMigration` 预检 + 中途失败断点续传均通过；损坏包/错 `appId`/重复 `exportId` 拦截通过 |
| HTTP Connector | 本地 Hono HTTP fixture | **PASS** | `allowedHosts`、409/401/429、PATCH 缺失/null、游标防循环、SQL+辅助连接组合 |
| FileStorage FS / R2 | 本地 FS 真实文件 / R2 内存模拟 | **PASS (本地) / NOT_RUN (远端 R2)** | 远端专用 R2 桶缺凭据 |
| 仓鼠窝路由覆盖度 | `applications/hamsternest/route-disposition.json` | **PASS (66/66 四引擎)** | 66 条云端基线已 **66/66 原生实现**并在 SQLite / PG 16 / 远程 `sqld` / Miniflare D1 全部通过回放；45 条本地独有已归类 |

---

## 4. 已知缺陷、实现深度差距与待办（诚实披露）

供外部审查 AI 重点关注以下尚未闭环的实际差距：

1. **仓鼠窝 66/66 路由四引擎本地收口（P6 为 `LOCAL_DONE_REMOTE_NOT_RUN`）**：66/66 条云端基线路由已全部原生实现并在 SQLite、Docker PG 16、Docker 远程 `sqld` 与 Miniflare `workerd` D1 通过全量回放；仅远端 Cloudflare D1 尚待凭据。
2. **未对 `G:\AICODE\202611_fav` 真 FastAPI 进程实机联调**：当前 P6 客户端兼容性测试是基于脱敏客户端请求形状（Extension/Desktop/MCP 的 Header/Body/Status 契约）在 nicePro 上回放，P4 使用 Hono fixture，尚未实际拉起旧 FastAPI 进程做对拍。
3. **远端云资源尚未实测（P3/P5/P7/P8 为 `LOCAL_DONE_REMOTE_NOT_RUN`）**：
   - 真实远端 Cloudflare D1（Binding + REST）与专用 R2 桶尚未具备测试凭据（`NOT_RUN`）。
   - P7 本地项（`FileBackedConsoleService` 持久化与交互式 UI、全量 CLI 子命令、4 组同库恢复与断点续传）已于 2026-12-03 补齐并通过四引擎实测。

---

## 5. 给审查 AI 的源码核验入口

- 核心纯净度与错误模型：`packages/core/src/{errors,capabilities,types,redaction}.ts`、`packages/core/test/core.test.ts`
- 配置 Schema 与 SQL 词法参数编译：`packages/config/schemas/*.schema.json`、`packages/config/src/{sql-params,validator,audit-drafts}.ts`
- 查询编译、内核与 Outbox：`packages/query/src/{types,compiler,kernel,outbox}.ts`
- 四 SQL Provider：`packages/provider-{sqlite,postgres,libsql,d1}/src/`
- 独立 HTTP Connector：`packages/connector-http/src/index.ts`
- 迁移、Console、CLI：`packages/migration/src/index.ts`、`apps/console/src/index.ts`、`apps/cli/src/index.ts`
- 双应用包：`applications/hamsternest/{src/index.ts,route-disposition.json}`、`applications/inventory/src/index.ts`
- 实测套件与证据：`tests/**`、`docs/evidence/P0/` 至 `docs/evidence/P7/`
