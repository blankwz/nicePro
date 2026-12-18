# nicePro — 面向 AI Agent 的通用数据存储与接入框架

> **一句话定位**：让 **AI Agent**（以及个人/小团队开发者）构建新软件时，**只管写业务与交互，不再反复造数据库、鉴权、迁移、备份和多端存储的轮子**。同一套应用包可零改造运行在 **SQLite、PostgreSQL、远程 libSQL (`sqld`/Turso)、Cloudflare D1** 四种数据库上，并支持打包为**零外部依赖的单文件 SDK** 直接嵌入已有项目。

实时进展与各阶段验收状态以 [实施状态](docs/status/IMPLEMENTATION_STATUS.md) 为准。

## 一键复制给 AI（点代码块右上角复制，粘贴给任意 AI Agent）

把下面整段直接粘贴给你的 AI 编程助手（Antigravity / Claude Code / Codex / Cursor / Gemini CLI 等），并在最后一行补上你想做的软件需求，AI 就能直接按 `nicePro` 规范帮你搭好支持四数据库与无损迁移的数据层：

```text
请使用 nicePro 通用数据存储与接入框架（仓库：https://github.com/blankwz/nicePro）来为我构建数据层，不要重复手写数据库连接、方言兼容、鉴权、迁移和备份代码。

开工前请先阅读仓库内的：
1. AGENTS.md（架构与安全硬约束）
2. .agents/skills/nicepro-framework/SKILL.md（完整开发、四库适配、迁移与单文件 SDK 嵌入规范）

实施规范：
- 新建应用包：运行 `pnpm nicepro init <appId>` 生成标准应用包（位于 `applications/<appId>/`），在 `src/schema.ts` 声明 sqlite-family 与 postgres 双方言 DDL，在 `src/index.ts` 导出统一 `appManifest`（优先使用 `generic.list/get/create/patch/delete/restore` 模板，仅在多表原子写、去重、搜索等场景写 `PluginHandler`）。
- 架构边界：绝不在 `@nicepro/core` / `@nicepro/query` 写入具体业务表名或路由；Pure Web/Workers 包保持 `tsconfig.json` 中 `"types": []`，严禁引入 `better-sqlite3`、`pg`、`node:fs`；所有密钥一律用 `SecretRef`（`env:`/`binding:`/`secret:`），禁止明文落盘或进日志。
- 交付形态：
  1) 独立服务：配置 `nicepro.deploy.json`，用 `pnpm nicepro db init` 初始化空库并用 `pnpm nicepro serve` 启动（自带 `/console` 运维台、`/health`、`/ready`、`/metrics` 与定时备份）；
  2) 嵌入已有项目：按 `scripts/build-hamsternest-sdk.mjs` 模式用 `esbuild --platform=neutral` 打包为零依赖单文件 `.mjs` + `.d.mts` 放入宿主项目 `vendor/`，运行期不依赖 nicePro 仓库。
- 验收命令：完成后必须运行 `pnpm build && pnpm typecheck && pnpm probe:workers`（Workers 探针 0 违规）及对应应用契约测试。

【我的业务需求】：<在这里写你要做的软件、核心实体和目标部署方式（如本机 SQLite / NAS PG / Cloudflare Workers D1）>
```

## 为什么做给 AI Agent 用？

当 AI Agent 帮你从零写一个工具软件（收藏夹、Prompt 库、库存台账、笔记、审批流等）时，最容易出事故、也最浪费上下文的往往不是业务逻辑，而是重复手写：
- 换一个数据库（本机 SQLite → NAS PostgreSQL → Cloudflare D1）就要重写 SQL 方言、事务和驱动适配；
- 缺少统一的数据契约、并发防覆盖（`ETag`/`If-Match`）、软删除、稳定游标分页与附件 SHA-256 校验；
- 密钥明文写进配置或日志、缺少跨库无损搬家和定时备份恢复能力。

**nicePro 把这些脏活累活收敛成一个标准化、可机检的数据底座**：
1. **一套四库通用契约**：AI 只需按 `appManifest` 声明实体、路由、双方言建表 DDL 与少量业务插件，自动获得统一的 HTTP API、鉴权策略、CAS 乐观锁、游标分页、附件存储（本地 FS / Cloudflare R2）与 Outbox 事件队列。
2. **显式能力声明，拒绝静默踩坑**：每种后端如实声明支持的能力（如 D1 不支持长交互事务会明确拒绝，绝不伪造），编译期和运行期探针保证 Node 原生模块（`better-sqlite3`/`pg`/`node:fs`）绝不混入 Workers 边缘产物。
3. **跨库无损搬家与热切换**：内置版本化迁移包（`manifest.json` + 规范化 NDJSON + `canonicalDigest` 指纹校验 + 断点续传）与可视化运维台 `/console`，支持在 SQLite / PG / libSQL / D1 之间安全迁移与在线热切换。
4. **独立 HTTP Connector**：过渡期可直连已有老系统 HTTP API，不冒充 SQL 数据库。
5. **两种交付形态**：
   - **独立运行**：`pnpm nicepro serve --config nicepro.deploy.json`（裸 Node / NAS Docker / Cloudflare Workers）+ 内置定时备份与 `/health` `/ready` `/metrics`；
   - **零依赖 SDK 嵌入**：可打包为纯 Web/Workers 自包含单文件（如 `pnpm pack:hamsternest-sdk`），直接放进外部项目的 `vendor/` 目录调用，**运行期彻底不依赖本仓库**（已在真实线上仓鼠窝项目生产验证）。

