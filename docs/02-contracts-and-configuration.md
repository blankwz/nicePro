# 接口与配置规范

本文件描述拟实施契约，代码片段用于设计，不代表已有实现。规范标记为 `nicepro/v1alpha1`；P0 固定后，任何变更都应更新示例、Schema、测试和变更说明。

## 1 统一执行模型

执行链：认证 → 输入与字段权限校验 → 查询/操作计划编译 → 能力检查 → Provider/Connector 执行 → 结果标准化 → 应用响应映射 → 审计。领域插件只能通过上下文获得已授权端口，不绕过权限。

概念接口：

```typescript
interface ExecutionContext {
  appId: string;
  profileId: string;
  profileRevision: string;
  requestId: string;
  principal: { id: string; scopes: readonly string[] };
  signal: AbortSignal;
}

interface SqlProvider {
  describe(): Promise<ProviderDescription>;
  execute<T>(statement: BoundStatement, ctx: ExecutionContext): Promise<QueryResult<T>>;
  atomicBatch<T>(statements: readonly BoundStatement[], ctx: ExecutionContext): Promise<QueryResult<T>[]>;
  close(): Promise<void>;
}

interface QueryResult<T> {
  rows: T[];
  affectedRows: number;
  lastInsertId?: string;
  providerMetadata?: Record<string, unknown>;
}
```

`BoundStatement` 包含编译后的 SQL、带逻辑类型的参数、操作 ID、读写类别和预期行数约束。公开 API 不接受任意 SQL 字符串。SDK 中受信任的应用插件也必须显式使用受审核查询接口。

`ProviderDescription` 分开列出 provider、transport、runtime、schemaVersion 和能力。能力至少包括：atomicBatch、interactiveTransactions、compareAndSwap、jsonRead、streamingRows、blobValues、fullTextSearch、snapshotExport。能力可为 supported、unsupported、unverified；unverified 不能当作 supported 使用。

连接成功不等于全部能力已验证。GET `/health` 不回传秘密；经鉴权的 `/capabilities` 或应用兼容路径可返回应用 ID、后端身份、版本和可用操作。

## 2 SQL 的共同语义

- execute 返回规范结果，不将 D1 `.results/meta.changes`、pg `rowCount` 或 libSQL `rowsAffected` 泄漏为业务接口。
- atomicBatch 是同一数据库内、预先确定的一组参数化语句；顺序执行，要么全部提交，要么全部回滚。禁止用 Promise.all 假装事务。
- 需要“读到结果后由 JS 决定下一步 SQL”的交互式事务，是独立的可选能力；D1 Binding 不具备这种传统事务形态。不能实现一个回调函数接口然后在 D1 上分段提交。
- 语句成功但影响 0 行不等于 SQL 失败。不能先提交批次、再因返回的 affectedRows 不符合预期而声称已经回滚。条件多写必须使用数据库内可证明的条件/约束，无法表达时在编译阶段拒绝。
- 幂等键按 appId、认证主体、操作及请求摘要限定。同一个键配不同参数返回冲突。结果未知的写入记为 COMMIT_UNKNOWN，经查询/对账解决，不能因网络超时就自动重试自增计数。
- Provider 必须区分 NOT_FOUND、CONFLICT、CONSTRAINT、UNAUTHORIZED、RATE_LIMITED、TIMEOUT、UNAVAILABLE、UNSUPPORTED_CAPABILITY、COMMIT_UNKNOWN；原始驱动错误只保留在脱敏诊断中。
- 连接、查询、批次、上传、导出分别有截止时间与大小/行数限制。AbortSignal 只是取消等待的信号，不承诺撤销已经执行的数据库操作。

## 3 数据与查询规范

| 逻辑类型 | 规范 |
|---|---|
| text / id | UTF-8；ID 默认由应用/框架在写入前生成，不依赖各库自增语义 |
| int32 / safe integer | 拒绝不在声明范围内的值，不能静默截断 |
| int64 / decimal | API 与迁移包采用十进制字符串，防止 JS Number 精度损失 |
| boolean | 对外 true/false，内部由 Provider/方言编码为相应类型 |
| JSON | 对外 JSON 对象；SQLite 文本与 PG JSONB 的解码在边界统一 |
| bytes | API 使用显式编码或文件传输；不能直接 JSON.stringify BigInt/Buffer |
| instant | 新数据采用 UTC ISO 8601；遗留无时区字符串由应用映射明确规则 |
| date / local datetime | 与 instant 区分，不把用户本地日期误当 UTC 时刻 |
| null / missing | PATCH 必须区分未提供、清空字符串和显式 null |

