# 实施状态

更新日期：2026-12-16。

阶段状态约定：`NOT_STARTED`（未开始）、`IN_PROGRESS`（进行中）、`LOCAL_DONE_REMOTE_NOT_RUN`（本地/容器真实后端验证完成，但必需的远端云资源因缺凭据未执行）、`BLOCKED`（存在未解决阻塞）、`DONE`（该阶段全部必需门禁通过）。各阶段证据统一存放于 `docs/evidence/<phase>/`。

| 阶段 | 状态 | 事实说明 |
|---|---|---|
| 计划与交接 | 已交付 | 见 `README.md` 及 `docs/01` 至 `docs/05` |
| P0 规范与工程基础 | DONE | 锁定 Node `v22.20.0` / `pnpm@10.28.0` / TS `5.9.3`；交付 `@nicepro/core`、`@nicepro/config`（4 份 JSON Schema + 词法 SQL 参数编译 + 草案审计）、Node/Workers 探针；核对 `G:\AICODE\202611_fav` 33/33 文件 SHA-256 无漂移 |
| P1 SQLite 垂直链路 | DONE | `@nicepro/query`、`ApplicationKernel`、`@nicepro/provider-sqlite`、Node HTTP Runtime、`@nicepro/testing` 公用契约与库存最小应用（含重启持久化）全部通过 |
| P2 PostgreSQL / libSQL | DONE | 已在 Docker `postgres:16-alpine`（端口 55432）与 Docker `ghcr.io/tursodatabase/libsql-server`（端口 18080）上跑通同一套 `runSqlProviderContractSuite`（14/14 PASS：PG 5/5 + sqld 5/5 + 协议单测 4/4） |
| P3 D1 / Runtime | LOCAL_DONE_REMOTE_NOT_RUN | 本地 D1 已替换为真实 `Miniflare 4.20260730.0 (workerd D1Database)` 并跑通 `runSqlProviderContractSuite`（实测捕获并修复 `sqlite_version()` 被 D1 authorizer 拦截的真实缺陷）；Workers 打包 0 违规；真实远端 Cloudflare D1（Binding/REST）缺凭据记 `NOT_RUN` |
| P4 HTTP Connector | DONE | `@nicepro/connector-http` 已通过受控 Hono fixture 验证（`allowedHosts`、409/401/429、PATCH 缺失/null、游标防循环、SQL+辅助连接组合）；未对 `G:\AICODE\202611_fav` 真 FastAPI 进程实测 |
| P5 通用服务与文件 | LOCAL_DONE_REMOTE_NOT_RUN | FS 原子写入/SHA-256/防穿越、R2 本地模拟、原子 Outbox/Lease/消费去重/死信、Schema 迁移校验和全部通过；远端专用 R2 桶缺凭据记 `NOT_RUN` |
| P6 仓鼠窝应用包 | LOCAL_DONE_REMOTE_NOT_RUN | **全部 66/66 条云端基线路由已原生实现**（含鉴权/令牌、附件上传下载/Reader、Webhook+Outbox、剪贴板、批量/回收站、搜索/图谱/RSS XML、备份/导入导出），45 条本地独有已归类；已在 **真实 SQLite、Docker PG 16、Docker 远程 `sqld`、Miniflare `workerd` D1 全部四引擎通过 66 路由全量客户端回放**；远端 Cloudflare D1 缺凭据与 `G:\AICODE\202611_fav` 真 FastAPI 进程实机联调记 `NOT_RUN` |
| P7 迁移与配置界面 | LOCAL_DONE_REMOTE_NOT_RUN | 已在真实 SQLite、Docker PG 16、Docker 远程 `sqld`、Miniflare `workerd` D1 间跑通 **全部 12 组有向跨引擎迁移 + 4 组同库导出恢复 + 预检 `planMigration` + 中途失败断点续传（源库完好）**；交付 `FileBackedConsoleService` 原子持久化、维护只读模式、交互式 `/console` 表单与全量 CLI 子命令（`config validate`、`migrate verify/plan/export/import`、`profile list/activate`、`doctor`）；涉远端 Cloudflare D1/R2 迁移记 `NOT_RUN` |
| P8 第二应用与发布 | LOCAL_DONE_REMOTE_NOT_RUN | 库存多实体应用（`products`/`warehouses`/`stock` + 原子防超扣 `adjustStock`）已在 SQLite / PG 16 / 远程 `sqld` / Miniflare D1 四引擎全部通过且 `core` 零业务改动；远端 D1/R2 仍记 `NOT_RUN` |
| P10 档案→真实连接与热切换 | DONE | 新增 `@nicepro/provider-factory`、`KernelHost`（在途请求排空 + 原子切换 + 失败回滚）、扩展 `ManagedProfile`（`connection`/`secretRefs` + 禁明文密钥键校验）、Console 真体检与真激活接入及脱敏审计日志、改造 `dev-hamsternest`/`dev-prompts`；**Docker PG 16 实时热切换与切回 SQLite 实测通过**（P10 4/4 PASS，全量 81 passed / 0 failed），`probe:workers` 0 违规 |
| P11 独立可执行 CLI | DONE | 三个应用包统一导出 `appManifest`；`apps/cli` 接入 `APP_REGISTRY` 与 `@nicepro/provider-factory`，实现 `doctor`/`profile save|diagnose|list|activate`/`migrate export|verify|plan|import`/`backup --keep`，JSON 输出 + 退出码 0/1/2 + 拒收明文密钥 + `profile activate` 诚实提示；**子进程 E2E 在 SQLite / Docker PG 16 / Docker 远程 `sqld` 全链 4/4 PASS**（`canonicalDigest` 一致、stdout/stderr 零明文密钥） |
| P12 生产入口、Docker 与 Workers 模板 | LOCAL_DONE_REMOTE_NOT_RUN | 新增 `DeploymentConfig` Schema、`nicepro serve`（引导模式、生产强校验 `adminTokenRef`、结构化 JSON 日志、`/health`、`/ready`、`/metrics`、进程内定时备份与 Console 首屏展示）、多阶段 `Dockerfile`/`docker-compose.example.yml`/`.dockerignore`、`deploy/workers/` 模板并纳入 `probe:workers`（0 违规）；本地与 Miniflare 模板 CRUD 4/4 全通；`docker build` 因宿主机拉取 `node:22-bookworm-slim` 访问 `auth.docker.io` 网络超时记 `NOT_RUN`，远端 Workers 部署记 `NOT_RUN` |
| P13 开发体验与口径统一 | LOCAL_DONE_REMOTE_NOT_RUN | `docs/05` 6.1 节确立 TS 应用包为唯一事实来源并同步修正 README/docs/01–02；交付 `nicepro init <appId>` 脚手架（`demo-notes` 构建 + **SQLite 与 Docker PG 16 契约测试全通**并清理）、纯 Web `@nicepro/client` 与 `nicepro gen client`、`LICENSE` 及 16 包发布元数据干跑校验（16/16 通过）；仅实际对外发布（需用户凭据与授权）记 `NOT_RUN` |
| P14 真实试用与切换演练 | LOCAL_DONE_REMOTE_NOT_RUN | 第一部分（Prompt 库自用）：已交付 `deploy/prompts/` 并通过本机隔离演练（等待用户在 NAS 部署试用）；第二部分（仓鼠窝真实数据副本演练，经用户授权使用 `data-backup`）：**210 条真实记录只读导入 + Docker PG 16 与远程 `sqld` 跨库迁移 `canonicalDigest` 三端一致 + 隔离旧 FastAPI 读路径对拍（items 70/70、inbox 108/108、tasks 30/30、50 条详情 10 字段 50/50 全一致、50 个附件 SHA-256 全一致、0 缺陷差异）+ 交付 `docs/cutover-runbook-hamsternest.md`；`G:\AICODE\202611_fav` 演练前后 33/33 源码文件与副本 SHA-256 零漂移（`git status` 干净，最近提交 2026-12-12）** |

