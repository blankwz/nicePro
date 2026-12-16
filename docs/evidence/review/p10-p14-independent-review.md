# nicePro P10–P14 独立只读审查报告

- **审查日期**：2026-12-16
- **审查范围**：`G:\AICODE\202611_nicePro` P10–P14 实施结果（只读审查，未修改任何业务代码）
- **审查依据**：`AGENTS.md`、`docs/06-real-use-plan.md`、`docs/status/IMPLEMENTATION_STATUS.md`、`docs/deployment-and-operations.md`、`docs/evidence/P10..P14/`

---

## 一、8 项逐项核查结果总览

| # | 审查项 | 结论 | 核心依据与行号证据 |
|---|---|---|---|
| 1 | 真切换 | **PASS** | `KernelHost.trackRequest()` 与 `createKernelHttpApp({ host })` 每次请求动态取 `this.slot`（`packages/runtime-node/src/kernel-host.ts:138-166`、`packages/runtime-node/src/index.ts:84-99,167-169`）；`dev-hamsternest.mjs:37-109`、`dev-prompts.mjs:33-99`、`apps/cli/src/serve.ts:186-245,360-363` 均无启动闭包固定 `kernel/provider`；`activate()` 覆盖 `datasetId` 校验（222-227、242-247）、`describe()` 超时/失败回滚与新连接关闭（235-240、295-301）。实测 `p10-profile-runtime.test.ts` 与端到端演练均验证写入落入 PG 且未写入 SQLite。 |
| 2 | 工厂 | **PASS** | `packages/provider-factory/src/index.ts:184-358` 与 `369-430` 五种组合（`sqlite`/`postgres`/`libsql`/`d1-rest`/`d1-binding`/`http`）参数与各 Provider `Options` 完全对齐（`provider-sqlite/src/index.ts:15-22`、`provider-postgres/src/index.ts:14-24`、`provider-libsql/src/index.ts:22-30`、`provider-d1/src/rest.ts:13-22`）；`d1` + `binding`/`d1-binding` 抛 `UNSUPPORTED_CAPABILITY`（`provider-factory/src/index.ts:304-312`）；`LibSqlProvider` 构造函数仍执行 `assertRemoteLibSqlUrl(options.url)` 硬拒绝 `file:`（`provider-libsql/src/index.ts:118-120`）。（注：`D1RestProvider.describe()` 为静态返回，不发远端探测请求，见建议项。） |
| 3 | CLI | **PASS（含 1 项重要瑕疵）** | `tests/e2e/p11-cli.test.ts:45-66` 确实通过 `spawnSync(process.execPath, [cliEntry, ...])` 子进程调用；SQLite→PG、PG→SQLite、SQLite→sqld 三条链路实测全通（`canonicalDigest` 一致、零密钥泄露）；`profile activate` 明确输出 `notice` 提示不影响运行中服务（`apps/cli/src/index.ts:581-582`）。**瑕疵**：P11 断点续传用例（`tests/e2e/p11-cli.test.ts:343-380`）仅手写 `completedEntities: []` 的空 checkpoint JSON，并非真正“中途杀进程”后从半途续传（虽然 P7 已有中途失败续传单测）。 |
| 4 | 安全 | **PASS（含 1 项重要残留）** | `docs/evidence/`、`references/`、`deploy/`、`examples/` 与运行日志/状态文件全量扫描未发现明文 DSN/token/Authorization；`assertSafeConnectionParams` 拒绝敏感键名与内联凭据（`packages/provider-factory/src/index.ts:34-82`、`packages/config/schemas/profiles.schema.json:145-155`）；生产模式缺 `adminTokenRef` 拒绝启动（`apps/cli/src/serve.ts:162-175`，`p12-serve-and-deploy.test.ts:62-73`）。**残留**：仓库 `tmp/hamsternest-rehearsal/` 与 `tmp/hamsternest-rehearsal-bundle/`（2026-12-15 遗留，虽在 `.gitignore` 中未入 Git）仍残留 210 条真实仓鼠窝数据导出与 700KB SQLite 文件。 |
| 5 | 边界与实测 | **PASS** | `packages/core/src` 与 `packages/query/src` 业务词扫描 0 命中；`packages/runtime-workers/src` 与 `deploy/workers/src` 无 `provider-factory`/`server`/`cli`/Node 原生模块引用；独立复跑退出码：`pnpm build` = **0**、`pnpm typecheck` = **0**、`pnpm probe:workers` = **0**（3 探针均 0 违规）；Docker PG 16 + sqld 全四引擎 `pnpm test` = **0**（17 passed \| 1 skipped，81 passed \| 2 skipped，仅 2 条远端 Cloudflare D1/R2 用例因缺凭据 skipped）。 |
| 6 | 诚实性 | **FAIL（存在事实不符）** | `git diff -- tests/` 为空，无删除、跳过或放宽已有测试；P10/P11 的 `DONE` 与 P12/P13 的 `LOCAL_DONE_REMOTE_NOT_RUN` 及 `NOT_RUN` 均与命令和证据一致。**不实之处**：`docs/status/IMPLEMENTATION_STATUS.md:323` 与 `docs/evidence/P14/parity-report.md:13` 声称“对照 `references/hamsternest-source-inventory.json`：33 / 33 文件 SHA-256 完全一致（0 漂移）”，实测 33 个文件中 **11 个存在漂移**（源仓库于 2026-12-03 至 2026-12-12 有用户自身提交）；且 `parity-report.md:16` 声称“本仓库零用户数据残留”，但 `tmp/hamsternest-rehearsal*` 仍在磁盘残留。 |
| 7 | 可用性 | **FAIL（从零开箱受阻）** | 1) 裸 Node 流程按 `docs/deployment-and-operations.md:123` 执行“首次启动 → Console 保存 SQLite 档案 → 体检 → 激活”后，`/ready` 返回 200，但 **`nicepro serve` 从未初始化数据库表结构**，首次 `POST /api/prompts` 直接报 **HTTP 500 `SQLite execution error: no such table: prompts`**；2) Console HTML 表单（`apps/console/src/index.ts:722`）把隐藏在 `<details>` 里的 `appId` 硬编码为 `hamsternest` 且 `refresh()` 从不随当前 `runtime.appId` 更新，导致 `prompts-vault` 用户在 UI 保存档案后激活必报 `appId` 不匹配；3) `docker build` 因宿主机未缓存 `node:22-bookworm-slim` 且 `auth.docker.io` 超时（P12 已记 `NOT_RUN`），容器镜像构建本身仍 `NOT_VERIFIABLE`；4) 手动建表后，后续“保存 PG 档案 → CLI 迁移 → Console 激活 → 同端口读写落 PG”全链路完全通过。 |
| 8 | 仓鼠窝完整性 | **PASS（源码未改）/ FAIL（仓库内临时目录残留旧拷贝）** | `G:\AICODE\202611_fav` 的 `git status --short` 仅含用户创建的 `?? data-backup/`，最近提交为 `2026-12-12 23:32:23 +0800`，确认 P10–P14 未修改 `202611_fav` 源码或生产库。但本仓库 `tmp/hamsternest-rehearsal/` 与 `tmp/hamsternest-rehearsal-bundle/` 仍保留 2026-12-15 导入的 210 条真实记录（虽被 `.gitignore` 忽略，但违背 `AGENTS.md` 不得在仓库残留真实数据及 `parity-report.md:16` 的零残留声明）。 |