简单查询 DSL 只覆盖 select/insert/update/delete、明确声明的投影、绑定过滤、排序、限制和游标。过滤先支持 eq/ne、gt/gte/lt/lte、in、isNull 及明确转义的 contains/prefix；不承诺自动转换任意 SQL。

实体表名、列名、可排序/可过滤字段必须来自已校验应用定义，不能直接使用请求参数作为 SQL 标识符。值必须绑定；排序字段采用允许列表。命名参数编译必须识别字符串、注释、重复参数和转义，禁止用简单 replace 改写问号、JSON 路径或 SQL 关键字。

复杂查询按命名操作注册方言实现。一个 `item.compareUpdate` 可以对应 SQLite-family 和 PostgreSQL 两份 SQL；相同方言文件也要在 D1、SQLite、libSQL 三种真实后端分别测试。

分页默认有上限并使用稳定的唯一排序。游标应绑定 appId、后端/档案版本、查询条件和排序，不能把旧档案游标用于新库。遗留接口需要 offset 或特定包裹形状时，由应用兼容映射提供。

大小写、Unicode 归一化、LIKE 转义、时区和排序规则必须有契约样例。全文搜索与相关性排名作为声明能力和应用插件处理，不能把 PG 搜索结果“看起来相似”当作与 SQLite FTS5 等价。

## 4 HTTP Connector 契约

Connector 暴露命名应用操作，不实现 SQL Provider 接口。配置必须声明：baseUrl 的来源；允许域名；认证秘密引用；方法/路径模板；path/query/body 参数；超时/限速；分页游标或页码映射；返回数据 JSON Pointer；错误状态到规范错误的映射；文件上传协议；幂等与重试条件。

路径参数逐段编码，查询参数通过 URLSearchParams 构造。不能由终端请求覆盖 baseUrl 或认证头。只转发映射允许的字段，避免将用户的 Cookie、内部请求头及数据库管理凭据送给无关主机。

默认不重试写入。只有远端文档与实际测试证明支持可靠幂等键、或操作本身已经被约束为幂等时才允许。分页必须有进度/总页数上限和重复游标检测。远端 409、401、429 不能一律转成框架 500。

HTTP Connector 声明 atomicBatch、snapshotExport、conditionalUpdate 等能力时，应指向远端真实接口及契约测试。普通 CRUD URL 不构成这些能力的证明。

## 5 配置对象

### ApplicationDefinition

包含 specVersion、metadata.id、逻辑模型版本、entities、operations、routes、policies、plugins、queryPack、migrationPack 和最低能力要求。没有连接密码。

entities 声明字段、类型、默认值、必填、可写/可读、验证、投影、索引意图、软删除和版本字段。逻辑模型与物理列映射分开；例如一个 JSON 文档的部分字段可额外落索引列，但更新必须原子维护一致性。

operations 指向 generic.crud 模板、命名查询或应用插件。routes 决定如何将请求映射为操作，以及成功/失败如何映射为应用 API。一个应用可以同时暴露框架标准 API 与已有 `/api/*` 兼容层；旧错误形状不污染核心。

### DeploymentProfiles

每个档案声明 id、runtime、dataSource、fileStorage、jobs、secrets 策略和资源限制。dataSource 二选一：type=sql + provider，或 type=http + connector。SQL 档案只能有一个主库。

可选 connectors 字典注册辅助 HTTP 连接，供已授权的命名操作/插件调用。它不改变主记录源，不参与 SQL 事务。编译器检查 operation.source 引用是否存在、是否允许当前主体调用，拒绝由请求动态选择未授权外部连接。

连接字段由 Provider 决定：SQLite 的 file、PG 的 connectionStringRef、libSQL 的 url/authTokenRef、D1 Binding 的 bindingName。D1 REST 使用单独 transport，并在服务端引用账户、测试库 ID 和受限 API Token。不能把 Cloudflare 管理 API Token 当作业务应用访问令牌。

