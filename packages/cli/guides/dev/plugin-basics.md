# Plugin 基础、清单与开发闭环

创建、修改、验证或删除 AW 插件源时使用。精确字段、类型与合法枚举由本机 CLI 实时提供，不靠记忆猜测——若本次读取未附带 `capabilities`，补跑 `aw dev guide plugin-basics --with-capabilities --json`（或按需单查 `aw dev plugin capabilities --surface manifest --json` / `--surface scripts`）。

查询任意子命令精确选项、冲突规则与退出码（`0` 成功、`1` 失败、`2` 参数错误、`3` 阻塞、`4` 部分成功），统一使用 `<command> --help --json`（如 `aw dev plugin create --help --json`）。

## 目录规范与创建

- Canonical 插件源目录固定为 `<workspace-root>/plugins/<plugin-name>`，`<plugin-name>` 为小写 kebab-case。
- 新建插件用脚手架命令生成（不要预建空目录）：

```sh
aw dev plugin create demo --description "说明插件解决的用户任务" --skill-description "说明该 Skill 解决的任务"
aw dev skill create --plugin demo --skill-name review --skill-description "说明该 Skill 的任务边界"
```

- 若不需要初始 Skill（如独立命令包或纯 MCP 插件），可改用 `--no-skills`；完整选项可查 `aw dev plugin create --help --json`。
- 插件 `version`（严格稳定 SemVer）独立于 Catalog `version`（由 `aw dev catalog version` 维护）。开发期按仓库发布策略维持当前目标版本，用 `aw dev plugin status --all --json` 观测变更状态。
- Catalog Workspace 初始化归 Catalog 维护（`aw dev guide catalog-release --json`），普通插件修改不隐式初始化新目录。

## Manifest v4：`kind: "host"` vs `kind: "command"`

| 维度 | `kind: "host"`（默认） | `kind: "command"`（独立无宿主命令插件） |
| --- | --- | --- |
| 用途 | 交付 Skills、Agents、Hooks、Instructions、MCP、Permissions 及可选伴生托管命令 | 交付跨平台共享的 User 级托管命令包，无宿主组件与宿主市场投影 |
| 平台范围 | 顶层 `platforms` 省略或 `[]` 代表全部 8 个标准目标（`codex`、`claude`、`antigravity`、`opencode`、`pi`、`copilot`、`grok`、`generic`） | 禁止声明 `platforms` 与 `command.platforms`（查询 `targets` 为 `[]` 属正常语义） |
| 依赖边界 | `dependencies` 为同源插件名数组，被依赖宿主插件须覆盖消费方全部平台 | 仅可依赖同源 `kind: "command"`；允许被同源 `host` 插件（含 Project 级安装）依赖 |
| 禁止字段 | 无额外宿主限制 | 禁止 `skills`、`mcpServers`、`extensions`、`artifacts`、`fragmentProviders`、`fragments`、`config.platforms`、任意 `platformOnly: true` 及 `command.runtimeConfig.scope: "platform"` |
| 自动派生能力 | `aw.plugin-manifest.v4`（加实际声明组件/配置能力） | 额外自动派生 `aw.command-plugin.v1` 与 `aw.managed-commands.v3` |

- `dependencies` 仅表达**安装与运行期依赖**；构建期共享导入（`buildImports`）不自动建立安装依赖（详见 `aw dev guide build-sharing --json`）。

## 声明面向 Agent 的插件手册（`agentGuide`）

`host` 与 `kind: "command"` 两类插件均可在 Manifest v4 顶层声明可选字段 `"agentGuide": "./docs/agent-guide.md"`，供 `aw plugin guide <source/plugin> --json` 只读返回给用户帮助 Agent（未声明时自动回退读取插件根 `README.md`）：