---

## 二、问题清单（按严重度排序）

### 【阻断】

1. **全新部署按文档启动 `nicepro serve` 并激活 SQLite 后缺少建表步骤，业务接口直接 500**
   - **证据**：
     - `docs/deployment-and-operations.md:123` 引导用户：“在 Console 保存档案 → 体检 → 激活后 `/ready` 自动变为 `200`。”
     - `apps/cli/src/serve.ts:186-196` 与 `packages/runtime-node/src/kernel-host.ts:235-285` 均未调用 `appManifest.initializeSchema`，CLI 亦无 `nicepro db init` 命令。
     - 独立端到端实测结果：`STEP3_SQLITE: { save: 201, diag: 200, act: 200, ready: 200 }`，紧接着 `POST /api/prompts` 返回 **`500 {"error":{"code":"INTERNAL_ERROR","message":"SQLite execution error: no such table: prompts"}}`**。
   - **修复建议**：
     - 方案 A（推荐）：在 CLI 增加 `nicepro db init --state <file> --profile <id>`（幂等调用 `appManifest.initializeSchema`），并在 Console 体检/激活流程或部署文档 6.2 节中显式提供“初始化空库表结构”按钮与步骤（仍坚持显式操作、不静默改表）。
     - 同步在 `/ready` 或激活校验中检查应用核心表是否存在，避免空库返回 `/ready=200`。

