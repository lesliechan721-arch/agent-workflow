# Agent Subagent

组织已授权的通用子代理委派、原生与外部执行器按需定向自省、统一候选池路由与跨平台调度。

## 安装与平台支持

本插件**零必填配置、开箱即用**，无需逐平台初始化，面向全部 8 个 AW 目标平台按实际能力自动渲染交付物：

```bash
aw plugin install agent-subagent --scope user
```

- **全部 8 个本机目标**（7 个 Native 平台：Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI、Grok Build，以及本机 `generic` 通用目标）：均交付 `spawn-subagent` 技能与共享托管命令包 `<来源>/agent-subagent`，调用入口由 AW 按当前平台自动绑定为 `aw command run <来源>/agent-subagent/<platform> --`（含 `generic`：`aw command run <来源>/agent-subagent/generic --`）。全 8 平台均支持 `common` 共享与 `--platform <target>` 独立覆盖及平台级 `native` 静态规则；下游候选池在本机 `generic` 上完整保留外部执行器。
  - **Antigravity 原生调度**：顶层交互会话默认优先使用 `swarm`（涵盖只读调研、独立咨询与代码修改，直接通过 `swarm models` 查看原生全量模型，核验后 `kill` 清理）；仅无头 CLI、嵌套子会话或请求字面点名宿主内置 `TypeName` 时回退 `invoke_subagent`。
  - **`generic` 宿主边界**：无固定原生客户端，不产出 `agents/openai.yaml`，跳过宿主命令审批权限自动投影，配置期原生模型探针返回 `no-probe`（外部执行器探测与运行时 `inspect` 正常可用）；同一 `AW_HOME` 下使用 `generic` 目录的第三方客户端共用 `generic` 快照与运行身份。
  - 全平台统一默认保留 `assets/task-instructions.md` 通用中性底线（原生内联核心底线、外部运行层自动前置注入），调用方专属角色或可重复的 `--instructions-file` 按序在其后附加，不注册原生专属角色。
  - 未配置外部执行器且无自定义默认池或模型规则详情时，渲染器自动折叠为极简原生路径并省略外部执行与通讯文档。
- **离线导出降级（`aw dev skill export`，覆盖全部 8 平台）**：识别 `skill.managed-commands` 不可用时自动忽略 `subagentCommands`、输出零 `{{aw.command}}` 的纯原生 `spawn-subagent` 并保留 `native` 静态规则，同时在 `candidate-pool` 片段中剥离外部执行器并将受损的 `strict` 池降级为 `prefer`。

## 包含的 Skill

`spawn-subagent` 用于已授权的实际委派、上下文准备、按需求选型（含多席位与异构对比）、定向自省、等待、续接与产物验收。仅讨论是否委派或执行者直接完成已分配任务时不触发。

```text
使用 spawn-subagent，把这项已授权的实现交给合适的执行者。
```

## 4 档能力路由、统一候选池、原生规则与自省

插件采用 **“4 档统一能力轴（`fast`/`standard`/`strong`/`frontier`）+ 统一候选池原语（`scope`/`tiers`/`efforts`/`useWhen`）+ 平台级 `native` 规则 + 跨插件片段提供方 + 懒加载定向自省”** 模型，全部路由项均可选：