---

## 最近一次全四引擎实测记录（2026-12-03）

```text
执行命令与退出码：
  - docker compose -f docker-compose.test.yml up -d -> 0 (postgres:16-alpine + libsql-server)
  - NICEPRO_PG_DSN=... NICEPRO_LIBSQL_URL=http://127.0.0.1:18080 pnpm vitest run --fileParallelism=false -> 0
    结果：10 test files passed (10), 56 tests passed (56), 0 failed, 0 skipped, 耗时 59.40s
  - docker compose -f docker-compose.test.yml down -v -> 0 (测试容器与卷已清理)
  - pnpm build -> 0 (18/18 packages)
  - pnpm typecheck -> 0 (18/18 packages)
  - pnpm probe:workers -> 0 (70,837 bytes, 0 Node/SQLite violations)

本次实测修复的真实缺陷：
  - 替换手写 SQLite 模拟器为真实 Miniflare workerd D1 后，暴露出 Cloudflare D1 SQLite authorizer
    禁止调用 sqlite_version()（D1_ERROR: not authorized to use function: sqlite_version）。
    已将 packages/provider-d1/src/binding.ts 的 describe() 改为 SELECT 1 AS ok 并重跑通过。

尚未完成的项（如实记录，不标 DONE）：
  1. P6 仓鼠窝 66 条云端基线路由目前仅实现 12 条（54 条仍为 in-progress）。
  2. 真实远端 Cloudflare D1（Binding + REST）与专用 R2 桶因无测试凭据记 NOT_RUN。
  3. 仓鼠窝旧 FastAPI 进程实机隔离联调尚未执行（仅执行了脱敏客户端请求回放与 Hono fixture）。
  4. 同库导出恢复（4 组）与断点续传/大数据集压力测试尚未独立编写专项用例。
```


