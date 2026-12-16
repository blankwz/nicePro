# nicePro Prompt 库（Prompts Vault）自用部署手册

本手册面向真实自用场景，提供 **Windows 本机** 与 **NAS Docker** 两种长期运行方式，内置每日凌晨 3 点自动备份（保留最近 7 份）与跨库平滑迁移能力。

---

## 一、Windows 本机运行（PowerShell 5.1）

```powershell
# 1. 构建一次
pnpm build

# 2. 设置管理员令牌（生产模式必填，切勿提交到仓库）
$env:NICEPRO_ADMIN_TOKEN = "replace-with-your-strong-admin-token"

# 3. 启动 Prompts Vault（默认监听 127.0.0.1:18889）
.\deploy\prompts\start-windows.ps1 -DataDir ".\tmp\prompts-selfhost" -Port 18889
```

首次启动会进入引导模式（`/ready` 返回 `503`）：
1. 浏览器打开 `http://127.0.0.1:18889/console`，右上角粘贴你的 `NICEPRO_ADMIN_TOKEN` 并点击「连接 / 刷新」。
2. 在「② 选择 / 切换数据源」保存一个 SQLite 档案（填写 `filePath` 为本机绝对路径），点击「体检连通性」→ 在「③ 安全搬家」输入 `datasetId` 确认启用。
3. 启用后 `/ready` 变为 `200`，即可通过 `/api/prompts` 或 `@nicepro/client` 正常使用。

---

## 二、NAS Docker 部署（amd64 / arm64）

```bash
# 1. 准备持久数据目录（SQLite 活库必须在 NAS 本地盘，禁止放在 SMB/NFS 共享盘）
mkdir -p deploy/prompts/data/files deploy/prompts/data/backups
cat > deploy/prompts/data/nicepro.deploy.json <<'EOF'
{
  "kind": "DeploymentConfig",
  "app": "prompts-vault",
  "mode": "production",
  "stateFile": "/data/console-state.json",
  "listen": { "host": "0.0.0.0", "port": 18888 },
  "files": { "kind": "filesystem", "rootDir": "/data/files" },
  "adminTokenRef": "env:NICEPRO_ADMIN_TOKEN",
  "backup": { "cron": "0 3 * * *", "outDir": "/data/backups", "keep": 7 }
}
EOF

# 2. 启动容器
export NICEPRO_ADMIN_TOKEN="replace-with-your-strong-admin-token"
docker compose -f deploy/prompts/docker-compose.yml up -d --build
```

---

## 三、手动备份、恢复与迁移到 PostgreSQL

```powershell
# 手动触发一次带 SHA-256 校验的备份
pnpm nicepro backup --state ./data/console-state.json --profile sqlite-prompts --out ./data/backups --keep 7

# 校验任意备份包
pnpm nicepro migrate verify ./data/backups/<backup-folder> --app prompts-vault

# 恢复到新库（或迁移到 PG 档案）
pnpm nicepro migrate import --state ./data/console-state.json --profile <target-profile> `
  --bundle ./data/backups/<backup-folder> --init-schema
```

完成后在 Console 对目标档案点「体检连通性」并输入 `datasetId` 确认切换即可；旧库全程保留，不会自动删除。
