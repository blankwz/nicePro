# 迁移机制与架构决策

## 1 决策状态

本计划为 Proposed。用户已明确要求四数据库、通用框架、先设计后接入仓鼠窝，以及在 nicePro 中交付计划与提示词。实施者可在这些约束内决定具体代码组织和锁定版本，不应为每个可逆实现细节重复请求授权。

若发现目标无法同时满足，应先给出证据、影响和替代决策，不能擅自缩成只支持一种库、把 Mock 当完成，或把业务硬编码进内核。

## 2 关键决策

| 决策 | 建议 | 拒绝的做法与原因 |
|---|---|---|
| 通用范围 | 通用基础设施+应用定义+领域插件 | “任意软件只填 URL 自动兼容”，缺少业务语义依据 |
| SQL 与 API | 两个独立端口，用能力模型组合 | 用 CRUD API 伪造 SQL/事务，导致错误保证 |
| SQL 方言 | 小型结构化编译+显式命名方言查询 | 全局替换 ?、json_extract、INSERT OR，容易误改文字及语义 |
| 四库范围 | 首版四库共同契约与真实测试 | 用 SQLite 模拟其他数据库，无法验证驱动/网络/事务 |
| 运行时 | 内核可移植，Node 与 Workers 明确边界 | 所有平台共用带原生 SQLite 的产物，无法运行 |
| 业务接入 | 仓鼠窝和库存分属应用包 | 将 inbox、triage、tags、fav 域名写入 core |
| 激活与迁移 | 连接、激活、数据搬运分开 | 点一个下拉框就默默切到空库/另一个数据集 |
| 数据正确性 | 明确事务与幂等限制 | 网络超时自动重放写入、失败时自动双写/回退 |
| 配置系统 | 受信任配置、Schema 校验、有限映射表达式 | eval、任意 Shell、来自客户端的动态 SQL/插件 |

## 3 跨库数据包

manifest 至少含：bundleVersion、appId、logicalSchemaVersion、sourceProvider/transport、sourceDatasetId、exportId、导出时间与一致性边界、记录段列表、对象清单、规范摘要和恢复策略。

记录用分片 NDJSON 或等价可流式格式，明确类型编码、实体、ID、revision、删除状态及关联。二进制文件独立传输，清单记录稳定 key、大小、SHA-256、引用方与内容类型。大整数/decimal 为字符串，JSON key 顺序不参与业务等价比较。

SQLite、D1、libSQL 的物理文件或 SQL dump 不是跨四库迁移格式。PG 运维备份、SQLite 快照和 D1 平台备份仍可保留，属于各库灾备手段，不能代替中立数据包。

身份信息单独分类：必要哈希/算法/Scope 可按策略迁移；会话、主令牌和部署密钥默认重新配置。框架不允许直接打包完整环境文件。待投事件默认暂停，导入后是否恢复需显式策略，避免历史事件再次外发。

## 4 迁移流程

1. plan：验证目标应用、Provider、schema、最低能力、资源空间和文件存储；生成只读预检。
2. prepare：隔离目标数据库/命名空间与对象前缀；暂停源任务和所有写入口，建立一致性边界。无法控制仍在直接写旧库的 MCP/CLI 时，停止一致性迁移承诺。
3. export：按稳定边界分批导出记录和文件；记录 checkpoint、摘要与缺失资产；不能把过时游标或途中变动当成功。
4. import：写入隔离目标；保持 ID、引用、类型和删除状态，重建索引；幂等记录 exportId/分片 ID，不依赖 INSERT OR REPLACE 盲覆盖已有库。
5. verify：校验记录摘要、关联、文件哈希、身份策略及应用烟雾测试；任何必需资产缺失即失败。
6. activate：管理员明确激活目标档案；更新 profileRevision，清理客户端旧档案缓存，验证各入口 datasetId，随后恢复写入与任务。
7. retain：保留源库与快照，标明目标开放写入时间。目标有新写入之后，回退需要增量迁回或另一次迁移，不能只切回旧 URL。

