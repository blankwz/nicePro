# 仓鼠窝配置提取与可用性验证

## 1 源项目与保护范围

只读参考项目：`G:\AICODE\202611_fav`。nicePro 测试资源、配置和应用包位于本项目，不反向改动仓鼠窝。提取结构，不复制真实数据、config.json 密钥、数据库、日志、浏览器 Cookie 或用户附件。

本轮提取快照在 references/hamsternest-source-inventory.json。记录源码相对路径、SHA-256、路由行号、实体字段、表定义来源和公开配置字段名；以后源项目变化时 P0 重新扫描并审阅差异。

仓鼠窝旧方案以 D1 主用、其他方案逐步加入为背景。本项目要求已更新为四数据库全部支持，以本目录计划为准，不能照搬旧文档的“PG 以后再做”。

## 2 已知源码事实

| 来源 | 提取内容 | 实施时用途 |
|---|---|---|
| main.py、hamster/config.py | 配置入口、默认 18555、数据根目录与环境变量规则 | 测试服务运行边界及旧部署映射 |
| hamster/server.py | FastAPI 111 条 /api 路由、请求体、错误、鉴权、附件与导出 | local-compat 契约与行为 fixture |
| worker/src/index.ts | Worker 66 条 /api 路由与 scheduled | cloud-compat 契约与任务入口 |
| worker/migrations/0001_init.sql | D1 10 张显式表、索引与查询列 | 新应用包的逻辑/物理映射参考 |
| hamster/db.py | 8 张 id+data 文档表、WAL、备份与恢复 | 旧本地数据库导入器，不能直接与 D1 文件互换 |
| hamster/models.py、hamster/zones.py | 收藏、标注、收件箱、待办、PATCH、来源与附件字段 | 逻辑模型超集与校验 |
| worker/src/items.ts、zones.ts | 命名 SQL、批次操作、If-Match 与 meta.changes | 跨 Provider 操作语义与冲突测试 |
| worker/src/auth.ts、hamster/auth.py、tokens.py | 主身份、Scope、登录与令牌规则 | 应用兼容认证与权限映射 |
| worker/src/files.ts、knowledge.ts、hamster/reader.py | 附件与阅读资产组织 | FileStorage 和逻辑文件键映射 |
| hamster/mcp_server.py、cli.py | MCP 可选 HTTP，CLI 默认直接 Store | 全入口连接检查，禁止误用另一套库 |
| client/internal/backend/backend.go | HAMSTER_URL/配置解析，远程不拉本地服务 | 独立测试配置与客户端接入 |
| extension/background.js | API 接入方式与默认服务 | 扩展兼容测试；测试时覆盖地址 |
| Dockerfile、docker-compose.yml、worker/wrangler.jsonc | Node 以外的原服务部署、D1/R2/Cron 声明 | 测试资源隔离及旧服务启动参考 |

本轮静态比对：111 条本地、66 条云端，方法与参数位置规范化后共同 66 条，本地独有 45 条。只比较方法和路径；名称相同不能证明行为相同。

## 3 两种接入试验

### A 已有 API Connector

nicePro 接入一个隔离的仓鼠窝旧服务，读取已定义 API，不动其数据库。用于证明用户填写 API 地址、认证和请求/响应映射后，框架可以接入已有软件。

至少覆盖创建收藏、查询、PATCH、软删除/恢复、收件箱、待办、409 囤重、401/403、feed scope 和文件上传。旧服务没有的批次/全量导出能力保持 unsupported。测试写入只能到新的 HAMSTER_DATA_DIR 或专用云端测试库。

### B 原生 SQL Provider

将领域定义放入 applications/hamsternest，数据库由 nicePro Provider 访问。四个测试后端使用同一应用包和测试数据；原仓鼠窝进程关闭时仍可完成已实现操作。

这一步是验证框架复用性的关键，不能用 A 的成功代替。SQL 模式的应用包不应再把 CRUD 请求代理回旧 FastAPI 或 Worker。

## 4 实体与物理映射

逻辑资源至少包括 items、inbox、tasks、clipboard、annotations、access_tokens、webhooks、webhook_events、preferences。item_tags 是可重建索引关系，kv_meta 中包含偏好/系统元数据等不同内容，不能将整张表不加区分地作为用户记录公开。

逻辑模型采用源定义超集，保留 source_url、source_person、published_at、unknown meta、附件、删除状态与标注锚点。当前 Python 与 TypeScript 的字段定义存在差异，P0/P6 应记录，不允许根据某一端接口类型直接丢弃另一端字段。

首版新物理 schema 可以沿用云端的显式列+文档设计；PostgreSQL 使用独立 DDL 和 JSON 编码。旧本地数据库通过专门导入器转换，不直接作为新框架工作库打开。派生索引在新库重建，原始文档必须可还原。

身份表为管理资源，不由 generic CRUD 自动公开。令牌只保留哈希、算法标记、Scope、撤销状态和必要元数据；主令牌、会话密钥和部署秘密在目标环境单独配置。不能在迁移包中混入明文访问凭据。

## 5 操作归类

