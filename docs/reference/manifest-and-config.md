# Plugin Manifest 与配置声明合同

本文件面向插件作者与自动化消费者，定义 Plugin Manifest v4、Config Definition v5、Config Store v6 的字段、校验、引用和版本语义。动态组件和渲染权限见[插件运行时合同](plugin-runtime.md)，内部存储见[状态与配置](../maintainers/architecture/config-and-status.md#41-store-v6-物理持久化-envelope-规范)。

## 1. 独立版本体系与查询入口

AW 各模块采用独立版本演进，不要将不同合同的版本号混淆或联动升级：

| 合同对象 | 当前版本 | 作用 |
| --- | --- | --- |
| Plugin Manifest | `schemaVersion: 4` | 插件源码元数据与声明入口结构 |
| Platform Render Context | `schemaVersion: 3` | 动态生成器的输入、稳定平台能力及 Agent 命名 |
| Platform Capabilities | `schemaVersion: 3` | 平台标准交付与特性映射 |
| Platform Component Plan | `version: 3` | 五类平台组件的完整动态期望集合 |
| Config Definition | `schemaVersion: 5` | Manifest 内的配置声明、引用、校验与展示定义 |
| Config Store | `schemaVersion: 6` | 用户配置持久化存储 Envelope 格式 |
| Runtime Config | `schemaVersion: 2` | 运行时产物内生效配置注入与读取合同 |
| Catalog Snapshot | `schemaVersion: 7` | Catalog 聚合与分发快照格式 |

CLI 结果使用[统一外壳](cli.md)，业务字段位于 `data`。字段定义、约束和接受值可通过已安装的 CLI 查询获取，无需缓存静态字段表：

```bash
aw dev guide --list --json
aw dev plugin capabilities --surface manifest --json
aw dev plugin capabilities --surface config --json
```

公开 JSON Schema 位于 `packages/plugin-core/schemas/plugin-manifest-v4.json`，并随 Core 包分发。规范对象拒绝未知字段，明确允许的字典除外。Manifest 不接受 `$schema`。Core 类型、作者 registry、CLI 查询和生成器使用同一合同；AW 运行能力与 Agent 平台组件能力是不同集合。

仅需严格 SemVer 解析、比较和错误类型的 Node 消费者可使用 `@lesliechan721/aw-plugin-core/semver`，避免加载完整 Manifest 校验模块。原包根入口和 `/manifest` 继续导出同一实现。

---

## 2. Plugin Manifest v4 合同

插件权威源码根目录为 `<workspace>/plugins/<plugin-name>/`，其源码真值必须位于 `.agents-plugin/plugin.json`。

### 2.1 顶级字段与基本结构

```json
{
  "schemaVersion": 4,
  "name": "example-plugin",
  "version": "0.1.0",
  "description": "插件功能简述",
  "platforms": ["codex", "claude"],
  "marketplace": {
    "category": "workflow",
    "tags": ["example"],
    "strict": true,
    "policy": {
      "installation": "AVAILABLE",
      "authentication": "ON_INSTALL"
    }
  },
  "skills": "./skills",
  "requires": {
    "aw": {
      "capabilities": [
        "aw.plugin-recovery.v3",
        "aw.plugin-config.v5"
      ]
    }
  },
  "dependencies": ["other-plugin"],
  "config": {
    "schemaVersion": 5,
    "fields": {}
  }
}
```

其他可选顶级字段包括：

- `mcpServers`：插件相对 JSON 文件，顶层为 `{ "mcpServers": { "名称": 定义 } }`。
- `extensions`：下文的静态 Agents、Hooks、Instructions 和调用权限。
- `artifacts`：动态 renderer 的配置、资源和 scope 权限，完整字段见[运行时](plugin-runtime.md#3-动态-renderer-与-platformcomponentplan-合同)。
- `fragmentProviders`、`fragments`：跨插件文本片段提供方声明与消费方槽位绑定（要求 `aw.artifact-fragments.v1`），完整字段与运行边界见[运行时](plugin-runtime.md#36-跨插件片段提供方与渲染合同)。
- `scripts`：声明 `artifacts.render`、`fragments.render`、`config.suggestions`、`helpers`、`node`、`tests` 的 Node 脚本入口。
- `buildConfig`：保留 `cacheable`、`templates`、`fileRules`、`runtimeExports`、`buildImports`、`skillRuntimeFiles`、`generatedSkillRuntimeFiles`、`skillIncludes`；资源合同见[运行时](plugin-runtime.md#1-资源声明与构建引入)。
- `interface`：展示元数据；`i18n`：插件多语言声明（见[插件多语言](#插件多语言i18n)）；`config`：本文件的 Config Definition v5。
- `command`：按来源和插件发布的共享命令包，支持静态或动态路由和按平台的运行配置快照，见[托管命令](managed-commands.md)。
- `nativeTools`：带 `definitions` 和 `consumers` 的原生协议要求，见[原生工具](native-tools.md)。

- `schemaVersion`：必须显式为整数 `4`，其他版本拒绝读取。
- `kind`：可选插件类型，`"host"`（缺省）或 `"command"`（独立无宿主、User-only 命令插件）。`"command"` 必填 `command`，自动派生 `aw.command-plugin.v1` 与 `aw.managed-commands.v3`，禁止声明 `platforms`、`command.platforms`、`skills`、`mcpServers`、`extensions`、`artifacts`、`fragmentProviders`、`fragments`、`buildConfig.skillRuntimeFiles`、`buildConfig.generatedSkillRuntimeFiles`、`buildConfig.skillIncludes`、`config.platforms`、任意 `platformOnly: true` 及 `command.runtimeConfig.scope: "platform"`；且不写入任何 Codex/Claude/Copilot 宿主 marketplace，在 Catalog v7 entry 中投影 `kind: "command"`。
- `name`：插件名称，符合 `^[a-z0-9]+(?:-[a-z0-9]+)*$` 规范。
- `version`：单插件稳定语义版本（SemVer）。由作者或发布流程维护，仅标识 artifact 版本，不代表 AW capability。
- `description`：插件功能简要描述文本。
- `platforms`：无重复的目标 ID 数组：`codex`、`claude`、`antigravity`、`opencode`、`pi`、`copilot`、`grok`、`generic`。省略或 `[]` 允许全部八个 target。该字段限定作者允许范围，不证明客户端或五类组件可运行。
- `marketplace`：必填对象，声明市场分类、标签与策略：
  - `category`：市场分类标识（必填非空字符串）。推荐使用 `workflow`（研发工作流）、`agents`（多代理协作）、`design-content`（界面设计与内容）、`authoring`（技能与插件创作）、`evaluation`（评测与质量）或 `utilities`（工具与命令）。`aw dev plugin validate` 对非标准写法给出建议，仍接受旧值。分组时忽略首尾空白和大小写，外部 Catalog 条目缺失品类、值为空白或无法匹配时归入 `other`（其他）。
  - `tags`：标签字符串数组。
  - `strict`：布尔值，是否启用严格策略模式。
  - `policy`：包含 `installation` 与 `authentication` 枚举。
- `skills`：插件相对目录路径字符串，指向 Skill 集合所在的目录，规范目录固定为 `"./skills"`（不是可任选目录）。注意 `skills` 是路径字符串，严禁书写为对象。
- `requires.aw.capabilities`：声明插件生产行为所必需的 AW 能力标识集合。仅声明实际依赖的能力，不要用 CLI 版本字符串替代：
  - `aw.plugin-recovery.v3`：插件生产内容依赖当前 `target {list,set,exclude,include}` 或 `plugin {list,show,install,remove,status,sync}` 行为时声明。调用方按[插件恢复业务数据 v3](cli.md#插件恢复业务数据-v3)读取状态与生命周期业务载荷。
  - `aw.cli-output.v2`：脚本读取统一 CLI JSON 外壳时声明。消费者按顶层 `schemaVersion: 2` 读取响应。参见[统一结果结构](cli.md#2-统一结果结构)。
  - `aw.cli-dry-run.v1`：脚本或 Skill 依赖 CLI 的 `--dry-run` 只读预检时声明。
  - `aw.cli-progress.v1`：消费 `--progress-jsonl` 输出的阶段与逐目标进度时声明。
  - `aw.network-proxy.v1`：依赖 AW 网络代理策略时声明。
  - `aw.plugin-category.v1`：依赖标准品类解析时声明。
  - `aw.plugin-config-multilayer-patch.v1`：使用 `layers` 一次提交多个配置层时声明。
  - `aw.plugin-config-patch.v1`：脚本或 Skill 调用 `aw plugin config patch --value-stdin` 执行单层批量配置写入时声明。
  - `aw.plugin-i18n.v1`：声明顶层 `i18n` 多语言词典时自动派生；在 Catalog 构建期由 `getCatalogBuildCapabilities` 上提至 Catalog Header 能力集合。
  - `aw.plugin-config.v5`：使用 Config Definition v5 时声明。
  - `aw.plugin-config-set.v1`：使用有序规范化的有限标量集合字段（`type: "set"`）时派生要求。
  - `aw.plugin-config-set-suggestions.v1`：在 `type: "set"` 字段/属性上声明 `suggestions`，或复合对象 `suggestions.targets` 包含 `set` 属性时派生要求。
  - `aw.plugin-config-unique-by.v1`：使用对象数组唯一键声明时派生要求。
  - `aw.plugin-config-value-ref.v1`：使用本地值引用时派生要求。
  - `aw.plugin-config-cross-plugin-value-ref.v1`：使用跨插件值引用时派生要求。
  - `aw.plugin-config-suggestions.v2`：使用动态建议字段或提供建议脚本时派生要求。
  - `aw.plugin-config-platform-only.v1`：顶层字段要求按平台配置时派生。
  - `aw.plugin-config-platform-only.v2`：固定对象或顶层对象数组项内的标量属性声明 `platformOnly: true` 时派生，含变体属性与属性位引用覆写。
  - `aw.plugin-config-platform-only.v3`：内层固定对象数组项的标量属性声明 `platformOnly`（包括 `true` 与 `false`）时派生，含变体属性与属性位引用覆写。
  - `aw.plugin-config-platform-only.v4`：对象属性或内层对象数组项的 `type: "set"` / 标量 `array` 属性声明 `platformOnly` 时派生，含变体属性与属性位引用覆写。
  - `aw.plugin-config-nested-object-variants.v1`：内层固定对象数组项声明 `variants` 时派生。
  - `aw.plugin-config-nested-object-suggestions.v1`：内层固定对象数组项声明复合 `suggestions` 时派生，含 `items.$ref` 覆写。
  - `aw.plugin-config-clears-on-change.v1`：标量属性或可复用定义声明关联清理时派生。
  - `aw.plugin-config-ref-override.v1`：引用位覆写 `platformOnly` 或 `suggestions`（含对象级部分 `{ hint?, title?, description? }` 补丁）时派生。
  - `aw.plugin-config-cross-plugin-ref.v1`：使用跨插件配置定义或摘要 `$ref`（`<pluginName>#/config/definitions/<Name>` 或 `<pluginName>#/config/presentation/summaries/<Name>`）时派生。
  - `aw.plugin-config-summary.v1`：使用配置摘要展示时派生要求。
  - `aw.plugin-config-summary.v2`：v5 的 `join` 摘要启用 `omitMissing: true` 时与 v1 一并派生。
  - `aw.plugin-config-summary.v3`：v5 的 `fieldViews.<field>.propertyViews` 或 `join` 摘要的 `format: "count"`（可用于 `array` 与 `set`）与 v1（及所需 v2）一并派生。
  - `aw.plugin-config-summary.v4`：v5 的 `join` 摘要使用 `format: "list"`（可用于 `set` 与标量 `array`）时派生。
  - `aw.plugin-config-array.v1`：使用数组配置字段时派生要求。
  - `aw.platform-components.v3`、`aw.platform-render-context.v3`：声明 artifacts 时派生。
  - `aw.artifact-fragments.v1`：声明 `fragmentProviders`、`scripts.fragments.render` 或 `fragments` 跨插件文本片段绑定时派生。
  - `aw.skill-static-assembly.v1`：声明 `buildConfig.skillIncludes`、`buildConfig.skillRuntimeFiles[].sourceDir`，或将 `skillRuntimeFiles[].target` / `generatedSkillRuntimeFiles[].target` 指向 `references/`、`assets/`、`scripts/` 以外的非保留路径时派生。
  - `aw.skill-agent-placeholder.v1`：静态或构建后 Skill Markdown 引用同包 Agent 时派生；动态 renderer 生成该占位符时显式声明。详见[Skill 引用同包 Agent](#skill-agent-placeholder)。
  - `aw.command-plugin.v1`：声明 `kind: "command"` 独立命令插件时派生。
  - `aw.managed-commands.v3`：声明 `command`、结构化命令权限或调用托管命令 CLI 时派生。
  - `aw.managed-commands-generic.v1`：宿主插件的有效 `command.platforms` 含 `generic` 时派生，供本机通用目标安装共享命令包（含 `scope: "common"` 与 `scope: "platform"` 平台级快照）。见[托管命令](managed-commands.md)。
  - `aw.installed-runtime-config.v2`：使用运行时配置读取时声明。
- `dependencies`：同 Catalog 来源内的运行时依赖插件名称数组（仅写裸插件名，不得包含来源前缀）。依赖图必须无环：`kind: "host"` 可依赖同源 `host`（依赖平台支持集合须覆盖当前插件）或 `command` 插件（绑定到无平台 User 命令提供者节点）；`kind: "command"` 仅允许依赖同源 `kind: "command"` 插件，依赖 `host` 在校验期拒绝。运行时按目标平台和已观察到的提供位置逐边绑定，同一提供者的下游依赖在该提供者范围内解析。配置或安装的影响见[依赖与部分成功](../maintainers/architecture/lifecycle.md#依赖与部分成功)。

### 2.2 路径与节点安全约束

- `agentGuide` 是 host 和 `kind: "command"` 可选的顶层字段。使用规范的 POSIX 相对路径 `./docs/<relative>.md`，例如 `./docs/agent-guide.md`。路径各段大小写必须与磁盘文件或目录完全一致。文件及父目录禁止符号链接，路径各段不得使用系统元数据名称或进入 Catalog `sourceIdentity` 排除集。正文须为非空有效 UTF-8 Markdown，至多 65536 字节。打包保留原始字节和相对路径，内容变化会令既有开发快照变为 stale。声明 `agentGuide` 自动派生 `aw.plugin-agent-guide.v1`；仅当 Catalog 中至少有一个插件实际声明了 `agentGuide` 字段（Manifest v4 新增顶层字段）时，Catalog 快照头才宣告 `aw.plugin-agent-guide.v1`（因旧版 CLI 的严格 schema 会拒解析新顶层字段），此时读取该快照需要支持此能力的 CLI。若 Catalog 中无任何插件声明 `agentGuide`（例如仅含显式依赖 `aw.plugin-agent-guide.v1` 调用 `aw plugin guide` 的 `aw-help`），Catalog 快照头不提升该能力，不影响旧版 CLI 同步与安装同源其他存量插件。可通过 [`aw plugin guide`](cli.md#离线指南) 读取 Active 快照中的版本。
- 所有 source 路径必须位于插件源码根目录内，严禁以相对路径或符号链接逃逸到插件根外。
- 严禁源码文件或依赖路径进入任意深度的 `.git/` 或 `node_modules/` 目录。
- 源码树内不得包含符号链接或特殊文件节点。

<a id="插件多语言i18n"></a>
### 2.2.1 插件多语言（`i18n` 与 `PluginLocaleBundleV1`）

`host` 与 `kind: "command"` 插件均可在 Manifest v4 顶层声明可选 `i18n` 字段，为插件展示元数据与 Config Definition v5 展示文本提供多语言词典（不翻译 `skills/**/*.md`、`README.md`、`agentGuide` 或动态提示词模板正文）：

```json
{
  "i18n": {
    "defaultLocale": "zh-CN",
    "locales": ["zh-CN", "en"]
  }
}
```

- **顶层声明**：
  - `defaultLocale`：声明源 `plugin.json` 原始展示文本的自然语言标签（用于决定未译/缺译时的原文回退提示语种）。
  - `locales`：非空、无重复的规范 BCP-47 短标签数组（`/^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?$/`，例如 `"zh-CN"`、`"en"`）；每个标签固定映射到相对路径 `./.agents-plugin/i18n/<locale>.json`，不在 manifest 中重复声明文件路径。
- **能力与向前兼容边界**：声明 `i18n` 自动派生 `aw.plugin-i18n.v1`，并由 Catalog 构建器上提至 Catalog Header 能力集合；**不向 `CatalogManifestV7Entry` 增加未知字段**，确保旧版 CLI 通过能力闸门返回清晰的不支持诊断。
- **伴生词典结构（`PluginLocaleBundleV1`）**：每个 `./.agents-plugin/i18n/<locale>.json` 必须为有效 UTF-8 普通文件（禁 symlink、禁路径越界、单文件 `<= 256 KiB`、禁重复键、拒绝未知字段与空字符串译文），顶层结构如下：
  - `schemaVersion`: 必须为 `1`。
  - `plugin?`: `{ displayName?, shortDescription?, description? }`。
  - `config?`: 继承公共层 `{ groups?, fields?, summaries? }`，并支持 `definitions?`（供本插件与跨插件 `$ref` 展开合并）与 `platforms?`（按目标平台的 `groups`/`fields`/`summaries` 覆盖）。
  - `ConfigNodeTranslation` 允许 `title`、`description`、`suggestions: { title?, description? }`、`presets: Record<presetId, { title?, description? }>`、`properties`、`variants: { cases?: Record<caseKey, { properties? }>, otherwise?: { properties? } }` 与 `items`。
  - **严格禁止翻译逻辑字段**：禁止将 `suggestions.hint`、`value`、`id`、配置键名、枚举常量或命令名写入词典；`aw dev plugin validate` 与打包阶段严格拒绝孤儿键（未命中源 manifest 真实字段/定义/平台分支/变体/预设路径的键）和非法逻辑键。
- **构建期自包含合并与摘要绑定**：构建器在展开跨插件 `$ref`（`definitions` 与 `summaries`）的同一阶段，将同源提供方译文与消费方局部覆写译文合并写入目标插件 bundle 的 `./.agents-plugin/i18n/<locale>.json`（提供方仍保留自身 `definitions` 译文）；因 `contentDigest` 覆盖 bundle 全文件，仅修改译文必导致 `contentDigest` 变化。
- **运行时回退与术语规范**：`aw plugin list/show/config schema --locale <tag>` 逐项按 `requestedLocale → 语言主标签 → plugin.json 原文` 回退，返回 `i18n: { requestedLocale, resolvedLocale, defaultLocale, fallbackUsed }`；已声明词典缺失或损坏时 fail-open 回退原文并发出非阻塞 `pluginLocaleUnavailable` 警告。译文术语与后果区分词须遵循唯一真值表[用户术语表](../maintainers/architecture/web-ui.md#用户术语表)（仓外发布产物同步见 `aw dev guide plugin-basics --json` 与 `aw dev guide config --json`）。
- **默认值语言中性原则**：manifest 的 `default` 值应避免写入仅限单一自然语言的说明句子，以免跨语言切换时在界面默认配置中泄露硬编码单语文本。

### 2.3 五类组件与静态扩展

组件类别固定为 `skill | mcp | agent | hook | instruction`。Skills 是按需任务方法，Agents 必须有实际独立执行上下文，Hooks 是宿主事件，Instructions 是持续上下文或规则。托管 shell 命令不属于宿主 Hooks 或独立 slash commands。Skill 的显式调用可以由宿主显示为 slash 入口，仍须保留调用、自动调用和可见性控制。

插件作者决定各平台提供的内容、替代方案及有意省略的项。使用下述 `agentOverrides` 调整支持覆盖的静态条目，或由 [renderer](plugin-runtime.md#3-动态-renderer-与-platformcomponentplan-合同) 按平台提供完整声明。例如，作者可以为 `generic` 提供无需原生子代理的 Skill 正文。AW 按平台的标准映射交付能够保留声明含义的组件，并逐项报告不能交付的原因。原始声明仍可在对应来源和插件版本中查阅。

```ts
type FeatureRequirement = { feature: string; values?: string[] };
type InstructionAudience = 'main' | 'plugin-agents' | 'other-agents';
type AgentContent = {
  description: string; prompt: string; model?: string; tools?: string[];
  promptMode?: 'host-default' | 'append' | 'replace';
};
type InstructionContent = {
  title: string; content: string; paths?: string[];
  coverage: InstructionAudience[];
};
```

`extensions` 的静态入口为：

| 字段 | 条目形状 |
| --- | --- |
| `agents` | `{ name, description, prompt, model?, tools?, promptMode?, agentOverrides? }` |
| `instructions` | `{ name, title, content, paths?, coverage, agentOverrides? }` |
| `hooks` | `{ id, event, feedback, matcher?, command?, requires?, agentOverrides? }` |
| `nativeHooks` | 平台 ID 到 `{ id, event, feedback, matcher?, command, requires? }[]` 的映射 |
| `permissions` | 保留 allow/ask/deny、托管命令的 `argsPrefix` 声明及 Claude sandbox 策略，见[命令权限](managed-commands.md#skill-引用与宿主权限) |

公共 Hook 的 `event` 为 `before_tool | after_tool | session_start`，`feedback` 必填，为 `notify | context | block`。应用 override 后必须有 `command`。原生事件只接受该平台 registry 登记的事件和反馈合同；已映射但无响应协议的事件仅允许 notify，generic 不支持 Hooks。两种 Hook 的 `requires` 都是 `FeatureRequirement[]`。通知不等于阻断，不得丢弃必需反馈后报告成功。

`agentOverrides` 是平台 ID 到字段覆盖或 `null` 的映射。`null` 表示本平台有意不提供；未指定沿用公共条目，数组整体替换，不递归合并任意宿主配置，不允许覆盖稳定 `id`。权限 override 仍只接受明确支持的策略字段，平台键合法不等于平台执行了该策略。

Agent 未提供 `model` 或 `tools` 时使用实际消费者默认。`tools: []` 明确要求无工具。`promptMode` 缺省 `host-default`，其实际组合语义由固定平台 profile 说明。指定模型、工具限制或 append/replace 时必须有等价映射。若 `features["agent.model"].values` 提供有限白名单，model 必须命中（Antigravity 为 `inherit`、`flash_lite`、`flash`、`pro`）；任意精确模型 ID 不能替代宿主档位。缺少必要映射会跳过该执行入口，例如无法表达 `tools: []` 时跳过角色，继续安装同包的独立组件。Pi 的角色交付和执行扩展见[平台架构](../maintainers/architecture/platforms.md#2-原生包正文与-lifecycle-路由)。

Instructions 的 `coverage` 必填且非空，正文直接注入；`paths` 有值时还要求路径匹配能力。只支持部分 audience 时，仅投影支持部分，并以原组件 ID 关联具体缺失 audience。模型、工具权限和 Hook 阻断不属于可分离语义。

静态 ID 固定为 `skill:<目录名>`、`mcp:<server key>`、`agent:<公共 name>`、`instruction:<公共 name>`、`hook:<id>`、`native-hook:<platform>:<id>`。override 改显示名不改 ID。静态与动态 ID 跨类别共同查重，映射后的宿主名称也须无冲突。

<a id="skill-agent-placeholder"></a>

**Skill 引用同包 Agent。** 用双花括号包围 `aw.agent:<name>` 表示受控占位符，name 非空、无空白、换行、控制字符或右花括号，并可归一化为合法组件名。静态引用匹配稳定公共名（`agent:<公共 name>` 的后缀）；`agentOverrides.<platform>.name` 只改变实际调用名。动态引用匹配组件逻辑 name。引用键按 Core 的 `nativeComponentName` 归一化匹配。不能归一化的公共名不能被占位符引用；若其实际平台名合法，独立 Agent 仍可交付，且继续接受投影名和重名校验。动态省略或 unmet 条目无 name 时，去掉可选 `agent:` 前缀的 id 仅在可归一化为引用键时参与匹配。

- 扫描所有非 author-only Skill Markdown（包括 SKILL.md、references、README 和代码块）。残缺或非法语法报 `agentReferenceInvalid`。禁止在 SKILL.md frontmatter 的 name 字段使用占位符；其他字符串字段按合法 YAML 引号直接书写占位符，不用 YAML 转义拼出标识。教学文档应分开写标识和花括号。
- 需求解析对静态引用自动派生 `aw.skill-agent-placeholder.v1`；构建完成模板、文件选择与 runtime files 注入后补扫所有平台 Skill，能力要求写入 bundle manifest 和 requirements receipt。动态 renderer 生成含占位符的 Skill 时，源码 Manifest 须显式声明此能力。
- 纯静态插件在作者校验/build 阶段拒绝未声明 Agent 或目标平台有意省略的角色（`agentOverrides.<platform>: null`）。混合插件对静态表外名称延迟至静态与动态组件合并后核验，命中静态省略角色仍拒绝。实际绑定、能力缺口和导出规则见[运行时合同](plugin-runtime.md#skill-agent-reference)。

MCP 定义必须明确 `type`：`stdio` 使用 `command`、可选 `args/env`；`http | sse` 使用 `url`、可选 `headers`。两种字段不得混用。宿主变量引用只按已核验语法投影，不把敏感配置原值写入包。

作者不提供宿主安装器、绝对输出路径、原生注册 ID 或任意原生 Manifest 透传。独立 slash commands、Apps、Output Styles、LSP、userConfig、channels、`buildConfig.manifestOverrides` 不是合法作者入口。动态字段、能力 ID/取值和校验见[运行时合同](plugin-runtime.md#3-动态-renderer-与-platformcomponentplan-合同)。

---

## 3. Config Definition v5 合同

在 Manifest 的 `config` 块中声明，必须指定 `schemaVersion: 5`。

### 3.1 组织模型、顶层公共定义与平台覆盖

必须明确区分**Manifest 中的公共配置声明**与**Store 中的 `common` 配置层（Layer）**：
- 在 Manifest 的 `config` 声明中，公共定义位于 `config` 顶层（即 `config.definitions`、`config.fields`、`config.presentation`），**没有 `common` 容器键**；平台特定分支位于 `config.platforms.<target>`。
- 在用户持久存储的 Store v6 Envelope 中，`common` 是跨平台共享配置值的键名，二者层级不同，不得混淆。

```json
{
  "schemaVersion": 5,
  "definitions": {
    "profile": {
      "type": "object",
      "properties": {
        "model": { "type": "string", "required": true }
      },
      "additionalProperties": false
    }
  },
  "fields": {
    "agent": {
      "$ref": "#/config/definitions/profile",
      "default": { "model": "local" }
    }
  },
  "presentation": {
    "summaries": {
      "model": {
        "kind": "join",
        "parts": [{ "path": "/model" }],
        "separator": "/",
        "missing": "未设置"
      }
    },
    "fieldViews": {
      "agent": {
        "summary": "model"
      }
    }
  },
  "platforms": {
    "codex": {
      "fields": {
        "agent": {
          "$ref": "#/config/definitions/profile",
          "default": { "model": "gpt-5-codex" }
        }
      }
    }
  }
}
```

- **编译与展开顺序**：平台分支按名称替换公共的完整 `definitions`、顶层 `fields`，并可选替换整份 `presentation`，最后统一展开 `$ref`。平台覆盖不能通过预先规范化公共定义来绕过限制。
- **默认值继承规则**：平台分支中替换的字段若未显式声明 `default`，**绝不继承**公共字段声明的 `default`。
- **安全约束不可削弱**：平台分支只能强化而不能削弱安全限制（例如不得将公共声明的 sensitive 字段在平台分支降级为非敏感字段）。
- **有效值解析顺序（Effective Value Resolution）**：
  - 共享字段的生效配置解析顺序为 `defaults(compileSchema(P)) < common < platforms[P]`，严格按顶层键的存在性整体覆盖。
  - 顶层字段可声明 `platformOnly: true`。各平台继承其字段定义，公共配置页隐藏该字段及空分组。它与仅在平台分支声明的字段都只读取该平台的覆盖和默认值。旧 `common` 值不能满足平台必填要求。平台分支须保留基线的 `platformOnly: true`，共享命令的 `refreshKeys` 只可引用公共字段。
  - v5 的固定对象与两层固定对象数组项可以在标量属性、有限标量集合（`type: "set"`）或标量数组属性上声明 `platformOnly: true`，包括变体分支和属性位 `$ref` 覆写（叶级 `set`/标量数组派生 `aw.plugin-config-platform-only.v4`）。判别属性、`uniqueBy` 键位及对象数组项本身不能设为平台专属，字典值也不支持该声明。公共视图递归移除各对象当前分支的平台专属属性，写入这些属性返回 `platformOnlyProperty`。公共字段的默认值和 presets 也须符合公共视图，包括内层对象数组的元素。
  - `false`、`0`、空字符串 `""` 以及空数组 `[]` 是**实际有效值**，不能视为空或未设置。
  - 项目目录仅提供读取与 apply 的上下文，AW 不存在项目级配置持久化层（所有配置均持久化在用户 Store v6 中）。
  - 无效的高层覆盖不能降级运行；若删除或 unset 平台覆盖后暴露了无效的公共 `common` 配置，系统判定为配置无效（`invalidConfig`），**严禁用 schema 默认值静默替代**。
  - 结构损坏的 Store 必须进行整层 reset。

### 3.2 定义复用、本地与跨插件 `$ref`

- `definitions`：用于复用对象或字段形状。
- 本地 `$ref` 语法：指向本地定义的 JSON Pointer，格式固定为 `#/config/definitions/<Name>`。
- 跨插件 `$ref` 语法（要求 `aw.plugin-config-cross-plugin-ref.v1`）：仅 v5 支持，格式为 `<pluginName>#/config/definitions/<Name>`（用于字段、属性或数组项）与 `<pluginName>#/config/presentation/summaries/<Name>`（用于 `presentation.summaries` 条目）。`<pluginName>` 必须是当前插件 `dependencies` 中显式声明的同源直接依赖裸名，严禁自引用、路径形式或传递跨插件 `$ref`；仅可引用提供方顶层公共 `config.definitions` / `config.presentation.summaries`，并在 Catalog 构建时按依赖拓扑序展开为自包含 bundle manifest（同时把提供方内部本地 `valueRef`/`suggestions` 自动补齐为显式 `plugin: <provider>`）。
- 安全命名：定义名称必须符合合法标识符规范，严格拒绝 `__proto__`、`constructor`、`prototype`。
- 引用覆盖规则：v3/v4 允许覆盖 `title`、`description`、`default`、`required`。v5 另允许覆盖 `platformOnly`、`suggestions`；对象级 `$ref`（含对象数组 `items.$ref`）除完整替换 `suggestions` 外，还支持部分补丁覆盖 `{ hint?, title?, description? }`（至少包含其一，其余键继承被引用对象的 `suggestions`）。展开后仍按所在位置校验。打包时把源码引用与被展开外部定义所需的能力一并固化到 `requires.aw.capabilities`。
- 子属性约束：子属性可引用非敏感标量、集合（`set`）或标量数组定义，但不能声明 `default`；动态 KV 子属性不能声明 `required`。
- 限制指标：
  - 最多声明 64 个 definitions。
  - 最多声明 256 个顶层 fields。
  - 最多允许 8 次引用跳转（包含嵌套对象属性内的引用计数）。
  - 未使用的坏定义、循环引用或未知引用均直接拒绝。
  - 编译后删除 definitions 和引用，保留 schemaVersion 与 presentation，值校验和消费展开后的字段。

### 3.3 支持的字段类型与约束

支持以下基础类型：`string`、`number`、`boolean`、有限标量集合 `set`、固定结构 `object`、动态 `KV object`（带 `additionalProperties`）、以及受约束的 `array`。

#### 有限标量集合（`type: "set"`）规范

Config v5 支持 `type: "set"`（派生 `aw.plugin-config-set.v1`）表达无序、去重的有限标量值集合（如多选能力档位 `tiers` 或推理强度子集 `efforts`），底层 JSON 存储仍为数组：
- `items` 可选（省略时默认为 `{ "type": "string", "validation": { "minLength": 1 } }`），限非敏感标量（`string`、`number`、`boolean`），可声明元素级 `choices`（含 `allowCustom` 与 `presets`）与 `validation`；字段自身不声明 `choices` 或 `uniqueItems`（去重由类型语义保证）。
- `validation` 支持 `minItems` 与 `maxItems`（上限 128 项，序列化容量上限 256 KiB）。
- **确定性规范化**：读取、保存、预设匹配、dirty 比较与 Review diff 前统一通过 `canonicalizePluginConfigValueForSchema` 去重并排序（先按 `items.choices.presets` 声明序，自定义值其后按规范类型序）；JSON 写入重复元素（如 `["high", "high"]`）在校验时直接拒绝，绝不静默丢弃。
- **CLI 限制**：`aw plugin config set` 在 `type: "set"` 字段上拒绝 `--preset`，须通过 `--value-json`（或 `--value-stdin`）提交数组值。

#### 对象类型（Object）规范

`object` 必须在两种互斥模式中选择一种，严禁混用：
- **固定结构对象（Fixed Object）**：必须声明 `properties`，且 `additionalProperties` 省略或必须为 `false`。固定子属性使用 `required: true` 表示必填；所有子属性均不能声明 `default`。
- **键值字典对象（KV Object）**：严禁声明 `properties`，且必须用一个标量子 schema 声明 `additionalProperties`。KV 子属性严禁声明 `required`，也不能声明 `default`。
- **对象校验规则**：`validation` 支持 `minProperties`、`maxProperties`（非负整数，最大 32）以及用于校验字典键名的 `key`（复用 string 校验规则）。固定与 KV 对象最多均仅允许 32 个属性。

#### 数组类型（Array）规范

- `type: "array"` 必须给出单一 `items` schema，元素类型允许为 `string`、`number`、`boolean`、固定结构 `object` 或 `KV object`。
- `items` 可以引用本地 definitions，展开后遵守容器边界。`items` 自身严禁声明 `default`、`required`、`sensitive`。固定结构对象元素内的属性允许声明 `required`。
- 顶层固定对象及顶层对象数组元素可以用一个属性保存固定对象数组，例如 `defaultPool.candidates[]` 或 `executors[].models[]`。内层的 `items` 支持本地或跨插件 `$ref`，必须展开为固定对象，可声明 `variants`、复合 `suggestions`；公共及变体属性限非敏感标量、`set`、标量数组和标量字典，可声明 `required`。内层数组支持 `uniqueBy`，不允许再嵌套固定对象数组。
- **数组校验与容量限制**：`validation.minItems` 与 `maxItems` 是非负整数，数组最多包含 128 项（未显式声明 max 也受此硬限制）。每个数组完整值的规范化紧凑 JSON UTF-8 编码最多为 262144 字节（256 KiB）。对象元素仍最多 32 个属性。
- **唯一性**：`uniqueItems` 默认为 `false`；设为 `true` 时发现重复值报错，绝不静默去重。

#### 预设选项（`choices`）与候选规则

非敏感标量、对象、对象子属性及数组字段可声明 `choices: { allowCustom, presets }`：
- 每个 preset 使用稳定 `id`、显示 `title`、可选 `description` 以及实际完整 `value`。
- 同一字段最多允许一个 preset 设置 `recommended: true`。
- 严禁声明语义重复的 `value`。
- **自定义限制**：当 `allowCustom: false` 时，字段声明的 `default` 以及用户写入的值必须与某个 preset 的实际完整值严格相等。
- **整体性原则**：对象 preset 是完整 object 值而非 patch；数组 preset 是完整 array 选择，`allowCustom: false` 时禁止自定义增删改排。
- **等价性判断**：相等判断忽略对象键的声明与书写顺序，但严格保留数组元素的顺序。
- **空值边界**：空数组 `[]`、未设置（unconfigured）和显式 unset 彼此不等价；`required: true` 仅约束键必须存在，不代表非空（例如 `[]` 或 `""` 均可满足 required）。

#### 动态建议（`suggestions`）

Config v5 的非敏感标量字段、`type: "set"` 字段及固定对象的标量/`set` 属性可以声明 `suggestions`，包括数组项内的属性（`set` 建议额外派生 `aw.plugin-config-set-suggestions.v1`）。示例为 `"suggestions": { "provider": "executor-models", "dependsOn": ["executor"] }`。标量字段与 `set` 字段均须允许自由输入（可保留 `choices.allowCustom: true` / `items.choices.allowCustom: true` 的静态预设）。含 `const`、`valueRef` 或封闭预设（`choices.allowCustom: false` / `items.choices.allowCustom: false`）的字段不能声明建议。

- `provider` 匹配 `^[a-z][a-z0-9-]{0,63}$`。省略 `plugin` 时由本插件的 `scripts.config.suggestions` 处理。跨插件时填写同源直接依赖的插件裸名，Catalog 会核对提供方脚本。
- `dependsOn` 最多列出 8 个互不重复的同级非敏感标量属性，包括当前变体的属性。顶层字段省略此项或填空数组。可选 `hint` 匹配 `^[a-z0-9][a-z0-9-]{0,31}$`，用于同一提供方的不同推荐档位。
- 顶层固定对象及两层数组的固定对象项可声明复合建议。对象须有非空 `properties` 和显式 `additionalProperties: false`，并允许自由输入。除 `provider`、`plugin`、`dependsOn`、`hint` 外，复合声明要求 `targets`，可选 `title`（1–64 个字符）和 `description`（1–256 个字符）。`targets` 包含 1–8 个不同的可编辑标量或 `set` 属性（含 `set` 时额外派生 `aw.plugin-config-set-suggestions.v1`），可来自公共或变体分支，不能含敏感值、常量、值引用、封闭预设（含 `items.choices.allowCustom: false`）、分支判别属性或依赖属性。请求只含当前配置层与变体分支可用的目标；仍声明复合建议但当前分支没有可用目标时不启动建议脚本。所有目标均被公共视图剥离时，公共视图也移除该建议声明。
- 固定对象的标量属性可用 `clearsOnChange` 指定 1–8 个不同的同级属性，声明配置编辑器草稿修改或删除该属性时应连带清理的同级属性集合。目标可来自变体，不能是自身、常量或分支判别属性。可复用的标量定义可以携带此声明，直接用作顶层字段时会被拒绝。CLI 提交完整值时按原值校验。
- 建议仅供选择，自由输入、值校验、保存和应用沿用字段 schema。脚本声明、输入输出及限额见[配置建议脚本](plugin-runtime.md#配置建议脚本)。

#### 数组内唯一键（`uniqueBy`）与值引用（`valueRef`）

- **对象数组唯一键（`validation.uniqueBy`）**：指定对象元素中已声明的一个标量属性作为唯一键。候选值若有重复属性则拒绝整个候选列表，属性值保留原类型与大小写。要求 capability `aw.plugin-config-unique-by.v1`。
- **本地值引用（`valueRef`）**：非敏感标量可声明 `valueRef: { field, key, label?, include? }`。
  - `field` 必须指向另一顶层固定对象数组，且该数组必须声明了匹配的 `uniqueBy`。
  - `key` 为引用的同类型标量属性，`label` 为展示属性。
  - `include` 为允许的静态内置值列表。静态值作为保留字处理，源数组中严禁使用与 `include` 相同值的 key。
  - 要求 capability `aw.plugin-config-value-ref.v1`。
- **跨插件值引用（Cross-Plugin `valueRef`）**：`valueRef` 中可指定 `plugin` 字段，格式为 `{ "plugin": "provider-plugin", "field": "subagentCommands", "key": "key", "include": ["native"] }`。
  - 要求 capability `aw.plugin-config-cross-plugin-value-ref.v1`。
  - **Provider 门禁**：provider 必须是本插件在 Manifest `dependencies` 中显式声明的直接依赖，且必须位于**同一 Catalog source** 中；仅接受裸插件名，拒绝 `source/plugin`、相对路径或自引用。
- **闭包与完整关系校验**：
  - 保存、有效配置读取和 apply 均强制校验依赖闭包；若候选列表失效，系统直接报错，严禁返回残缺的部分列表。
  - 删除仍被 consumer 引用的 key 会直接失败（正确流程为：先新增目标 key，切换 consumer 引用，最后删除旧 key）。
  - 跨插件引用按消费者与提供方的对应可配置层配对核验。停用平台的历史配置保留，重新启用后恢复校验。
  - 普通保存操作不仅检查当前插件，还会保护授权来源视图中此前有效、且可能尚未安装的 consumer。
  - 显式恢复例外：`aw plugin config reset` 作为恢复通道，允许清除当前配置层覆盖并报告可能因此失效的下游引用。

#### 条件对象（`variants`）与常量（`const`）

声明 `config.schemaVersion: 5`（要求 `aw.plugin-config.v5`）后，固定对象支持有限分支选择，标量支持常量声明：
- **条件分支（`variants`）**：
  - `variants.discriminator`：必须指向当前对象公共 `properties` 中已声明的 own string 属性。
  - `cases`：将判定字符串映射到对应的 `{ properties }` 分支结构；分支内部不能覆盖公共已有的属性。
  - `missing`：可选，指定判别属性缺失时生效的备用 case 名称。
  - `otherwise`：可选，为其他未匹配的合法枚举值提供通用的 `{ properties }` 分支。
  - 所有分支在 schema 编译读取时必须全部合法，不存在匹配分支时拒绝候选，严禁猜测默认值。
  - 内层固定对象数组项的变体遵循同一判别规则，但分支属性仍限叶级类型，不开放第三层对象数组。
- **常量（`const`）**：标量可声明 `const`。显式传入的值若不匹配直接报错；配置中省略时界面可呈现该固定常量，但不将其强制写入底层强配置。`required` 约束仍独立生效。

#### 敏感字段（`sensitive: true`）规则

敏感值保护适用于公共与所有平台配置层：
- **仅限顶层 string**：仅允许顶层 `type: "string"` 的字段声明 `sensitive: true`。
- **严禁默认值与枚举**：敏感字段严禁声明 `default` 或 `choices`。
- **禁止复合类型声明**：`object`、对象子属性、KV child、`number`、`boolean`、`array` 严禁声明 sensitive。
- **写入保护**：`aw plugin config set` 与 `aw plugin config patch` 严禁通过 argv `--value-json` 或 `--preset` 提交敏感值；必须经标准输入使用 `--value-stdin`（单键 `set` 读取原始 UTF-8 直至 EOF 且不自动 trim；批量 `patch` 读取单个 UTF-8 JSON 对象，敏感值永不进入 argv、日志或诊断）。

#### 正则模式与长度校验（RE2-WASM）

- 正则匹配使用 RE2-WASM Unicode 引擎（固定绑定 `re2-wasm@1.0.2`）。
- 必须伴随最大长度：声明 `pattern` 时，必须同时声明 `maxLength`。
- 参数边界：`maxLength` 范围为 `0..4096`，`pattern` 最多允许 512 个 Unicode code points。
- 匹配行为：默认为非锚定匹配。若需全字符串匹配，作者必须显式书写 `^` 和 `$`。
- 字符串键与值共用同一套校验器与安全边界。

### 3.4 摘要展示（`presentation.summaries` 与 `presentation.fieldViews`）

用于在配置清单和紧凑视图中展示配置摘要：
- `presentation.summaries.<name>` 结构：`{ kind: "join", parts: [{ path, format? }], separator, missing, omitMissing? }`，或在 v5 中通过跨插件引用 `{ "$ref": "<pluginName>#/config/presentation/summaries/<Name>" }` 复用直接依赖的摘要定义（构建期展开）。
- 字段关联：固定对象字段使用 `fieldViews.<field>.summary` 关联本地摘要；固定对象数组元素使用 `fieldViews.<field>.itemSummary` 关联元素摘要。Config v5 可另用 `fieldViews.<field>.propertyViews.<property>.itemSummary` 指向内层固定对象数组项的本地摘要，最多 32 个属性视图，可单独声明或与所属字段的 `summary`/`itemSummary` 共存。该属性必须展开为固定对象数组（含变体分支中的属性），摘要路径针对其元素校验。
- `path`：已声明属性的单个 JSON Pointer token，支持 `~0` 和 `~1` 转义，不遍历原型、其他字段或外部引用。
- `format`：默认为 `raw`；可选 `choiceTitle`（优先显示预设 title，无匹配显示原标量值），两者均要求路径指向已声明的非敏感标量属性。Config v5 还支持 `count`（对应非敏感 `array` 或 `set` 属性，显示 `N 项`，包括 `0 项`，派生 `aw.plugin-config-summary.v3`）与 `list`（对应非敏感 `set` 或标量 `array` 属性，按规范序以 `, ` 拼接元素文本，空集合显示 `空` 且不因 `omitMissing` 省略，派生 `aw.plugin-config-summary.v4`）；均可用于公共属性或变体分支属性。
- **空标量与缺失处理**：可选属性缺失时显示 `missing`；空字符串 `""`、`0` 与 `false` 保留明确文本显示；必填属性缺失或属性值无效时统一显示“需修正”。
- Config v5 可设 `omitMissing: true`，拼接时跳过缺失或公共视图已隐藏的部分。全部缺失时只显示一次 `missing`。
- **适用边界**：摘要不适用于 KV 字典对象或敏感字段。过长或未选中的属性将使 `ValuePresentation.complete` 标记为 `false`，界面回退至完整读取入口。
- **容量上限**：Core 的 `PLUGIN_CONFIG_SUMMARY_MAX_*` 常量公开限制：最多 4 个 parts，`separator` 最多 8 个 Unicode code points，`path` 最多 128 字符，渲染后总摘要最多 256 个 Unicode code points。清除 ANSI/OSC 控制符与危险双向字符。
- **计算独立性**：摘要纯粹用于界面展示，**绝对不参与** dirty 变更检测、preset 匹配、Review diff 计算或配置 hash 计算。
- **元数据身份**：呈现元数据变化仍属于 schema identity 的一部分，会改变 manifest/bundle digest 并需要重新采集 Review 证据。

---

## 4. Config Store v6 持久化合同

用户配置按命名空间独立持久化在 `<AW_HOME>/plugin-config/<sourceId>/<pluginName>/config.json`。Store v6 的底层物理文件 Envelope 结构、顶层白名单校验及并发写锁管道的完整定义参见[状态与配置架构说明](../maintainers/architecture/config-and-status.md#41-store-v6-物理持久化-envelope-规范)。本节仅说明作者与用户配置交互所需的值模型与变更行为。

### 4.1 值模型与配置层（Layer）

Store v6 内部隔离维护两类配置值容器：
- `common`：跨平台通用的用户配置键值映射（`Record<string, PluginConfigValue>`）。
- `platforms.<target>`：针对特定平台（如 `codex`、`claude`）的用户配置覆盖映射。

核心语义：
- **顶层整体覆盖**：平台覆盖按顶层字段整体覆盖，不做深度合并（deep merge）。
- **原始类型保留**：读取和保存严格保留 JSON 原始类型（string、number、boolean、object、array），严禁隐式类型转换（coercion，例如不将 `"123"` 转换为 `123`）。
- **展示标识解耦**：展示用的 `pluginId`（如 `<sourceId>/<pluginName>`）仅用于运行时解析与界面投影，绝对不作为字段保存在持久 Envelope 中。

### 4.2 保存成功与应用失败解耦

在 `Config Mutation Receipt v7` 中，配置保存与实际应用完全解耦：
1. **保存提交（configWrite）**：进行 schema 预检与依赖闭包校验，验证通过后原子提交用户文档。一旦写入成功，回执标记 `configWrite: "succeeded"`。
2. **应用刷新（apply）**：刷新已有的受影响原生、generic 或命令包输出。若必须先在个人范围恢复绑定的依赖，回执的确认影响列表（`data.confirmation.effects`）显示相应影响，CLI 需 `--yes`。
3. **失败保留原则**：若保存成功后应用阶段失败（例如目标平台缺少依赖、渲染异常或现场被占用），**已保存的强配置绝不回滚**。回执与 CLI 状态将状态报告为部分完成（`status: "partial"`）并附带明确的安全恢复入口（如 `aw plugin sync`），不得判定为“配置未修改”。

### 4.3 配置变更命令行为

- `aw plugin config set`：基于编译后的字段定义校验输入并原子提交单键变更。
- `aw plugin config patch <plugin> --value-stdin` 支持单层补丁和以 `layers` 包裹的多层补丁。每层可设置或清除字段，所有层联合校验后一次原子提交。用 `--dry-run` 只读校验，加 `--apply` 可同时预览生效影响。格式、互斥选项、确认与重试规则见 [CLI 合同](cli.md)。
- `aw plugin config unset`：仅移除当前配置层中已存在的键，清理过期字段，不虚构未变化的生效状态。
- `aw plugin config reset`：显式恢复通道。清除选定的 common 或指定平台层后，若仍有其它非空值层保留则回执标记 `clearedLayer`；若健康普通文件的最后一个值层被清空，或执行整文档重置与损坏文件恢复，文件被删除并返回 `deletedFile`。其它节点按实际类型处置：不存在为 `absent`、符号链接解除为 `unlinkedSymlink`、仅目录节点执行同父隔离并返回 `quarantinedDirectory`。具体底层物理存储恢复语义参见[状态与配置架构说明](../maintainers/architecture/config-and-status.md#41-store-v6-物理持久化-envelope-规范)。
- `aw config profile {list,show,save,copy,diff,update,edit,apply,delete}`：插件零感知的有状态跨插件全量工作区配置方案（方案文档存储于 `<AW_HOME>/config-profiles/<id>.json`，`schemaVersion: 2`，每层仅记录非敏感 `set` 值；激活指针存储于 `<AW_HOME>/config-profiles/_state.json`，`schemaVersion: 1`，共用单一 `AW_HOME` 写锁）。自动跳过或显式拒绝 `sensitive: true` 字段（绝不写入 `[redacted]` 或清空本机敏感凭据），常规 `plugin config set/unset/patch` 写入成功后自动同步至当前激活方案，切换或更新激活方案时先做跨插件联合校验再按并集插件单次原子提交 Store v6（全部层均清空时安全删除空配置文件）并合并刷新产物；详见[CLI 合同](cli.md#1-入口请求与确认)与[有状态跨插件配置方案架构](../maintainers/architecture/config-and-status.md#44-有状态跨插件配置方案config-profiles-v2与批量切换)。