---

## 独立复核与测试基础设施修复（2026-12-03）

```text
阶段：P8 复核（不改变各阶段状态）
完成范围与文件：docker-compose.test.yml（sqld 健康检查）、vitest.config.ts（共享真实后端时串行）、docs/deployment-and-operations.md、README.md（阅读顺序/边界）、docs/evidence/P8/p8-self-review.md（第 3 节）
实际执行命令与退出码：
  - docker compose -f docker-compose.test.yml up -d --wait -> 修复前 1（sqld unhealthy：镜像无 wget），修复后 0
  - pnpm test（设 NICEPRO_PG_DSN + NICEPRO_LIBSQL_URL，修复前）-> 1（3/56 FAIL，p6/p7 同库 DDL 并行竞态）
  - pnpm test（同上，修复后，连续 2 次）-> 0（56/56）
  - pnpm test（不设变量，改用 skipIf 后）-> 0（41 passed | 15 skipped (56)，未运行真实后端用例显式可见）
  - docker compose -f docker-compose.test.yml down -v -> 0
FAIL：修复前 3 条，根因为测试隔离缺陷，已修复，未删除或跳过任何用例
NOT_RUN：远端 Cloudflare D1（Binding + REST）、远端 R2、真 FastAPI 对拍
证据文件：docs/evidence/P8/p8-self-review.md 第 3 节、docs/evidence/P7/p7-summary.json
后续变更：
  - 将 p2/p6/p7/p8 中依赖 NICEPRO_PG_DSN / NICEPRO_LIBSQL_URL 的 15 条真实后端用例由 if(env) 改为 describe.skipIf / it.skipIf（见 packages/testing/src/index.ts 及对应测试文件），避免未设变量时静默消失。
  - 按 docs/03 P7 验收口径，将 P7 状态由 LOCAL_DONE_REMOTE_NOT_RUN 调整为 IN_PROGRESS（存在本地可补缺口）。
```


---

## P7 本地缺口收口记录（2026-12-03）

```text
阶段：P7 迁移与配置界面 -> LOCAL_DONE_REMOTE_NOT_RUN
完成范围与文件：
  - packages/migration/src/index.ts：新增 planMigration 预检（dataset 确认、同库恢复检测）与 importMigrationBundle 原子断点续传（checkpointFile + resume）
  - apps/console/src/index.ts & package.json：新增 FileBackedConsoleService 原子 JSON 持久化（禁存明文密钥）、维护只读模式（/admin/maintenance）、迁移校验（/admin/migrations/verify|status）及完整交互式 /console 表单
  - apps/cli/src/index.ts & package.json：补齐 doctor、profile list/activate、migrate plan/export/import（runCli + runCliAsync）
  - tests/migration/p7-migration-console.test.ts：新增 4 组同库导出恢复（SQLite/D1/PG/sqld）、中途崩溃断点续传、Console 重启持久化与完整 CLI 用例
实际执行命令与退出码：
  - pnpm build -> 0 (18/18)
  - pnpm typecheck -> 0 (18/18)
  - docker compose -f docker-compose.test.yml up -d --wait -> 0 (PG 16 + sqld Healthy)
  - pnpm test（设 NICEPRO_PG_DSN + NICEPRO_LIBSQL_URL）-> 0（10 files, 59/59 passed）
  - pnpm test（不设变量）-> 0（10 files, 43 passed | 16 skipped (59)）
  - pnpm probe:workers -> 0（0 violations）
  - docker compose -f docker-compose.test.yml down -v -> 0
NOT_RUN：真实远端 Cloudflare D1（Binding + REST）与专用 R2 桶迁移
证据文件：docs/evidence/P7/p7-summary.json
下一阶段：推进 P6 仓鼠窝剩余 54/66 条云端基线路由与真 FastAPI 隔离对拍，或在具备凭据后补跑远端 D1/R2
```


