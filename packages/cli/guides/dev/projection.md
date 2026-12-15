# 平台投影、跨插件片段与动态 Renderer

在 8 个标准目标平台间适配组件、选择静态组装/跨插件片段/动态渲染器，或实现动态组件 Renderer 时使用。精确 schema 与平台能力矩阵按需单查 `aw dev plugin capabilities --surface artifacts --json` / `--surface platform-components --json` / `--surface platform-capabilities --json`（注意 `platform-capabilities` 体量较大）。

## 8 平台能力模型与物理 Render Scope

- **8 个 Canonical 目标**：7 个 Native 平台（`codex`、`claude`、`antigravity`、`opencode`、`pi`、`copilot`、`grok`）+ `generic`（通用 Skills，自动派生 `aw.portable-skills.v1`；本机安装亦支持共享托管命令与平台级快照，自动派生 `aw.managed-commands-generic.v1`）。未知或重复平台 ID 拒绝；被依赖插件须覆盖消费方全部平台。
- **`PlatformCapabilitiesV3`**：统一由 `kinds.<kind>`（`status: "supported" | "unsupported"`、`delivery`、`reasonCodes`）、`agentNamingMode`（`host-plugin` / `aw-prefix` / `unsupported`）与 `features` 表达平台能力。`component.kind.<kind>` 要求类别 `supported` 且 `delivery` 非空；具体 feature 须满足全部请求值。其中 `skill.managed-commands`（取值 `["aw.managed-commands.v3"]`）在全部 8 个目标的本机生命周期、`aw dev plugin validate`、`aw dev review prepare` 与 `aw dev eval materialize`（`static` / `executable-aw-home` 模式）中，只要客户端/配置可用即为 `supported`（含本机 `generic`），而在面向无 AW 环境的独立离线导出 `aw dev skill export --platform <target>`（以及 `aw dev eval materialize --runtime-mode offline-export`）中固定为 `unsupported`（`reasonCodes: ["interface-unsupported"]`、`values: []`）。`basis: "local"` 另核本机客户端可用性，`basis: "profile"` 不依赖本机安装。
- **物理 Render Scope ≠ Activation Scope**：Codex / Claude / Copilot 共享宿主包固定为 `user` render scope；Codex 项目角色与独立项目包保留真实 `project` render scope。`artifacts.scopes`、组件配置与动态 Skill `runtimeConfig` 均按物理 render scope 解释；Codex 共享 `user` 包固定按 `user` Agent 视图解析引用，不引用 Project-only 角色。
- **高频平台陷阱**：
  - 仅 Antigravity 支持 `extensions.instructions[].paths`；其余 6 Native 平台的 Instruction 无条件全局注入，局部任务规则应改为静态 Skill 而非 Instruction。
  - OpenCode 与 `generic` 的 `agentNamingMode` 为 `unsupported`；Pi 的角色及依赖角色的 Skill 照常交付，执行扩展的现场缺口单独报告。
  - 作者绝不透传任意宿主 Manifest，也不硬编码安装命令、宿主绝对路径或注册身份；平台不执行的字段语义必须暴露缺口，不能靠原样保留字段宣称支持。

## 四级投影机制选型（优先最简静态层）

| 需求形态 | 选用机制 | 核心约束与能力 |
| --- | --- | --- |
| 少量平台文案或文件集合差异 | `buildConfig.templates` / `buildConfig.fileRules` / `agentOverrides` | 保持纯静态；`fileRules` 须核对最终引用闭包 |
| 复用同插件静态片段与共享目录（无配置依赖） | `buildConfig.skillIncludes` + `buildConfig.skillRuntimeFiles[].sourceDir` | 构建期静态展开 `aw.include:<id>`，零运行时渲染与漂移，派生 `aw.skill-static-assembly.v1`（见 `aw dev guide build-sharing --json`） |
| 复用同源上游按配置/平台生成的文本片段 | 消费方 `fragments` + 提供方 `fragmentProviders`（`aw.artifact-fragments.v1`） | **消费方零 JS renderer**；自动纳入配置影响分析、只读漂移检测与 Portable 导出 |
| 配置或平台能力决定组件类别、数量、名称或需动态 `runtimeConfig` | `artifacts` + `scripts.artifacts.render`（Context v3 / Plan v3） | 自动派生 `aw.platform-render-context.v3` + `aw.platform-components.v3` |

## 跨插件运行时片段（`fragments` / `fragmentProviders`）