## AI Agent 快速上手

```bash
# 1. 一键生成新应用包（自带双方言 Schema、CRUD 路由、契约测试与 Pure Web tsconfig）
pnpm nicepro init my-app

# 2. 构建、类型检查与 Workers 边界零违规探测
pnpm build && pnpm typecheck && pnpm probe:workers

# 3. 启动生产服务（内置 /console 运维台、/ready 探活与定时备份）
pnpm nicepro serve --config ./nicepro.deploy.json

# 4. 独立 CLI 运维：建表 / 体检 / 跨库迁移 / 自动留存备份 / 生成类型化前端客户端
pnpm nicepro db init --state ./data/console-state.json --profile sqlite-local
pnpm nicepro doctor --state ./data/console-state.json --profile sqlite-local
pnpm nicepro backup --state ./data/console-state.json --profile sqlite-local --out ./data/backups --keep 7
pnpm nicepro gen client --app prompts-vault --out ./client.ts

# 5. 启动统一可视化驾驶舱 & Cloudflare 线上运维台（http://127.0.0.1:8788）
pnpm nicepro cockpit
```

### 统一可视化驾驶舱（`@nicepro/cockpit`）

仓库内置了独立运维台子包 **[apps/cockpit](apps/cockpit/README.md)**（严格隔离在 Node 运维层，不污染 Pure Web/Workers 核心包），用来解决 **「数据层搭好之后，怎么直观地看业务数据、管多个应用与运维 Cloudflare 线上环境」** 的问题：

- **统一业务数据看板（Data Studio）**：一键扫描 `applications/*` 与 `deploy/*`，同时直连 **nicePro 实时 HTTP API（通吃四库）/ 本地 SQLite / Cloudflare D1**，以卡片、表格、时间线和 KPI 指标卡展示业务数据（敏感字段自动脱敏）。
- **Cloudflare 账号级全套运维**：零配置自动续期本机 Wrangler OAuth，一站式完成 Workers 流式发版与 100% 回滚、Secrets 管理、D1 浏览与 30 天 Time Travel、R2 双向增量同步与文件预览、Live Tail 实时日志归档与 24h 指标。
- **三套主题实时切换 + 内置 MCP Server**：支持「暗夜 / 明快 / 遥测」三套视觉与布局风格（`Alt+1/2/3`），并附带零依赖 MCP Server 供 AI Agent 直接巡检、查数、备份与发版。详细用法见 **[apps/cockpit/README.md](apps/cockpit/README.md)**。

> 给 AI Agent 协作使用：本仓库已内置两份 Agent Skill 与约束说明，可直接供 AI 读取或通过 `npx skills add blankwz/nicePro` 安装：
> - **[use-nicepro](.agents/skills/use-nicepro/SKILL.md)**（面向使用者/外部项目）：教 AI 如何选型（独立应用 / 零依赖单文件 SDK 嵌入 / HTTP Connector）、快速建包、跨库迁移与零丢失线上切管；
> - **[nicepro-framework](.agents/skills/nicepro-framework/SKILL.md)**（面向框架维护与深度开发）：21 个包架构映射、四库实测与开发规范；
> - **[AGENTS.md](AGENTS.md)**：架构与安全硬约束。

## 架构定位与边界

方案已全面落地并经真实四引擎与线上生产验证。nicePro 定位为面向 CRUD、数据管理、内容管理及类似应用的可配置数据接入框架：应用提供实体、接口映射、查询和少量业务插件，框架复用数据库连接、接口访问、校验、鉴权策略、分页、并发控制、附件、事件、迁移与观测能力。

首版必须支持 **D1、SQLite、PostgreSQL、libSQL 四种数据库**，不再将其中任何一种列为“以后再做”。还要有独立的 HTTP API Connector，供应用连接已有服务。API Connector 与 SQL Provider 是两类接入方式，不是第五种数据库。