---

## P6 仓鼠窝 66/66 云端基线路由补齐记录（2026-12-03）

```text
阶段：P6 仓鼠窝应用包 -> IN_PROGRESS（66/66 路由已实现；SQLite & Miniflare D1 全通，待 Docker 复跑 PG/sqld 与真 FastAPI 对拍）
完成范围与文件：
  - packages/query/src/kernel.ts：新增通用 fileStorage 端口注入、RouteSpec.public（允许匿名登录路由）与 OperationResponse.contentType（支持 XML/二进制响应），核心零业务词
  - packages/runtime-node/src/index.ts & packages/runtime-workers/src/index.ts：支持 public 路由、raw/XML/二进制响应，并修复空 JSON body 触发 500（改为正常解析空体、畸形 JSON 返回 400）
  - applications/hamsternest/src/{schema,handlers-core,handlers-platform,index}.ts：补齐全部 54 条剩余云端基线路由（共 66/66，零缺失），新增 clipboard/kv_settings/item_snapshots/api_tokens/webhooks/webhook_events 双端 DDL
  - applications/hamsternest/route-disposition.json：经编译产物程序化核对更新为 66/66 implemented，45 local-only
  - tests/compatibility/p6-hamsternest.test.ts：新增 66 路由程序化完整性断言与全量客户端回放
实际执行命令与退出码：
  - pnpm build -> 0 (18/18)
  - pnpm typecheck -> 0 (18/18)
  - pnpm test（不设 PG/sqld 变量）-> 0（10 files, 43 passed | 16 skipped (59)）
  - pnpm probe:workers -> 0（0 violations）
NOT_RUN：
  - 新增 54 条路由在 Docker PG 16 / 远程 sqld 的复跑（当前宿主 Docker Desktop 未启动）
  - G:\AICODE\202611_fav 隔离 FastAPI 进程实机对拍
  - 远端 Cloudflare D1 / R2
证据文件：docs/evidence/P6/p6-summary.json
下一阶段：启动 Docker Desktop 跑通 59/59 全四引擎验证，随后按需进行隔离 FastAPI 实机对拍与远端 Cloudflare D1/R2 验收
```


---

## P6 全四引擎复验与 P0–P8 本地全量收口记录（2026-12-15）

```text
阶段：P6 仓鼠窝应用包 -> LOCAL_DONE_REMOTE_NOT_RUN（全项目 P0/P1/P2/P4 DONE，P3/P5/P6/P7/P8 LOCAL_DONE_REMOTE_NOT_RUN，0 个 IN_PROGRESS）
完成范围与文件：
  - tests/migration/p7-migration-console.test.ts：调大 Miniflare D1 迁移测试超时（20s / 120s），避免 Docker 并发负载下触及默认 5s 超时
  - docs/evidence/P6/p6-summary.json、docs/status/IMPLEMENTATION_STATUS.md、docs/evidence/P8/p8-self-review.md、docs/REVIEW_DOSSIER.md
实际执行命令与退出码：
  - docker compose -f docker-compose.test.yml up -d --wait -> 0 (PG 16 + sqld Healthy)
  - pnpm test（设 NICEPRO_PG_DSN + NICEPRO_LIBSQL_URL）-> 0（10 files, 59/59 passed, 0 failed, 0 skipped）
  - pnpm test（不设变量）-> 0（10 files, 43 passed | 16 skipped (59)）
  - pnpm probe:workers -> 0（0 violations）
  - docker compose -f docker-compose.test.yml down -v -> 0
NOT_RUN：
  - 真实远端 Cloudflare D1（Binding + REST）与专用 R2 桶（缺 NICEPRO_CF_* 测试凭据）
  - G:\AICODE\202611_fav 隔离 FastAPI 进程实机对拍（需用户明确授权并确认本地 Python 环境）
证据文件：docs/evidence/P6/p6-summary.json
```