未知字段、未识别 provider、缺失必需秘密、未满足能力、路径越界、应用版本不匹配均应报可定位错误。禁止未知 Provider 回退为 SQLite，也禁止读取失败后使用“默认本地目录”继续写入。

### SecretRef 与激活配置

统一使用 `env:NAME`、Workers binding 或管理员配置的 SecretResolver。插值仅允许受支持引用，不支持 eval、任意 Shell 或任意远程模板。导出配置只保留引用。

活动档案指定 appId、profileId、profileRevision、backendId 和 datasetId。backendId 表示服务实例身份；datasetId 表示数据集身份，迁移谱系由 manifest 记录。更换 Provider 不得因为沿用一个显示名称就被当作原数据集。

`examples/` 中的 `*.plan.yaml` 仅作为设计草案与 JSON Schema 审计输入；运行期应用定义统一由 `applications/*` TypeScript 应用包导出 `appManifest`（见 `docs/05` 6.1 节 P13 口径决策），部署参数由 `nicepro.deploy.json` 与 `console-state.json` 承载。

## 6 四 Provider 的关键差异

| 项目 | SQLite | PostgreSQL | libSQL 远程 | D1 Binding |
|---|---|---|---|---|
| 运行位置 | Node 本机文件 | 独立数据库服务 | sqld/Turso libSQL 服务 | Workers 绑定 |
| 常见绑定 | ? | $1 等 | ? / 命名参数 | ? |
| 原子批次 | 同连接事务 | 同 Client 事务 | 客户端 batch 的事务模式 | 原生 batch |
| 交互式事务 | 可实现 | 可实现 | 需验证服务支持、超时和锁 | 不提供传统回调事务 |
| JSON | 文本/JSON 函数 | JSONB/函数 | SQLite-family 特性按版本验证 | SQLite-family JSON 能力 |
| 文件备份 | 一致性快照 | 逻辑导出/pg_dump 运维方案 | 一致性导出按服务能力 | 分批导出/平台备份能力 |

上表是接口设计依据，最终 supported 能力来自锁定版本的文档和真实测试。D1 REST 不自动继承 Binding 的能力报告。libSQL 不得用新 Turso rewrite 引擎替代而仍报告为同一 Provider。

## 7 扩展端口

- FileStorage：put/get/head/delete/list，以稳定 key 管理，流式上传下载、大小与哈希校验。FS 只在允许根目录内操作，R2 凭据留在服务端；其他 S3 可作为扩展。
- EventStore / Outbox：业务提交与事件入队一致；任务通过 lease/条件认领，进程崩溃后可恢复。重复事件由消费方按 eventId 幂等处理。
- Scheduler：Node 定时器/受控服务任务与 Workers scheduled 适配，内核不依赖某平台 Cron 全局变量。
- Migration：schemaVersion 和 dataBundleVersion 分开；同 Provider schema 升级与跨 Provider 数据迁移也分开。
- AuthVerifier / Policy：框架只接收规范 principal；令牌、Cookie、旧系统登录方式由可信验证器和应用兼容策略映射。
- Telemetry：统一 requestId、operationId、appId、profileRevision；指标和错误脱敏，不记录原始凭据及 Cookie。

## 8 身份与隔离

首版一个运行实例一个应用。多用户应用必须在应用定义中声明主体/所有权和强制过滤策略；如未提供，不对外宣称已具备行级多租户隔离。

读写权限在执行计划进入 Provider 前生效；隐藏字段和只读字段不能由用户 PATCH。后台任务和迁移使用明确的服务主体。未知管理操作默认拒绝，不能把 read/write scope 扩大成配置数据库和导出秘密的权限。

旧系统的 master 身份由应用验证器/策略映射到该应用明确的权限，不让核心硬编码“master 等于所有权限”。仓鼠窝数据管理员与 nicePro 部署/连接管理员也应区分，旧应用管理令牌不能自动获得数据库配置权限。

Console 只面向管理员，修改密钥、激活档案与迁移都要认证和审计。测试资源的管理权限与正常应用数据权限分离。连接诊断输出主机、库别名和错误类别，不返回完整 DSN 或原始驱动异常中的密码。
