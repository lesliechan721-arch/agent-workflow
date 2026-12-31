# Plugin 基础、清单与开发闭环

创建、修改、验证或删除 AW 插件源时使用。精确字段、类型与合法枚举由本机 CLI 实时提供，按需单查 `aw dev plugin capabilities --surface manifest --json` / `--surface scripts --json`。

查询 AW 自管命令的精确选项、冲突规则与退出码（`0` 成功、`1` 失败、`2` 参数错误、`3` 阻塞、`4` 部分成功），统一使用 `<command> --help --json`（如 `aw dev plugin create --help --json`）。

用 `aw dev eval --help --json` 查看评测入口。插件在 `requires.aw.capabilities` 中按实际调用声明对应能力，并同时声明 `aw.cli-output.v2`。

- `materialize` 由 AW 自管，声明 `aw.skill-eval.v4`。
- `cases`、`config`、`drivers`、`doctor`、`run`、`regrade`、`report`、`version` 和别名 `aw dev eval --version` 声明 `aw.skill-eval.v5`。
- `compare` 用于盲评冻结的运行结果，声明 `aw.skill-eval.v6`。
- `status` 查询进度，`pricing show` 查看定价缓存，`pricing sync` 刷新缓存，均声明 `aw.skill-eval.v7`。
- `runs clean` 安全清理仓外默认评测运行缓存，声明 `aw.skill-eval.v8`。
- 依赖单计划按目标评判（`targets[].judge`）的插件还须显式声明 `aw.skill-eval.v9`。用 `aw dev eval version --json` 核验同版引擎含 `aw.eval-cli.v6`。运行前用 `--dry-run --json` 核对 `judges[]` 中的实际分配，`--judge` 和检查级 `judge` 均优先于目标设置。
- 依赖评判轨迹预算、用例超时或显式压缩的插件须声明 `aw.skill-eval.v10`，引擎应含 `aw.eval-cli.v7`。用 `aw dev eval drivers inspect --json` 核对目标的 `explicitCompaction`。
- 使用 `reconcile` 只读核对当前计划与冻结运行，或依赖命名 `profiles` 和分变体报告时，声明 `aw.skill-eval.v11`，并确认引擎含 `aw.eval-cli.v8`。

标有 `passthroughExitCode: true` 的子命令和 `aw dev eval --version` 使用同版 Eval 引擎，参数、帮助、输出和退出码遵循引擎协议。

## 目录规范与创建

- 在 `.agents-plugin/plugin.json` 中填写 `marketplace.category`，推荐使用 `workflow`、`agents`、`design-content`、`authoring`、`evaluation` 或 `utilities`。`aw dev plugin validate` 会提示规范写法，无法匹配的旧值归入「其他」。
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
| 自动派生能力 | `aw.plugin-manifest.v4`（加实际声明组件/配置能力，`generic` 宿主命令另加 `aw.managed-commands-generic.v1`） | 额外自动派生 `aw.command-plugin.v1` 与 `aw.managed-commands.v3` |

- `dependencies` 仅表达**安装与运行期依赖**；构建期共享导入（`buildImports`）不自动建立安装依赖（详见 `aw dev guide build-sharing --json`）。

## 声明面向 Agent 的插件手册（`agentGuide`）

`host` 与 `kind: "command"` 两类插件均可在 Manifest v4 顶层声明可选字段 `"agentGuide": "./docs/agent-guide.md"`，供 `aw plugin guide <source/plugin> --json` 只读返回给用户帮助 Agent（未声明时自动回退读取插件根 `README.md`）：

- **路径硬边界**：必须以 `./docs/` 开头且以 `.md` 结尾，禁止 `..` 逃逸、绝对路径、反斜杠、符号链接或落入 `sourceIdentity` 排除集（如 `evals/`、`reports/`、`AGENTS.md`）。
- **内容硬边界**：必须为普通文件、有效 UTF-8、trim 后非空，且字节长度 `<= 65536`（64 KiB）。
- **能力与快照绑定**：声明 `agentGuide` 自动派生 `aw.plugin-agent-guide.v1`（旧版 CLI 安装前直接阻断）；修改手册字节会使 Catalog 快照变为 `stale`，重建后即刻生效。
- **写作分工**：根 `README.md` 面向人读（安装价值、典型用法与用户可见边界）；`agentGuide` 面向 Agent（字段联动、配置陷阱、跨插件拓扑与排错，不重复完整 JSON schema）。

## 插件多语言词典（`i18n`）与用户术语表

`host` 与 `kind: "command"` 插件均可在 Manifest v4 顶层声明可选 `i18n` 字段，为插件元数据与 Config v5 展示文本提供多语言词典（自动派生 `aw.plugin-i18n.v1` 并由 Catalog 构建期上提至 Header 能力集；不翻译 `skills/**/*.md`、`README.md`、`agentGuide` 或模板正文）：

```json
{
  "i18n": {
    "defaultLocale": "zh-CN",
    "locales": ["zh-CN", "en"]
  }
}
```

