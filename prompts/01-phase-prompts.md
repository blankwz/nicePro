# 分阶段实施提示词

使用方式：给新 AI 先发送 00-master-implementation.md，再复制下面一个阶段的内容。每个阶段都要求读取项目 AGENTS 和状态文件。下面不授权生产数据操作。

## P0 规范与工程基础

你在 `G:\AICODE\202611_nicePro` 实施 P0。读取总提示词、docs/01 至 docs/05、examples 和 references。核对只读源 `G:\AICODE\202611_fav` 的摘要；不复制其配置秘密或数据。

固定首版类型/能力/错误模型、配置 JSON Schema、secretRef 和参数类型规范。创建实际 workspace、严格 TS、锁定依赖、Node/Workers 打包探针与配置测试。优先验证 SQLite 原生驱动在 Windows/目标 NAS 架构的安装和 Workers 包不带 Node-only 依赖。查询官方当前文档后固定版本与许可证。

四库和 HTTP Connector 都必须进入配置规范，Provider 与 Connector 分开。逐一列出 *.plan.yaml 中占位、未展开模型、未实现插件和未定 SQL，不能把草案直接当运行配置。

交付可运行的配置校验、错误定位、脱敏及基础构建。更新状态、决策记录、命令和证据；不要实现整套业务或修改仓鼠窝。

## P1 内核与 SQLite

你在 `G:\AICODE\202611_nicePro` 实施 P1。读取总提示词及 P0 状态。建立 Provider/操作注册、权限与输入校验、结果编码、查询编译、命名操作、稳定错误、分页和 CAS。完成真实 SQLite 文件 Provider 及 Node HTTP Runtime。

首先用库存的 products 最小包跑通 HTTP 创建、读取、PATCH、删除/恢复和重启持久化。core 不知道任何具体业务字段。验证绑定、JSON/null/布尔/大整数、唯一约束、CAS、分页和批次中途失败回滚。一次事务不能拆连接/线程。

交付启动方式、测试证据、已实现最低能力和未完成项；不得声称另外三库已经支持。

## P2 PostgreSQL 与 libSQL

你在 `G:\AICODE\202611_nicePro` 实施 P2。复用 P1 的同一契约和库存最小应用，新增 PG 与真实远程 libSQL Provider、方言、类型和错误映射、生命周期与批次。

PG 事务必须同 Client；libSQL 连接真实服务器 URL 并验证 batch 模式、超时和结果元数据，不得使用 file: 或内存替身。测试 int64/decimal、JSONB、布尔、时间、0 行条件更新、批次失败不部分提交、网络中断和重连。连接串与认证信息脱敏。

提供隔离测试服务说明和实际运行报告。缺远端资源记 NOT_RUN，不换用仓鼠窝生产资源。不得修改公用预期来掩盖后端差异。

## P3 D1 与 Workers

你在 `G:\AICODE\202611_nicePro` 实施 P3。实现 D1 Binding Provider、Workers Runtime 和专用测试配置；实现 Node D1 REST 的连接、绑定参数、规范结果/错误，并分别记录其能力。

阅读官方 batch、条件更新及重试文档，用真实失败注入确认原子性、0 行更新及结果未知。不得用交互式 BEGIN/COMMIT 回调假装 D1 事务；不得默认重放超时写。Node SQLite 模块不得进入 Workers 产物。

运行 D1 本地模拟和专用远端测试，分别报告。云端凭据缺失则保留 NOT_RUN，继续本地探针和其他独立工作，不自动用生产库。REST 特定语义未验证则明确拒绝，不冒用 Binding 报告。四库最低契约矩阵必须能清楚辨别实际进度。

## P4 HTTP Connector 与路由映射

你在 `G:\AICODE\202611_nicePro` 实施 P4。实现已有 HTTP API Connector，支持认证引用、方法/路径/参数/响应/错误映射、分页、限速、超时、文件上传和受证实的幂等策略。

使用受控 HTTP fixture，然后连接隔离的仓鼠窝测试服务。必须设置新的 HAMSTER_DATA_DIR、独立端口、测试认证并避免源目录 pycache 写入；验证鉴权负例没有被回环 master 豁免掩盖。

