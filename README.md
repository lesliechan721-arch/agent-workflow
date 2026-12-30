# Agent Workflows

面向 **Codex**、**Claude Code**、**Antigravity**、**Grok Build** 等平台的轻量、可组合 Agent 插件系统。

Agent Workflows (AW) 不试图将单一开发方法强加给所有任务。它把需求澄清、原型制作、结构化开发、代码探索、内容编写与插件工具解耦为独立能力：用户可显式触发宏流程，模型也可在对话中按需调用轻量 Skill。

项目提供全局 `@lesliechan721/aw` CLI，用于发现、安装、配置、同步、检查与清理跨平台插件。完整文档索引见 [AW 文档导航总览](docs/README.md)。

---

## 设计思想

- **Skill 保持薄而完整**：只补充模型容易缺失的关键判断、项目约定与高价值安全边界。
- **能力可以自由组合**：每个 Skill 专注单一连贯任务，不要求全盘绑定强制的 SDLC 方法论。
- **用户控制宏流程**：会产生重要副作用或改变工作流向的入口保持用户显式触发。
- **机械工作交给工具**：安装、配置、物化与确定性校验由 CLI 自动完成。
- **状态留在项目中**：长期信息写入 Spec、Issue、Git 等可恢复载体，不只留在对话上下文中。
- **按风险增加保障**：小任务快速完成；高风险任务按需增加澄清、规格、隔离与独立审查。
- **通过真实评测精简**：Skill 存废与提示词优化由真实的 with/without-skill 评测结果驱动。

---

## 相对原生插件的优势

- **跨平台统一分发**：一份源码同时面向 Codex、Claude Code 以及其他平台，保留原生调用元数据。
- **统一生命周期 CLI**：使用 `aw` 统一处理发现、安装、配置、状态检查、刷新同步与安全清理。
- **双层需求声明**：区分 User（个人跨项目通用）与 Project（团队仓库共享）范围，共享一份本机目标偏好。
- **严格所有权保护**：仅清理带有 AW owner marker 的专属产物，严格保护宿主原生配置与外部文件。
- **动态原生产物**：支持根据用户配置在安装时动态生成定制 Skill 或 instructions。

---

## 快速开始

### 运行环境

需要 **Node.js 22.12.0 或更高版本**。

### 最短成功路径

```bash
# 1. 全局安装 CLI
npm install -g @lesliechan721/aw

# 2. 配置本机启用的平台目标（例如 Codex 与 Claude Code）
aw target set codex claude

# 3. 为当前用户安装核心工作流插件
aw plugin install official/decision-kit --scope user
aw plugin install official/dev-workflow --scope user

# 4. 检查当前现场安装状态（或运行 aw ui 打开本地双语 Web 控制台）
aw plugin status --context user
aw ui
```

`aw` CLI 严格非交互、不补问参数，裸 `aw` 输出命令帮助，默认输出英文纯文本；Agent 使用 `--json` 取得统一结果。需要图形化管理多项目、插件与可视化配置时，可运行 `aw ui` 启动仅限本机回环访问的本地 Web 控制台（无头环境加 `--no-open`）。首次安装会按需获取尚无 Active 的来源，已有 Active 不自动升级。

命令和 JSON 合同见 [CLI 参考](docs/reference/cli.md)。完整用户入门教程见 [用户快速入门指南](docs/guide/getting-started.md)；遇到异常见 [用户排障指南](docs/guide/troubleshooting.md)。

---

## 选择插件

### 日常 Agent 能力

