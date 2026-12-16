# nicePro 落地可用计划书（P10–P14）

编写日期：2026-12-16。适用仓库：`G:\AICODE\202611_nicePro`。
配套提示词：[prompts/03-real-use-prompts.md](../prompts/03-real-use-prompts.md)。

## 0 为什么需要这一轮

P0–P8 证明了“四库 + HTTP Connector 的契约在测试里成立”，但以下事实说明它**还不能被真实使用**（2026-12-16 代码核查）：

| # | 现状（有代码证据） | 后果 |
|---|---|---|
| G1 | `scripts/dev-hamsternest.mjs`、`scripts/dev-prompts.mjs` 启动时硬编码 `SqliteProvider`；`FileBackedConsoleService` 的 `diagnoseFn` 无论哪个档案都返回 `sqlite.describe()` | Console 里“体检/激活 PG 档案”是假动作，流量仍走 SQLite |
| G2 | `apps/cli` 的 `migrate export/plan/import` 与带连接的 `doctor` 依赖 `runCliAsync(argv, deps)` 由代码注入 `sourceProvider/targetProvider/entities` | `nicepro` 二进制无法独立完成迁移，12 组迁移只存在于测试 |
| G3 | `ManagedProfile` 只有单个 `secretRef`，没有非密连接参数（libSQL url、D1 accountId/databaseId、SQLite filePath） | 无法从档案还原一个真实连接 |
| G4 | 没有通用生产入口：只有两个 dev 脚本；无 Docker 镜像、无 Workers 部署模板、无定时备份 | 不能部署到 NAS / Cloudflare 长期运行 |
| G5 | `*.plan.yaml` 只做 Schema 校验，应用实际由 TS 定义；无脚手架、无类型化客户端 | 接入新应用成本高、文档与实现两套口径 |
| G6 | 无任何真实用户数据跑在 nicePro 上；仓鼠窝仍运行旧 FastAPI | 没有真实使用反馈 |

本轮目标：**让 nicePro 第一次承载真实数据并可被运维**，而不是增加新能力。

## 1 总体路线

```mermaid
flowchart LR
    P10["P10 档案→真实连接<br/>Console 真体检/真切换"] --> P11["P11 独立 CLI<br/>迁移/备份可直接执行"]
    P11 --> P12["P12 生产入口<br/>serve / Docker / Workers / 备份"]
    P12 --> P13["P13 开发体验<br/>init 脚手架 / 类型化客户端 / 口径统一"]
    P12 --> P14["P14 真实试用<br/>Prompt 库自用 + 仓鼠窝切换演练"]
```

P13 与 P14 可并行；P14 依赖 P12。

## 2 统一约束（所有阶段）

1. 遵守 `AGENTS.md` 全部条款；core/query 不得出现任何应用表名、路由或业务分支。
2. Node 专属代码（better-sqlite3、pg、fs）不得进入 `runtime-workers` 产物；每阶段收口运行 `pnpm probe:workers` 必须 0 违规。
3. 密钥只通过 `SecretRef`（`env:` / `binding:` / `secret:`）解析；状态文件、日志、CLI 输出、Console 响应中不得出现明文 DSN、token、Authorization。
4. 不自动迁移、不自动双写、不静默切库、不自动删除源库；激活必须 `confirmDatasetId`。
5. 不修改 `G:\AICODE\202611_fav`；不得写入仓鼠窝生产库、正式域名、现有 R2 桶。真实用户数据只能使用**副本**，且需用户明确授权（P14）。
6. 失败用例不得删除或跳过来变绿；依赖外部资源的用例使用 `describe.skipIf/it.skipIf`，未运行写 `NOT_RUN`。
7. 每阶段更新 `docs/status/IMPLEMENTATION_STATUS.md`，证据放 `docs/evidence/<P10..P14>/`，状态值只用五种约定值。
8. 每阶段收口运行：`pnpm build`、`pnpm typecheck`、`pnpm test`（有 Docker 时设 `NICEPRO_PG_DSN` + `NICEPRO_LIBSQL_URL` 跑全四引擎）、`pnpm probe:workers`。

---

## P10 档案到真实连接（Profile → Provider）

**目标**：Console 上看到的“当前激活后端”就是真实处理请求的后端。

### 交付物

