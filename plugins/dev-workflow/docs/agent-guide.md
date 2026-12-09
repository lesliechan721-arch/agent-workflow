# Dev Workflow 使用与配置指南

本指南面向协助用户选型、配置与排错 `dev-workflow` 的 Agent。本插件为**纯静态、零必填配置**的 15-Skill 开发工作流与工程验证插件，支持全 8 平台（`generic` 仅交付通用 Skills）。

- **同源直接依赖**：`decision-kit`、`human-content`、`agent-subagent`、`agent-orchestrate`、`agent-content-toolkit`。
- **跨插件片段绑定（`fragments`）**：消费 `agent-subagent` 的 `candidate-pool` 提供方，分别向 `dev-verify`（`verify-independent`）与 `dev-review`（`review-independent`、`review-adversarial`）渲染候选池规则。

## 15 个 Skill 入口分工

### 显式手动入口（8 个，关闭模型自动触发，需用户显式点名调用）

| Skill | 适用场景与核心边界 |
| --- | --- |
| `dev-workflow` | 一站式总控入口，按目标自动路由至 8 条正交 Playbook：**`research`**（调研）、**`design`**（设计）、**`implement`**（切片实现）、**`bug-fix`**（故障修复）、**`refactor`**（重构简化）、**`perf`**（单次性能优化）、**`hillclimb`**（预算内持续寻优）、**`compose`**（自定义多阶段元路线），需求模糊自动先过前置设计 |
| `dev-research` | 只读方案调研与选型建议，默认对话直答、不落 `spec.md`（按需写 `<task>/research/<topic>.md`） |
| `dev-design` | 事实摸底、需求对齐、原型校准与轻锚点 `spec.md` 落盘，**严格停在写代码之前** |
| `dev-implement` | 从已确认 `spec.md` 或清晰需求分级切片（Tier 0/1/2）、按需隔离多代理并行实施与独立验真/审查收口；支持只拆切片停在开工前与中断零返工续跑 |
| `dev-retro` | 排查会话与 Git 历史中的重复（`>= 2` 次）环境摩擦与系统性错误类；先输出只读分级提案，逐项批准后按“架构 → 类型/Lint/CI → 测试 → 规范”硬化 |
| `dev-handoff` | 将当前会话浓缩为含时间戳与 `<REDACTED>` 脱敏的便携交接单，默认写入 `$TMPDIR`（不覆写活跃 `plan.md`） |
| `dev-verify-author` | 为项目创建或维护冷启动可复跑的长期运行验证 Skill（如 `.agents/skills/verify-<app>/`，含 Launch/Doctor/Drive/Evidence/Cleanup 五段闭环与功能地图）；维护期严禁改产品源码 |
| `dev-formal-verify-author` | 为并发交错、锁租约、乱序状态机或关键解析器创建或维护形式化验证 Skill（如 `.agents/skills/verify-formal-<area>/`，TLA+/TLC、代码级验证器或属性测试）；严禁削弱属性换通过 |

### 主动工程与验证能力（7 个，模型可自动触发，也可显式调用）

| Skill | 适用场景 | 易混边界 |
| --- | --- | --- |
| `dev-investigate` | 只读解释代码机制、状态权威、历史设计理由或 profile/trace | 仅调查分析，不改代码 |
| `dev-debug` | 亲手复现故障、二分假设并用运行证据锁定根因 | 与 `dev-investigate` 区分：聚焦故障复现与修复 |
| `dev-architect` | 跨模块/接口改动写代码前用调用示例与两套类型签名定清边界 | 局部单文件实现无需调用 |
| `dev-tdd` | 新增/修改自动化测试或先红后绿回归保护 | 过滤只锁内部实现或自证 mock 的伪测试 |
| `dev-review` | 只读双轴审查（轴 A 规格反盲从 + 轴 B 代码质量与影响面），高危可运行变更自动升级 2 席对抗实测破防 | 只读不改代码；仅验证功能是否跑通用 `dev-verify` |
| `dev-verify` | 在真实 CLI/API/UI/存储/异步表面执行四象限行为实测，按 Delta-First 映射项目 `verify-*` 为 `Hit`/`Gap`/`Stale` | 性能数字核验转 `dev-benchmark`；建长期资产用 `dev-verify-author` |
| `dev-benchmark` | 按 7 项硬核检验核查延迟、吞吐与提速/回归声明 | 拦截单次计时或无基线宣称提速 |

## 验证与审查候选池配置（`verifyPool` & `reviewPool`）