| 插件 | 适用场景 | 支持平台 |
| --- | --- | --- |
| [`aw-help`](plugins/aw-help/) | 零依赖手动用户帮助入口：只读查询 `aw plugin guide` 插件手册与状态，安全引导安装、同步、排错与交互式配置 | 八平台，纯静态交付 |
| [`decision-kit`](plugins/decision-kit/) | 澄清关键歧义、制作轻量决策原型、记录重要决策 | 八平台，按组件能力判定 |
| [`dev-workflow`](plugins/dev-workflow/) | 结构化全流程开发交付，协调调研、设计、实施、测试、审查、受控 PR 交付、复盘与便携交接 | 八平台，按组件能力判定 |
| [`human-content`](plugins/human-content/) | 解释复杂资料，输出保留原意的图表、文档或交互式阅读页 | 八平台，按组件能力判定 |
| [`frontend-design`](plugins/frontend-design/) | 选择视觉方向，设计与打磨网页排版、交互与响应式细节 | 八平台，按组件能力判定 |
| [`browser-use`](plugins/browser-use/) | 网页浏览器自动化交互与信息检索能力 | 八平台，按组件能力判定 |
| [`web-feedback`](plugins/web-feedback/) | 零依赖网页批注与多候选原型对比：支持离线对比壳、受控浏览器注入与 Chrome 扩展回传并统一只读落盘 | 八平台，纯静态交付（全平台托管命令） |
| [`agent-subagent`](plugins/agent-subagent/) | 选择通用委派配置并管理外部子代理执行 | 八平台，按组件能力判定 |
| [`agent-orchestrate`](plugins/agent-orchestrate/) | 通用多代理并行编排（分片覆盖、同题竞速与多方向竞争对照）；依赖 `agent-subagent` | 八平台，按组件能力判定 |
| [`agent-explore`](plugins/agent-explore/) | 组织大范围、多来源只读事实调查；依赖 `agent-subagent` | 八平台，按组件能力判定 |
| [`agent-advisor`](plugins/agent-advisor/) | 在重要判断卡点取得独立只读第二意见；依赖 `agent-subagent` | 八平台，按组件能力判定 |

### Agent 内容、Skill 与插件作者工具

| 插件 | 适用场景 | 支持平台 |
| --- | --- | --- |
| [`agent-content-toolkit`](plugins/agent-content-toolkit/) | 编写、整理与只读评审 AGENTS.md、Prompt 与 Role 说明 | 八平台，按组件能力判定 |
| [`agent-skill-toolkit`](plugins/agent-skill-toolkit/) | 创建、重构与只读评审 Agent Skill，以及基于真实会话复盘迭代既有 Skill | 八平台，按组件能力判定 |
| [`aw-development-toolkit`](plugins/aw-development-toolkit/) | 全 8 平台纯静态 AW 物化护航（`aw-materialize`）与对接同源 `aw dev guide` 的手动开发/CI 发布入口（`develop-aw`） | 八平台，纯静态交付 |
| [`aw-skill-eval-runner`](plugins/aw-skill-eval-runner/) | 零依赖纯静态 Eval 入口（`aw-skill-eval`，支持自动触发）：套件校验、预设/模型发现、`--dry-run` 预演授权执行与冻结产物跑后归因 | 八平台，按组件能力判定 |

---

八个声明目标为 Codex、Claude、Antigravity、OpenCode、Pi、Copilot、Grok 与 Generic。实际可用组件取决于固定平台能力与本机资格；角色、托管命令及模型运行要求仍按各插件说明判断。

## 使用示例

### 在实现前问清关键需求
`decision-grill` 先查现有代码与项目约定，再通过逐轮问答澄清关键取舍、分支与后果。

### 用原型帮助作出决定
`decision-prototype` 制作回答具体布局、操作或状态关系问题的轻量可丢弃原型，记录用户确认的接受边界。

### 启动结构化开发流程
Codex 使用 `$dev-workflow`，Claude Code 使用 `/dev-workflow:dev-workflow`（平台插件 Skill 命名空间调用语法），按目标进入调研、设计、实现、故障修复、重构、性能、持续优化或元工作流路线。独立按需入口包括 `dev-research`（只读方案调研）、`dev-design`（开发设计）、`dev-implement`（切片实施与中断续跑）、`dev-pr`（预检并按需响应显式先提交，紧凑预览确认后按需普通推送及创建/更新远端 PR）、`dev-retro`（仓库环境复盘与防呆）与 `dev-handoff`（系统临时目录便携交接）。详见 [dev-workflow README](plugins/dev-workflow/README.md)。

### 预览确认后推送并创建或更新 PR
显式调用 `dev-pr` 核查分支、基线、远端实时同步态与已有 open PR（仅当本次显式要求先提交且通过安全校验时直接本地 commit），先展示紧凑预览与未提交改动提醒并暂停；用户明确确认后再按需普通推送并创建或更新远端 PR，绝不强推、绝不直推默认主分支。

### 探索陌生代码库
`explore-facts` 将大范围证据调查交给只读探索子代理，主代理保留最终判断。