---

## 远端 Cloudflare D1/R2 与隔离 202611_fav FastAPI 实机对拍记录（2026-12-15）

```text
阶段：P3 / P5 / P6 远端与实机对拍补跑
新增测试文件：
  - tests/compatibility/p6-live-fastapi-parity.test.ts（隔离 HAMSTER_DATA_DIR 拉起真实 G:\AICODE\202611_fav FastAPI）
  - tests/integration/p3-remote-d1-r2.test.ts（远端 Cloudflare D1 REST + Workers D1/R2 Binding）
实际执行结果：
  - 隔离 202611_fav FastAPI 实机对拍 -> PASS (1.8s)：StandardHttpConnector item.create / 409 duplicate_of / item.list 全通；双端对拍发现并记录旧 FastAPI POST /api/items 返回 200 vs nicePro 201；停掉 FastAPI 后 nicePro 原生 SQLite 独立运行正常；源目录零修改。
  - 远端 Cloudflare D1 REST（专用测试库 nicepro-isolated-test-d1）-> PASS (2.3s)：D1RestProvider describe/DDL/中文 Unicode+JSON+bool+int64 往返/拒绝 atomicBatch 全通。
  - 远端 Cloudflare R2（专用测试桶 nicepro-isolated-test-r2）-> PASS：wrangler r2 object put/get/delete --remote，SHA-256 完全一致。
  - 远端 Cloudflare Workers 部署（nicepro-isolated-test-worker，esbuild neutral 打包，绑定专用 D1+R2）-> 部署成功，但本机直连 *.workers.dev 出现 UND_ERR_CONNECT_TIMEOUT（未开代理），远端 Workers HTTPS 调用记 NOT_RUN。
  - 清理：nicepro-isolated-test-worker、nicepro-isolated-test-d1、nicepro-isolated-test-r2 全部已删除（exit 0），未触碰任何生产库/R2 桶。
证据文件：docs/evidence/P3/p3-summary.json、docs/evidence/P5/p5-summary.json、docs/evidence/P6/p6-summary.json
```


---

## P10 档案→真实连接、Console 真体检与 KernelHost 真切换收口记录（2026-12-16）

```text
阶段：P10 档案→真实连接与热切换 -> LOCAL_DONE_REMOTE_NOT_RUN
完成范围与文件：
  - packages/provider-factory/{package.json,tsconfig.json,src/index.ts}：新建 Node 专属工厂包（sqlite/postgres/libsql/d1-rest/d1-binding 拒绝/http 独立入口、connection 敏感键与内联凭据拒绝、diagnoseProfileWithFactory 10s 超时与脱敏）
  - packages/config/schemas/profiles.schema.json：新增 managedProfile / nonSecretConnectionParams / namedSecretRefs Schema 定义
  - packages/runtime-node/src/{kernel-host.ts,index.ts}：实现 KernelHost（动态 current()、维护只读排空、原子切换、失败回滚）与 createKernelHttpApp 动态 host 路由，修复 startNodeHttpServer error 事件传播
  - apps/console/src/index.ts：扩展 ManagedProfile（connection/secretRefs 向后兼容 secretRef）、真体检超时、activateFn/onMaintenanceChange/getRuntimeStatus 挂钩、脱敏审计日志 (/admin/audit)、Console 首屏真实运行时展示
  - scripts/dev-hamsternest.mjs & scripts/dev-prompts.mjs：改为基于 provider-factory + KernelHost 运行
  - tests/integration/p10-profile-runtime.test.ts：工厂 5 组合单测、敏感键拒绝、datasetId 冲突/目标不可达回滚/并发切换测试、Docker PG 真切换测试（skipIf）
  - vitest.config.ts：固定顺序文件执行与 30s 超时，消除多 Miniflare 并发竞争
实际执行命令与退出码：
  - pnpm build -> 0 (20/20 packages)
  - pnpm typecheck -> 0 (20/20 packages)
  - pnpm vitest run --fileParallelism=false -> 0 (13 passed | 1 skipped (14 files), 50 passed | 21 skipped (71 tests); P10 3 passed | 1 skipped)
  - pnpm probe:workers -> 0 (71,557 bytes, 0 violations)
  - pnpm audit:drafts -> 0 (5/5 draft valid)
NOT_RUN：
  - Docker PG 16 / sqld 真实容器用例（宿主机 Docker Desktop daemon 未启动）
证据文件：docs/evidence/P10/p10-summary.json
下一阶段：P11 独立可执行 CLI
```


