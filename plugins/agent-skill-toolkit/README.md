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
| `reflect-agent-skill`（手动调用） | 面向目标 Skill 批量积压演进、跨项目反思与独立单会话复盘；按三项门槛与反膨胀规则输出只读三桶白话提案，经确认后改权威源码并自检 |

例如：“按这些真实踩坑记录创建部署检查 Skill，不运行模型。”、“重构这组 Skill，去掉抽象空话并合并薄壳入口。”或“只读评审这个插件的 Skill 边界和触发描述，不修改文件。”

- **写入与缓存边界**：`agent-skill` 按请求遵守写入或只读边界；`reflect-agent-skill` 仅支持用户显式调用（对 `dev-workflow` 零运行时安装依赖），阶段 1 严守零写入，严禁原地修改已安装插件缓存、托管运行包与构建产物。
- **执行与交接边界**：`reflect-agent-skill` 在单一目标 Skill 具备构建与校验条件时就地落地并由主会话独占更新账本；跨多 Skill、多切片协调、用户选带走或待构建模板源缺构建命令时零改源码并输出交接摘要（详见 [reflect-agent-skill/SKILL.md](skills/reflect-agent-skill/SKILL.md)）。
- **评测与发布边界**：模型评测执行需要兼容运行器、跑前预演与明确预算/副作用授权（不作为常规 Skill 改动的默认提交门禁）；不会自动安装、提交或发布。
