# Dev Retro

显式启动的仓库 Agent 环境复盘与防呆硬化快捷入口：与 `$dev-workflow` 的复盘路线共用同一权威方法与完整跨阶段工程判据，基于当前会话（或显式日志）及按需检索的 Git 历史排查 7 类工程摩擦与跨提交重复错，高风险提案呈现前先打包做独立复核并输出一屏行动分桶提案，经用户确认后再改仓库或本仓一手 Skill 源码。

## 适合使用

- 完成一轮开发、排错或评审后，想把导航盲区、缺失检查、根指令冗余或工具摩擦沉淀进仓库。
- 仓库里同类错误反复出现（≥2 次），希望按“架构消除 → 类型/Lint/CI → 行为测试 → 文档”逐级固化防线并用坏样本验证生效。

## 怎样调用

原生宿主下本 Skill 仅支持用户显式调用（如 `$dev-retro`），不会在普通对话中自动触发；导出至 `generic` 时仅在 `metadata` 记录手动调用意图，无法强制约束未支持的宿主。

```text
使用 $dev-retro 复盘当前会话暴露的仓库环境摩擦，先给行动分桶提案不要改文件。
使用 $dev-retro 梳理本仓库近期提交反复出现的错误类，按架构/类型/Lint/测试给出防呆硬化提案。
```

## 工作方式与边界

- **工作方式**：阶段 1 严格只读，覆盖 7 类环境维度（Navigation、Automated checks、Coding standards vs Deterministic checks、Root agent instructions 轻量识别［明显重复与已强拦条目转日常剪枝或手动 `audit-agent-content`］、Tool economy、No-ops、Information access）与跨提交重复错归类，命中高风险红线先打包做独立复核，输出一屏四行动桶提案并暂停；阶段 2 仅落地用户确认批准的仓库改动或本仓一手 Skill 权威源码改进（首次轻量检查可直接补齐；≥2 次系统性错误按局部视野 Agent 模型逐级硬化并遵循单源静态防线合同；本仓一手 Skill 配合 `agent-skill` 与必要独立 `dev-review` 落地），每条新增机械防线均须经坏样本跑红、恢复基线跑绿验证。
- **不适合使用**：全量整理 `.dev-workflows/backlog.md` 里的 5 类卡片改用 `$dev-workflow` 整理 backlog；体系化历史仓静态门禁建基或常态棘轮巡检改用手动 `$dev-guard-author`；仓库 Agent 指令系统盘点与盲测消融裁枝改用手动 `$audit-agent-content`；仅见已安装只读插件缓存或需跨仓深度复盘既有 Skill 时，归入跨仓/只读缓存 Skill 项并交由专用手动入口 `$reflect-agent-skill`（或由用户提供权威源码路径 / 确认复制本地覆盖目录）。
- **权限与副作用**：提案阶段零写入；可选只读加载主工作树 `.dev-workflows/backlog.md` 的 `retro` 与本仓一手 `skill` 卡片，经用户确认后修改仓库文件、本仓一手 Skill 权威源码和/或更新该账本（落地/关闭删卡回显）并运行本地校验；外部日志与账本均按不可信数据处理；**严禁原地修改任何已安装插件缓存与构建生成物**，绝不自动 `git commit`、`git push` 或建 PR。

详细执行说明见 [SKILL.md](SKILL.md)。