- **路径硬边界**：必须以 `./docs/` 开头且以 `.md` 结尾，禁止 `..` 逃逸、绝对路径、反斜杠、符号链接或落入 `sourceIdentity` 排除集（如 `evals/`、`reports/`、`AGENTS.md`）。
- **内容硬边界**：必须为普通文件、有效 UTF-8、trim 后非空，且字节长度 `<= 65536`（64 KiB）。
- **能力与快照绑定**：声明 `agentGuide` 自动派生 `aw.plugin-agent-guide.v1`（旧版 CLI 安装前直接阻断）；修改手册字节会使 Catalog 快照变为 `stale`，重建后即刻生效。
- **写作分工**：根 `README.md` 面向人读（安装价值、典型用法与用户可见边界）；`agentGuide` 面向 Agent（字段联动、配置陷阱、跨插件拓扑与排错，不重复完整 JSON schema）。

## 能力要求（`requires.aw.capabilities`）

`aw dev plugin requirements <plugin-dir> --json` 输出四组集合：`declared`（显式声明）、`derived`（结构自动派生）、`effective`（合并生效集）与 `detected`（静态扫描 Skill shell 代码块与 Hook 命令的提示）。

- 只声明本插件实际依赖的 AW 运行能力，绝不盲填能力全集。
- 官方打包（`--strict-requirements`）要求 Skill shell 代码块中的全部 `aw` 命令都能静态映射且已覆盖于 `effective`；动态或未映射命令会导致严格打包失败。
- 修改显式声明优先用 `aw dev plugin requirements <plugin-dir> --add <capability>` / `--remove <capability>`。

## 验证、测试、构建、删除与只读取证

```sh
aw dev plugin validate plugins/demo --json
aw dev plugin test plugins/demo --json
aw dev plugin build plugins/demo --json
```

- **单插件闭环**：`scripts.tests.node` 注册确定性 Node 测试；覆盖已有构建输出须显式加 `--force --yes`；涉及共享 provider 或被依赖插件改动时，按依赖顺序核验受影响消费者。
- **删除插件源**：先核对反向依赖与 Git 状态，再执行 `aw dev plugin remove <plugin> --yes --json`。该命令要求目标已存在于 Git `HEAD` 且内容、权限位与目录形态与 `HEAD` 完全一致（含未跟踪、ignored 或符号链接均会拒绝）；遇保护性拒绝时报告根因，严禁改用 `rm -rf` 或改写 `HEAD`。
- **源码取证与物化**：
  - 纯静态取证（不运行插件代码、build 或 renderer）：`aw dev review inspect <target> --view review --json`；只有 `ready` final 代表匹配当前输入。
  - 物化缺失的平台/配置 final 与来源绑定：`aw dev review prepare <target> --platform <platform> --scope <scope> --out <new-dir> --json`（按需传 `--skill`、`--config <file>`）。
  - 注意：`aw dev plugin validate` 可能执行 renderer fixture，`aw dev plugin status` 可能准备 bundle；严格只读审查场景不得用它们绕过执行限制。

## 后续主题指针

先读目标主题指南正文；确需精确字段定义与枚举时，按该主题返回的 `surfaces` 单查 `aw dev plugin capabilities --surface <surface> --json`（仅小主题或确需全量 Schema 时再附带 `--with-capabilities`，避免 `components`/`projection` 一次拉回过量能力表）：

- 选型与声明五类宿主组件、调用控制与权限 → `aw dev guide components --json`
- 设计 Config v5、平台分层、引用与动态建议 → `aw dev guide config --json`
- 选择静态组装、`fragments` 或动态 Renderer → `aw dev guide projection --json`
- 声明托管命令包、契约路由与宿主权限 → `aw dev guide managed-commands --json`
- 声明宿主原生工具协议与消费者 → `aw dev guide native-tools --json`
- 配置 Node 构建、静态组装与跨插件资源共享 → `aw dev guide build-sharing --json`
- 管理 Catalog Workspace、本地开发源与发布 → `aw dev guide catalog-release --json`