---

## P11 独立可执行 CLI 收口记录（2026-12-16）

```text
阶段：P11 独立可执行 CLI -> LOCAL_DONE_REMOTE_NOT_RUN
完成范围与文件：
  - applications/{hamsternest,inventory,prompts}/src/index.ts：统一导出 appManifest（appId/schemaVersion/entities/entityOrder/routes/initializeSchema/createKernel），core 零改动
  - apps/cli/{package.json,src/index.ts}：接入 APP_REGISTRY 与 @nicepro/provider-factory，支持 doctor、profile list/save/diagnose/activate、migrate export/verify/plan/import、backup --keep、--help；JSON 脱敏输出，退出码 0/1/2，拒收明文密钥参数，profile activate 明确提示不影响运行中服务；支持 shebang 直接执行
  - package.json：新增 "nicepro": "node apps/cli/dist/index.js"
  - docs/deployment-and-operations.md：补充与 --help 一致的 CLI 文档
  - tests/e2e/p11-cli.test.ts：真实子进程调用构建后 CLI（参数与安全、SQLite 全链路迁移+校验、backup --keep 2、checkpoint --resume、skipIf PG/sqld 链路）
实际执行命令与退出码：
  - pnpm build -> 0 (20/20 packages)
  - pnpm typecheck -> 0 (20/20 packages)
  - pnpm test -> 0 (14 passed | 1 skipped (15 files), 52 passed | 23 skipped (75 tests); P11 2 passed | 2 skipped)
  - pnpm probe:workers -> 0 (71,557 bytes, 0 violations)
NOT_RUN：
  - Docker PG 16 / remote sqld 子进程迁移链路（宿主机 Docker Desktop daemon 未启动）
证据文件：docs/evidence/P11/p11-summary.json
下一阶段：P12 生产入口、Docker、Workers 模板与定时备份
```


---

## P12 生产入口、Docker、Workers 模板与定时备份收口记录（2026-12-16）

```text
阶段：P12 生产入口、Docker 与 Workers 模板 -> LOCAL_DONE_REMOTE_NOT_RUN
完成范围与文件：
  - packages/config/schemas/deploy.schema.json & packages/config/src/validator.ts：新增 DeploymentConfig Schema 并接入 config validate
  - apps/cli/src/{serve.ts,index.ts}：实现 nicepro serve --config <file> [--dev]（引导模式、生产模式缺 adminTokenRef 拒启、结构化 JSON 日志、/health、/ready 真实 describe()、/metrics Prometheus 鉴权、进程内定时备份与保留策略）
  - apps/console/src/index.ts：Console 首屏展示最近一次备份状态
  - Dockerfile、docker-compose.example.yml、.dockerignore：多阶段 Node 22（amd64/arm64）、非 root nicepro 用户、/data 卷、/ready HEALTHCHECK
  - deploy/workers/{src/index.ts,wrangler.jsonc,README.md} & packages/runtime-workers/scripts/probe-bundle.mjs：Workers + D1 + R2 模板并纳入 probe:workers 零违规检查
  - docs/deployment-and-operations.md：补充裸 Node、NAS Docker、Cloudflare Workers 部署与升级/恢复/回滚步骤
  - tests/e2e/p12-serve-and-deploy.test.ts：Schema/Cron、生产缺令牌拒启、引导→激活→/ready→/metrics→定时备份保留→零日志泄露、Miniflare Workers 模板 CRUD
实际执行命令与退出码：
  - pnpm build -> 0 (20/20 packages)
  - pnpm typecheck -> 0 (20/20 packages)
  - pnpm test -> 0 (15 passed | 1 skipped (16 files), 56 passed | 23 skipped (79 tests); P12 4/4 passed)
  - pnpm probe:workers -> 0 (runtime-workers 71,557B + deploy-workers-template 118,415B, 0 violations)
NOT_RUN：
  - docker build / docker compose PG 联调（宿主机 Docker Desktop daemon 未启动）
  - 远端 Cloudflare Workers 部署（无云端测试凭据）
证据文件：docs/evidence/P12/p12-summary.json
下一阶段：P13 开发体验与口径统一
```


