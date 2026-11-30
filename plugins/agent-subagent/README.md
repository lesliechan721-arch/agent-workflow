# Agent Subagent

组织已授权的通用子代理委派、原生与外部执行器批量自省、极简动态路由与跨平台调度。

## 安装与平台支持

本插件**零必填配置、开箱即用**，无需逐平台初始化，面向全部 9 个 AW 目标平台按实际能力自动渲染交付物：

```bash
aw plugin install agent-subagent --scope user
```

- **8 个 Native 平台**（Codex、Claude Code、Antigravity、Cursor、OpenCode、Pi、GitHub Copilot CLI、Grok Build）：均交付 `spawn-subagent` 技能及共享托管命令包 `<来源>/agent-subagent`，调用入口由 AW 按当前平台自动绑定为 `aw command run <来源>/agent-subagent/<platform> --`。
  - **Antigravity 原生调度**：顶层交互会话默认优先使用 `swarm`（涵盖只读调研、独立咨询与代码修改，直接通过 `swarm models` 查看原生全量模型，核验后 `kill` 清理）；仅无头 CLI、嵌套子会话或请求字面点名宿主内置 `TypeName` 时回退 `invoke_subagent`。
  - 全平台统一使用调用方指定角色或宿主默认角色（未指定角色时并入 `assets/task-instructions.md` 核心边界），不注册原生专属角色。
  - 未配置外部执行器且无自定义规则时，渲染器自动折叠为极简原生路径并省略外部执行与通讯文档。
- **`generic` 通用平台**：交付纯通用版 `spawn-subagent` 与中性任务指令，不含 AW 托管命令与外部委派文档。

## 包含的 Skill

`spawn-subagent` 用于已授权的实际委派、上下文准备、按需求选型（含多席位与异构对比）、并行自省、等待、续接与产物验收。仅讨论是否委派或执行者直接完成已分配任务时不触发。

```text
使用 spawn-subagent，把这项已授权的实现交给合适的执行者。
```

## 路由配置、自省与外部执行

插件采用 **“严格 5 级优先级 + 统一候选原语 + 扁平场景规则 + 实时自省”** 模型，全部路由项均可选：

- **零必填路由配置（支持 `common` 跨平台一次配好，也可按平台覆盖）**：
  - `routingMode`：默认 `auto`（常规单席任务优先宿主原生省冷启动；遇异构、长上下文、外部专长或非空外部候选池时启用允许的外部执行器）；设为 `native-only` 即作为**全局默认禁外发护栏**，拦截所有插件候选池与场景规则中的外部成员（仅当任务允许外发且用户当轮口头点名外部执行器时放行）。
  - `budgetProfile`：默认 `balanced`（常规不自动开 `max`/`ultra`）；可选 `economy` / `quality`。
  - `defaultCandidates[]`（可选）：统一候选成员 `{ executor?, model?, reasoningEffort? }` 列表——留空自动纳入 `native` 与全部 `auto` 外部执行器；填写即限定第 5 级默认路由范围（例如填 `[{ executor: "native" }]` 可让常规任务只走原生、上层专属池仍用外部）。`common` 层允许为外部执行器锁定模型，`native` 仅占位；需精确锁某宿主原生模型时在对应平台层配置。
  - `routingRules[]`（可选）：扁平单候选场景规则 `{ applicability, executor?, model?, reasoningEffort?, note? }`，按顺序匹配首个适用场景，省略模型即走自省。
- **外部执行器注册表（`subagentCommands[]`）**：
  - 内建 `codex`、`claude-code`、`antigravity` 及自定义 `custom`、`custom-managed` 适配器，全部基于工作区目录运行；支持 `description`、`modelsPolicy`（`merge`/`override`）、`models[]`、`communication`、`resume`、`permissionMode` 等。
  - 新增 `routingScope`（默认 `auto` | `explicit-only`）：设为 `explicit-only` 可防止昂贵或专有执行器被自动发现误触，同时仍允许在显式候选池、场景规则或当轮口头点名中使用。
- **批量并行与按需原生自省（`inspect`）**：
  - 支持 `inspect --all`（并发探测全部 `auto` 外部执行器）、多 `--executor`（精确并发探测指定执行器）及只读 `inspect --executor native`（Codex / Claude 按需升降配原生模型；其余无探针平台平滑回退宿主默认；Antigravity 顶层优先 `swarm models`）。
- **运行留存**：运行记录存于 `~/.aw-subagent`，保留期由 `subagentRetentionHours` 控制（默认 24 小时，`0` 表示永不过期）。

## 升级说明（`0.2.0 → 0.3.0`）

`0.3.0` 移除了旧版固定档位字段（`generalTaskProfile`、`simpleTaskProfile`、`complexTaskProfile`、`advancedTaskProfile`、`taskCustomProfiles`）。若此前已保存旧版配置，请按需清理并重新应用：

```bash
aw plugin config reset agent-subagent --yes                       # 清除 common 层旧配置
aw plugin config reset agent-subagent --platform <target> --yes   # 如曾在特定平台层保存过旧配置，按平台逐一清除
```

## 影响与边界

- 外部执行与动态自省会使用对应 CLI 的真实认证与配置并可能访问网络；外部任务可能产生模型费用，须仅注册可信且已获准的执行器。
- 仅保存配置须 `apply` 才更新命令包快照；升级、重装或删除前先结束或 `stop` 活跃任务。
- 详细协议与适配器开发见 `skills/spawn-subagent/docs/README.md`。
