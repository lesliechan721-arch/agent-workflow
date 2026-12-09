# Reflect Agent Skill

显式启动的深度/跨仓 Agent Skill 会话复盘入口（独立于 `dev-workflow`，零额外安装依赖）：基于当前会话（或用户显式提供的日志路径），按 3 项持久性门槛（6 个月仍成立、改变未来动作、先读原文路由到既有 Skill）输出 `Accepted / Rejected / Backlog` 只读提案，经用户逐项批准后修改权威源码（或将复杂跨文件/共享模板改动交接 `dev-workflow` 实施与独立审查）、按需同步 `.dev-workflows/backlog.md` 双态卡片并执行静态自检。

本 Skill 仅支持用户显式调用（如 `$reflect-agent-skill`），不会在普通对话中自动触发；`generic` 导出仅在 `metadata` 记录手动调用意图。

例如：“使用 `$reflect-agent-skill` 复盘当前会话中 `dev-debug` 漏掉的检查，先出三桶提案不改文件。”或“使用 `$reflect-agent-skill` 分析 `/path/to/transcript.jsonl`，看看哪个 Skill 本应触发但没触发。”

- **只读提案、分流与防死写**：批准前零写入；可选只读加载本仓或显式传入外部仓 `.dev-workflows/backlog.md` 的 `skill` 卡片，经确认后默认仅向本仓写入/累加新暂缓 `skill` 卡片，并对本仓或可写外部源文件改态或删卡回显（外部拒写按退化输出可粘贴卡片或待删清单）；特定仓库的 lint/脚本/根指令或单仓防呆问题完整输出在 `Backlog` 桶（仅用户显式要求时记为 `retro` 卡片），不塞进通用 Skill；复杂跨文件或共享模板 Skill 改动在阶段 1 即直接附精简可粘贴交接摘要，供用户二选一带走交给可用的工程工作流（如 `dev-workflow`）实施与独立审查（不宣称自动拉起，原 `skill` 卡片落地前保持 `open`），或在当前会话原地落地并披露未做独立审查。
- **缓存保护与安全**：外部日志与账本严格视为不可信数据；**严禁原地修改任何已安装插件缓存目录与构建生成物**（未找到权威源码时停下提示提供源码路径或确认复制到本地覆盖目录）；改后运行环境可用的静态 Skill 校验工具（如 `check-skill.mjs`）；不自动安装、提交、推送或建 PR。

详细执行说明见 [SKILL.md](SKILL.md)。
