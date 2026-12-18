# `@nicepro/cockpit` — nicePro Studio 多数据库可视化工作台 & Cloudflare 运维台

> **一句话说清楚它是干嘛的**：  
> `nicePro` 负责把应用的数据层跑通（SQLite / PostgreSQL / libSQL / Cloudflare D1 四库适配、统一 API 与跨库迁移）；**`@nicepro/cockpit`（nicePro Studio）** 是面向多引擎的 **TablePlus / Drizzle Studio 风格本地数据库可视化工作台**，同时在二级「云端运维」模式下聚合 Cloudflare Workers 发版、回滚、Secrets、D1 Time Travel、R2 增量同步与 Live Tail 日志监控。

---

## 一、核心能力一览

| 场景 | 能力说明 |
| --- | --- |
| **四库 + HTTP API 清晰分离** | 在左侧统一管理 **SQLite（绿）/ PostgreSQL（蓝）/ libSQL（青）/ Cloudflare D1（橙）** 与独立的 **nicePro HTTP API（紫）**；外部库仅存 `env:变量名` 密钥引用，严禁明文密码落盘；引擎能力徽章如实声明（绝不静默降级）。 |
| **极速全屏数据网格** | 左侧固定 `数据 \| 结构 \| SQL` 切换（0 像素偏移）、顶部跨库多标签页秒切、120ms 悬停预加载 + 客户端 LRU `0ms 缓存` + 服务端连接池 & `LIMIT+1` 省略 `COUNT(*)` + Gzip 压缩；支持列头真排序、**单元格右键菜单**（按此值筛选 / SQL 精确筛选 / 复制为 `INSERT SQL` / 隐藏列）、**`列 ▾` 显隐开关**、**列宽拖拽记忆**、以及右侧行详情抽屉（`↑/↓` 翻行 + JSON 语法着色）。 |
| **带只读锁的四库安全行编辑** | 数据表默认 **`🔒 只读`** 保护（切表/切库自动重锁，HTTP API 源禁用直写）；解锁后支持 SQLite / PG / libSQL / D1 单行新增、编辑与删除，**提交前必须预览精确的参数化 SQL**，自动跳过 `[已脱敏]` 占位符防止破坏敏感字段。 |
| **SQL 编辑器 + 执行计划** | 基于内存缓存的 **0 延迟表名 / 列名智能补全**（`Ctrl+Space` 唤起、`Tab/Enter` 补全、`Ctrl+Enter` 执行）、一键 SQL 格式化、项目级 **收藏查询落盘**，以及四库原生 **`EXPLAIN` 执行计划诊断**（自动标出命中索引或全表扫描）。 |
| **ER 关系图 & 原地中文备注** | 「结构」页提供 **表数据量分布 + 列定义** 与 **交互式 SVG ER 关系图**（零额外往返提取物理外键 + `*_id` 智能推断，悬停高亮连通子图）；支持在「列定义」卡片 **原地编辑并持久化表中文名、业务用途与每列中文说明**。 |
| **3 步可视化跨库迁移闭环** | 左侧 **「⇄ 对比多库表行数」** 横向核对全部 SQL 引擎差异，右上角直达 **3 步跨库迁移向导**：① 选择源/目标库与模式（安全合并 Upsert / 清空覆盖 Replace）→ ② 只读 Dry-Run 逐表勾选与风险提示 → ③ 按目标原生方言批量写入（保留原始敏感字段不脱敏）+ 迁移后自动回验行数。 |
| **新手引导与快捷跳转** | 顶栏内置 **`+` 快捷新建项目 / 扫描本地 nicePro 目录（含识别规则与实时预览）**、**`Ctrl+K` 全局命令面板**、**6 步聚光灯交互向导（`? 向导`）** 以及 **暗夜 / 明快 / 遥测** 三套主题（`Alt+1 / 2 / 3`）。 |
| **Cloudflare 云端运维（按需显隐）** | 仅当当前项目绑定 Cloudflare 资源时在顶栏显示 **「云端运维」** 入口，复用本机 Wrangler OAuth 自动续期，覆盖项目架构拓扑图谱、R2 双向同步、D1 快照/30 天 Time Travel、Workers 流式发版/回滚与 24h Live Tail 日志。 |

### 它和 nicePro 内置 `/console` 有什么区别？

- **`/console`（`apps/console`）**：面向**单个正在运行的 nicePro 服务实例**，负责该实例的数据库档案配置、维护模式与主库切换。
- **`@nicepro/cockpit`（`apps/cockpit`）**：面向**你名下的所有项目与多套数据库**，聚合管理多个 nicePro 应用包、外部普通数据库与 Cloudflare 项目，提供数据浏览、安全编辑、ER 图、跨库迁移向导、线上运维与 MCP 工具出口。

---

## 二、快速上手

### 1. 启动工作台

