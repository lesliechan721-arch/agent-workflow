# Dev Workflow

把方案调研、开发设计、切片多代理实现、故障定位、重构简化、性能优化、分层审查、真实验证、受控 PR 交付与复盘交接整合在一套可组合的开发工作流里：既可以通过手动入口按阶段或一站式推进，也可以按场景直接触发单项工程与验证能力。

## 安装

```bash
aw target set codex claude
aw plugin install dev-workflow --scope user
```

支持 Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI 和 Grok Build；`generic` 只输出通用 Skills。

安装会自动检查同源依赖：

- `decision-kit`：产品决策访谈与原型校准
- `web-feedback`：多候选 UI 原型对比壳打包、托管预览与页内结构化批注落盘
- `human-content`：复杂结构与决策材料清晰呈现
- `agent-subagent`：跨平台子代理 4 档路由、领域专长选型与外部 `run` 生命周期管理
- `agent-content-toolkit`：Agent-Facing 制品（`SKILL.md`、`AGENTS.md`、Prompt、Playbook 与 Reference）的统一写作、重构与只读评审标准
- `agent-skill-toolkit`：Agent Skill 及多 Skill 组合的创建、修改、重构、只读评审、静态包校验（`agent-skill`）与目标 Skill 批量演进、跨仓及独立反思（`reflect-agent-skill`）

可选软协作插件：`agent-orchestrate`（单 Skill `orchestrate-swarm`，单池双档，承接大批量分片覆盖、常规竞速与已获授权的高返工多方向竞争试验）；单装 `dev-workflow` 不会拉取它，未安装时自动无损降级至 `spawn-subagent`。

本插件与上述依赖均**零必填配置、开箱即用**，无需初始化引导页。

## 包含的 Skill

### 显式手动入口（10 个）

仅由用户显式调用（Codex 关闭隐式触发，Claude Code 关闭模型自触发；`generic` 仅在 `metadata` 记录手动调用意图），不会被其他工作流自动拉起：

| Skill | 什么时候使用 |
| --- | --- |
| [`dev-workflow`](skills/dev-workflow/README.md) | 从完整目标出发，自动选入调研、设计、实现、受控行为评测、故障修复、重构简化、性能、持续寻优、自定义元路线、积压账本统一分诊或会话环境复盘并完成验证闭环（需求模糊先过前置设计阶段） |
| [`dev-research`](skills/dev-research/README.md) | 查证问题、代码机制、历史设计理由与现状评估，支持仓外轻量隔离探针与须授权多方向竞争试验（产品代码零写入，默认对话直答，按需落盘 `<task>/research/<topic>.md`） |
| [`dev-design`](skills/dev-design/README.md) | 经事实摸底、需求对齐、原型优先校准与架构定形，默认落盘可快速人审与跨会话交接的轻锚点 `spec.md`，严格停在写代码前 |
| [`dev-implement`](skills/dev-implement/README.md) | 从已确认规格或清晰需求推进实施，支持先审切片计划、暂停与续跑。续跑按剩余工作、审查阻塞按本次修复范围重新分工。多个独立切片、并行写、复杂跨模块改动、引入/改写跨 await/跨进程共享状态、锁/租约、状态机、异步取消或安全边界、跨多文件修核心阻塞、主控上下文明显受干扰、同一缺陷修后未解或前提被推翻时，须外派干净上下文实现者。其余清晰单切片默认主控直写。无法委派或你指定直做时，主控接手并说明限制。按需建 `plan.md`，是否独立验审取决于累计改动和你的要求。 |
| [`dev-retro`](skills/dev-retro/README.md) | 与 `dev-workflow` 共用权威复盘方法的快捷入口：排查 7 类环境摩擦与重复错，高风险提案前置独立复核后输出分层行动分桶提案，获批硬化仓库、直修仓内 Skill 事实纠偏/无损去重，并将行为规则摩擦记为观察卡 |
| [`dev-guard-author`](skills/dev-guard-author/README.md) | 为历史仓或演进中项目建设并维护原生静态门禁、自缩减棘轮、带过期/移除条件的行内特例与 CI 接线；维护期巡检传感器钝化、特例健康度与验证/文档漂移线索（只探不代劳） |
| [`dev-handoff`](skills/dev-handoff/README.md) | 把当前会话浓缩为含时间戳漂移警示、`Suggested Skills`、产物路径指针与 `<REDACTED>` 脱敏的便携交接单，默认写入系统临时目录（`$TMPDIR` / `%TEMP%`） |
| [`dev-pr`](skills/dev-pr/README.md) | 预检分支、基线、远端实时同步态与已有 open PR（显式要求先提交时按安全边界本地 commit），展示紧凑预览后暂停确认；获批后再按需普通推送并创建（默认 ready）或更新远端 PR（已有 PR 保持原状态，禁强推与默认主分支，离线降级本地草稿） |
| [`dev-verify-author`](skills/dev-verify-author/README.md) | 为项目创建或维护可冷启动复跑的运行验证 Skill（五段闭环、可执行脚本与用户视角功能地图） |
| [`dev-formal-verify-author`](skills/dev-formal-verify-author/README.md) | 为并发交错、锁租约、乱序状态机或安全解析器等高危代码创建或维护形式化验证 Skill 与同步基准 |

