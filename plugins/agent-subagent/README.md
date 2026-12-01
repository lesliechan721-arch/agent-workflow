# Agent Subagent

组织已授权的通用子代理委派、原生与外部执行器按需定向自省、统一候选池路由与跨平台调度。

## 安装与平台支持

本插件**零必填配置、开箱即用**，无需逐平台初始化，面向全部 9 个 AW 目标平台按实际能力自动渲染交付物：

```bash
aw plugin install agent-subagent --scope user
```

- **8 个 Native 平台**（Codex、Claude Code、Antigravity、Cursor、OpenCode、Pi、GitHub Copilot CLI、Grok Build）：均交付 `spawn-subagent` 技能及共享托管命令包 `<来源>/agent-subagent`，调用入口由 AW 按当前平台自动绑定为 `aw command run <来源>/agent-subagent/<platform> --`。
  - **Antigravity 原生调度**：顶层交互会话默认优先使用 `swarm`（涵盖只读调研、独立咨询与代码修改，直接通过 `swarm models` 查看原生全量模型，核验后 `kill` 清理）；仅无头 CLI、嵌套子会话或请求字面点名宿主内置 `TypeName` 时回退 `invoke_subagent`。
  - 全平台统一使用调用方指定角色或宿主默认角色（未指定角色时并入 `assets/task-instructions.md` 核心边界），不注册原生专属角色。
  - 未配置外部执行器且无自定义默认池或模型说明时，渲染器自动折叠为极简原生路径并省略外部执行与通讯文档。
- **`generic` 通用平台**：交付纯通用版 `spawn-subagent` 与中性任务指令，不含 AW 托管命令与外部委派文档。

## 包含的 Skill

`spawn-subagent` 用于已授权的实际委派、上下文准备、按需求选型（含多席位与异构对比）、定向自省、等待、续接与产物验收。仅讨论是否委派或执行者直接完成已分配任务时不触发。

```text
使用 spawn-subagent，把这项已授权的实现交给合适的执行者。
```

## 统一候选池路由、原生模型标注与自省

插件采用 **“严格 5 级优先级 + 统一候选池原语（`scope` + `useWhen`） + 平台级 `nativeModels` + 懒加载定向自省”** 模型，全部路由项均可选：

- **零必填路由配置（支持 `common` 跨平台共享，也可按平台覆盖）**：
  - `routingMode`：默认 `auto`（常规单席任务优先宿主原生省冷启动；遇异构、长上下文、外部专长或已配外部候选池时启用允许的外部执行器）；设为 `native-only` 即作为**全局默认禁外发护栏**，拦截所有插件候选池中的外部成员（仅当任务允许外发且用户当轮口头点名外部执行器时放行）。
  - `budgetProfile`：默认 `balanced`（常规不自动开 `max`/`ultra`）；可选 `economy` / `quality`。
  - `defaultPool`（可选，统一 `CandidatePool` 对象 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..32] }`）：
    - 合并原默认候选池与场景路由规则——每条候选支持 `{ executor?, model?, reasoningEffort?, useWhen? }`，可通过 `useWhen` 指定触发条件/适用场景（含同模型不同推理强度，如 `high` 常规 vs `max` 深查）；非匹配场景将直接排除该条目且不放行 `explicit-only`，若需参与多席异构补位或全场景通用请留空 `useWhen`（难分伯仲时按数组顺序拍板）；
    - `scope: "prefer"`（推荐）优先池内匹配，未命中、离线或需补足异构家族时仅对缺口落入自动范围；`scope: "strict"` 完全封闭，全池不可用且无池内兜底项时停报缺口（需故障回退宿主可在池内显式加入 `{ "executor": "native", "useWhen": "外部不可用时兜底" }`）；
    - `common` 层允许为外部执行器锁定模型，`native` 仅占位；需精确锁某宿主原生模型时在对应平台层配置。
  - `nativeModels[]`（可选，仅按平台配置，`platformOnly: true`）：为当前宿主原生模型补充专长、成本/配额定位与推理强度清单（用于补充宿主部分枚举未列全的模型），直接紧凑透出到选型表并参与配置期补全，无需为了给原生模型加说明而在平台层复制整份 `common.defaultPool`。
- **外部执行器注册表（`subagentCommands[]`）**：
  - 内建 `codex`、`claude-code`、`antigravity` 及自定义 `custom`、`custom-managed` 适配器，全部基于工作区目录运行；支持 `description`、`routingScope`（默认 `auto` | `explicit-only`）、`modelsPolicy`（`merge`/`override`）、`models[]`（带 `description` 的静态条目同步透出到选型表）、`communication`、`resume`、`permissionMode` 等。
- **外部执行器懒加载定向自省（`inspect`）**：
  - 绝不为 `prefer` 池预先扫描池外执行器；仅对进入本轮范围且省略模型的外部执行器去重后定向并发查询（单次最多 16 个不同 key，支持 `inspect --all` 与多 `--executor`；原生模型直接依赖宿主原生枚举与静态 `nativeModels`）。
- **运行留存**：运行记录存于 `~/.aw-subagent`，保留期由 `subagentRetentionHours` 控制（默认 24 小时，`0` 表示永不过期）。

## 升级说明（`0.3.0 → 0.4.0`）

`0.4.0` 将原平铺字段 `defaultCandidates` 与 `routingRules` 合并为统一对象字段 `defaultPool`（含必填 `scope` 与至少 1 项带可选 `useWhen` 的 `candidates[]`），并新增平台级 `nativeModels[]`。若此前已保存旧版配置，请按需清理并重新应用：

```bash
aw plugin config reset agent-subagent --yes                       # 清除 common 层旧配置
aw plugin config reset agent-subagent --platform <target> --yes   # 如曾在特定平台层保存过旧配置，按平台逐一清除
```

## 影响与边界

- 外部执行与动态自省会使用对应 CLI 的真实认证与配置并可能访问网络；外部任务可能产生模型费用，须仅注册可信且已获准的执行器。
- 仅保存配置须 `apply` 才更新命令包快照；升级、重装或删除前先结束或 `stop` 活跃任务。
- 详细协议与适配器开发见 `skills/spawn-subagent/docs/README.md`。