| 类别 | 放置位置 | 例子 |
|---|---|---|
| 通用 CRUD | 核心模板+应用字段映射 | 创建/读取/编辑/软删/恢复 |
| 命名查询与多表动作 | 应用 QueryPack | 标签索引、分区流转、条件更新 |
| 领域插件 | applications/hamsternest/plugins | 类型识别、分诊、标签归一、来源时间归一 |
| 外部能力执行器 | 应用执行器接口或插件 | 视频、GitHub、网页抓取、AI 富化 |
| 平台能力 | Runtime/FileStorage/Scheduler 适配 | R2 读写、NAS 文件、Cron |
| 旧模式运维 | 旧模式适配/能力声明 | 本地 Litestream、云端用量、托盘相关操作 |

66 条共同路由作为 cloud-compat 基线。45 条本地独有路由逐条分配到“原生实现”“领域/执行器桥接”“仅在某模式可用”“明确不纳入且有原因”之一，形成 route-disposition.json。未分配路由不能算完成仓鼠窝试验；不得删除旧项目相应实现。

首版完整兼容验收对已选择的 66 条基线逐条运行，45 条扩展按能力报告，不要求把视频下载重写成通用内核。不能将后台下载与通用数据库存储混为一个能力。

## 6 API 兼容方式

定义 cloud-compat-v1 和 local-compat-v1 测试 profile。先以当前常用云端响应为默认兼容目标，保留差异清单；本地 FastAPI 的校验错误与云端错误不能凭经验合并成“都返回 400”。应用 pack 按 profile 映射响应，不污染 core 错误模型。

保留成功响应中的 item/items、inbox/tasks、duplicate_of、detail/current 及 Scope 行为；精确字段和状态码由测试提取。PATCH 区分字段缺失和 null。附加来源字段或更强行为属于显式兼容扩展，不假装原端点早已支持。

核心标准 API 用独立 revision/ETag 实现可靠 CAS。仓鼠窝原接口使用 updated_at 的 If-Match，兼容层应明确复现其语义与局限；如果要让旧客户端获得严格 revision 防护，需提供 ETag 并升级客户端契约，不能仅改服务端就宣称毫秒时间戳再无碰撞。

日期方面，published_at 的遗留本地墙上时间字符串不能自动当 UTC 转换。导入配置需声明源时区或保留原字符串，并在应用映射中负责展示；created_at、updated_at 和标注时间分别验证。

meta.crypt 等加密内容按不透明数据保留。是否参与搜索由应用字段策略决定；新框架不能把旧系统排除的私密正文自动纳入索引。

## 7 文件、订阅与后台任务

逻辑附件按文件键管理，再由当前服务生成 /api/files 等访问地址。迁移时需要处理历史绝对 URL、图床地址与相对路径，保留无法下载的外部资源状态，不能把 URL 列表当作文件已备份。

阅读器缓存、快照、README 和源码归档分别编目，校验引用及哈希。非可重建资产不得遗漏；派生缓存是否搬迁由迁移策略明确选择。

Feed 是拉取订阅；Webhook 是主动外发。源码中的云端首次投递在 dispatchWebhookEvent 中即时尝试，失败才等待后台重试，不能把它画成所有事件必须等 Cron。新内核采用提交后 Outbox 投递时应记录与旧即时路径的差异，并明确延迟与至少一次语义。

NAS 上的备份、任务和 Webhook 重试由服务独立运行，不依赖用户启动桌面托盘。fixture Webhook 只指向测试接收器，不向真实订阅者发送历史或测试事件。

## 8 测试数据与验收场景

只创建合成数据：中文/英文收藏、重复内容、Unicode 标签、来源字段、待办状态、软删记录、阅读标注、嵌套 meta、加密占位、二进制附件、过期/撤销令牌和待重试事件。ID 与事件均使用 np-fixture 前缀或测试命名空间。

最低业务流程：创建收件箱 → 分诊到收藏/待办 → 标签更新 → 标注 → 附件上传下载 → 条件 PATCH 冲突 → 软删/恢复 → Feed 读取 → Webhook 失败重试 → 导出/导入 → 重启后读取。四数据库均执行；外部抓取使用受控 fixture。

鉴权负例必须确认没有被旧服务的回环 master 豁免掩盖；仅向 127.0.0.1 发一个“不带令牌”的请求，不能证明远程鉴权正确。测试入口和请求身份应采用现有安全测试的受控方法。

API 模式验证原服务互操作；SQL 模式验证不依赖原服务；四库迁移验证统一模型；库存应用验证内核通用。四类证据不能互相替代。

## 9 与原客户端衔接

测试用浏览器、桌面、扩展、MCP 和 CLI 分别设置 nicePro 测试服务地址。MCP 当前远程变量是 HAMSTER_API_URL，桌面是 HAMSTER_URL；Python CLI 尚不等价，需测试客户端适配或在应用包 SDK 中提供远程命令，不修改生产客户端。

改变一个客户端配置不会自动改变其他进程。接入报告必须列出各入口的当前 backendId/datasetId；任何入口仍落到旧库即为失败。主服务不可用时直接显示不可用，不回退到本地 Store。

## 10 本轮完成与后续任务

本轮完成静态结构提取及草案配置。未启动仓鼠窝、未导出真实用户数据、未访问生产库、未把应用配置送入不存在的框架运行。可用性试验是 P4、P6、P7 的实施交付，必须由真实命令与报告证明。
