# 落地可用阶段提示词（P10–P14）

使用方式：先把「总提示词」完整发给实施 AI；它完成准备并回复后，再逐个发送阶段提示词。一个阶段收口（状态文件已更新、证据齐全）后再发下一个。P13 与 P14 可在 P12 完成后并行交给不同 AI。最后用「审查提示词」让另一个 AI 独立复核。

---

## 总提示词（第一次发送）

```text
你是 nicePro 项目的实施工程师，工作目录 G:\AICODE\202611_nicePro（Windows，PowerShell 5.1，Node 22，pnpm 10，TypeScript 严格模式）。

【必读，按顺序】
1. AGENTS.md（项目硬性规则，优先级最高）
2. README.md、docs/REVIEW_DOSSIER.md
3. docs/01 至 docs/05、docs/deployment-and-operations.md
4. docs/status/IMPLEMENTATION_STATUS.md（当前事实）
5. docs/06-real-use-plan.md（本轮计划书，你要实施的内容）
6. .agents/skills/nicepro-framework/SKILL.md（框架工程手册）

【本轮目标】
P0–P8 已在测试中证明四库 + HTTP Connector 契约成立，但项目还不能被真实使用：Console 的体检/激活是假动作（dev 脚本硬编码 SqliteProvider），CLI 迁移需要代码注入 Provider，没有生产入口和部署形态。本轮按 docs/06 实施 P10–P14，让 nicePro 第一次承载真实数据并可被运维。不要增加新数据库或新抽象。

【硬性规则（违反任何一条即视为阶段失败）】
- core/query 不得出现任何应用表名、路由、域名或业务分支；新增的 Node 专属代码不得进入 Workers 产物，pnpm probe:workers 必须 0 违规。
- 密钥只通过 SecretRef（env:/binding:/secret:）解析；状态文件、日志、CLI 输出、HTTP 响应、测试快照中不得出现明文 DSN、token、Authorization、Cookie。
- 不自动迁移、不自动双写、不静默切库、不自动删除源库；激活必须 confirmDatasetId；切换失败必须回滚到旧后端。
- G:\AICODE\202611_fav 只读；不得复制其 data/、config.json、数据库、令牌或环境文件；不得写入仓鼠窝生产库、正式域名、现有 R2 桶。
- 测试只用专用资源：本地临时目录、docker-compose.test.yml 中的 PG(55432)/sqld(18080)、Miniflare。
- 失败用例不得删除、跳过或放宽断言来变绿；依赖外部资源的用例用 describe.skipIf / it.skipIf，未运行写 NOT_RUN。
- 不得把“未运行”写成“通过”；阶段状态只用 NOT_STARTED / IN_PROGRESS / LOCAL_DONE_REMOTE_NOT_RUN / BLOCKED / DONE。
- 对可逆的实现细节自行决定并记录理由，不要反复请求确认；只有涉及真实用户数据、云端凭据、生产资源、对外发布时才停下来问用户。

【每阶段收口流程】
1. 实现 + 补测试（真实后端用例与 Mock 单测分开）。
2. 运行并记录退出码：
   pnpm build
   pnpm typecheck
   docker compose -f docker-compose.test.yml up -d --wait
   $env:NICEPRO_PG_DSN="postgres://nicepro_test:nicepro_test_password@127.0.0.1:55432/nicepro_test"
   $env:NICEPRO_LIBSQL_URL="http://127.0.0.1:18080"
   pnpm test
   pnpm probe:workers
   docker compose -f docker-compose.test.yml down -v
   （Docker 不可用时：不设变量跑 pnpm test，真实后端项记 NOT_RUN，阶段最高为 LOCAL_DONE_REMOTE_NOT_RUN 或 IN_PROGRESS，不能写 DONE。）
3. 前置阶段核心回归必须仍然通过（全量 pnpm test 即包含）。
4. 在 docs/status/IMPLEMENTATION_STATUS.md 表格新增/更新该阶段行，并追加一段记录：完成范围与文件、实际命令与退出码、FAIL/NOT_RUN、证据路径、下一阶段。
5. 证据写入 docs/evidence/<阶段>/（summary.json + 必要日志，日志需脱敏）。
6. 向我回复：完成了什么、改了哪些文件、测试结果数字、未完成项及原因。不要粘贴大段代码。

现在请：读完必读文件后，用不超过 15 行回复你对本轮目标、P10–P14 依赖关系和硬性规则的理解，以及你核对到的与 docs/06 描述不一致的代码事实（如有）。先不要写代码，等我发送 P10。
```