1. **扩展档案模型（向后兼容）**：在 `ManagedProfile`（`apps/console/src/index.ts`）及对应 JSON Schema（`packages/config/schemas/` 中的 profile 相关 schema）增加：
   - `connection?: Record<string, string | number | boolean>`：非密参数，例如 `filePath`、`url`、`accountId`、`databaseId`、`sslMode`、`poolMax`。
   - `secretRefs?: Record<string, string>`：命名密钥引用，例如 `{ connectionString: "env:NICEPRO_PG_DSN" }`、`{ authToken: "env:NICEPRO_LIBSQL_TOKEN" }`、`{ apiToken: "env:NICEPRO_CF_API_TOKEN" }`。
   - 旧的单 `secretRef` 继续可读；校验时拒绝把密钥值写进 `connection`（键名含 `password/token/secret/dsn/connectionString` 即报错）。
2. **新包 `@nicepro/provider-factory`（Node 专属）**：
   - `createSqlProviderFromProfile(profile, secretResolver): Promise<SqlProvider>`：
     - `sqlite` → `SqliteProvider({ filePath, backendId, datasetId })`
     - `postgres` → `PostgresProvider({ connectionString, sslMode, poolMax, ... })`
     - `libsql` → `LibSqlProvider({ url, authToken })`（保留其 `file:` 硬拒绝）
     - `d1` + `transport: "rest"` → `D1RestProvider({ accountId, databaseId, apiToken })`
     - `d1` + `transport: "binding"` → 抛 `UNSUPPORTED_CAPABILITY`（“Binding 只能在 Workers 中注入”）
     - `http` → 不返回 SqlProvider，提供 `createHttpConnectorFromProfile` 单独入口
   - `datasetId` 透传给 Provider；工厂内部错误信息必须脱敏。
3. **Console 真体检**：`diagnoseFn` 改为“按档案临时建连 → `describe()` → 关闭”。超时（默认 10 s）返回明确错误，不挂起。
4. **真切换：`KernelHost`（放在 `runtime-node` 或新包，不进 core）**：
   - 持有当前 `{ kernel, provider }`，HTTP app 每次请求通过 `host.current()` 取内核（而不是启动时闭包固定）。
   - `activate(profileId, confirmDatasetId)` 流程：建新 Provider → `describe()` 校验 `datasetId` 一致与 schema 版本 → 进入维护只读 → 等待在途请求完成（带上限超时）→ 原子替换 → 关闭旧 Provider → 退出维护。任何一步失败则回滚到旧 Provider，旧连接不受影响。
   - 激活结果（成功/回滚原因）写入 Console 状态与审计日志。
5. 改造 `scripts/dev-hamsternest.mjs`、`scripts/dev-prompts.mjs` 使用工厂 + `KernelHost`；首次启动仍自动预置本地 SQLite 档案。

### 验收

- 单元：工厂对五种 provider/transport 组合的分支、密钥脱敏、`connection` 里含密钥键名时拒绝。
- 真实后端：启动 dev 服务（SQLite）→ 通过 Console API 保存 PG 档案（Docker PG）→ 体检返回 `dialect=postgres` → 预先用迁移把数据导入 PG → 激活 → 同一个 HTTP 端口读写落到 PG（用 PG 直连查询断言）→ 再激活回 SQLite 成功。
- 负例：激活时 `datasetId` 不匹配被拒绝且旧后端继续服务；激活中途目标库断开触发回滚；切换过程中并发请求不出现 5xx 以外的数据错写（允许维护期 503）。
- `pnpm probe:workers` 0 违规（工厂不得被 Workers 产物引用）。

---

## P11 独立可执行 CLI

**目标**：NAS 上只用命令行就能完成体检、迁移、备份、激活。

### 交付物

1. **应用清单约定**：每个应用包导出统一的 `appManifest`（不改 core）：
   ```ts
   export const appManifest = {
     appId, schemaVersion,
     entities, entityOrder,               // 迁移导出/导入顺序
     initializeSchema(provider, dialect), // 建表
     createKernel(opts),                  // 组装内核
   };
   ```
   为 `hamsternest`、`inventory`、`prompts` 三个包补齐（以现有 `createHamsterNestKernel` / `initializeHamsterNestSchema` / `createPromptsKernel` / `initializePromptsSchema` 等为基础，inventory 以实际导出为准）。
2. **CLI 应用注册表**：`apps/cli` 内维护 `appId → manifest` 映射（CLI 是部署侧，可依赖应用包）。
3. **命令改造（保持旧参数兼容）**，所有命令输出 JSON，退出码 0/1/2（成功/失败/参数错误）：
   - `nicepro doctor --state <file> [--profile <id>]`：真实建连体检。
   - `nicepro migrate export --state <file> --profile <id> --bundle <dir>`
   - `nicepro migrate plan --state <file> --profile <targetId> --bundle <dir> --confirm-dataset <id>`
   - `nicepro migrate import --state <file> --profile <targetId> --bundle <dir> --checkpoint <file> [--resume] [--init-schema]`
   - `nicepro migrate verify <bundleDir>`（已有）
   - `nicepro profile list|save|activate ...`：`save` 接受 `--connection key=value` 与 `--secret-ref key=env:VAR`，拒绝明文密钥参数。
   - `nicepro backup --state <file> --profile <id> --out <dir> [--keep <n>]`：导出 + 校验 + 按时间戳命名 + 保留最近 n 份。
   - 应用 id 从档案 `appId` 推断，不需要 `--app`；若显式提供且不一致则报错。