“可用于任何此类软件”不等于“任意软件只填一个数据库地址就能完整运行”。通用数据操作可配置；收件箱分诊、库存扣减、支付、视频下载等领域行为需要应用包中的声明或插件。不能靠配置自动推断未知 API、业务规则和任意 SQL 方言。

## 阅读顺序

> 外部审查 AI 入口：先读 1、2，再按 [审查提示词](prompts/02-review-prompt.md) 核查；独立核查记录见 [P8 自审](docs/evidence/P8/p8-self-review.md)。

1. [外部审查总览](docs/REVIEW_DOSSIER.md)：用户需求、最终目标、架构边界、实测矩阵与已知差距。
2. [部署与运维指南](docs/deployment-and-operations.md)：四后端隔离测试（Docker PG 16 / 远程 sqld / Miniflare D1）、复现命令、Workers 与 NAS 部署说明。
3. [实施状态](docs/status/IMPLEMENTATION_STATUS.md)：当前阶段进展、实测结果与未完成项。
4. [完整框架计划](docs/01-framework-plan.md)：定位、架构、复用范围、包边界和技术选择。
5. [接口与配置规范](docs/02-contracts-and-configuration.md)：Provider、Connector、能力、配置、SQL 和运行时边界。
6. [实施阶段与验收](docs/03-delivery-and-acceptance.md)：逐阶段交付物、四后端测试和发布条件。
7. [仓鼠窝提取与验证](docs/04-hamsternest-integration.md)：从当前项目抽什么、怎么接、如何证明兼容。
8. [迁移与决策记录](docs/05-migration-and-decisions.md)：跨库迁移、切换、风险和未决项。

给实施 AI：首先发送 [总实施提示词](prompts/00-master-implementation.md)，再按 [分阶段提示词](prompts/01-phase-prompts.md) 下发阶段。独立 review 使用 [审查提示词](prompts/02-review-prompt.md)。

## 一张总览

```mermaid
flowchart TD
    A[任意业务软件：Web / 桌面 / 移动端 / AI] --> B[nicePro 稳定 HTTP API 或服务端 SDK]
    C[应用包：实体 / 路由 / 查询 / 业务插件] --> B
    B --> D[通用执行内核：校验 / 权限 / 查询 / 事件]
    D --> E{选定一种数据接入方式}
    E --> F[SQL Provider：D1 / SQLite / PostgreSQL / libSQL]
    E --> G[HTTP Connector：已有业务 API]
    D --> H[附件、任务与迁移端口]
```

这张图是建议架构。选择不同数据库是替换 Provider；连接已有软件则使用 Connector。业务软件只调用一个当前选定的服务，不直接持有数据库密码。

## 本次提取的内容

- [仓鼠窝应用清单草案](examples/hamsternest/application.plan.yaml)
- [四数据库连接草案](examples/hamsternest/profiles.plan.yaml)
- [HTTP 接口映射草案](examples/hamsternest/http-connector.plan.yaml)
- [SQL 与操作映射草案](examples/hamsternest/queries.plan.yaml)
- [测试环境变量模板](examples/hamsternest/.env.example)
- [非业务第二示例](examples/inventory/application.plan.yaml)：用于验证核心没有写死仓鼠窝。
- [源码提取快照](references/hamsternest-source-inventory.json)：路由、实体字段、表、源码行号与文件摘要，不含用户记录和密钥。

`*.plan.yaml` 仅作为设计草案与 Schema 审计输入，不是运行期可执行配置。运行期唯一事实来源是 `applications/*` 下的 TypeScript 应用包（导出 `appManifest`，可使用 `pnpm nicepro init <appId>` 快速生成），部署连接与运行参数由 `nicepro.deploy.json` 与 `console-state.json` 管理。

## 首版完成定义

同时满足：四种数据库真实集成测试、相同数据契约、仓鼠窝 SQL 原生接入、已有 API 接入、第二种领域应用、附件往返、跨库迁移、连接配置界面，以及部署文档。Mock、内存替代驱动、仅代理仓鼠窝旧服务，均不能替代这些验收。

D1 的本地模拟测试与真实远端测试分别报告。没有远端测试凭据时继续其他工作，D1 远端项记为 `NOT_RUN`，不能把项目标为全部可用。

## 边界

- 初始交付（2026-12-01）只含计划、提示词、非敏感结构提取与配置示例；其后 P0–P8 已按阶段实施（Git 仓库已初始化、依赖已安装），当前进度与门禁以 [实施状态](docs/status/IMPLEMENTATION_STATUS.md) 为准。
- 仍未执行：切换仓鼠窝、生产迁移与正式部署；这些需要用户另行明确授权。
- [计划静态检查](references/planning-validation.json) 仅针对初始计划文档的链接与 YAML 语法，不代表配置可执行或四数据库测试通过。