本插件仅暴露 2 个可选非敏感配置字段（均在 `common` 共享配置、可按平台覆写；`native` 条目锁定具体 `model` 或 `efforts` 须传 `--platform <target>`）。两者均复用 `agent-subagent` 的 `CandidatePool` 结构 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..16] }`：

| 字段 | 消费入口与用途 | 推荐档位与选席策略 | 配置陷阱 |
| --- | --- | --- | --- |
| `verifyPool` | `dev-verify` 独立干净上下文实测验真（**1 席**） | 偏向 `standard`；UI/视觉与 CLI/API 可用 `useWhen` 分流，视觉核对避开纯文本模型 | 留空沿用 `agent-subagent` 路由与自省；推荐 `scope: "prefer"` |
| `reviewPool` | `dev-review` 常规独立视角审查（**1 席**，与作者异构）与对抗实测破防（**2 席**，跨家族异构） | 常规偏向 `strong`；对抗偏向 `frontier` | **若设 `scope: "strict"` 且条目填了 `tiers`，必须同时覆盖 `strong` 与 `frontier`**（或留空 `tiers`），否则升级对抗实测时无可用条目；多席异构补位条目请留空 `useWhen` |

- **配置顺序与动态建议**：
  1. 若要在候选池使用外部执行器，必须先在 `agent-subagent` 的 `subagentCommands` 中保存并 `apply` 该 `key`（跨插件 `valueRef` 只读上游已保存配置，不读草稿）。
  2. 可用 `aw plugin config suggestions <source/dev-workflow> verifyPool.candidates --platform <target> --json` 与 `reviewPool.candidates` 查询推荐组合。
  3. 保存后必须运行 `aw plugin config apply <source/dev-workflow>`，AW 才会通过 `agent-subagent` 的 `candidate-pool` 片段提供方重新渲染 `dev-verify` 与 `dev-review` 的物化正文。
- **不归本插件配置的路由**：常规切片编码/调试委派沿用 `agent-subagent`（`routingMode`、`budgetProfile`、`defaultPool`、`native`）；平行扇出（`swarmPool`）与多方案竞争（`arenaPool`、`arenaJudgePool`）在依赖插件 `agent-orchestrate` 中配置。

## `verify-*`、`agent-subagent` 与工作区安全边界

- **`verify-*` 资产协作**：`dev-verify` 只消费项目既有 `verify-*`（按变更对账 `Hit` 跑定向命令，`Gap`/`Stale` 现场补实测，并在末尾提出沉淀建议），绝不自动改写项目验证资产；创建或系统维护 `verify-*` 与 `verify-formal-*` 分别交由用户显式调用 `dev-verify-author` 与 `dev-formal-verify-author`。
- **与 `agent-subagent` 的裁决优先级**：所有候选池均服从基座裁决——任务明确禁外发最高，`agent-subagent` 的 `routingMode: "native-only"` 全局拦截所有外部候选池成员；`generic` 目标渲染时会剥离外部执行器条目，若剩余原生条目仍含约束则回落 `prefer`，否则回落默认。
- **只读、过程目录与 Git 底线**：`dev-research`、`dev-design`、`dev-investigate`、`dev-review` 与自动收口中的独立 `dev-verify` 严守不改产品源码；`.dev-workflows/<task>/` 过程目录默认不自动 `git add`/提交；实施中绝不自动 `git push` 或建 PR。

## 常见故障排错

| 症状 | 根因 | 核查与处理 |
| --- | --- | --- |
| 配置 `verifyPool` / `reviewPool` 时外部执行器 `key` 校验不通过 | 跨插件 `valueRef` 找不到上游已保存 `key` | 先查 `aw plugin config get <source/agent-subagent> subagentCommands --json`，确认已保存对应 `key`（且非未保存草稿） |
| 改完 `verifyPool` / `reviewPool` 但审查或验证仍沿用旧路由 | 保存后未 `apply`，或 `agent-subagent` 未同步 | 执行 `aw plugin config apply <source/dev-workflow>`；若片段渲染报错，先同步 `agent-subagent` |
| 候选池配了外部执行器却始终只走宿主原生 | 基座开启全局禁外发，或当前目标为 `generic` | 检查 `aw plugin config get <source/agent-subagent> routingMode --json` 是否为 `"native-only"`，以及 `aw target list --json` |
| `dev-review` 升级对抗实测时无可用候选 | `reviewPool.scope: "strict"` 且条目 `tiers` 未覆盖 `frontier`（或全部条目填了互斥 `useWhen`） | 放宽为 `"prefer"`，或补充覆盖 `frontier` 且留空 `useWhen` 的异构候选 |
| 日常对话未自动触发 `dev-workflow` / `dev-design` / `dev-implement` | 8 个主流程入口按设计关闭了模型隐式调用 | 提示用户显式调用（如 `$dev-workflow` 或 `/dev-design`） |
