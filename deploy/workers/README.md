# nicePro Cloudflare Workers 部署模板

本目录提供一个纯 Web、零 Node 依赖的 Cloudflare Workers + D1 Binding + R2 部署模板（默认挂载 `@nicepro/app-prompts`，可替换为 `@nicepro/app-hamsternest` 或任意 `appManifest`）。

## 1. 准备云端资源

```bash
# 1. 创建专用 D1 数据库与 R2 桶（切勿复用现有生产库/桶）
wrangler d1 create my-nicepro-db
wrangler r2 bucket create my-nicepro-files

# 2. 将生成的 database_id 与 bucket_name 填入 deploy/workers/wrangler.jsonc

# 3. 写入管理员密钥（通过 Cloudflare Secrets，不写入任何配置文件）
wrangler secret put NICEPRO_ADMIN_TOKEN --config deploy/workers/wrangler.jsonc
```

## 2. 验证 Workers 产物纯净度与本地运行

```bash
# 验证 esbuild neutral 打包 0 条 Node/SQLite 违规
pnpm probe:workers

# 本地 Miniflare 预览
wrangler dev --config deploy/workers/wrangler.jsonc
```

## 3. 部署到 Cloudflare

```bash
wrangler deploy --config deploy/workers/wrangler.jsonc
```
