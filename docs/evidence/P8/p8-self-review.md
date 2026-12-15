# P8 独立架构与实现核查记录（对照 `prompts/02-review-prompt.md`）

更新日期：2026-12-03

## 1. 十大优先检查项现状

1. **Core 业务纯净度**：PASS。`@nicepro/core` 与 `@nicepro/query` 均配置 `"types": []`，零业务词、零 Node-only 导入，依赖方向单向（`applications/* -> @nicepro/query -> @nicepro/core`）。
2. **SQL Provider 与 HTTP Connector 分离**：PASS。`@nicepro/connector-http` 仅实现 `HttpConnector`，显式声明 `atomicBatch: unsupported`、`snapshotExport: unsupported`、`interactiveTransactions: unsupported`。
3. **四库同一契约与传输区分**：PASS（本地/容器四真实引擎）/ `NOT_RUN`（远端 Cloudflare D1）。SQLite 文件、Docker PostgreSQL 16、Docker 远程 `sqld`、Miniflare `workerd` D1 均已跑通同一 `runSqlProviderContractSuite`；D1 Binding 与 REST 能力分开声明；libSQL 构造期硬拒绝 `file:`/`:memory:`；远端 Cloudflare D1 因缺凭据记 `NOT_RUN`。
4. **事务原子性与 0 行更新语义**：PASS。SQLite 单连接 `db.transaction`；PG 单一 `PoolClient` 执行 `BEGIN..COMMIT/ROLLBACK`；D1 Binding 原生 `db.batch` 且 `interactiveTransactions: unsupported`；`inventory.adjustStock` 在单一 `atomicBatch` 内配合 DB `CHECK(quantity >= 0)` 与 `UNIQUE(idempotency_key)` 并在全部四引擎验证回滚。
5. **SQL 参数、数据类型与 PATCH/CAS/分页**：PASS。词法级命名参数编译器跳过字符串/注释/`$$`/PG `::type`；四引擎实测覆盖 int64/decimal 字符串、JSON/JSONB、boolean、instant、PATCH 缺失/空串/null、`If-Match` 409、LIKE 转义与 `profileRevision` 游标隔离。
6. **超时与幂等/Outbox**：PASS。`COMMIT_UNKNOWN` 强制 `retryable: false`；Outbox 与业务写同 `atomicBatch`，竞争 worker 排他 lease，消费方 `np_event_dedup` 去重，超限转 `dead_letter`。
7. **密钥与权限安全**：PASS。脱敏覆盖 DSN/Bearer/Basic/Cookie/敏感键；Console 强制 `nicepro.admin` scope；HTTP Connector 强制 `allowedHosts` 且不转发 Cookie/未映射头。
8. **仓鼠窝兼容与 111 路由**：PASS（本地/容器四引擎 66/66 基线）/ `NOT_RUN`（远端 D1 & 真 FastAPI 进程对拍）。`applications/hamsternest/route-disposition.json` 经程序化核对全部 66/66 条云端基线已原生实现（45 条本地独有已归类）；全量 66 路由回放在真实 SQLite、Docker PG 16、Docker 远程 `sqld` 与 Miniflare `workerd` D1 全部四引擎通过；远端 Cloudflare D1 与 `G:\AICODE\202611_fav` 真 FastAPI 进程实机联调记 `NOT_RUN`。
9. **跨库迁移与一致性边界**：PASS（本地/容器全部 12 组有向跨引擎 + 4 组同库恢复 + 断点续传）/ `NOT_RUN`（涉远端 Cloudflare D1/R2 组合）。SQLite、Docker PG 16、Docker 远程 `sqld`、Miniflare `workerd` D1 间 12 组有向迁移与 4 组同库恢复全部通过，`canonicalDigest` 与附件 SHA-256 一致，损坏包/错 `appId`/重复 `exportId` 均拦截，`webhookReplayPolicy: "paused"`；`planMigration` 预检与中途崩溃断点续传（源库完好）已实测通过。
10. **Console/CLI 与 Workers 打包**：PASS（本地）。`FileBackedConsoleService` 支持原子持久化重启恢复且剥离明文密钥，`/console` 提供四 SQL 驱动与独立 HTTP Connector 的真实交互表单与维护模式开关；CLI 覆盖 `config validate`、`migrate verify/plan/export/import`、`profile list/activate`、`doctor`；Workers 产物 `70,837 bytes`，0 条 Node/SQLite 违规依赖。

