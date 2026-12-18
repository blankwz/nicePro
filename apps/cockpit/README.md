# `@nicepro/cockpit` — nicePro 统一可视化驾驶舱 & Cloudflare 线上运维台

> **一句话说清楚它是干嘛的**：  
> `nicePro` 帮你把软件的数据层跑通（SQLite / PostgreSQL / libSQL / Cloudflare D1 四库适配、API、跨库迁移）；**`@nicepro/cockpit` 就是给所有 nicePro 应用（以及你名下任意 Cloudflare 项目）配的统一可视化驾驶舱**——既能像「数据看板」一样看业务数据，又能一站式管 Cloudflare Workers 发版、回滚、Secrets、D1 浏览/Time Travel、R2 文件同步与 24h 实时日志。

---

## 一、它解决了什么问题？

| 以前遇到的痛点 | 用了 `@nicepro/cockpit` 之后 |
| --- | --- |
| **1. 四库数据分散，看数据要来回切工具**（SQLite 找客户端、PG 连 Navicat、D1 开 Cloudflare 网页、线上还要调 API） | 在 **「数据看板（Data Studio）」** 里统一接入 **nicePro HTTP API / 本地 SQLite / Cloudflare D1**，以 **卡片 / 表格 / 时间线** 展示业务数据，支持筛选、15s 自动刷新与 JSON 检视。 |
| **2. Cloudflare 控制台分散且容易误操作**（查版本、回滚、配 Secrets、看 Live Tail、同步 R2、D1 回滚要翻 5 个页面，还要手动配 Token） | **零配置自动复用本机 Wrangler OAuth 登录态并自动续期**，一个本地工作台搞定：一键流式发版、版本 100% 回滚、Secrets 写入、R2 双向增量同步、D1 全库备份/恢复与 30 天 Time Travel。 |
| **3. AI 写完项目后，人看不懂表结构和发版红线** | 自动扫描 `applications/*` 的 `appManifest` 与 `schema_docs`，可视化呈现 **项目架构拓扑图谱、白话架构说明、每张表的中文用途字典、R2 目录约定与发版注意事项**。 |
| **4. 多个应用同时跑，平时不知道谁挂了** | 顶部实时探活 nicePro 实例的 `/health` 与 `/ready`、展示底层数据库引擎与延迟；一键 **健康巡检（Patrol）** 同时检查 Worker 24h 错误率与 nicePro 服务状态；并内置 **MCP Server** 供 AI Agent 直接巡检、查数、备份与发版。 |

### 它和 nicePro 内置 `/console` 有什么区别？

- **`/console`（`apps/console`）**：面向**单个正在运行的 nicePro 服务实例**，负责该实例的数据库档案配置、跨库迁移、维护模式与热切换。
- **`@nicepro/cockpit`（`apps/cockpit`）**：面向**你名下的所有项目与 Cloudflare 账号**，聚合管理多个 nicePro 应用包 + 任意外部 Cloudflare 项目，提供业务数据看板、架构可视化、Cloudflare 线上运维与 MCP 工具出口。

---

## 二、怎么用？（3 分钟上手）

### 1. 启动驾驶舱

在 `nicePro` 仓库根目录运行：

```bash
# 首次或拉取更新后先构建一次
pnpm build

# 启动驾驶舱（默认仅监听本机 http://127.0.0.1:8788）
pnpm nicepro cockpit

# 或使用快捷命令 / 指定自定义端口
pnpm cockpit
pnpm nicepro cockpit --port 8789
```

启动后浏览器打开：**`http://127.0.0.1:8788`**。

> **三套界面风格随时切换**：点击页面右上角 **「暗夜 / 明快 / 遥测」**，或直接按快捷键 **`Alt+1` / `Alt+2` / `Alt+3`**（自动记忆选择）：
> - **V1 暗夜精密**：黑曜石暗色 + 暖橙强调色 + 左侧 232px 精密侧边栏
> - **V2 明快瑞士**：清爽陶瓷白 + 顶部双层水平导航（适合白天长时间看表读文档）
> - **V3 工业遥测**：深石墨点阵底纹 + 琥珀金 HUD + 左侧 74px 紧凑图标代码轨

---

### 2. 一键接入所有 nicePro 应用包

1. 打开 `http://127.0.0.1:8788`，点击项目空间或数据看板右上角的 **「接入 nicePro 工作区」**。
2. Cockpit 会自动扫描 `G:\AICODE\202611_nicePro\applications\*` 与 `deploy\*\nicepro.deploy.json`：
   - 自动识别所有应用包（例如 `hamsternest`、`inventory-demo`、`prompts-vault` 及你用 `pnpm nicepro init` 新建的任意应用）；
   - 自动提取表结构、列表接口路由、`listen` 端口与本地 SQLite 路径；
   - 如果某个项目已绑定 Cloudflare 线上资源（如 `hamster-nest` 的 Worker / D1 / R2），会自动**无损合并**，不会覆盖原有云端绑定。