### 主动工程与验证能力（6 个）

按任务语义自动触发，也可显式点名调用：

| Skill | 什么时候使用 |
| --- | --- |
| [`dev-debug`](skills/dev-debug/README.md) | 亲手复现故障、二分排除假设锁定根因，或对已有运行捕获（日志、profile、堆快照、trace）做保真只读诊断 |
| [`dev-architect`](skills/dev-architect/README.md) | 跨模块/接口改动写代码前，先用调用示例和具体类型签名定清边界与状态所有权（存在真实结构分叉时做双方案对比） |
| [`dev-tdd`](skills/dev-tdd/README.md) | 新增/修改自动化测试或要求先红后绿 TDD 回归保护，过滤锁内部实现的伪测试 |
| [`dev-review`](skills/dev-review/README.md) | 只读双轴审查规格反盲从、代码质量与影响面，主控怀疑式分诊并严守收敛上限；核心高危可运行变更并轨异构错位边界实测（单家族降 1 席） |
| [`dev-verify`](skills/dev-verify/README.md) | 在真实 CLI、API、UI、存储或异步表面执行四象限行为实测，拦截编译绿等代理指标伪通过并上报 Spec 疑点 |
| [`dev-benchmark`](skills/dev-benchmark/README.md) | 按 7 项硬核检验核查延迟、吞吐、提速/回归声明，给出明确裁决 |

## 典型用法

```text
使用 $dev-research 对比本地 SQLite 与 JSONL 方案，结合当前仓库定位先给建议，不写 spec。
```

```text
使用 $dev-design 为这套插件配置迁移形成可实施设计，说明状态所有权和未决项，先不写代码。
```

```text
使用 $dev-implement 按 .dev-workflows/config-migration/spec.md 推进实现与独立验证。
```

```text
使用 $dev-implement .dev-workflows/config-migration/spec.md，只拆切片落盘 plan.md 和 tasks/，先停在开工前给我审阅。
```

```text
使用 $dev-workflow 新增带并发上限和取消清理的导出命令，并用真实 60k 行样本验证。
```

```text
使用 $dev-workflow 整理 .dev-workflows/backlog.md，先只读核实全部活跃卡片再听我拍板清理或开工。
```

```text
使用 $dev-pr 预览并创建面向 main 的 PR，确认前不要推送。
```

```text
审查当前分支相对 main 的改动与隐蔽影响面；如果触及并发锁或持久格式，直接做实测压测。
```

## 验证与审查候选池配置（零必填，支持 `common` 跨平台共享）

插件自身 0 必填。常规切片编码、调试与调查委派直接沿用 `agent-subagent` 的路由策略与自省选型；若另装可选插件 `agent-orchestrate`，其统一候选池（单池双档）可在该插件中按需配置。

