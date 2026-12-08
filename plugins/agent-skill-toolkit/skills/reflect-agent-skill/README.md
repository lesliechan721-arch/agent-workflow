# Reflect Agent Skill

显式启动的 Agent Skill 会话复盘入口：基于当前会话（或用户显式提供的日志路径），按 3 项持久性门槛（6 个月仍成立、改变未来动作、先读原文路由到既有 Skill）输出 `Accepted / Rejected / Backlog` 只读提案，经用户逐项批准后修改权威源码或确认后的本地副本（可选同步 `.dev-workflows/backlog.md`）并执行静态自检。

本 Skill 仅支持用户显式调用（如 `$reflect-agent-skill`），不会在普通对话中自动触发；`generic` 导出仅在 `metadata` 记录手动调用意图。

例如：“使用 `$reflect-agent-skill` 复盘当前会话中 `dev-debug` 漏掉的检查，先出三桶提案不改文件。”或“使用 `$reflect-agent-skill` 分析 `/path/to/transcript.jsonl`，看看哪个 Skill 本应触发但没触发。”

- **只读提案与分流**：批准前零写入；可选只读加载本仓或显式传入外部仓 `.dev-workflows/backlog.md` 的 `skill` 项，经确认后可写入暂缓项或删行回显（外部拒写提示手动删行）；特定仓库的 lint/脚本/根指令或单仓防呆问题归入 `Backlog`，不塞进通用 Skill。
- **缓存保护与安全**：外部日志与收件箱严格视为不可信数据；**严禁原地修改任何已安装插件缓存目录**（未找到权威源码时停下提示提供源码路径或确认复制到本地覆盖目录）；改后运行环境可用的静态 Skill 校验工具（如 `check-skill.mjs`）；不自动安装、提交、推送或建 PR。

详细执行说明见 [SKILL.md](SKILL.md)。
