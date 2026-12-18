# Agent Skill Toolkit

设计、创建、重构、只读评审和基于会话复盘迭代 Agent Skill 及多 Skill 组合架构。随包提供最小创建与静态包检查工具。

```bash
aw target set codex
aw plugin install agent-skill-toolkit --scope user
```

安装目标包括 Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI 和 Grok Build；`generic` 只输出通用 Skills。AW 按目标核对组件能力，并提示客户端无法保证的调用控制。依赖 `agent-content-toolkit` 提供通用内容写作与重构方法。

| Skill | 用户结果 |
| --- | --- |
| `agent-skill` | 设计、创建、修改、重构和只读评审单 Skill 或多 Skill 组合，并完成相称自检 |
| `reflect-agent-skill`（手动调用） | 基于当前会话或显式日志按 3 项持久性门槛前置按能力退化的独立复核并输出一屏 `Accepted / Rejected / Backlog` 只读提案，经确认后仅改权威源码或本地副本并自检 |

例如：“按这些真实踩坑记录创建部署检查 Skill，不运行模型。”、“重构这组 Skill，去掉抽象空话并合并薄壳入口。”或“只读评审这个插件的 Skill 边界和触发描述，不修改文件。”

`agent-skill` 按请求遵守写入或只读边界；`reflect-agent-skill` 仅支持用户显式调用，提案阶段严格只读，经确认后仅改权威源码（复杂跨文件改动按环境优先派发干净上下文子代理实施，或按需提供交接摘要交给可用工作流实施与审查）和/或同步本地 `.dev-workflows/backlog.md` 卡片（默认仅写 `skill` 卡片，支持可写外部仓删卡），严禁原地修改已安装插件缓存。模型评测执行需要兼容运行器及跑前预演与明确预算/副作用授权（准备据此修改生产 Skill 且需排除作者偏误时，另由干净隔离上下文独立复核）；不会自动安装、提交或发布。
