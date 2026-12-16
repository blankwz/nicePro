# P14 仓鼠窝真实数据副本对拍报告（HamsterNest Read-Path Parity Report）

演练日期：2026-12-16
演练数据源：用户明确授权并手动提供的只读备份副本（`G:\AICODE\202611_fav\data-backup`）
隐私声明：本报告**不含任何用户私有标题、正文、URL、标签文本、附件内容或密钥**，仅记录聚合统计、哈希核对与结构化差异分类。

---

## 1. 源目录完整性核对（前后 SHA-256）

| 核对项 | 结果 |
|---|---|
| `G:\AICODE\202611_fav` 源码文件演练前后完整性（33 个文件） | **演练前后自身 SHA-256 0 漂移，`git status` 干净（最近提交 `2026-12-12`，P10–P14 未改动源仓）；对照 2026-12-01 基线 `references/hamsternest-source-inventory.json` 为 22/33 一致、11/33 差异（均系用户 2026-12-03 至 2026-12-12 自身提交）** |
| 用户提供的副本 `data-backup/hamster.db` | **演练前后 SHA-256 完全一致（未写入 1 字节）** |
| `PYTHONDONTWRITEBYTECODE=1` 隔离运行 | 已启用，未在源目录生成 `__pycache__` |
| 演练临时目录清理 | 系统临时演练拷贝及仓库 `tmp/hamsternest-rehearsal*` 历史残留均已彻底删除，本仓库零用户数据残留 |

---

## 2. 跨库迁移一致性（SQLite → Docker PG 16 & Docker 远程 `sqld`）

通过 `scripts/import-hamsternest-legacy.mjs` 以 `{ readonly: true }` 导入副本至隔离 SQLite，再通过 `@nicepro/migration` 导入 **Docker PostgreSQL 16** 与 **Docker 远程 `sqld`** 并重新导出比对 `canonicalDigest`：

| 实体 | 导入记录数 | 孤儿跳过数 |
|---|---|---|
| `items` | **70** | 0 |
| `inbox` | **108** | 0 |
| `tasks` | **30** | 0 |
| `annotations` | **2** | 0 |
| `clipboard` | **0** | 0 |
| **合计** | **210** | **0** |

- SQLite → Docker PostgreSQL 16 重新导出 `canonicalDigest`：**完全一致 (`pgDigestMatch: true`)**
- SQLite → Docker 远程 `sqld` 重新导出 `canonicalDigest`：**完全一致 (`sqldDigestMatch: true`)**

---

## 3. 隔离旧 FastAPI vs nicePro 读路径对拍

| 对拍维度 | 旧 FastAPI（隔离拷贝） | nicePro（导入后 SQLite） | 结果 |
|---|---|---|---|
| `items` 列表总数 | 70 | 70（`onlyInFav: 0`, `onlyInNp: 0`） | **100% 一致** |
| `inbox` 列表总数 | 108 | 108 | **100% 一致** |
| `tasks` 列表总数 | 30 | 30 | **100% 一致** |
| 随机抽样 50 条 `items` 详情（10 字段：`type/title/content/tags/note/starred/source/source_url/source_person/published_at`） | 50 条 | 50 / 50 逐字段完全一致（0 失配） | **100% 一致** |
| 附件文件下载 SHA-256（目录共 112 个文件，抽检前 50 个） | 磁盘 SHA-256 | 50 / 50 `/api/files/:key` SHA-256 完全一致（0 失败） | **100% 一致** |
| 5 个搜索词（`http`/`github`/`ai`/`docker`/`python`） | 20 / 20 / 20 / 15 / 20 | 20 / 14 / 20 / 0 / 1（重叠 7 / 12 / 8 / 0 / 1） | **预期差异（见下节）** |

---

## 4. 差异分类与处置

### 缺陷类差异：**0 条**

核心业务记录（210 条）、10 项核心详情字段（50/50 样本）与附件二进制 SHA-256（50/50 样本）均无丢失或变形。

### 预期差异（共 3 条，均附架构理由）

1. **`GET /api/items/:id` 状态码差异（旧 FastAPI 返回 `404` vs nicePro 返回 `200`）**
   - **理由**：旧本地 FastAPI 未提供单条 `GET /api/items/:id` 路由，仅通过列表返回全量字段；nicePro 按 `cloud-compat` 规划原生提供该端点，且返回字段与旧列表对象 50/50 完全一致。
2. **`/api/search` 命中数与排序差异**
   - **理由**：旧 FastAPI `/api/search` 基于 SQLite FTS5 并跨 `items`/`inbox`/`tasks`/`tags` 检索；nicePro 首版 `searchHandler` 仅对 `items` 的 `title`/`content`/`note` 执行跨四库通用的 SQL `LIKE`（见 `docs/02` 与 `docs/04`：全文搜索与跨区排名作为应用插件能力，不假冒四库等价 FTS5）。
   - **后续建议**：正式切换前可在 `applications/hamsternest/src/handlers-core.ts` 的 `searchHandler` 中扩展检索 `tags`、`source_url` 与 `inbox`/`tasks`，提升日常搜索体验。
3. **列表单页 `limit` 上限（旧 FastAPI 接受 `limit=200` vs nicePro 上限 `100`）**
   - **理由**：`@nicepro/query` 通用分页为防止单次大查询拖垮 Workers/D1，默认将 `limit` 上限收敛在 `100` 并通过 `cursor` 稳定翻页。客户端全量遍历时使用 `limit=100` + `cursor` 即可。