---

## P10 提示词：档案 → 真实连接，Console 真体检与真切换

```text
实施 P10（详见 docs/06-real-use-plan.md 的 P10 节）。目标：Console 上显示的“当前激活后端”就是真实处理请求的后端。

任务：
1. 扩展 ManagedProfile（apps/console/src/index.ts）与对应 JSON Schema（packages/config/schemas/ 下 profile 相关文件）：新增可选 connection（非密参数）与 secretRefs（命名密钥引用），保留旧 secretRef 兼容。connection 中出现 password/token/secret/dsn/connectionString 等键名时校验失败。
2. 新建 Node 专属包 packages/provider-factory（@nicepro/provider-factory）：
   - createSqlProviderFromProfile(profile, secretResolver)：sqlite→SqliteProvider，postgres→PostgresProvider，libsql→LibSqlProvider（保持 file: 硬拒绝），d1+rest→D1RestProvider，d1+binding→抛 UNSUPPORTED_CAPABILITY（说明 Binding 只能在 Workers 注入），http→不返回 SqlProvider，另提供 createHttpConnectorFromProfile。
   - datasetId/backendId 透传；所有错误信息脱敏；先阅读各 Provider 的 Options 接口再对接，不要臆造字段。
3. Console 真体检：diagnoseFn 按档案临时建连→describe()→close()，默认 10 秒超时并返回明确错误。
4. 在 runtime-node（或新包，不能放进 core/query）实现 KernelHost：
   - HTTP app 每个请求通过 host.current() 取内核，不再启动时闭包固定。
   - activate(profileId, confirmDatasetId)：建新 Provider→describe() 校验 datasetId 与 schema 版本→进入维护只读→等待在途请求完成（有上限）→原子替换→关闭旧 Provider→退出维护。任一步失败回滚，旧后端持续服务。
   - 结果写入 Console 状态与审计日志（脱敏）。
   - 把 Console 的 activate 接口接到 KernelHost.activate，而不是只改状态文件。
5. 改造 scripts/dev-hamsternest.mjs 与 scripts/dev-prompts.mjs 使用工厂 + KernelHost；首次启动仍自动预置本地 SQLite 档案并打印一次性带令牌直达链接；保留 EADDRINUSE 友好提示。
6. Console 首屏的“当前激活后端”必须读取 KernelHost 的真实状态。

测试（新增 tests/integration/p10-profile-runtime.test.ts，必要时拆分）：
- 单元：工厂五种组合分支、密钥键名拒绝、错误脱敏。
- 真实后端（skipIf 无 PG）：启动服务（SQLite）→ 通过 HTTP 调 Console API 保存 PG 档案 → 体检 dialect=postgres → 用 @nicepro/migration 将数据导入 PG → 激活 → 同端口写入一条记录 → 直连 PG 查询断言该记录存在且 SQLite 中不存在 → 激活回 SQLite 成功。
- 负例：datasetId 不匹配被拒且旧后端继续服务；激活时目标库不可达触发回滚；切换期间并发请求无数据错写（允许 503）。
- 断言状态文件、Console 响应、日志中不含测试 DSN 密码。

收口按总提示词流程执行，证据放 docs/evidence/P10/。
```

---

## P11 提示词：独立可执行 CLI