- **零必填路由配置（支持 `common` 跨平台共享，也可按平台覆盖）**：
  - `routingMode`：默认 `auto`（常规单席任务优先宿主原生省冷启动；遇异构、外部专长或已配外部候选池时启用允许的外部执行器）；设为 `native-only` 即作为**全局默认禁外发护栏**，拦截所有插件候选池中的外部成员（仅当任务允许外发且用户当轮口头点名外部执行器时放行）。
  - `budgetProfile`：默认 `balanced`（`fast`→低、`standard`→中、`strong`→高、`frontier`→高/顶，不自动开 `ultra`）；可选 `economy` / `quality`，同时驱动运行时 `inspect` 预计算 `tier_efforts` 与原生档位预算锚点。
  - `defaultPool`（可选，统一 `CandidatePool` 对象 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..32] }`）：
    - 每条候选支持 `{ executor?, model?, tiers?, efforts?, useWhen? }`：`tiers`（4 档多选集合）与 `useWhen`（场景条件）做 AND 硬过滤，留空表示不限；`efforts`（推理强度多选集合）留空时按任务原始档位取预算基线，选定单一强度即锁死，选定多项时由任务轻重直选；
    - `scope: "prefer"`（推荐）优先池内匹配，缺口落入下一层；`scope: "strict"` 封闭于本池（仅在因禁外发或全局仅原生剥离外部项时降级 `prefer` 防死锁），全排空或全不可用且无池内兜底时停报缺口；
    - `common` 层允许为外部执行器锁定模型与强度，`native` 仅占位；需精确锁某宿主原生模型或强度时在对应平台层配置；
    - 若希望各类只读探索（含 `explore-facts`、开发维护流与直接经 `spawn-subagent` 发起的只读调查）共用同一探索/快查模型，可在此配置一条带 `tiers: ["fast"]`（及如 `useWhen: "只读代码/文档探索与定位"`）的候选，并将 `explorePool` 等消费技能专属池留空即可（已配置匹配项的上层专属池会优先于 `defaultPool` 生效）。
  - `native`（可选，仅按平台配置，`platformOnly: true`）：原生模型策略对象 `{ modelsPolicy?: "merge" | "override", models?: ModelCatalogRule[] }`，支持精确模型 ID 与 `*` 通配的三态 `routingScope`（`auto` / `explicit-only` / `disabled`）、`tiers` 档位画像、`efforts`、`defaultEffort`、`default` 与专长说明；Antigravity 平台默认预置 `claude-*`（`explicit-only`）与 `gemini-pro-orchestrator*`（`disabled`）。
- **外部执行器注册表（`subagentCommands[]`）**：
  - 内建 `codex`、`claude-code`、`acp` 及已安装的 `plugin` 适配器，全部基于工作区目录运行；支持 `description`、`routingScope`（`auto` | `explicit-only`）、`modelsPolicy`（`merge` | `override`）、`models[]`（同 `modelCatalogRule` 规则合同，支持通配与三态 `routingScope`）、`communication`、`resume`、`permissionMode` 等。
  - 内建 `acp` 适配器统一提供 9 个预设（`agy`、`opencode`、`copilot`、`grok`、`gemini`、`kimi`、`qwen`、`kiro`、`custom`），全平台通过私有 stdio MCP 支持双向通信，其中 `agy` 预设支持 `auto` / `full-access`、eager MCP 工具暴露与分离模型/推理强度。
  - 如需接入非 ACP 或非 MCP 的自定义外部后端，在配置界面选择已安装的 `adapter: "plugin"`（Adapter v8）命令插件子命令即可填充绑定，也可通过本地开发 Catalog 分发自己的独立命令插件。
- **外部执行器懒加载定向自省（`inspect`）**：
  - 绝不为 `prefer` 池预先扫描池外执行器；仅对进入本轮范围且需要挑模型或核验强度的外部执行器去重后定向并发查询（单次最多 16 个不同 key，支持 `inspect --all`、多 `--executor` 与 `--include-explicit`；文本模式自动将公共 `efforts`/`tier_efforts` 折叠至执行器头部、`--json` 保持逐模型完整字段；配置期原生建议结合宿主模型探针与静态 `native` 规则，其中 Antigravity 宿主原生保留变体家族聚合）。
- **外部命令与权限分组**：共享命令包提供 7 个公开子命令，宿主权限按是否触发外部执行与运行变更拆分为只读组 `subagent-read`（`inspect`、`list`、`wait`、`read`；其中 `read --output-file` 在显式指定时导出至不存在的新文件，`read --recover` 做零生成只读回拉）与有副作用组 `subagent-control`（`run`、`send`、`stop`）。外部执行采用默认双向通信（单次可用 `--no-interactive` 关闭，策略或平台受限时降级无通信并按原权限模式继续完成）、`run --wait`/`wait`（含 `--mode all`）遇阻自动唤醒、极简文本回执、结果即时脱敏落盘与导出短回答（`<= 6 KiB`）照常内联、`run --resume` 保留历次执行与 Codex 精确轮次只读回拉（`read --recover`）。
- **跨插件配置与片段共享**：导出候选池 schema 定义、摘要模板及运行时 `candidate-pool` 片段提供方，供 `agent-explore`、`agent-advisor`、`dev-workflow` 等下游插件直接复用，无需各插件复制渲染脚本。
- **运行留存**：运行记录存于 `~/.aw-subagent`，保留期由 `subagentRetentionHours` 控制（默认 72 小时，`0` 表示永不过期；`run --resume` 保留历史执行并各自独立过期）。

## 升级说明

本版本将原 `nativeModels[]` 升级为平台级对象 `native`（含 `modelsPolicy` 与支持通配/`routingScope`/`tiers` 的 `models[]`），并将候选池单值 `reasoningEffort` 升级为集合 `efforts` 并新增 `tiers`；全仓能力档位统一为 `fast`/`standard`/`strong`/`frontier`。若此前已保存旧版配置，请按需清理并重新应用：

```bash
aw plugin config reset agent-subagent --yes                       # 清除 common 层旧配置
aw plugin config reset agent-subagent --platform <target> --yes   # 如曾在特定平台层保存过旧配置，按平台逐一清除
```

## 影响与边界

- 外部执行与动态自省会使用对应 CLI 的真实认证与配置并可能访问网络；外部任务可能产生模型费用，须仅注册可信且已获准的执行器。
- 仅保存配置须 `apply` 才更新命令包快照；升级、重装或删除前先结束或 `stop` 活跃任务。
- 详细协议与适配器开发见 [docs/README.md](docs/README.md)；源码按 `commands/scripts/`（运行时与适配器）与 `scripts/`（渲染器与测试）划分，入口表见 [docs/configuration.md#职责与源码入口](docs/configuration.md#职责与源码入口)。
