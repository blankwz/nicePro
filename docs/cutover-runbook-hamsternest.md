# 仓鼠窝（HamsterNest）正式切换与回滚操作手册（Cutover Runbook）

> **重要**：本手册仅供**用户明确决定正式切换**时按步骤执行；演练阶段与本文档交付均**未**执行任何生产切换，原仓鼠窝服务与数据目录全程未改。

---

## 前置条件检查清单

- [ ] nicePro 已完成构建并通过验收：`pnpm build && pnpm typecheck && pnpm test`
- [ ] 已准备好目标数据库（本地 SQLite 持久卷 / PostgreSQL 16 / 远程 `sqld` / Cloudflare D1）与独立部署目录（**严禁指向 `G:\AICODE\202611_fav\data`**）
- [ ] 已通过环境变量注入强随机管理员令牌 `NICEPRO_ADMIN_TOKEN`（及目标库 `NICEPRO_PG_DSN` 等）
- [ ] 已确认所有直接写旧库的入口（浏览器扩展、桌面客户端、MCP `HAMSTER_API_URL`、本地 Python CLI、托盘进程）均可控暂停

---

## 第 1 步：冻结旧库写入并生成只读快照

1. 停止旧仓鼠窝 FastAPI 服务及一切可能写入 `G:\AICODE\202611_fav\data\hamster.db` 的进程（桌面托盘 / MCP / CLI）。
2. 将旧数据目录完整复制一份作为冻结快照（例如 `G:\backups\hamster-cutover-YYYYMMDD`），**保留原 `G:\AICODE\202611_fav\data` 不做任何修改**作为最终回滚基线。
3. 记录冻结快照 `hamster.db` 的 SHA-256：
   ```powershell
   Get-FileHash "G:\backups\hamster-cutover-YYYYMMDD\hamster.db" -Algorithm SHA256
   ```

---

## 第 2 步：只读导入至 nicePro 隔离 SQLite 并校验数据包

```powershell
# 在 G:\AICODE\202611_nicePro 目录下执行只读导入（生成标准迁移包与目标 SQLite）
node scripts/import-hamsternest-legacy.mjs `
  --source "G:\backups\hamster-cutover-YYYYMMDD\hamster.db" `
  --bundle ".\data\cutover-bundle" `
  --target ".\data\hamsternest.sqlite"

# 校验迁移包完整性与规范摘要
pnpm nicepro migrate verify ".\data\cutover-bundle" --app hamsternest
```

检查点：
- 确认 `ok: true`，核对 `items`、`inbox`、`tasks`、`annotations`、`clipboard` 数量与旧库一致。
- 复制附件目录 `files/` 至 nicePro 的 `files.rootDir`（如 `./data/files`）。

---

## 第 3 步：（可选）迁移至 PostgreSQL 16 或远程 libSQL (`sqld`)

若目标后端为 PostgreSQL 16（单机 SQLite 可跳过此步）：

```powershell
# 1. 保存目标 PG 档案（密钥走 env:NICEPRO_PG_DSN，绝不传明文）
pnpm nicepro profile save pg-prod --state .\data\console-state.json --app hamsternest `
  --provider postgres --transport tcp --dataset hamsternest-pg-prod `
  --connection sslMode=disable --secret-ref connectionString=env:NICEPRO_PG_DSN

# 2. 预检（只读，不修改目标库）
pnpm nicepro migrate plan --state .\data\console-state.json --profile pg-prod `
  --bundle .\data\cutover-bundle --confirm-dataset hamsternest-pg-prod

# 3. 带断点续传导入并自动建表
pnpm nicepro migrate import --state .\data\console-state.json --profile pg-prod `
  --bundle .\data\cutover-bundle --checkpoint .\data\cutover.ckpt.json --init-schema

# 4. 目标库真体检
pnpm nicepro doctor --state .\data\console-state.json --profile pg-prod
```

---

## 第 4 步：启动 nicePro 生产服务并激活档案

1. 准备 `nicepro.deploy.json`（`app: "hamsternest"`，`mode: "production"`，`adminTokenRef: "env:NICEPRO_ADMIN_TOKEN"`，开启 `backup` 定时任务）。
2. 校验并启动：
   ```powershell
   pnpm nicepro config validate .\data\nicepro.deploy.json
   pnpm nicepro serve --config .\data\nicepro.deploy.json
   ```
3. 打开 Console（`http://127.0.0.1:18888/console`），粘贴 `NICEPRO_ADMIN_TOKEN`：
   - 对目标档案点击「体检连通性」；
   - 在「③ 安全搬家」输入 `datasetId` 确认启用；
   - 验证 `GET /ready` 返回 `200`。

---

## 第 5 步：只读对拍验收

在开放写入前，先保持维护只读模式（`POST /admin/maintenance { "enabled": true }`）或仅执行只读检查：
- 核对 `GET /api/items?limit=100`、`GET /api/inbox`、`GET /api/tasks` 总数与冻结快照一致；
- 抽查关键收藏详情（含中文、标签、来源字段、`published_at`、加密 `meta.crypt`）与附件下载 SHA-256；
- 验证无误后关闭维护模式，恢复正常写入。

---

## 第 6 步：客户端逐一指向 nicePro

按各客户端独立配置地址，并核对 `/capabilities` 返回的 `backendId` 与 `datasetId`：
- **桌面客户端**：设置 `HAMSTER_URL` 指向 nicePro 地址；
- **MCP 服务**：设置 `HAMSTER_API_URL` 指向 nicePro 地址；
- **浏览器扩展**：在扩展设置中修改服务地址与令牌；
- **注意**：修改某一客户端不会自动同步其他客户端，必须逐个核对，严禁部分入口继续写旧库。

---

## 第 7 步：观察期与回滚方案

### 观察期（建议 7 天）
- 每日确认 Console 首屏「最近备份」状态为成功，或检查 `/metrics` 中的 `nicepro_backups_total` 与 `nicepro_http_errors_total`。
- **原旧库与冻结快照在观察期内全程保留，绝不删除。**

### 回滚步骤
- **情况 A（尚未产生重要新写入）**：
  1. 停止 nicePro 服务；
  2. 将各客户端地址（`HAMSTER_URL` / `HAMSTER_API_URL` / 浏览器扩展）指回旧 FastAPI 地址；
  3. 重新启动旧 FastAPI（原 `G:\AICODE\202611_fav\data` 全程未改，立即可用）。
- **情况 B（切换后已产生新写入）**：
  1. 先对 nicePro 执行一次 `pnpm nicepro backup` 保留全部新增数据；
  2. 不可直接静默切回旧库丢弃新写入，需基于备份包导出增量后再决定合并或反向迁移。