```text
实施 P11（详见 docs/06 的 P11 节）。目标：NAS 上仅用命令行即可完成体检、迁移、备份、激活。前置：P10 已收口。

任务：
1. 为 applications/hamsternest、inventory、prompts 各导出统一 appManifest：{ appId, schemaVersion, entities, entityOrder, initializeSchema(provider, dialect), createKernel(opts) }。以各包现有导出为基础（先阅读源码确认真实函数名），不得修改 core 来适配。
2. apps/cli 增加应用注册表（appId→manifest），CLI 通过 @nicepro/provider-factory 按档案建连。
3. 命令（保持旧参数兼容；全部 JSON 输出；退出码 0=成功、1=执行失败、2=参数错误）：
   - nicepro doctor --state <file> [--profile <id>]（真实建连体检）
   - nicepro migrate export --state <file> --profile <id> --bundle <dir>
   - nicepro migrate plan --state <file> --profile <targetId> --bundle <dir> --confirm-dataset <id>
   - nicepro migrate import --state <file> --profile <targetId> --bundle <dir> --checkpoint <file> [--resume] [--init-schema]
   - nicepro migrate verify <bundleDir>（已有，保持）
   - nicepro profile list|save|activate（save 支持 --connection k=v 与 --secret-ref k=env:VAR，拒绝明文密钥参数）
   - nicepro backup --state <file> --profile <id> --out <dir> [--keep <n>]（导出+校验+时间戳命名+保留策略）
   - appId 从档案推断；显式 --app 与档案不一致时报错。
   注意：CLI 的 profile activate 只改状态文件，必须在输出中明确提示“运行中的服务需通过 Console 激活或重启后生效”，不得假装已切换运行中的服务。
4. 根 package.json 增加 "nicepro" 脚本；apps/cli/dist/index.js 带 shebang，可直接 node 执行；--help 文本与 docs/deployment-and-operations.md 保持一致。

测试（tests/e2e/p11-cli.test.ts）：必须用子进程（child_process）调用构建后的 CLI，而不是直接调用函数。
- SQLite→PG、SQLite→sqld、PG→SQLite 三条链路：export→verify→plan→import→doctor，canonicalDigest 一致。
- import 中途杀进程后 --resume 续传成功，源库不变。
- backup --keep 2 连续执行 3 次只剩 2 份且均 verify 通过。
- 参数错误退出码为 2；stdout/stderr 不含测试 DSN 密码与 token。

收口按总提示词流程，证据放 docs/evidence/P11/。
```

---

## P12 提示词：生产入口、Docker、Workers 模板、定时备份

```text
实施 P12（详见 docs/06 的 P12 节）。目标：一条命令或一个镜像即可长期运行。前置：P10、P11 已收口。

任务：
1. 新增 nicepro serve（可放 apps/server，CLI 子命令调用它）：读取 nicepro.deploy.json（新增 JSON Schema 并接入 config validate），字段包含 app、stateFile、listen、files、adminTokenRef、backup{cron,outDir,keep}。
   - 使用 KernelHost + 当前激活档案；无激活档案时进入引导模式：Console 可用，业务 API 返回 503 与中文提示。
   - 生产模式未配置 adminTokenRef 时拒绝启动；dev 模式才允许随机临时令牌。
   - 保留 EADDRINUSE 友好提示与一次性直达链接（前端读取后立即擦除 URL 中的令牌）。
2. 进程内定时备份，复用 P11 backup 逻辑；Console 首屏显示最近一次备份时间与结果。
3. 可观测性：结构化 JSON 日志（requestId、route、status、durationMs、profileId；禁止敏感字段）；/health（存活）、/ready（当前 Provider describe 成功才 200）；可选 /metrics（需 nicepro.admin scope）。
4. Docker：多阶段 Dockerfile（Node 22，better-sqlite3 可在 amd64/arm64 构建）、非 root 用户、/data 卷、HEALTHCHECK 指向 /ready；docker-compose.example.yml（nicePro + 可选 PG，密钥走环境变量）；.dockerignore 排除 tmp、node_modules、证据、任何 .env。
5. Workers 模板 deploy/workers/：入口使用 createWorkersKernelApp + D1BindingProvider + R2FileStorage，wrangler.jsonc 只放占位资源名；probe:workers 覆盖该入口。
6. 更新 docs/deployment-and-operations.md：NAS Docker、裸 Node、Cloudflare 三种部署步骤，以及升级、备份恢复、回滚步骤（命令必须与实际实现一致）。

测试：
- serve 的引导模式、生产模式缺令牌拒启、/ready 在后端不可达时非 200。
- 备份调度在测试中用缩短间隔触发至少 2 次并验证保留策略。
- Workers 模板在 Miniflare 跑通一条 CRUD。
- 若本机 Docker 可用：docker build 成功，容器启动 /ready=200，重启后数据仍在，在 compose 环境用 CLI 迁移到 PG 并经 Console 激活后读写正确；把命令与输出写入证据。Docker 不可用则记 NOT_RUN。
- 远端 Cloudflare 部署无凭据或网络不可达时记 NOT_RUN，不得使用生产资源。

收口按总提示词流程，证据放 docs/evidence/P12/。
```

