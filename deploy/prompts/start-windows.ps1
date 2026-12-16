# nicePro Prompts Vault - Windows 本机启动脚本 (PowerShell 5.1)
param(
  [string]$DataDir = ".\tmp\prompts-prod-local",
  [int]$Port = 18889
)

$ErrorActionPreference = "Stop"

if (-not $env:NICEPRO_ADMIN_TOKEN) {
  Write-Error "请先设置环境变量 NICEPRO_ADMIN_TOKEN（生产模式禁止使用随机临时令牌），例如：`$env:NICEPRO_ADMIN_TOKEN = 'your-strong-secret-token'"
  exit 1
}

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$absData = [System.IO.Path]::GetFullPath((Join-Path $repoRoot $DataDir))
New-Item -ItemType Directory -Force -Path $absData | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $absData "files") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $absData "backups") | Out-Null

$deployConfigPath = Join-Path $absData "nicepro.deploy.json"
$stateFile = Join-Path $absData "console-state.json"

$cfg = [ordered]@{
  kind = "DeploymentConfig"
  app = "prompts-vault"
  mode = "production"
  stateFile = $stateFile
  listen = [ordered]@{ host = "127.0.0.1"; port = $Port }
  files = [ordered]@{ kind = "filesystem"; rootDir = (Join-Path $absData "files") }
  adminTokenRef = "env:NICEPRO_ADMIN_TOKEN"
  backup = [ordered]@{ cron = "0 3 * * *"; outDir = (Join-Path $absData "backups"); keep = 7 }
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($deployConfigPath, ($cfg | ConvertTo-Json -Depth 5), $utf8NoBom)

Write-Host "Starting nicePro Prompts Vault on http://127.0.0.1:$Port (data: $absData)"
Push-Location $repoRoot
try {
  node apps/cli/dist/index.js serve --config $deployConfigPath
} finally {
  Pop-Location
}