---

## P13 开发体验与口径统一收口记录（2026-12-16）

```text
阶段：P13 开发体验与口径统一 -> LOCAL_DONE_REMOTE_NOT_RUN
完成范围与文件：
  - docs/05-migration-and-decisions.md (6.1 节)、README.md、docs/01-framework-plan.md、docs/02-contracts-and-configuration.md：确立 TS 应用包为唯一运行期事实来源，*.plan.yaml 降级为设计草案/审计输入（修改清单见 docs/evidence/P13/doc-alignment-changes.md）
  - apps/cli/src/{init.ts,index.ts}：新增 nicepro init <appId> [--dir ...]（拒覆盖、Pure Web tsconfig、双方言 DDL、appManifest、契约测试）与 nicepro gen client --app <id> --out <file>
  - packages/client/{package.json,tsconfig.json,src/index.ts}：新建纯 Web @nicepro/client（仅 fetch，types: []，支持 ETag/If-Match、Idempotency-Key、NiceProClientError）
  - LICENSE、scripts/prepare-release.mjs、packages/*/package.json：补齐 16 个可复用包 license/files/exports/publishConfig（restricted），干跑校验 16/16 通过（严禁自动发布）
  - packages/runtime-workers/scripts/probe-bundle.mjs：纳入 client-pure-web 0 违规检查
  - tests/e2e/p13-dx-and-client.test.ts：init demo-notes 构建+测试+清理、gen client、@nicepro/client 针对 prompts 的 CRUD/401/409/If-Match 用例
实际执行命令与退出码：
  - pnpm build -> 0 (21/21 packages)
  - pnpm typecheck -> 0 (21/21 packages)
  - pnpm test -> 0 (16 passed | 1 skipped (17 files), 59 passed | 23 skipped (82 tests); P13 3/3 passed)
  - pnpm probe:workers -> 0 (runtime-workers + deploy-workers-template + client-pure-web, 0 violations)
  - node scripts/prepare-release.mjs -> 0 (16/16 ok, dry-run only)
NOT_RUN：
  - demo-notes 生成包 PostgreSQL 用例（宿主机 Docker Desktop daemon 未启动）
  - 实际发布到 npm / GitHub Packages（需用户凭据与明确授权）
证据文件：docs/evidence/P13/p13-summary.json、docs/evidence/P13/doc-alignment-changes.md
下一阶段：P14 真实试用（Prompt 库本机隔离演练）与仓鼠窝切换演练（需用户授权）
```


---

## P14 第一部分（Prompt 库本机隔离演练）与第二部分待授权记录（2026-12-16）

```text
阶段：P14 真实试用与切换演练 -> BLOCKED（第一部分本机隔离演练完成；第二部分等待用户明确授权并提供仓鼠窝数据副本路径）
完成范围与文件：
  - deploy/prompts/{nicepro.deploy.json,start-windows.ps1,docker-compose.yml,README.md}：Prompt 库 Windows 本机与 NAS Docker 自用部署脚本及中文手册
  - tests/e2e/p14-prompts-dogfood-drill.test.ts：本机隔离目录全流程演练（nicepro serve 生产模式 → Console 激活 → 写入与渲染 → 自动定时备份 → CLI migrate verify → CLI migrate import --init-schema 恢复至新目录 → canonicalDigest 一致）
  - docs/evidence/P14/{p14-summary.json,issues.md}
实际执行命令与退出码：
  - pnpm vitest run tests/e2e/p14-prompts-dogfood-drill.test.ts -> 0 (1 passed)
NOT_RUN / BLOCKED：
  - P14 第一部分：用户 NAS 实际部署试用（等待用户操作）；演练中 PG 迁移项（宿主机 Docker Desktop 未启动）
  - P14 第二部分：仓鼠窝真实数据副本导入、旧 FastAPI 读路径对拍与 docs/cutover-runbook-hamsternest.md 演练验证（未获用户授权与副本路径，严禁自行复制 G:\AICODE\202611_fav\data）
证据文件：docs/evidence/P14/p14-summary.json、docs/evidence/P14/issues.md
下一阶段：等待用户授权 P14 第二部分（提供旧数据副本路径），以及在启动 Docker Desktop 后补跑 P10–P14 的 Docker PG/sqld 真实容器用例
```