4. `pnpm --filter @nicepro/cli build` 后 `node apps/cli/dist/index.js ...` 可直接运行；根 `package.json` 增加 `"nicepro": "node apps/cli/dist/index.js"` 脚本。
5. `--help` 与 `docs/deployment-and-operations.md` 中的命令说明保持一致（以实际实现为准）。

### 验收

- 端到端测试通过**子进程**调用 CLI（不是调用函数）：SQLite → PG、SQLite → sqld、PG → SQLite 三条链路的 export → verify → plan → import → doctor，最终 `canonicalDigest` 一致。
- 中途杀进程后 `--resume` 续传成功，源库数据不变。
- `backup --keep 2` 连续执行 3 次只保留 2 份，且每份 `migrate verify` 通过。
- CLI stdout/stderr 全量扫描不含任何测试 DSN 密码、token 原文（加断言）。

---

## P12 生产入口与部署形态

**目标**：一条命令/一个镜像就能长期运行，Cloudflare 有可复用模板。

### 交付物

1. **`nicepro serve`（或 `apps/server`）**：读取部署配置文件 `nicepro.deploy.json`（新增 JSON Schema）：
   ```json
   {
     "app": "prompts",
     "stateFile": "/data/console-state.json",
     "listen": { "host": "0.0.0.0", "port": 18888 },
     "files": { "kind": "filesystem", "rootDir": "/data/files" },
     "adminTokenRef": "env:NICEPRO_ADMIN_TOKEN",
     "backup": { "cron": "0 3 * * *", "outDir": "/data/backups", "keep": 7 }
   }
   ```
   - 启动即使用 `KernelHost` + 当前激活档案；无激活档案时进入引导模式（Console 可用，业务 API 返回 503 + 提示）。
   - 保留 `EADDRINUSE` 友好提示与一次性带令牌直达链接（前端读取后从 URL 擦除）。
   - 生产模式禁止使用随机临时管理令牌：未配置 `adminTokenRef` 时拒绝启动。
2. **定时备份**：进程内调度，复用 P11 `backup` 逻辑；失败写结构化日志并在 Console 首屏显示最近一次备份状态。
3. **可观测性**：结构化 JSON 日志（requestId、route、status、durationMs、profileId，无敏感字段）；`/health`（存活）与 `/ready`（当前 Provider `describe()` 成功）；可选 `/metrics`（Prometheus 文本，需管理 scope）。
4. **Docker**：多阶段 `Dockerfile`（Node 22，含 better-sqlite3 预编译，amd64 + arm64）、`docker-compose.example.yml`（nicePro + 可选 PG）、数据卷 `/data`、非 root 用户、`HEALTHCHECK` 指向 `/ready`。
5. **Workers 模板**：`deploy/workers/` 内含入口（`createWorkersKernelApp` + `D1BindingProvider` + `R2FileStorage`）、`wrangler.jsonc` 模板（占位资源名，不含任何真实 id）、部署说明；`pnpm probe:workers` 覆盖该入口。
6. 更新 `docs/deployment-and-operations.md`：NAS Docker、裸 Node、Cloudflare 三种部署步骤与升级/回滚步骤。

### 验收

- `docker build` 成功；容器启动后 `/ready` 为 200；重启容器数据保留；`docker compose` 场景下用 CLI 切换到 PG 并验证读写。
- 未设管理令牌时生产模式启动失败且提示清晰。
- 备份调度在测试中以缩短的间隔触发至少 2 次并验证保留策略。
- Workers 模板在 Miniflare 中跑通一条 CRUD；远端部署无凭据/网络时记 `NOT_RUN`。
- 日志扫描无敏感字段。

---

## P13 开发体验与口径统一

**目标**：新应用 30 分钟内跑起来；文档与实现一致。

### 交付物

