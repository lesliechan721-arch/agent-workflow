# Agent Subagent

组织已授权的通用子代理委派、原生与外部执行器按需定向自省、统一候选池路由与跨平台调度。

## 安装与平台支持

本插件**零必填配置、开箱即用**，无需逐平台初始化，面向全部 8 个 AW 目标平台按实际能力自动渲染交付物：

```bash
aw plugin install agent-subagent --scope user
```

- **全部 8 个本机目标**（7 个 Native 平台：Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI、Grok Build，以及本机 `generic` 通用目标）：均交付 `spawn-subagent` 技能与共享托管命令包 `<来源>/agent-subagent`，调用入口由 AW 按当前平台自动绑定为 `aw command run <来源>/agent-subagent/<platform> --`（含 `generic`：`aw command run <来源>/agent-subagent/generic --`）。全 8 平台均支持 `common` 共享与 `--platform <target>` 独立覆盖及平台级 `native` 静态规则；下游候选池在本机 `generic` 上完整保留外部执行器。
  - **Antigravity 原生调度**：顶层交互会话默认优先使用 `swarm`（涵盖只读调研、独立咨询与代码修改，直接通过 `swarm models` 查看原生全量模型，核验后 `kill` 清理）；仅无头 CLI、嵌套子会话或请求字面点名宿主内置 `TypeName` 时回退 `invoke_subagent`。
  - **`generic` 宿主边界**：无固定原生客户端，跳过宿主命令审批权限自动投影，配置期原生模型探针返回 `no-probe`（外部执行器探测与运行时 `inspect` 正常可用）；同一 `AW_HOME` 下使用 `generic` 目录的第三方客户端共用 `generic` 快照与运行身份。另 `agents/openai.yaml` 仅面向 `codex` 产出。
  - 全平台统一默认保留 `assets/task-instructions.md` 通用中性底线（原生内联核心底线、外部运行层自动前置注入），调用方专属角色或可重复的 `--instructions-file` 按序在其后附加，不注册原生专属角色。
  - 未配置外部执行器、全局模型画像、自定义默认池或渠道模型详情时，渲染器自动折叠为极简原生路径并省略外部执行与通讯文档。
- **离线导出降级（`aw dev skill export`，覆盖全部 8 平台）**：识别 `skill.managed-commands` 不可用时自动忽略 `subagentCommands`、输出零 `{{aw.command}}` 的纯原生 `spawn-subagent` 并保留 `modelProfiles` 与 `native` 静态规则，同时在 `candidate-pool` 片段中剥离外部执行器并将受损的 `strict` 池降级为 `prefer`。

## 包含的 Skill

`spawn-subagent` 用于已授权的实际委派、上下文准备、按需求选型（含多席位与异构对比）、定向自省、等待、续接与产物验收。仅讨论是否委派或执行者直接完成已分配任务时不触发。

```text
使用 spawn-subagent，把这项已授权的实现交给合适的执行者。
```

## 4 档能力路由、全局模型画像、统一候选池与自省

插件采用 **“4 档统一能力轴（`fast`/`standard`/`strong`/`frontier`）+ 全局模型画像（`modelProfiles`）+ 统一强度上下限（`minEffort`/`maxEffort`）+ 渠道规则（`native`/`subagentCommands[].models[]`）+ 懒加载定向自省”** 模型，全部路由项均可选：

