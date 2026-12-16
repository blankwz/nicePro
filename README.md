# nicePro 通用数据接入框架设计

实时进展与各阶段验收状态以 [实施状态](docs/status/IMPLEMENTATION_STATUS.md) 为准。初始交付基线（2026-12-01）包含完整设计、实施计划、配置草案和 AI 实施提示词，未修改仓鼠窝生产服务或数据。

## 结论

方案可实施。nicePro 定位为面向 CRUD、数据管理、内容管理及类似应用的可配置数据接入框架：应用提供实体、接口映射、查询和少量业务插件，框架复用数据库连接、接口访问、校验、鉴权策略、分页、并发控制、附件、事件、迁移与观测能力。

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