## 2. 首版门禁结论

- **当前结论**：**本地/容器四引擎全部收口（59/59 PASS），未满足远端全量发布门禁**（P0/P1/P2/P4 `DONE`，P3/P5/P6/P7/P8 `LOCAL_DONE_REMOTE_NOT_RUN`，无 `IN_PROGRESS`）。
- **剩余门禁**：
  1. 仅剩远端 Workers HTTPS 端点（`*.workers.dev`）直连调用因当前网络无代理出现 `UND_ERR_CONNECT_TIMEOUT` 记 `NOT_RUN`；远端 D1 REST（专用测试库）、远端 R2 专用测试桶与 `G:\AICODE\202611_fav` 隔离 FastAPI 实机对拍均已实测 `PASS`（且全部临时云端测试资源已清理）。

## 3. 独立复核记录（2026-12-03 11:00–11:09）

复核方式：从零重建容器后按文档命令实际执行，不采信既有 summary JSON。

| 步骤 | 实际命令 | 结果 |
|---|---|---|
| 启动测试后端 | `docker compose -f docker-compose.test.yml up -d --wait` | **首次 FAIL**：`nicepro-sqld-test is unhealthy`（镜像无 `wget`，健康检查必败；sqld 本身 HTTP 可用）。修复后 exit 0，两容器 Healthy |
| 全量（设 `NICEPRO_PG_DSN` + `NICEPRO_LIBSQL_URL`） | `pnpm test`（修复前） | **FAIL 3/56**：p6 PG 回放 `relation "items" does not exist`、p6 sqld 回放 500、p7 12 组矩阵失败 |
| 根因定位 | 单文件分别运行 p6、p7；`vitest run --no-file-parallelism` | 单独运行 5/5、3/3 通过；串行全量 56/56 通过 → 根因为 p6/p7 并行对**同一** PG/sqld 库执行建表/`DROP TABLE` 的 DDL 竞态，非产品逻辑缺陷 |
| 修复后全量 ×2 | `pnpm test`（设置两变量） | 10 files，**56/56 PASS**，连续两次稳定，exit 0 |
| 修复后纯本地 | `pnpm test`（不设变量，改用 `skipIf` 后） | 10 files，41 passed \| 15 skipped (56)（并行保持，未运行真实后端用例显式可见） |

修复内容：
- [docker-compose.test.yml](../../../docker-compose.test.yml)：sqld 健康检查改为 `bash -c "exec 3<>/dev/tcp/127.0.0.1/8080"`。
- [vitest.config.ts](../../../vitest.config.ts)：设置任一共享真实后端变量时 `fileParallelism: false`。
- [packages/testing/src/index.ts](../../../packages/testing/src/index.ts) 及 `tests/**`：15 条真实后端用例由 `if (env)` 改为 `describe.skipIf` / `it.skipIf`，未设变量时在报告中显式显示 `skipped`（`NOT_RUN`）。
- [deployment-and-operations.md](../../deployment-and-operations.md)：启动命令改为 `--wait` 并说明串行原因。
- [IMPLEMENTATION_STATUS.md](../../status/IMPLEMENTATION_STATUS.md) & [p7-summary.json](../P7/p7-summary.json)：按 `docs/03` P7 验收口径，将 P7 状态修正为 `IN_PROGRESS`。

复核结论：第 1 节"四引擎同一契约 + 12 组有向迁移全通"的事实**成立**。原实测记录（`IMPLEMENTATION_STATUS.md`）实际使用 `vitest run --fileParallelism=false` 与不带 `--wait` 的 `up -d`，而部署文档给出的复现命令是 `pnpm test`，按文档复现会出现 3 条失败与 sqld unhealthy；现已修复使文档命令可直接稳定复现。

复核遗留优化（非阻塞）：
1. 更彻底的隔离应为每个测试文件使用独立 PG schema / 独立 sqld namespace，以便在共享真实后端时恢复文件级并行。