3. 顶部下拉框切换任意项目后，所有面板自动联动。

---

### 3. 七大核心模块怎么用

| 模块 | 快捷键/入口 | 主要用途 |
| --- | --- | --- |
| **项目空间（PROJ）** | 默认首页 | 查看当前项目 24h 请求、D1 体积、R2 用量、线上版本、**可视化架构拓扑图谱**与**中文项目结构说明书**；支持导入/导出项目清单 JSON。 |
| **数据看板（DATA）** | 顶栏/侧栏「多库数据看板」 | **多引擎统一可视化展示层**：按引擎清晰隔离 **SQLite / PostgreSQL / libSQL / Cloudflare D1 / nicePro 实时 API**（各自独立颜色徽章、在线延迟、表行数与能力矩阵）；左侧仅展示当前引擎的精选视图与数据表（带行数比例条）；支持 **表格 / 卡片 / 时间线 / 表分布与列结构 / 只读 SQL** 五种视图、分页筛选、CSV/JSON 导出、结构化字段抽屉，以及一键 **多库行数一致性对比** 与 **SecretRef 方式挂载外部数据库**。 |
| **云端同步 & 恢复（SYNC）** | 「云端同步 & 恢复」 | 本地目录 ⇄ Cloudflare R2 双向差异对比（Diff）与 6 并发增量同步；D1 全库分页快照备份、合并/覆盖恢复，以及 30 天内任意分钟的 **D1 Time Travel 回滚**。 |
| **版本发布 & 密钥（DEPL）** | 「版本发布 & 密钥」 | 醒目提示发版注意事项；网页内嵌 SSE 实时终端一键 `wrangler deploy`；查看历史 Versions 流量占比并一键 100% 回滚；在线安全写入/删除 Secrets。 |
| **D1 数据浏览器（D1）** | 「D1 数据浏览器」 | 带中文表字典的 D1 表导航、一键快捷 SQL、自定义 SQL（`Ctrl+Enter`）、真分页与全列搜索、导出 CSV/JSON、点击任意行在右侧抽屉在线编辑格式化 JSON 并写回云端。 |
| **R2 文件浏览器（R2）** | 「R2 文件浏览器」 | 按项目预设目录标签快速过滤对象、查看本月 10 GB 免费额度使用情况、上传/删除文件，以及图片/JSON/文本在线预览与下载。 |
| **日志与 24h 监控（TAIL）** | 「日志与 24h 监控」 | 查看近 24h 请求数、错误率与 CPU P50/P99；直连 Cloudflare Live Tail WebSocket 并自动归档到本地 `data/tail-logs.ndjson`；支持按关键词与「仅看错误」回溯历史日志。 |

---

### 4. 让 AI Agent 直接操控（内置零依赖 MCP Server）

在「数据看板」右上角点击 **「复制 MCP 配置」**，或直接把下面配置粘贴到你的 AI 客户端（Antigravity / Claude Desktop / Cursor 等）：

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

暴露的 8 个工具：`cf_list_projects`、`cf_connect_nicepro`、`cf_nicepro_status`、`cf_studio_query`、`cf_project_patrol`、`cf_backup_d1`、`cf_sync_r2`、`cf_deploy_project`。

---

## 三、安全与架构边界

1. **严格本地回环**：仅绑定 `127.0.0.1`，内置 Host 防 DNS Rebinding 校验与写请求精确端口 Origin/Referer 防 CSRF 校验。
2. **只读看板与自动脱敏**：Data Studio 强制校验只读 `SELECT / WITH` 查询，且自动对 `encrypted_secrets`、`password`、`token_hash`、`private_key` 等敏感列做 `[已脱敏]` 处理；nicePro 令牌仅从环境变量 `NICEPRO_ADMIN_TOKEN` 读取，绝不落盘到项目配置。
3. **零污染 Workers 产物**：`@nicepro/cockpit` 严格隔离在 `apps/cockpit` Node 运维层，不被 `@nicepro/core`、`@nicepro/query` 或任何 `applications/*` 依赖，`pnpm probe:workers` 始终保持 0 违规。
4. **个人数据不入库**：运行期产生的 `apps/cockpit/data/` 与 `apps/cockpit/backups/` 已在 `.gitignore` 中排除。
