# P13 文档口径统一修改清单（2026-12-16）

依据 `docs/05-migration-and-decisions.md` 6.1 节新增决策：**TypeScript 应用包（`applications/*` 导出 `appManifest`）为唯一运行期事实来源，`*.plan.yaml` 降级为设计草案与 Schema 审计输入**。

| 文件 | 修改前 | 修改后 |
|---|---|---|
| `docs/05-migration-and-decisions.md` | 仅包含 P0 决策 | 新增 6.1 节《P13 口径决策：TypeScript 应用包为唯一运行期事实来源》及 3 点理由 |
| `README.md` | “`*.plan.yaml` 是待实施的配置规范示例……将其转换为实际应用包” | 明确 `*.plan.yaml` 仅作为设计草案与 Schema 审计输入，运行期唯一事实来源为 `applications/*` TS 应用包（可通过 `pnpm nicepro init <appId>` 生成） |
| `docs/01-framework-plan.md` | “配置采用 YAML，经 JSON Schema 验证；最终编译为不可变的运行计划” | 明确应用模型/路由/查询/插件以 TS 应用包（`appManifest`）为唯一事实来源，`*.plan.yaml` 用于设计草案审计，部署配置使用 `nicepro.deploy.json` |
| `docs/02-contracts-and-configuration.md` | “本轮 examples 中的 *.plan.yaml……在实现时逐个升级为可运行配置” | 明确 `examples/*.plan.yaml` 仅作为设计草案与 Schema 审计输入，运行期应用定义由 `applications/*` TS 应用包导出 `appManifest` |
