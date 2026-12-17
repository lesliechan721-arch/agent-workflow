# Agent Content Toolkit

零外部插件依赖的 Agent-facing 内容工具包，用于编写、重构、只读评价以及从加载入口审计与实证裁枝给 Agent 读取的文档（`AGENTS.md`、`CLAUDE.md`、编辑器规则、prompt、角色说明、Skills 与 reference）。

```bash
aw target set codex
aw plugin install agent-content-toolkit --scope user
```

安装目标包括 Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI 和 Grok Build；`generic` 只输出通用 Skills。AW 按目标核对组件能力，并提示客户端无法保证的调用控制。

| Skill | 什么时候使用 |
| --- | --- |
| `agent-content` | 日常编写、重构或单文件只读评价 Agent 文档，减少抽象空话、重复免责条款、弱指针与多跳读取负担 |
| `audit-agent-content`（手动调用） | 从当前工作区实际加载入口盘点 Agent 指令字节体量，按三分类先出只读提案，批准后先机械化跑红再删文，并按需对争议 0 跳常驻大文本执行盲测消融 |

例如：
- “整理这份 `AGENTS.md`，去掉泛泛而谈的空话，保留项目事实和安全约束。”
- “使用 `$audit-agent-content` 只读盘点当前仓库实际加载的 Agent 指令体量并按三分类输出精简与机械替换提案。”

`agent-content` 遵守当前请求的写入或只读边界；`audit-agent-content` 仅支持用户显式调用，阶段 1 严守工作区零写入，低频安全护栏默认豁免消融，缺隔离消融运行载体时降级输出手动任务包。两者均严禁修改已安装插件缓存与构建产物，不会自动提交或推送；完整 Skill 包处理请使用独立 Skill 评审与开发流程（如环境已装 `agent-skill`）。