1. **口径决策（写入 `docs/05-migration-and-decisions.md` 新增决策记录）**：推荐 **TS 应用包为唯一事实来源**，`*.plan.yaml` 降级为“设计草案/审计输入”；同步修改 README、docs/01–02 中暗示“YAML 可直接运行”的表述。若实施者认为应实现 YAML → Kernel 编译器，必须先写决策记录说明理由与范围，再实施。
2. **`nicepro init <appId> [--dir applications/<appId>]` 脚手架**：生成 `package.json`、`tsconfig.json`（`"types": []`）、`src/schema.ts`（双方言 DDL 示例、`deleted_at`、`np_revision`）、`src/index.ts`（`appManifest` + 一个实体的 `generic.*` CRUD 路由）、一个契约测试文件、`README.md`。生成后 `pnpm install && pnpm build && pnpm test` 直接通过。
3. **类型化客户端**：新包 `@nicepro/client`（纯 Web，`fetch`），提供 `createClient<typeof routes>({ baseUrl, token })` 或基于 routes 生成 `.ts` 客户端的命令 `nicepro gen client --app <id> --out <file>`；处理 `ETag/If-Match`、`Idempotency-Key`、统一错误对象。
4. **发布准备**：为可复用包补 `files`、`exports`、`publishConfig`、`LICENSE` 字段，生成 changeset 或版本脚本；实际发布到 GitHub Packages/npm 需要用户凭据，缺失则记 `NOT_RUN`，不得改为公开发布。

### 验收

- 测试中执行 `nicepro init demo-notes` → 构建 → 跑契约测试（SQLite + 有 Docker 时 PG）通过，随后清理生成目录。
- `@nicepro/client` 对 prompts 应用的 CRUD + 409 + If-Match 冲突用例通过。
- 全仓搜索不再存在“只填配置即可运行”的误导性表述（列出修改清单作为证据）。

---

## P14 真实试用（Dogfooding）与切换演练

**目标**：nicePro 第一次承载真实数据；为仓鼠窝正式切换准备可执行手册，但**不执行正式切换**。

### 交付物

1. **Prompt 库自用部署手册与脚本**：使用 P12 镜像/`serve`，在用户本机或 NAS 运行；附备份恢复演练记录（备份 → 新目录恢复 → 摘要一致）。实际部署到用户 NAS 需用户操作或授权，AI 只交付脚本与手册并在本机隔离目录完成演练。
2. **仓鼠窝切换演练（仅副本）**：
   - 前置：用户明确授权并**手动提供**一份旧数据副本路径（AI 不得自行复制 `G:\AICODE\202611_fav\data`）。
   - 使用已有遗留导入能力（见 `tests/e2e/p9-legacy-import-and-prompts-app.test.ts` 的只读导入路径）把副本导入隔离 SQLite → 导出 → 导入 PG/sqld → 摘要一致。
   - 使用隔离启动的旧 FastAPI（独立 `HAMSTER_DATA_DIR` 指向副本）与 nicePro 做读路径对拍：列表数量、抽样 50 条详情字段、搜索结果、附件 SHA-256；差异逐条写入报告并分类（预期差异 / 缺陷）。
   - 写入 `docs/cutover-runbook-hamsternest.md`：冻结写入 → 最终导出 → 导入 → 只读对拍 → 客户端切换 → 观察期 → 回滚步骤（回滚 = 客户端指回旧服务，旧库全程未改）。
3. **反馈闭环**：试用中发现的问题写入 `docs/evidence/P14/issues.md`，修复的问题附测试。

### 验收

- Prompt 库：服务连续运行 + 至少 1 次自动备份 + 1 次恢复演练成功（本机隔离目录证据）。
- 仓鼠窝：若未获授权或未提供副本，演练项全部记 `NOT_RUN`，P14 状态为 `BLOCKED` 并写清所需条件；获授权后对拍报告中“缺陷类差异”为 0 或均有修复/处置记录。
- 全程 `G:\AICODE\202611_fav` 源目录哈希无变化（复用 P0 的 SHA-256 核对方式）。

---

## 3 完成定义（本轮）

- P10–P13 全部 `DONE` 或仅剩外部凭据类 `LOCAL_DONE_REMOTE_NOT_RUN`。
- P14 至少完成 Prompt 库真实试用；仓鼠窝演练按授权情况如实记录。
- 新用户只读 `README.md` + `docs/deployment-and-operations.md` 即可：Docker 启动 → Console 保存 PG 档案 → CLI 迁移 → Console 激活 → 业务读写落在 PG。

## 4 预估工作量

| 阶段 | 估计 | 风险点 |
|---|---|---|
| P10 | 1.5–2 天 | 热切换的在途请求排空与回滚 |
| P11 | 1–1.5 天 | 三个应用包 manifest 对齐、子进程测试稳定性 |
| P12 | 2 天 | better-sqlite3 多架构镜像构建 |
| P13 | 1.5 天 | 客户端类型推导复杂度（可退化为代码生成） |
| P14 | 1–2 天 + 用户试用期 | 依赖用户授权与真实数据副本 |
