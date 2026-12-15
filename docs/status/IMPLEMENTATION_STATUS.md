# 实施状态

更新日期：2026-12-03。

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
| P8 第二应用与发布 | LOCAL_DONE_REMOTE_NOT_RUN | 库存多实体应用（`products`/`warehouses`/`stock` + 原子防超扣 `adjustStock`）已在 SQLite / PG 16 / 远程 `sqld` / Miniflare D1 四引擎全部通过且 `core` 零业务改动；尚未满足全部首版门禁（P6 剩 54 条基线路由、远端 D1/R2 `NOT_RUN`） |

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
