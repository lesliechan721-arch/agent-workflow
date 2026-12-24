# AW Development Toolkit

面向 AW 插件与 Catalog 作者的全 8 平台纯静态开发工具包：自动护航非标准 AW Skill 的物化与权威源回写，并通过对接本机 `aw dev guide` 的手动入口编排插件开发与安全发布。依赖 `agent-content-toolkit` 与 `agent-skill-toolkit`。

## 安装

```bash
aw target set codex claude
aw plugin install aw-development-toolkit --scope user
```

支持全部 8 个 AW 目标平台（Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI、Grok Build 与 `generic` 通用输出），纯静态交付，不含全局 `instruction` 或动态 `artifacts` 渲染器。需要 Node.js 22.12.0 或更高版本，且 PATH 中需有支持 `aw dev guide` 的兼容 `aw` CLI。

## 包含的 Skill

| Skill | 触发方式 | 什么时候使用 |
| --- | --- | --- |
| [`aw-materialize`](skills/aw-materialize/README.md) | 模型可自动调用 | 读取、评审、重构或修改含 `skillIncludes`、`fragments`、`skillRuntimeFiles`、Agent 占位符或动态 `artifacts` 的 AW host 插件 Skill，或缺少匹配目标平台/配置的最终运行包 |
| [`develop-aw`](skills/develop-aw/README.md) | 仅用户显式调用 | 新建/维护 AW 插件与 Catalog、按 `aw dev guide` 实时查阅当前 CLI 规范、管理本地开发源、生成 CI 工作流或执行受控 Catalog 发布 |

## 典型用法

评审或修改含注入/动态源的 AW host 插件 Skill 时，直接提出任务即可由 `aw-materialize` 协同物化护航：

```text
评审 plugins/dev-workflow 里引用上游片段的 Skill，先物化 Codex 最终运行包再给修改建议。
```

需要进行插件开发、本地开发源刷新或 Catalog 发布时，显式启动 `$develop-aw`（Claude Code 使用 `/aw-development-toolkit:develop-aw`）：

```text
$develop-aw 在当前 Workspace 新建一个带 Config v5 的插件，按本机 CLI 能力完成声明并通过 validate/test/build。
```

```text
$develop-aw 为当前 Catalog Workspace 生成 GitHub Actions 发布工作流，并说明发版前的校验与确认步骤。
```

## 协作与边界

- **与通用写作/评测分工**：Skill 创作、只读评审及 Eval 用例与 Oracle 质量复核由 `agent-skill` 负责，Agent 正文重构由 `agent-content` 负责，`aw.eval-suite.v1` 套件校验、跑前预演估算、模型评测执行与跑后归因由 `aw-skill-eval` 负责（执行须先预演并获明确授权）；终端用户安装与配置帮助改用 `aw-help`。
- **物化排除边界**：`aw-materialize` 仅服务含待展开/注入/动态源的 AW host 插件 Skill，不介入 `kind: "command"` 无 Skill 命令插件、非插件 Skill 的常规应用/CLI/Core 源码与测试夹具、纯静态标准 Skill 或终端用户操作。
- **手动触发与降级提示**：`develop-aw` 声明关闭模型隐式触发，避免日常对话误拉起开发或发布流程（`generic` 目标保留手动意图元数据并附平台降级提示）。
- **发布安全红线**：已配置 CI 发布工作流的仓库禁止绕过 CI 在本地强推远端分支；凡涉及远端推送、打 tag、触发发布工作流或本地直推 `publish apply`，均须展示完整目标与计划（含完整 `planDigest`）并获当次明确确认。