- **零必填路由配置（支持 `common` 跨平台共享，也可按平台覆盖）**：
  - `routingMode`：默认 `auto`（常规单席任务优先宿主原生省冷启动；遇异构、外部专长或已配外部候选池时启用允许的外部执行器）；设为 `native-only` 即作为**全局默认禁外发护栏**，拦截所有插件候选池中的外部成员（仅当任务允许外发且用户当轮口头点名外部执行器时放行）。
  - `budgetProfile`：默认 `balanced`（`fast`→`low`、`standard`→`medium`、`strong`→`high`、`frontier`→`xhigh`，不自动开 `ultra`）；可选 `economy` / `quality`，同时驱动运行时 `inspect` 预计算 `tier_efforts` 与原生档位预算锚点。
  - `modelProfiles`（可选数组，默认 `[]`，支持精确模型 ID 与大小写不敏感 `*` 通配，按具体度叠加字段）：集中声明模型的能力档位（`tiers`）、推理强度上下限（`minEffort`/`maxEffort`，如给小模型设 `minEffort: "medium"` 防双重降级）、擅长领域（`strengths`）与避开领域（`avoid`）。在 `common` 写一次即可同时生效于原生选型、全部外部执行器 `inspect` 与下游角色池，并在 `spawn-subagent` 的 `references/executor-selection.md` 内单点渲染按具体度降序预排的摘要表。
  - `defaultPool`（可选，统一 `CandidatePool` 对象 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..32] }`）：
    - 每条候选支持 `{ executor?, model?, minEffort?, maxEffort?, useWhen? }`：`useWhen` 做场景硬过滤，锁定模型时按 `modelProfiles.tiers` 过滤（按档无命中时 `prefer` 落入自动范围、`strict` 沿单调轴借池内最近可用档并披露，仅全被 `useWhen` 排除或全不可用时停报缺口）；`minEffort`/`maxEffort` 按侧覆写画像约束，上下限相同即锁定单一强度走 0 跳快路径；
    - `scope: "prefer"`（推荐）优先池内匹配，缺口落入下一层；`scope: "strict"` 封闭于本池（仅在因禁外发或全局仅原生剥离外部项时降级 `prefer` 防死锁）；
    - `common` 层允许为外部执行器锁定模型与强度上下限，`native` 仅占位；需精确锁某宿主原生模型或上下限时在对应平台层配置；
    - 若希望各类只读探索（含 `explore-facts`、开发维护流与直接经 `spawn-subagent` 发起的只读调查）共用同一探索/快查模型，可在 `modelProfiles` 给该模型标注 `tiers: ["fast"]`（按需设 `minEffort` 保底）并在 `defaultPool` 中列出该候选，并将 `explorePool` 等消费技能专属池留空即可（上游角色池列入即授权、不按 `modelProfiles.tiers` 排除，直接支持高配低用）。
  - `native`（可选，仅按平台配置，`platformOnly: true`）：原生渠道规则对象 `{ modelsPolicy?: "merge" | "override", models?: ModelChannelRule[] }`，仅管渠道级准入与离线能力事实（`id`、`routingScope` 三态 `auto` / `explicit-only` / `disabled`、`reason`、`efforts`、`defaultEffort`、`default`）；Antigravity 平台默认预置 `claude-*`（`explicit-only`）与 `gemini-pro-orchestrator*`（`disabled`）。
- **外部执行器注册表（`subagentCommands[]`）**：
  - 内建 `codex`、`claude-code`、`pi`、`acp` 及已安装的 `plugin` 适配器，全部基于工作区目录运行；支持 `description`、`routingScope`（`auto` | `explicit-only`）、`modelsPolicy`（`merge` | `override`）、`models[]`（同 `modelChannelRule` 渠道规则合同，支持通配、三态 `routingScope` 与 `reason`；`merge` 下动态探针返回非空 `efforts` 时以动态结果为准，仅 `efforts: []`、离线或 `override` 采用静态声明；触发权威静态强度冲突时 `run` 在启动前报 `reasoningEffortUnsupported`）、`communication`、`resume`、`permissionMode`（`pi` 不暴露 `permissionMode`，工具筛选与项目信任经 `args` 透传）及 Codex 可选 `codexServiceTier`（默认留空，预设 `fast`/`ultrafast`/`flex`/`default` 并支持自定义值）等。
  - 内建 `pi` 适配器通过 Pi RPC 调度本机 Pi CLI，支持流式草稿/回答、私有扩展双向通信与轮内注入、会话续跑、非 `--no-session` 精确轮次零费用回拉及离线模型自省。
  - 内建 `acp` 适配器统一提供 9 个预设（`agy`、`opencode`、`copilot`、`grok`、`gemini`、`kimi`、`qwen`、`kiro`、`custom`），全平台通过私有 stdio MCP 支持双向通信，其中 `agy` 预设支持 `auto` / `full-access`、eager MCP 工具暴露与分离模型/推理强度。
  - 如需接入非 ACP 或非 MCP 的自定义外部后端，在配置界面选择已安装的 `adapter: "plugin"`（Adapter v8）命令插件子命令即可填充绑定，也可通过本地开发 Catalog 分发自己的独立命令插件。
- **外部执行器懒加载定向自省（`inspect`）**：
  - 绝不为 `prefer` 池预先扫描池外执行器；仅对进入本轮范围且需要挑模型或核验强度的外部执行器去重后定向并发查询（单次最多 16 个不同 key，支持 `inspect --all`、多 `--executor`、`--include-explicit` 与 `--include-legacy`）。自省自动合并全局 `modelProfiles`（按上下限预计算 `tier_efforts`）并默认将旧代模型折叠至底部 `legacy_models`（精确画像、精确渠道规则与默认模型不折叠，未写画像的活跃新模型继续零配置参选）；文本模式自动将公共 `efforts`/`tier_efforts` 折叠至执行器头部、`--json` 保持逐模型完整字段；配置期原生建议结合宿主模型探针、全局画像与静态 `native` 规则，其中 Antigravity 宿主原生保留变体家族聚合。
- **外部命令与权限分组**：共享命令包提供 7 个公开子命令，宿主权限按是否触发外部执行与运行变更拆分为只读组 `subagent-read`（`inspect`、`list`、`wait`、`read`；其中 `read --output-file` 在显式指定时导出至不存在的新文件，`read --recover` 做零生成只读回拉）与有副作用组 `subagent-control`（`run`、`send`、`stop`）。外部执行采用默认双向通信（单次可用 `--no-interactive` 关闭，策略或平台受限时降级无通信并按原权限/工具配置继续完成）、`run --wait-ms N`/`wait`（含 `--mode all`）遇阻自动唤醒、极简文本回执、结果即时脱敏落盘与导出短回答（`<= 6 KiB`）照常内联、`run --resume` 保留历次执行与 Codex（非 `--ephemeral`）/ Pi（非 `--no-session`）精确轮次只读回拉（`read --recover`）。
- **跨插件配置与片段共享**：导出候选池 schema 定义、摘要模板及运行时 `candidate-pool` 片段提供方，供 `agent-explore`、`agent-advisor`、`agent-orchestrate`、`dev-workflow` 等下游插件直接复用，无需各插件复制渲染脚本。
- **运行留存**：运行记录存于 `~/.aw-subagent`，保留期由 `subagentRetentionHours` 控制（默认 72 小时，`0` 表示永不过期；`run --resume` 保留历史执行并各自独立过期）。

## 升级说明

本版本新增顶层 `modelProfiles` 集中维护模型档位、专长与推理强度上下限，候选条目改用 `minEffort`/`maxEffort`（移除旧 `tiers` 与 `efforts`），渠道规则 `models[]` 精简为 `id`/`routingScope`/`reason`/`efforts`/`defaultEffort`/`default`（移除旧 `tiers` 与 `description`），无旧字段兼容壳。若此前已保存旧版配置，请按需清理并重新应用：

```bash
aw plugin config reset agent-subagent --yes                       # 清除 common 层旧配置
aw plugin config reset agent-subagent --platform <target> --yes   # 如曾在特定平台层保存过旧配置，按平台逐一清除
```

## 影响与边界

- 外部执行与动态自省会使用对应 CLI 的真实认证与配置并可能访问网络；外部任务可能产生模型费用，须仅注册可信且已获准的执行器。
- 仅保存配置须 `apply` 才更新命令包快照；升级、重装或删除前先结束或 `stop` 活跃任务。
- 详细协议与适配器开发见 [docs/README.md](docs/README.md)；源码按 `commands/scripts/`（运行时与适配器）与 `scripts/`（渲染器与测试）划分，入口表见 [docs/configuration.md#职责与源码入口](docs/configuration.md#职责与源码入口)。