---

## P13 提示词：开发体验与口径统一

```text
实施 P13（详见 docs/06 的 P13 节）。目标：新应用 30 分钟内跑起来，文档与实现一致。前置：P11 已收口（需要 appManifest 约定）。

任务：
1. 口径决策：在 docs/05-migration-and-decisions.md 新增决策记录，推荐“TS 应用包为唯一事实来源，*.plan.yaml 降级为设计草案/审计输入”。同步修正 README、docs/01、docs/02 中暗示 YAML 可直接运行的表述，列出修改清单。若你认为应实现 YAML→Kernel 编译器，先写决策记录说明理由与范围，再停下来问我。
2. nicepro init <appId> [--dir applications/<appId>]：生成 package.json、tsconfig.json（"types": []）、src/schema.ts（sqlite-family 与 postgres 双方言 DDL，含 deleted_at 与 np_revision）、src/index.ts（appManifest + 一个实体的 generic.* CRUD 路由）、契约测试、README.md。生成后 pnpm install && pnpm build && 该测试直接通过。init 拒绝覆盖已存在目录。
3. 新包 @nicepro/client（纯 Web，仅 fetch，tsconfig "types": []）：提供类型化调用或 nicepro gen client --app <id> --out <file> 代码生成（二选一，记录理由）；处理 ETag/If-Match、Idempotency-Key、统一错误对象（code、status、details）。
4. 发布准备：为可复用包补 files、exports、publishConfig、license 字段与版本脚本。不得执行任何对外发布；需要发布时停下问我。

测试：
- 在临时目录或 applications/ 下执行 init demo-notes → 构建 → 跑契约测试（SQLite；有 Docker 时加 PG）→ 测试结束清理生成物。
- @nicepro/client 针对 prompts 应用：CRUD、409 冲突、If-Match 不匹配、401 均有用例。
- probe:workers 仍 0 违规（client 包不得引入 Node 依赖）。

收口按总提示词流程，证据放 docs/evidence/P13/。
```

---

## P14 提示词：真实试用与仓鼠窝切换演练