迁移命令支持 dry-run、恢复 checkpoint、取消和验证。取消不等于已回滚，报告清楚已导入范围。DDL 在不同后端的事务能力不同，采用版本、校验和、锁与可恢复步骤；不假设一批建表在所有库上完全原子。

## 5 风险与化解

| 风险 | 应对及验收 |
|---|---|
| 抽象过大导致长期没有可运行链路 | P1 就完成库存+SQLite 真实垂直链路，随后逐 Provider 扩展 |
| 四库支持只有名义没有语义 | 同一契约矩阵、真实数据库、失败注入、NOT_RUN 报告 |
| D1 Binding 与 REST 被混为一谈 | 传输单独描述能力与验证；不支持的事务明确拒绝 |
| PG/libSQL 结果格式和精度不同 | 标准编码、BigInt/decimal/JSON/时间测试、错误标准化 |
| NAS 活库放在网络共享盘 | 服务进程和 SQLite 活库同主机；其他设备通过 HTTP，备份副本可异地 |
| 配置越权或注入 | 管理员配置、Schema、标识符允许列表、绑定值、秘密引用 |
| 假通用，核心实际上是仓鼠窝 | 第二应用不修改核心；自动检查核心业务词与依赖方向 |
| 修改旧接口时悄悄改变行为 | 两套兼容 profile、固定 fixture、显式差异报告 |
| 上传或事件跨系统无法原子提交 | 暂存/提交/清理、Outbox、至少一次与去重，不虚构分布式事务 |
| 迁移看似成功却丢软删/附件/来源字段 | 完整清单、规范哈希、12 组迁移及重启验证 |

## 6 P0 已固定的工程与技术决策

P0 已完成探针与依赖锁定（详细版本与许可证见 `docs/evidence/P0/dependencies-and-licenses.json`）：

- **运行时与包管理器**：锁定 `Node v22.20.0`（`>=22.0.0 <23.0.0`）与 `pnpm@10.28.0` workspace，ESM + TypeScript `5.9.3` 严格模式（`strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`）。`@nicepro/core` 与 `@nicepro/runtime-workers` 显式配置 `"types": []`，编译期禁止隐式依赖 Node 全局对象。
- **核心依赖与许可证**：`ajv@8.20.0` (MIT)、`yaml@2.9.1` (ISC)、`hono@4.13.23` (MIT)、`@hono/node-server@1.19.19` (MIT)、`better-sqlite3@11.10.0` (MIT)、`pg@8.23.1` (MIT)、`@libsql/client@0.14.0` (MIT)、`vitest@3.2.7` (MIT)、`esbuild@0.25.12` (MIT)。
- **Windows 原生 SQLite 探针**：`better-sqlite3@11.10.0` 在 `win32 x64` Node 22 下通过预编译二进制直接安装成功（SQLite `3.49.2`），WAL 模式与事务失败回滚已通过实测探针（`docs/evidence/P0/node-probe.json`）。目标 NAS（Linux x86_64/ARM64）容器构建将在 P8 部署文档中明确对应镜像构建步骤。
- **Workers 产物隔离探针**：`@nicepro/runtime-workers` 通过 `esbuild` (`platform: "neutral"`, `conditions: ["workerd", "worker", "browser", "import"]`) 成功打包（62,042 bytes），产物扫描确认 0 条 `better-sqlite3`、`node:fs`、`node:sqlite`、`pg-native` 等 Node-only 引用（`docs/evidence/P0/workers-bundle-probe.json`）。
- **SQL 命名参数解析器**：在 `@nicepro/config` 实现词法级扫描器（`compileNamedSqlParams`），支持 `?`（SQLite/libSQL/D1）与 `$1`（PostgreSQL）两种占位符编译，正确跳过单引号字符串（含 `''` 转义）、双引号标识符、`--` 与 `/* */` 注释、PG `$$...$$` 字符串及 `::type` 类型转换。
- **配置 JSON Schema 与草案审计**：交付 4 份真实 JSON Schema（`ApplicationDefinition`、`DeploymentProfiles`、`ConnectorDefinition`、`QueryPack`），区分 `draft` 与 `runtime` 校验模式；所有 5 份 `examples/**/*.plan.yaml` 在 `draft` 模式通过 Schema 校验，在 `runtime` 模式被明确拒绝并逐项列出占位与未展开模型（`docs/evidence/P0/draft-audit-report.json`）。
- **后续阶段仍需实测的项**：D1 REST 批次真实语义（P3 实测确认前保持 `unverified` 并拒绝隐式当作 `supported`）；最低全文搜索语义与管理凭据加密存储方案（P5/P7 落地并补充决策）。