`dev-workflow` 暴露 3 个可选候选池（`verifyPool`、`reviewPool` 与 `adversarialReviewPool`），均采用统一 `CandidatePool` 对象 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..16] }`（条目支持 `{ executor?, model?, minEffort?, maxEffort?, useWhen? }`，可在 `common` 一次配置并按平台覆盖，给 `native` 精确锁模型或上下限时须在目标平台层配置；角色池列入即授权、不按 `modelProfiles.tiers` 排除）：

- `verifyPool`：按需用于 `dev-verify` 在未自动化真实表面（浏览器 UI 视觉、真实外部宿主或无 e2e 活体服务）的独立干净上下文实测（目标档位 `standard`，按 `modelProfiles` 专长与 `useWhen` 匹配，UI/视觉核对避开纯文本模型）；留空沿用 `agent-subagent` 策略与自省选席，推荐 `scope: "prefer"`。
- `reviewPool`：用于 `dev-review` 常规、Agent-Facing（默认 1 席异构融合，重变更按需跨家族双席）、纯设计/计划与 R2/有界终态复核的独立审查（目标档位 `strong`，默认与作者模型家族异构；具体配席与分流规则见 [`dev-review`](skills/dev-review/SKILL.md)）；未配置 `adversarialReviewPool` 时也自动作为边界实测的回退池；留空沿用 `agent-subagent` 策略与自省选席，推荐 `scope: "prefer"`。
- `adversarialReviewPool`：用于 `dev-review` 核心高危并轨席 B、显式边界压测与关键运行时争议定向实测（目标档位 `frontier`，高危并轨 1 席与席 A 跨家族异构，显式压测双家族 2 席、单家族 1 席禁克隆），便于将深度纯只读审查模型与高执行边界探针模型物理隔离；留空自动回退复用当前平台生效的 `reviewPool`（均留空则沿用 `agent-subagent` 策略与自省选席），多席异构补位项请留空 `useWhen`，模型专长与档位统一在 `agent-subagent` 的 `modelProfiles` 维护。

所有候选池均遵循 `agent-subagent` 统一裁决优先级（任务禁外发最高，基座 `routingMode=native-only` 全局拦外部；包括本机 `generic` 在内的全部 8 个本机目标均完整保留池内外部执行器；因本插件依赖静态命令插件 `web-feedback`，不支持离线 `aw dev skill export`）。

## 边界

- **只读与设计硬边界**：
  - `dev-research` 默认零仓库写入对话直答，仓外轻量探针与须授权多方向竞争试验均不修改产品代码与 `.git/`，不进入 `spec.md` 仪式；`dev-design` 严格停在写代码之前。
  - `dev-workflow` 的积压分诊/复盘路线、`dev-retro` 与 `dev-guard-author` 维护模式阶段 1 严格只读暂停，仅在确认批准后改仓库、仓内可写一手 Skill 的事实/无损整理源码、原生静态门禁或账本（严禁修改已安装插件缓存、托管运行包与构建产物）。
  - `dev-handoff` 默认仅写系统临时目录并脱敏为 `<REDACTED>`，不覆写活跃 `plan.md`；`dev-review`（含独立边界实测）与自动收口中的独立 `dev-verify` 严守不改产品源码（验证脚本落本轮证据目录并提议沉淀）。
- **过程目录与 Git 边界**：`dev-implement` / `dev-workflow` / `dev-design` 未入 Git 追踪的 `.dev-workflows/<task>/` 过程目录默认锚定主工作树根、不自动 `git add` 或提交且完成后保留；同波并发写入才创建临时切片 worktree 并于合回后清理；显式暂停默认不自动创建 `wip:` commit，实施中绝不自动 `git push` 或建 PR。需要推送并创建或更新远端 PR 时显式调用 [`$dev-pr`](skills/dev-pr/README.md) 经预览确认后执行。
- **外部传输边界**：遵循 `agent-subagent` 统一裁决优先级——任务明确禁止外发时绝对限定宿主原生，基座将 `routingMode` 设为 `native-only` 时同样全局限定原生。
- **验证与防呆边界**：
  - 涉及 Agent-Facing 行为变更时，设计阶段逐条约定验证级，实施阶段按约验证后再交付。在线实测的授权与交付边界见 [dev-implement](skills/dev-implement/README.md)。
  - 原生静态门禁、自缩减棘轮与 CI 接线由手动 `$dev-guard-author` 建基与维护（坏基线即停不改业务源码，跨领域漂移只探不代劳）；长期运行验证与形式化验证 Skill 分别由手动 `$dev-verify-author` 与 `$dev-formal-verify-author` 建设和维护（维护期严禁修改产品源码）。
  - `$dev-retro` 聚焦会话环境摩擦复盘、仓库硬工程与 Skill 摩擦捕获（行为规则演进与跨仓反思留待手动 `$reflect-agent-skill` 批量重构），统一两阶段审批，仅对重复出现 ≥2 次的系统性错误类启动架构级硬化。
  - 部署、删真实数据、强推共享分支、对外发信等不可逆动作须先获明确授权。
- **跨会话双态账本**：主工作树 `.dev-workflows/backlog.md` 存放自包含 `open` / `deferred` 双态卡片——写入型开发收口对跨范围实证项在安全条件（账本已被忽略或位于非 Git 目录且已存在，且非必过门禁失败）下免确认自动记卡并附分档回执，只读入口与未忽略的 Git 仓（含已跟踪账本）仍须写前确认；统一由 `$dev-workflow` 四桶分层整理核实并路由消费，消费落地/失效/关闭即删卡并回显，子代理禁写，常规开发启动零读取。