```text
实施 P14（详见 docs/06 的 P14 节）。目标：nicePro 第一次承载真实数据；为仓鼠窝正式切换准备手册，但不执行正式切换。前置：P12 已收口。

第一部分：Prompt 库自用
1. 基于 P12 的镜像或 nicepro serve，编写 deploy/prompts/ 下的启动脚本与中文手册（Windows 本机与 NAS Docker 两种）。
2. 在本机隔离目录（tmp/ 下）完成：启动 → 写入示例数据 → 自动备份至少 1 次 → 在新目录恢复 → canonicalDigest 一致 → 用 CLI 迁移到 PG 并经 Console 激活后正常读写。记录全过程证据。
3. 部署到用户 NAS 需要用户操作：只交付脚本与手册，在状态中写清“等待用户部署试用”。

第二部分：仓鼠窝切换演练（仅副本）
1. 开始前必须停下来问我：是否授权演练，以及旧数据副本的路径。你不得自行复制 G:\AICODE\202611_fav\data 或任何真实数据。未获授权则本部分全部记 NOT_RUN，P14 状态设为 BLOCKED 并写明所需条件，然后结束。
2. 获授权后：
   - 用已有的只读遗留导入路径（参考 tests/e2e/p9-legacy-import-and-prompts-app.test.ts）把副本导入隔离 SQLite → 导出 → 导入 PG 与 sqld → 摘要一致。
   - 隔离启动旧 FastAPI（独立 HAMSTER_DATA_DIR 指向副本的再一份拷贝、独立端口、禁止写入源目录 __pycache__），与 nicePro 做读路径对拍：列表总数、随机抽样 50 条详情字段、5 个搜索词结果、附件 SHA-256。差异逐条写入 docs/evidence/P14/parity-report.md，分为“预期差异（附理由）”与“缺陷”；缺陷需修复并补测试，或写明处置。
   - 编写 docs/cutover-runbook-hamsternest.md：冻结写入 → 最终导出 → 导入 → 只读对拍 → 客户端切换 → 观察期 → 回滚（回滚 = 客户端指回旧服务，旧库全程未改）。每一步给出实际命令与检查点。
3. 全程前后对 G:\AICODE\202611_fav 做 SHA-256 核对（沿用 P0 方式），证明零修改。

第三部分：反馈闭环
- 试用与演练中发现的问题写入 docs/evidence/P14/issues.md；已修复的问题附测试与提交说明。

收口按总提示词流程，证据放 docs/evidence/P14/。
```

---

## 审查提示词（交给另一个 AI 独立复核）

```text
你是独立审查员，只读审查 G:\AICODE\202611_nicePro 的 P10–P14 实施结果，不修改业务代码（可在 docs/evidence/review/ 写审查报告）。

依据：AGENTS.md、docs/06-real-use-plan.md、docs/status/IMPLEMENTATION_STATUS.md、docs/evidence/P10..P14/。

逐项核查并给出 PASS / FAIL / NOT_VERIFIABLE 与文件行号证据：
1. 真切换：Console 激活后，HTTP 请求是否真的走新 Provider？检查是否仍存在启动时闭包固定 kernel/provider 的代码路径；回滚逻辑是否覆盖 describe 失败、datasetId 不匹配、目标不可达。
2. 工厂：五种 provider/transport 组合是否与各 Provider 的 Options 真实字段一致；d1 binding 在 Node 是否明确拒绝；libSQL file: 拒绝是否仍生效。
3. CLI：测试是否真的以子进程调用；三条迁移链路与断点续传是否有真实后端证据；profile activate 是否诚实提示不影响运行中服务。
4. 安全：全仓搜索状态文件、日志、测试快照、证据文件中是否有明文 DSN/token/Authorization；connection 字段是否拒绝密钥键名；生产模式缺管理令牌是否拒启。
5. 边界：core/query 是否新增了业务词；provider-factory、server 是否被 Workers 入口引用；重新运行 pnpm build、pnpm typecheck、pnpm probe:workers 并记录退出码；有 Docker 时按 docs/deployment-and-operations.md 跑全四引擎 pnpm test。
6. 诚实性：状态表中每个 DONE 是否都有对应命令与证据；是否有被删除、跳过或放宽的测试（对比 git diff）；NOT_RUN 是否被写成通过。
7. 可用性：按 README + 部署文档，从零执行“Docker 启动 → 保存 PG 档案 → CLI 迁移 → Console 激活 → 读写落在 PG”，记录每一步是否与文档一致。
8. 仓鼠窝：G:\AICODE\202611_fav 哈希是否未变；是否存在未经授权复制真实数据的痕迹。

输出：问题清单按严重度（阻断 / 重要 / 建议）排序，每条附证据与修复建议；最后给出“是否可以让真实用户开始试用”的结论与理由。
```