- **路径与结构边界**：每个 `locales` 条目为规范 BCP-47 短标签（如 `zh-CN`、`en`），固定映射到 `./.agents-plugin/i18n/<locale>.json`（普通 UTF-8 文件、禁 symlink、单文件 `<= 256 KiB`、`schemaVersion: 1`、拒绝未知字段与空字符串译文）。
- **只译展示文本、严禁译逻辑字段**：支持 `plugin.{displayName,shortDescription,description}` 与 `config.{groups,fields,summaries,definitions,platforms}`；严禁翻译 `suggestions.hint`、`value`、`id` 或配置键名，且 `aw dev plugin validate` 会拒绝未命中源 manifest 真实路径的孤儿键。
- **跨插件自包含合并与摘要绑定**：构建期在展开跨插件 `$ref` 时同步合并提供方与消费方译文写入 bundle 的 `./.agents-plugin/i18n/<locale>.json`；仅改译文会改变 `contentDigest`。manifest 的 `default` 值应避免硬编码单语自然语言说明。
- **消费者双语查询**：可通过 `aw plugin list/show/config schema --locale <tag> --json` 核验逐项回退（`requestedLocale → 主标签 → manifest 原文`）与 `i18n` 解析元数据。
- **唯一用户术语规范**（撰写插件展示文案与双语译文时统一使用）：
  - `catalog`/`source` ↔ **插件源** / **Plugin source**（禁用「插件目录」）
  - 宿主 `marketplace` ↔ **插件市场** / **Marketplace**；本地 `directory` ↔ **文件夹** / **Folder**
  - 宿主平台（`target`/`platform`）↔ **Agent** / **Agent**；`subagent`/执行器 ↔ **子代理 / 执行器** / **Subagent / Executor**
  - `project` 范围 ↔ **项目** / **Project**；`user` 范围 ↔ **所有项目** / **All projects**
  - `generic` 目标 ↔ **通用输出（Skills 与共享命令）** / **Generic output (Skills & shared commands)**
  - 后果区分词：区分「仅保存 / 保存并生效（已保存，尚未生效）」、「插件源已更新 ≠ 已安装插件已升级」、「仅从当前项目移除 / 清理已交付输出」与「已生效 / 部分交付 / 受阻 / 失败 / 未确认」；用户可见译文中禁止直出 `Config v5`、`common`、`platformOnly`、`subagentCommands`、`scope`、`Active` 等内部源码词。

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
- **测试环境变量与平台无关去重**：测试运行器（`AW_PLUGIN_EVENT=test`）在平台无关批次与目标平台批次均注入 `AW_PLUGIN_ROOT`（隔离测试 bundle 根）与 `AW_PLUGIN_SOURCE_ROOT`（经 `realpath` 规范化的插件源码目录绝对路径）。确认不依赖目标平台上下文或投影差异的测试文件，可在源码 `.agents-plugin/test-platform-agnostic.json` 登记精确插件相对路径（正斜杠、不带 `./`，不允许 glob），按 `target-platform-agnostic` 单次执行并通过 `AW_PLUGIN_SOURCE_ROOT` 读取源码或夹具；声明为平台无关的测试仍由运行器严格拦截读取 `AW_PLUGIN_CONTEXT` 与 `AW_PLUGIN_PLATFORM`（即使捕获异常也会 fail-closed 失败）。**只读作者契约边界**：运行器隔离 bundle 拷贝并守卫平台上下文，**不在 OS 层对 `sourceRoot` 挂载只读文件系统**；测试按公开契约严禁向 `AW_PLUGIN_SOURCE_ROOT` 写入、修改或删除文件。
- **删除插件源**：先核对反向依赖与 Git 状态，再执行 `aw dev plugin remove <plugin> --yes --json`。该命令要求目标已存在于 Git `HEAD` 且内容、权限位与目录形态与 `HEAD` 完全一致（含未跟踪、ignored 或符号链接均会拒绝）；遇保护性拒绝时报告根因，严禁改用 `rm -rf` 或改写 `HEAD`。
- **源码取证与物化**：
  - 纯静态取证（不运行插件代码、build 或 renderer）：`aw dev review inspect <target> --view review --json`；只有 `ready` final 代表匹配当前输入。
  - 物化缺失的平台/配置 final 与来源绑定：`aw dev review prepare <target> --platform <platform> --scope <scope> --out <new-dir> --json`（按需传 `--skill`、`--config <file>`；`--config <file>` 的 JSON 顶层对象须按插件名嵌套：`{ "<plugin>": { "<key>": <value> } }`）。
  - 注意：`aw dev plugin validate` 可能执行 renderer fixture，`aw dev plugin status` 可能准备 bundle；严格只读审查场景不得用它们绕过执行限制。

## 后续主题指针

按需阅读对应主题指南（精确字段定义再按该主题返回的 `surfaces` 单查 `aw dev plugin capabilities --surface <surface> --json`）：

- 选型与声明五类宿主组件、调用控制与权限 → `aw dev guide components --json`
- 设计 Config v5、平台分层、引用与动态建议 → `aw dev guide config --json`
- 选择静态组装、`fragments` 或动态 Renderer → `aw dev guide projection --json`
- 声明托管命令包、契约路由与宿主权限 → `aw dev guide managed-commands --json`
- 声明宿主原生工具协议与消费者 → `aw dev guide native-tools --json`
- 配置 Node 构建、静态组装与跨插件资源共享 → `aw dev guide build-sharing --json`
- 管理 Catalog Workspace、本地开发源与发布 → `aw dev guide catalog-release --json`
