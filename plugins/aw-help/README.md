# AW Help

面向终端用户的零依赖 AW 帮助插件：按本机实际安装的 `aw` CLI 查询命令与插件手册、排查安装或跨插件配置问题，并在明确确认下协助完成安装、同步与交互式配置。

## 安装

```bash
aw target set codex claude
aw plugin install aw-help --scope user
```

支持全部 8 个 AW 目标平台（Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI、Grok Build 与 `generic` 通用输出），不依赖其他插件。需要 PATH 中可用的兼容 `aw` CLI（支持 `aw plugin guide`）。

## 包含的 Skill

| Skill | 什么时候使用 |
| --- | --- |
| [`aw-help`](skills/aw-help/README.md)（手动调用） | 查询某个 AW 插件的用途与配置方式、引导配置或排查安装/同步/路由/托管命令问题 |

## 典型用法

显式启动 `$aw-help` 或 `/aw-help` 后提出需求：

```text
帮我看看 official/agent-subagent 怎么配置外部执行器，并引导我完成配置。
```

```text
我刚改完 dev-workflow 的 reviewPool，但审查时好像没生效，帮我排查一下现状。
```

```text
帮我安装 official/human-content 到当前用户环境，先告诉我影响范围再执行。
```

## 边界

- **仅手动触发**：不会在日常对话中被模型自动拉起（`generic` 目标保留手动意图元数据并附平台降级提示）。
- **确认与敏感值保护**：不会默认使用 `--yes` 跳过影响确认；涉及密钥、令牌等敏感配置项时，不会经聊天或命令行明文传参，而是引导在本机终端通过 `--value-stdin` 从环境变量、文件、剪贴板或密码管理器管道输入。
- **不替代开发工具**：不用于开发、修改插件源码、编写 Skill 或发布 Catalog。