- **提供方**：在 Manifest 声明 `fragmentProviders.<name>: { providerConfigKeys?: string[] }` 及 `scripts.fragments.render`（只读 Node 入口，可选 `timeoutMs`），派生 `aw.artifact-fragments.v1`。脚本从 stdin 读取 JSON（`{ schemaVersion: 1, platform, scope, platformCapabilities, consumer, providerPlugin, providerConfig: { values }, requests: [{ id, provider, configValues, params? }] }`），向 stdout 输出 `{ "schemaVersion": 1, "fragments": { "<id>": { "text": "..." } } }`（键集须与 `requests[].id` 严格一致，单片段 `<= 256 KiB`、总 stdout `<= 4 MiB`，严禁嵌套 `aw.fragment` 占位符或泄露敏感值）。
- **消费方**：在 `dependencies` 声明同源直接依赖，并在 Manifest 声明 `fragments.<slot>: { plugin, provider, configKeys?, params? }`（消费方无需任何 JS 脚本）；在非 author-only Skill Markdown 正文（**严禁写入 `SKILL.md` YAML frontmatter**）或 `InstructionContent.content` 中以双花括号包裹 `aw.fragment:<slot>` 引用。
- **Fail-Closed 规则**：未声明槽位、残缺语法或提供方缺失一律在校验/物化阶段失败，绝不发布残留占位符。讲解该语法时把双花括号与标识分开写。

## 完整动态组件 Renderer（Context v3 / Plan v3）

- **声明**：Manifest 的 `artifacts` 声明 `configKeys`（完整刷新集合，不预枚举动态 ID）及可选 `sourceDirs`、`runtimeImports`、`scopes`；`scripts.artifacts.render` 指向 Node 入口（同一脚本可按 `surface` 同时服务 `agent-plugin` 与 `managed-commands`）。
- **输入与批次隔离**：从 `AW_PLUGIN_CONTEXT` 文件读取 `PlatformRenderContextV3`（`schemaVersion: 3, surface: "agent-plugin"`）。每个 render unit 按 **Skill / 非 Skill** 拆批执行：
  - Skill 批次仅收到非敏感配置与校验依赖；非 Skill 批次禁止输出 Skill；`allowedOutputKinds` 交集为空时不调用。
  - `changedConfigKeys` 仅供优化，每批仍必须返回该批**完整组件集合**；`previousComponents` 仅含本批 `{ id, kind, name }` 身份，不含内容或宿主路径。
  - `resources` 为已核验只读入口，严禁拼接 sibling 源目录；`HOME`/`AW_HOME`/`XDG` 临时根是输入隔离而非 OS 沙箱。
- **完整输出（Plan v3）**：stdout 仅输出单个 JSON `{ "version": 3, "components": [], "omitted": [], "unmet": [] }`（三数组必填，stdout 上限 16 MiB，诊断写 stderr 上限 64 KiB，严禁泄露敏感值原值及 JSON 转义形式）：
  - `components[]`：跨类别与静态组件全局唯一 `id`（`command-routes` 为保留 ID）、逻辑 `name`、`kind`、`content`（Skill 文件映射为 `{ text }` 或 `{ source: { kind: "bundle" | "runtime-import", ... } }`，必须含合法 `SKILL.md`，不覆盖 AW 保留文件）。需要实际同包 Agent 调用名时使用 `context.agentNaming`；动态 Skill 使用 Agent 占位符须显式声明 `aw.skill-agent-placeholder.v1`；需要安装期非敏感配置快照的动态 Skill 组件声明 `runtimeConfig.keys` 并显式声明 `aw.installed-runtime-config.v2`（受目标平台 `skill.runtime-config` 能力约束，注入文件与异步读取合同见 `aw dev guide config --json`）。
  - `omitted[]`（`reason: "not-offered" | "config-disabled"`）：表达作者有意省略（省略 Agent 且逻辑名不同于 `id` 时填 `name`），**动态 `omitted` 不能关闭静态组件**。
  - `unmet[]`：表达仍期望交付但缺能力/配置/依赖，保留精确 `requiredFeatures: [{ feature, values? }]` 与 `reasonCode`（Instruction 按可拆分 `coverage` 交付部分时填 `componentId` 关联缺口）。
- **失败与撤回语义**：进程报错、超时或输出非法绝不视为“空集合”，必须保留旧产物；仅当返回合法空集合且经 Review 确认后，才安全撤回旧输出。

## 多平台验证与 Portable 导出

```sh
aw dev review prepare plugins/demo --platform codex --scope user --out ./tmp-review --json
aw dev skill export team/demo --platform generic --scope user --out ./tmp-export --json
```

注意两条命令的参数语义不同：`aw dev review prepare` 接收插件源码目录路径（如 `plugins/demo`），按本机安装语义验证目标（`skill.managed-commands` 为 `supported`，`--platform generic` 允许展开 `aw.command`）；而 `aw dev skill export` 接收本地 Active Catalog 插件 ID（`<source/plugin>`，如 `team/demo`），面向无 `aw` 环境的独立便携导出（`skill.managed-commands` 为 `unsupported`，静态 `aw.command` 报 `commandReferenceInvalid`，动态/片段消费方按该能力降级为纯原生输出），且目标插件须声明支持该平台（默认脚手架仅含 `codex`、`claude`，验证 `generic` 前先在 manifest 移除或扩展 `platforms`）。逐目标核对最终组件集合、调用元数据、命令/资源闭包与 `unmet` 缺口；一个 Native 平台通过不能替代另一平台或 `generic` 导出验证。