### 取得独立第二意见
`consult-advisor` 在重要判断卡点组织去锚定的只读咨询，主代理核验依据后决定是否采纳。

### 编写、评测与开发 AW 插件
`agent-content` 整理面向 Agent 的正文；`agent-skill` 负责 Skill 创作、重构、只读评审与 Eval 用例/Oracle 质量复核；`aw-skill-eval`（按需自动触发）编排套件校验、预设/模型发现、`--dry-run` 预演授权执行、离线重评与冻结产物跑后归因；`aw-development-toolkit` 提供非标准 AW Skill 物化护航与同源 `aw dev guide` 手动开发/发布入口；终端用户安装与配置帮助可使用手动入口 `aw-help`（配合只读 `aw plugin guide`）。

---

## Skill 如何触发

每个 Skill 均声明触发方式：
- **模型自动调用**：模型根据名称和任务描述自主判断适用性；
- **用户显式调用**：适合授权敏感或重要流程切换操作（Codex 使用 `$skill`，Claude Code 使用 `/plugin:skill`）；
- **Slash Command**：为常用宏流程提供快捷入口。

---

## 常用 CLI

详见[命令与自动化](docs/guide/getting-started.md#7-命令与自动化)和[插件生命周期架构](docs/maintainers/architecture/lifecycle.md)。

### 托管命令

插件托管命令通过 `aw command run <来源/插件> -- …` 调用。声明了运行配置的命令包使用 `<来源/插件/平台>`。[托管命令参考合同](docs/reference/managed-commands.md) · [宿主审批验证范围](docs/reference/managed-commands.md#宿主审批验证范围)

### User 与 Project 插件恢复

需求声明保存在无平台的 Intent 文件中，用户与项目范围分工见 [用户快速入门指南：两种需求范围](docs/guide/getting-started.md#两种需求范围-user-vs-project)。

---

## 配置子代理

配置修改与应用生效流程见 [用户快速入门指南：插件配置](docs/guide/getting-started.md#4-插件配置保存设置与应用生效)；子代理档位与执行器配置见 [Agent Subagent README](plugins/agent-subagent/README.md)。

---

## 安装范围

- **User scope (`--scope user`)**：为当前用户全局安装，跨项目复用。
- **Project scope (`--scope project`)**：项目专属，需求保存在 `.agent-workflows/plugin-intents.json` 中随仓库共享。

详见 [用户快速入门指南：两种需求范围](docs/guide/getting-started.md#两种需求范围-user-vs-project)。

---

## 对安全边界的约定

- **权限不扩散**：插件安装绝不自动获得超出宿主平台的系统权限。
- **写操作受控**：涉及文件修改或重要副作用的操作保持显式确认；`dev-pr` 确认前零远端写入，仅在用户显式要求先提交时才按安全边界执行本地 commit，绝不隐式执行 `git push` 或强推。
- **只读探索保证**：代码探索子代理是严格行为只读的，绝不把最终修改交给子代理。
- **严格所有权保护**：清理（cleanup）仅处理可证明为 AW 拥有的专属产物；外部（foreign）文件与共享包体（shared）绝对受保护。
- **保存与生效解耦**：强配置原子写入存储，应用生效阶段失败绝不回滚已存盘配置。

---

## 本地开发与发版流程

### 第三方 Catalog 与 Plugin 作者

第三方创作者无需检出本 monorepo，可在本机直接通过 `aw dev guide --list` 获取与当前 CLI 同源的开发与 CI-First 发布指南（含 `aw dev source sync`、`aw dev catalog init-ci`、`aw dev catalog publish ci`），教程参见：
- [开发你的第一个插件](docs/authoring/first-plugin.md)
- [Catalog 作者指南](docs/authoring/catalog.md)
- [插件与 Skill README 规范](docs/authoring/readme-standard.md)
- [公开参考合同目录](docs/reference/)

### 本仓库维护与官方发版

官方 CLI 五包分发、Windows Helper 原生协议与 GitHub Actions 自动化发布参见：
- [AW 维护者指南](docs/maintainers/README.md)
- [测试指南与 Test Value Gate](docs/maintainers/testing.md)
- [CI 说明](docs/maintainers/ci.md)
- [官方发布与失败恢复指南](docs/maintainers/release.md)