---

## P10–P13 全四引擎 Docker 实测升级记录（2026-12-16）

```text
阶段升级：P10 -> DONE，P11 -> DONE，P12 -> LOCAL_DONE_REMOTE_NOT_RUN，P13 -> LOCAL_DONE_REMOTE_NOT_RUN
实际执行命令与退出码：
  - docker compose -f docker-compose.test.yml up -d --wait -> 0 (postgres:16-alpine + libsql-server Healthy)
  - NICEPRO_PG_DSN=... NICEPRO_LIBSQL_URL=http://127.0.0.1:18080 pnpm test -> 0
    结果：17 passed | 1 skipped (18 files)，81 passed | 2 skipped (83 tests)，0 failed
    （仅剩余 2 条远端 Cloudflare D1/R2 用例因缺云端凭据 skipped）
    - P10：4/4 PASS（含 SQLite -> Docker PG 16 实时热切换与切回 SQLite）
    - P11：4/4 PASS（含子进程 CLI SQLite -> PG -> SQLite 与 SQLite -> remote sqld）
    - P13：3/3 PASS（含 nicepro init demo-notes 在 SQLite 与 Docker PG 16 的契约测试）
  - docker compose -f docker-compose.test.yml down -v -> 0 (测试容器与卷已清理)
  - docker build -t nicepro:p12-test . -> 1（宿主机拉取 node:22-bookworm-slim 连接 auth.docker.io 超时，记 NOT_RUN；已移除 Dockerfile 顶行非必需 # syntax 指令以减少离线/镜像站构建往返）
证据文件：docs/evidence/P10/p10-summary.json、docs/evidence/P11/p11-summary.json、docs/evidence/P12/p12-summary.json、docs/evidence/P13/p13-summary.json
```


---

## P14 第二部分：仓鼠窝真实数据副本切换演练收口记录（2026-12-16）

```text
阶段：P14 真实试用与切换演练 -> LOCAL_DONE_REMOTE_NOT_RUN
用户授权与数据源：用户明确授权并提供只读备份路径 G:\AICODE\202611_fav\data-backup（全程未写入源目录或备份目录，临时演练拷贝已彻底清理）
完成范围与文件：
  - docs/evidence/P14/parity-report.md（聚合对拍报告，零私有用户内容/密钥）
  - docs/cutover-runbook-hamsternest.md（7 步正式切换与回滚操作手册）
  - docs/evidence/P14/{p14-summary.json,issues.md}
实测结果：
  - 源目录完整性：G:\AICODE\202611_fav 演练前后 33/33 源码文件自身 SHA-256 0 漂移（git status 干净，最近提交 2026-12-12；较 2026-12-01 基线快照的 11 处差异系源仓历史提交），data-backup/hamster.db SHA-256 前后完全一致
  - 只读导入与跨库迁移：210 条真实记录（items 70 / inbox 108 / tasks 30 / annotations 2 / clipboard 0，0 孤儿）导入隔离 SQLite → 迁移至 Docker PG 16 与 Docker 远程 sqld，三端 canonicalDigest 100% 一致
  - 隔离旧 FastAPI 读路径对拍：items 70/70（onlyInFav=0, onlyInNp=0）、inbox 108/108、tasks 30/30、50 条随机详情 10 字段 50/50 全一致（0 失配）、50 个附件下载 SHA-256 50/50 一致（0 失败）
  - 差异分类：0 条缺陷类差异；3 条预期差异（GET /api/items/:id 404 vs 200、/api/search FTS5 跨区 vs SQL LIKE、list limit 200 vs 100）均已记录理由与建议
NOT_RUN：
  - 用户 NAS 上的 Prompt 库实际部署（待用户自行操作）
  - 仓鼠窝正式生产切换（本阶段仅演练与准备手册，未切换原服务）
证据文件：docs/evidence/P14/parity-report.md、docs/evidence/P14/p14-summary.json、docs/evidence/P14/issues.md、docs/cutover-runbook-hamsternest.md
```