```bash
# 首次或拉取更新后构建
pnpm --filter @nicepro/cockpit build
pnpm --filter @nicepro/cli build

# 启动并自动打开浏览器（默认 http://127.0.0.1:8788）
pnpm nicepro cockpit --open

# 或指定自定义端口
pnpm nicepro cockpit --port 8789 --open
```

> **智能复用已运行实例**：如果该端口已经在运行 nicePro Cockpit，重复执行 `pnpm nicepro cockpit --open` 会通过 `/api/cockpit/health` 自动识别并直接唤起已有地址，不会报端口冲突错误；若被其他程序占用，会友好提示更换 `--port`。

### 2. 新增项目与挂载数据库

- **手动新建项目**：点击顶栏项目下拉框旁的 **`+`** 按钮，填写项目名称/简介，并可选一步挂载首个数据库（SQLite 文件 / PostgreSQL `env:` / libSQL 远程 / Cloudflare D1 REST）。
- **扫描本地 nicePro 目录**：在 `+` 弹窗切换到 **「扫描本地 nicePro 目录」**（或点击「更多 ▾ → 扫描本地 nicePro 目录…」）：
  - **什么是 nicePro 应用包**：按 nicePro 通用数据框架编写的业务模块（如 `hamsternest`、`inventory-demo`、`prompts-vault`），一套表与接口可在四库间零改造切换；
  - **扫描位置与判断规则**：默认扫描当前仓库根目录下的 `applications/<应用名>/` 与 `deploy/<应用名>/`（可修改路径先点「检测目录」预览）；只要 `applications/*/src/` 存在非空 `index.ts` 或 `schema.ts`，即自动提取 `appId`、建表、`generic.list` 路由及 `deploy/*/nicepro.deploy.json` 与 `console-state.json` 四库档案。
- **外部项目 AI 导入**：在「更多 ▾」复制 AI 接入提示词发给外部项目 AI，拿到清单 JSON 后一键导入，自动带入中文表字典与常用查询。

---

## 三、让 AI Agent 直接操控（内置零依赖 MCP Server）

在顶栏 **「更多 ▾ → 复制 MCP Server 配置」** 一键复制，或粘贴到你的 AI 客户端（Antigravity / Claude Desktop / Cursor 等）：

```json
{
  "mcpServers": {
    "cf-cockpit": {
      "command": "node",
      "args": ["G:/AICODE/202611_nicePro/apps/cockpit/bin/cf-cockpit-mcp.mjs"],
      "env": {
        "CF_COCKPIT_URL": "http://127.0.0.1:8788"
      }
    }
  }
}
```

暴露工具：`cf_list_projects`、`cf_connect_nicepro`、`cf_nicepro_status`、`cf_studio_query`、`cf_project_patrol`、`cf_backup_d1`、`cf_sync_r2`、`cf_deploy_project`。

---

## 四、测试与真实后端联调

```bash
# 运行 Cockpit 多库能力、缓存、迁移、安全行编辑、EXPLAIN、ER 与实例复用测试
pnpm vitest run tests/integration/cockpit-multidb.test.ts tests/integration/cockpit-pg-libsql-e2e.test.ts

# 可选：连接本机真实 PostgreSQL / 远程 sqld libSQL 运行 env 门控真实后端用例
$env:NICEPRO_TEST_PG_DSN = "postgres://user:pass@127.0.0.1:5432/nicepro_test"
$env:NICEPRO_TEST_LIBSQL_URL = "http://127.0.0.1:18080"
pnpm vitest run tests/integration/cockpit-pg-libsql-e2e.test.ts

# 验证 Workers 产物零 Node 依赖污染
pnpm probe:workers
```

---

## 五、安全与架构边界

1. **严格本地回环**：仅绑定 `127.0.0.1`，内置 Host 防 DNS Rebinding 校验与写请求精确端口 Origin/Referer 防 CSRF 校验。
2. **默认只读与脱敏保护**：查询默认强制校验只读 `SELECT / WITH`；敏感列（`encrypted_secrets`、`password`、`token_hash`、`private_key` 等）展示时自动脱敏为 `[已脱敏]`；解锁行编辑时严禁将 `[已脱敏]` 写回数据库，跨库迁移仅在服务端内存中保真搬运原始行且绝不写入日志。
3. **无明文凭据落盘**：外部数据库凭据强制走 `SecretRef`（`env:XXX`），nicePro 令牌仅从环境变量 `NICEPRO_ADMIN_TOKEN` 读取。
4. **零污染 Workers 产物**：`@nicepro/cockpit` 严格隔离在 Node 运维层，不被 `@nicepro/core`、`@nicepro/query` 或任何 `applications/*` 依赖，`pnpm probe:workers` 始终保持 0 违规。
5. **运行数据不入库**：`apps/cockpit/data/` 与 `apps/cockpit/backups/` 已在 `.gitignore` 中排除。