### 6.1 P13 口径决策：TypeScript 应用包为唯一运行期事实来源（2026-12-16）

- **决策**：采用 **TypeScript 应用包（`applications/<app>` 导出 `appManifest`）作为唯一运行期事实来源**；`examples/**/*.plan.yaml` 明确降级为“设计草案与 Schema 审计输入”，不建设独立的 YAML → Kernel 动态编译器。部署运行配置继续使用经 JSON Schema 校验的 `nicepro.deploy.json` 与 `console-state.json`。
- **理由**：
  1. 三个已落地应用包（`hamsternest`、`inventory`、`prompts`）均通过 TS 严格类型定义双方言 DDL、实体、路由、通用模板与领域插件，编译期即可约束 Pure Web 边界（`"types": []`）与类型安全。
  2. 维护第二套 YAML → Kernel 解释器会引入双口径漂移、弱类型表达式注入风险与重复测试维护成本，违背“收敛核心抽象”的初衷。
  3. 通过 `nicepro init <appId>` 脚手架与 `@nicepro/client` / `nicepro gen client` 即可在 30 分钟内完成新应用搭建与强类型接入。

## 7 官方参考资料

查询日期：2026-12-01。版本性信息由 P0 再次核验，以下链接支撑接口差异与部署边界，不代表 nicePro 已完成相应功能。

- [D1 数据库 Binding API 与 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/)：原子批次及不同读取方法。
- [D1 查询与事务边界](https://developers.cloudflare.com/d1/best-practices/query-d1/)：Binding/REST 入口、JSON 与条件更新。
- [D1 REST query](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/)：REST 认证、单查询及批次请求形状。
- [D1 写入超时与重试](https://developers.cloudflare.com/d1/best-practices/retry-queries/)：超时后可能已提交，REST 不提供通用 Idempotency-Key 保证。
- [SQLite 网络访问边界](https://www.sqlite.org/useovernet.html)、[WAL](https://www.sqlite.org/wal.html)。
- [better-sqlite3 Worker Threads](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/threads.md)。
- [node-postgres 事务](https://node-postgres.com/features/transactions)：同一事务必须使用同一 Client。
- [PostgreSQL JSON 类型](https://www.postgresql.org/docs/current/datatype-json.html)、[备份](https://www.postgresql.org/docs/current/backup-dump.html)。
- [libSQL TypeScript SDK](https://github.com/tursodatabase/turso-docs/blob/main/sdk/ts/reference.mdx)：远程连接、batch、结果类型和事务约束；区分 libSQL 与新的 Turso 引擎。
- [libSQL 自托管](https://github.com/tursodatabase/libsql/blob/main/docs/BUILD-RUN.md)、[Docker](https://github.com/tursodatabase/libsql/blob/main/docs/DOCKER.md)。
- [Hono Node 适配](https://hono.dev/docs/getting-started/nodejs)、[Workers 适配](https://hono.dev/docs/getting-started/cloudflare-workers)：HTTP 层候选，不进入核心端口契约。