按示例验证 POST body、PATCH 缺失与 null、409 判重/冲突、401/403/429、分页终止和只转发允许字段。客户端不能替换 baseUrl、认证头或提交任意 SQL。旧 API 没有的事务/完整导出不能宣称支持。交付路由模板、升级后的配置和测试报告。

验证 SQL 主源+命名辅助 API 的组合；辅助连接仅能被明确操作调用，不成为故障回退，不与 SQL 共享事务。配置导入、Schema 校验与草稿生成功能不得宣称自动理解业务规则。

## P5 文件与通用基础设施

你在 `G:\AICODE\202611_nicePro` 实施 P5。通过端口实现 FS/R2 文件、暂存上传/校验/关联/清理、权限下载、规范 principal 和操作权限、Outbox、任务 lease、重试/死信、Node/Workers 调度、schema 升级、脱敏审计。

不把文件存储和 SQL 宣称为同一个事务；数据库业务与 Outbox 必须在同一可用原子单元内。验证进程崩溃后恢复、并发任务认领、重复事件去重、失败回收、文件哈希和未授权访问。缺 R2 专用测试资源清楚记录，不使用原仓鼠窝正式桶。

只实现通用端口，不把 triage、GitHub、ffmpeg 或库存业务放进 core。给出实际 Node 和 Workers 运行证据及缺项。

## P6 仓鼠窝应用包

你在 `G:\AICODE\202611_nicePro` 实施 P6。读取 docs/04、源码快照及当前只读仓鼠窝源码，把 examples 升级为完整 applications/hamsternest。抽取实体、66 条共同路由、命名方言 SQL、认证/响应差异和业务插件；将 45 条本地扩展逐条记录处置状态，不擅自删除源功能。

原生模式由 nicePro 直接访问四种测试数据库，停止旧仓鼠窝服务后仍须能完成原生 CRUD/流转。不得通过代理旧服务或复制旧 Worker 到 core 来冒充框架可用。API Connector 模式单独验收。

保留来源三字段、unknown meta、软删除、标注、附件、旧时间语义和 409/权限行为。强 CAS 的 revision 与旧 updated_at If-Match 区分，不能假称未改客户端就强化了全部语义。Feed 和 Webhook 即时首投/后台重试的差异明确记录。

执行完整合成数据流程和每个基线路由契约，四库使用同一用例。对外部采集使用 fixture；交付兼容差异、route-disposition、命令与证据。

## P7 迁移与配置界面

你在 `G:\AICODE\202611_nicePro` 实施 P7。实现版本化流式迁移包、plan/export/import/verify/checkpoint、隔离导入、源维护模式、完整性报告和受控档案激活。交付真正能调用服务的管理 Console 和等价 CLI。

界面要有四数据库和已有 API 两类接入选择，连接字段随 Provider 改变，服务端保管秘密，显示当前档案/数据集/能力。保存连接不能自动迁移，迁移完成不能自动删源库。激活前校验应用、schema、能力、数据集及文件。

运行四库 12 个有向迁移和四种同库恢复；保持 ID/来源/软删/标注/引用/附件哈希。测试损坏包、版本错误、缺失文件、重复导入、断点和目标开始写入后的回退。迁移不得把历史 Webhook 发送到真实地址。缺项与失败保留在报告中。

## P8 第二应用与发布验收

你在 `G:\AICODE\202611_nicePro` 实施 P8。将库存应用补齐并运行四库；通过应用定义和库存插件完成产品、仓库及并发库存调整。core 不允许出现库存或仓鼠窝专属分支。通用缺口可以修复，但要说明理由并重跑两应用和相关回归。

验证四库合同、仓鼠窝双接入模式、文件/任务、12 组迁移、Console/CLI、Windows/容器/Workers/NAS 部署和备份恢复说明。按 prompts/02-review-prompt.md 自审或交给独立审查 AI。

最终交付可复现启动与验证步骤、锁定版本、许可证、测试矩阵和未完成项。Mock 或 NOT_RUN 不能算真实远端通过；未满足首版门禁就报告部分完成，不输出“全部可用”。
