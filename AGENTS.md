# nicePro 协作说明

@C:\Users\blank\.codex\RTK.md
<!-- 本机 Codex 可选规则引用；其他 AI 客户端或环境如无法解析可忽略 -->

## 项目目的

建立与具体业务无关的数据接入框架。首版同时支持 D1、SQLite、PostgreSQL、libSQL，以及独立的已有 HTTP API Connector。仓鼠窝是第一个应用包，库存示例是通用性对照组。

## 开始工作前

依次读取 `README.md`、`docs/01` 至 `docs/05`、`docs/status/IMPLEMENTATION_STATUS.md` 和用户指定的 prompts。当前进展以 `docs/status/IMPLEMENTATION_STATUS.md` 和实际文件为准；收到明确的实施任务或阶段提示词后，按对应阶段实施，不要因为初期文档处于计划态而对可逆实现细节反复请求确认。

仓鼠窝源目录为 `G:\AICODE\202611_fav`。在未得到用户明确授权修改该项目之前，将其作为只读参考。不得拷贝 data/config.json、真实数据库、令牌、环境文件或个人附件到本仓库。

## 架构约束

- core 不允许出现仓鼠窝的表名、路由、域名、收件箱规则或来源归一化规则。
- 业务配置和插件位于应用包；连接信息位于部署配置；密钥使用 secretRef 或环境变量。
- SQL Provider 与 HTTP Connector 分开。不能假装普通远端 API 具备 SQL 事务或全库导出能力。
- 采用能力声明及编译期检查；不支持的语义明确拒绝，不静默降级。
- 不能通过 SQL 字符串全局替换实现跨库兼容。
- PostgreSQL 事务固定在同一连接；D1 不伪造交互式事务；libSQL 必须验证真实远程模式。
- 不能用 API 超时证明写入未提交，也不能自动重放无幂等保障的写入。
- 不自动双写，不在主库不可用时静默切到其他库。
- Node 原生 SQLite 模块不能进入 Workers 产物。
- 遵守原仓鼠窝项目的构建纪律；本项目文档不授权修改其客户端构建命令。

## 交付与验证

四数据库都属于首版，不能自行删除一种或写成后续愿景。真实后端用例和单元 Mock 分开统计；D1 REST 和 Binding 是同一数据库的两种传输，各自报告验证结果。

测试一律使用专用资源。不得将仓鼠窝生产库、正式域名或现有 R2 桶当作可写测试目标。云端权限缺失时记录未执行项，继续可独立完成的工作。

每阶段更新 `docs/status/IMPLEMENTATION_STATUS.md`，记录文件、实际命令、结果、未执行项、证据路径（统一存于 `docs/evidence/<phase>/`）和下一阶段。阶段状态仅使用 `NOT_STARTED` / `IN_PROGRESS` / `LOCAL_DONE_REMOTE_NOT_RUN` / `BLOCKED` / `DONE`，未运行不能写成通过，失败用例不能靠删除或跳过变绿。开发迭代中只运行相关检查；阶段收口前需运行本阶段完整验收与前置阶段核心回归，结果稳定后再进入下一阶段。

日志只保留必要诊断字段；不得直接输出数据库连接串、Authorization、Cookie、原始浏览器网络事件或配置密钥。
