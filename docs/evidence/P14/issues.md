# P14 真实试用与演练问题反馈记录

更新日期：2026-12-16

## 第一部分（Prompt 库本机隔离演练）发现与修复

1. **脚手架 `tsconfig.json` 缺少 `"lib": ["ES2022", "DOM"]`**（在 P13 验证中提前暴露并已修复）：`nicepro init` 生成的应用包设置了 `"types": []`，使用 `AbortController` 需显式包含 `"DOM"` lib。已在 `apps/cli/src/init.ts` 修复并通过 `tests/e2e/p13-dx-and-client.test.ts` 验证。
2. **`startNodeHttpServer` 端口冲突错误传播**（在 P10 修复）：补齐 `server.on("error", reject)`，确保 `EADDRINUSE` 友好提示在 `nicepro serve` 与 `dev-*.mjs` 稳定生效。
3. **本机演练结果**：`tests/e2e/p14-prompts-dogfood-drill.test.ts` 完整跑通“生产模式 `serve` → Console 激活 → 写入样本与渲染记录 → 自动定时备份 → CLI `migrate verify` → CLI `migrate import --init-schema` 恢复至新目录 → `canonicalDigest` 一致”。

## 第二部分（仓鼠窝真实数据副本演练）发现与处置

1. **演练结果**：经用户明确授权并提供副本 `G:\AICODE\202611_fav\data-backup`，成功完成 210 条真实记录（70 items / 108 inbox / 30 tasks / 2 annotations）的只读导入、Docker PG 16 与远程 `sqld` 跨库迁移（`canonicalDigest` 三端 100% 一致）、50 条随机详情逐字段对拍（50/50 完全一致，0 失配）与 50 个附件二进制 SHA-256 核对（50/50 一致）；源目录 33/33 文件 SHA-256 与副本 `hamster.db` SHA-256 均 0 漂移。
2. **发现的 3 项预期差异（0 项缺陷，详见 `parity-report.md`）**：
   - `GET /api/items/:id`：旧 FastAPI 返回 `404`（无该路由），nicePro 返回 `200` 且字段与旧列表对象一致。
   - `/api/search`：旧 FastAPI 走 SQLite FTS5 并跨区检索，nicePro 首版仅对 `items` 做跨四库通用 `LIKE`；建议后续按需在 `applications/hamsternest/src/handlers-core.ts` 扩展检索 `tags` 与 `inbox`/`tasks`。
   - 列表单页 `limit` 上限：nicePro `generic.list` 上限为 `100`（旧 FastAPI 接受 `200`），客户端翻页使用 `limit=100` + `cursor`。

## 待用户操作项

- 第一部分：可随时按 `deploy/prompts/README.md` 在 Windows 本机或 NAS 上启动 Prompt 库长期自用。
- 第二部分：演练已全部通过；正式切换仓鼠窝需待你另行决定，并按 `docs/cutover-runbook-hamsternest.md` 逐步执行。