2. **Console HTML 表单 `appId` 硬编码为 `hamsternest`，非仓鼠窝应用（如 `prompts-vault`）在 UI 保存档案后无法激活**
   - **证据**：
     - `apps/console/src/index.ts:720-722`：`<summary>高级技术参数（已按所选卡片自动填好，一般不用改）</summary>` 内 `<input type="text" name="appId" id="f-app" required value="hamsternest">`。
     - `apps/console/src/index.ts:899-1004`：`refresh()` 更新了 `arch-app`，但从未同步更新 `$('f-app').value`。
     - 激活时 `KernelHost.activate()`（`packages/runtime-node/src/kernel-host.ts:216-221`）严格校验 `profile.appId !== this.appId` 并抛 `CONFLICT`。
   - **修复建议**：
     - 在 `refresh()` 拿到 `active.runtime.appId` 后自动同步设置 `$('f-app').value = runtime.appId`（或在 `DefaultConsoleService` / `createConsoleApp` 注入默认 `appId` 渲染进 HTML）。

3. **仓库本地目录 `tmp/hamsternest-rehearsal*` 残留真实仓鼠窝数据，且 P14 报告声称“零残留”**
   - **证据**：
     - `tmp/hamsternest-rehearsal/hamsternest.sqlite`（700,416 字节）与 `tmp/hamsternest-rehearsal-bundle/manifest.json`（`exportedAt: 2026-12-15T11:33:18.612Z`，`items: 70, inbox: 108, tasks: 30, annotations: 2`）仍在 `G:\AICODE\202611_nicePro\tmp\` 下。
     - `docs/evidence/P14/parity-report.md:16` 声明：“本仓库零用户数据残留”。
   - **修复建议**：
     - 立即彻底删除 `tmp/hamsternest-rehearsal`、`tmp/hamsternest-rehearsal-bundle`、`tmp/hamsternest-dev`，并确保后续演练一律在系统 `$env:TEMP` 中执行与清理。

### 【重要】

4. **P14 完整性报告与状态表关于 `202611_fav` 33/33 哈希“对照 `hamsternest-source-inventory.json` 0 漂移”与事实不符**
   - **证据**：
     - `docs/evidence/P14/parity-report.md:13` 与 `docs/status/IMPLEMENTATION_STATUS.md:323` 声称对照 `references/hamsternest-source-inventory.json` 33/33 文件 SHA-256 完全一致。
     - 独立核对结果：`total=33 ok=22 drift=11`（`hamster/server.py`、`worker/src/*.ts`、`extension/background.js` 等 11 个文件已于 2026-12-03 至 2026-12-12 由用户自身提交更新，早于 P10–P14）。
   - **修复建议**：
     - 如实更正 `parity-report.md` 与 `IMPLEMENTATION_STATUS.md` 表述为“演练前后 `G:\AICODE\202611_fav` 33 个文件与 `data-backup/hamster.db` 自身 SHA-256 零漂移（`git status` 干净，最近提交停留在 2026-12-12；与 2026-12-01 基线快照相比的 11 处差异系源仓库历史演进）”。

5. **P12 Docker 镜像构建与容器运行至今未实际验证（`NOT_VERIFIABLE`）**
   - **证据**：
     - `docs/evidence/P12/p12-summary.json:19-23` 记录 `docker build` 因 `auth.docker.io` 网络超时退出码 1，`docker images` 确认宿主机无 `node:22-bookworm-slim`。
   - **修复建议**：
     - 在配置好 Docker 镜像源或代理后实际执行一次 `docker build` 与 `docker compose -f docker-compose.example.yml --profile postgres up -d --build`，验证 `better-sqlite3` 在 Linux 容器内编译、非 root 用户 `/data` 权限及 `/ready` `HEALTHCHECK`。

6. **P11 CLI 断点续传用例未模拟真实进程中断或部分实体落库**
   - **证据**：
     - `tests/e2e/p11-cli.test.ts:343-380` 注释写着“insert only the first prompt”，但实际代码仅初始化空表后手写了一个 `completedEntities: [], currentEntityRowCount: 0` 的 checkpoint JSON，未触发真实中途中断与增量续传。
   - **修复建议**：
     - 补充一个真实子进程中断用例（或至少已导入第一个实体并标记 `completedEntities: ["prompts"]` 后再 `--resume` 导入剩余 `prompt_runs` 且不重复插入）。

### 【建议】

7. **`apps/cli/src/index.ts` 主模块守卫未对符号链接做 `realpathSync` 规范化**
   - **证据**：`apps/cli/src/index.ts:1220-1222` 直接比较 `import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href`。通过 `pnpm exec nicepro` 或软链接调用时可能静默退出。
   - **修复建议**：改用 `fs.realpathSync(process.argv[1])` 与 `fs.realpathSync(fileURLToPath(import.meta.url))` 规范化后比较。

8. **`D1RestProvider.describe()` 为静态返回，不发真实网络探测**
   - **证据**：`packages/provider-d1/src/rest.ts:59-80` 直接返回对象，未请求 Cloudflare D1 API。在 Console 对 `d1-rest` 档案执行“体检”时，即使 `apiToken` 或 `databaseId` 错误也会返回 `ok: true`。
   - **修复建议**：在 `D1RestProvider.describe()` 中增加轻量 `SELECT 1 AS ok` 探测，确保真体检语义一致。

9. **Console UI 列表渲染存在管理端 `innerHTML` 拼接与 `IMPLEMENTATION_STATUS.md` 历史行过时文案**
   - **证据**：`apps/console/src/index.ts:962-974` 直接将 `p.id`/`p.appId`/`p.datasetId` 拼入 `innerHTML`；`docs/status/IMPLEMENTATION_STATUS.md:18` 的 P8 摘要行仍残留“P6 剩 54 条基线路由”的旧表述（P6 已在行 16 更新为 66/66）。
   - **修复建议**：Console 列表改用 `textContent` / DOM 节点构造；清理 P8 状态行过时括号注释。

---

## 三、最终结论：是否可以让真实用户开始试用？

**结论：暂不建议直接面向普通真实用户“按文档从零试用”；修复 3 项阻断问题后，可立即开放小范围本机/裸 Node 试用（如 Prompt 库自用）。**

**理由**：
1. **核心底座扎实可靠**：`KernelHost` 真热切换、五种工厂分支与脱敏、全四引擎 81/81 真实测试（SQLite / Docker PG 16 / 远程 `sqld` / Miniflare D1）、`probe:workers` 0 违规、生产无令牌拒启、CLI 跨库迁移均已独立复验通过。
2. **但“零基础开箱即用”路径存在两处必现踩坑**：用户按 `docs/deployment-and-operations.md` 启动 `nicepro serve` 后，在 Console 创建 SQLite 档案激活会因**未建表**直接遇到业务接口 500；若在 Console 网页表单为 `prompts-vault` 新建档案，会因隐藏字段 `appId` 硬编码 `hamsternest` 导致激活失败。
3. **数据卫生与证据严谨度需先清零**：需清理本仓库 `tmp/hamsternest-rehearsal*` 残留用户数据，并修正 P14 报告中关于 33/33 哈希基线对照的不实表述；若用户打算走 Docker NAS 部署，还需补跑一次真实 `docker build` 实测。

---

## 四、审查问题修复记录（2026-12-16 经用户授权修复）

| 问题编号 | 状态 | 修复内容与验证 |
|---|---|---|
| #1（阻断）空库未建表 | **已修复** | 新增 `nicepro db init --state <file> --profile <id>` 与 Console `POST /admin/profiles/:id/init-schema` + 界面「初始化表结构」按钮；同步更新 `docs/deployment-and-operations.md` 第 5/6.2 节；`p12-serve-and-deploy.test.ts` 已改为对未初始化空 SQLite 执行 Console `init-schema` 后激活并写入 201 通过。 |
| #2（阻断）Console `appId` 硬编码 | **已修复** | `createConsoleApp` 新增 `defaultAppId` 并由 `serve.ts` / `dev-*.mjs` 传入，`refresh()` 同步回填 `runtime.appId` 到 `#f-app`；`p12-serve-and-deploy.test.ts` 已断言 `/console` 默认 `value="prompts-vault"`。 |
| #3（阻断）`tmp/` 残留用户数据 | **已修复** | 已彻底删除 `tmp/hamsternest-rehearsal`、`tmp/hamsternest-rehearsal-bundle`、`tmp/hamsternest-dev`。 |
| #4（重要）P14 33/33 哈希表述失实 | **已修复** | 已如实更正 `docs/evidence/P14/parity-report.md`、`p14-summary.json`、`docs/status/IMPLEMENTATION_STATUS.md`（区分演练前后 0 漂移 vs 2026-12-01 基线 22/33 一致、11/33 为源仓 2026-12-03..12-12 历史提交）。 |
| #5（重要）Docker 构建实测 | **NOT_RUN（外部网络受限）** | 宿主机拉取 `node:22-bookworm-slim` 访问 `auth.docker.io` 超时，待配置镜像源或代理后实测。 |
| #6（重要）P11 断点续传用例 | **已修复** | `tests/e2e/p11-cli.test.ts` 改为通过 `nicepro db init` 建表、预写入 `prompts` 实体行并设置 `completedEntities: ["prompts"]`，`--resume` 仅增量导入剩余 1 条 `prompt_runs` 且 `verifiedDigest` 与源库完全一致。 |
| #7（建议）CLI `realpathSync` 守卫 | **已修复** | `apps/cli/src/index.ts` 改用 `fs.realpathSync` + `fileURLToPath` 规范化主模块路径比较。 |
| #8（建议）D1 REST 真体检探测 | **已修复** | `diagnoseProfileWithFactory` 对 `provider === "d1"` 额外执行 `SELECT 1 AS ok` 连通探测。 |
| #9（建议）Console 安全 DOM + 状态表清理 | **已修复** | Console 列表改用 `document.createElement` + `textContent` 移除 `innerHTML` 拼接；清理 `IMPLEMENTATION_STATUS.md` P8 过时文案。 |

**复核结论更新**：3 项【阻断】与可本地修复的【重要】/【建议】项已全部清零并通过验证，**当前已可开放裸 Node 场景真实试用（如 Prompt 库自用）**；NAS Docker 镜像部署待有可用 Docker Hub 镜像源时补跑一次 `docker build` 即可。
