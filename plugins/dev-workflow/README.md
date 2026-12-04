# Dev Workflow

把开发设计、功能实现、故障定位、重构简化、性能优化、分层审查与真实验证整合在一套可组合的开发工作流里：既可以通过手动总入口按目标走完整路线，也可以按场景直接触发单项工程与验证能力。

## 安装

```bash
aw target set codex claude
aw plugin install dev-workflow --scope user
```

支持 Codex、Claude Code、Antigravity、Cursor、OpenCode、Pi、GitHub Copilot CLI 和 Grok Build；`generic` 只输出通用 Skills。

安装会自动检查同源依赖 `decision-kit`、`human-content` 和 `agent-subagent`，分别提供产品决策访谈/原型、复杂材料清晰呈现与跨平台子代理定向自省调度。本插件与 `agent-subagent` 均**零必填配置、开箱即用**，无需初始化引导页。

## 包含的 Skill

### 显式手动入口（4 个）

仅由用户显式调用（Codex 关闭隐式触发，Claude Code 关闭模型自触发），不会被其他工作流自动拉起：

| Skill | 什么时候使用 |
| --- | --- |
| [`dev-workflow`](skills/dev-workflow/README.md) | 从完整目标出发，自动选入设计、功能、修错、重构、性能、持续寻优或大型组合路线并完成验证闭环（模糊功能先过前置设计阶段） |
| [`dev-design`](skills/dev-design/README.md) | 经事实摸底、需求对齐、原型优先校准与架构定形，默认落盘可快速人审与跨会话交接的轻锚点 `spec.md`，严格停在写代码前 |
| [`dev-correct`](skills/dev-correct/README.md) | 把仓库里反复出现（≥2 次）的错误按“架构 → 类型/Lint → 行为测试 → 文档”逐级固化为防线 |
| [`dev-verify-author`](skills/dev-verify-author/README.md) | 为项目创建、维修或维护可复跑的验证基础设施、功能地图或形式化模型 |

### 主动工程与验证能力（8 个）

按任务语义自动触发，也可显式点名调用：

| Skill | 什么时候使用 |
| --- | --- |
| [`dev-investigate`](skills/dev-investigate/README.md) | 只读解释代码运行机制与状态权威（How）、查证历史设计理由（Why）或分析 profile/heap/trace 捕获 |
| [`dev-debug`](skills/dev-debug/README.md) | 亲手复现故障、二分排除假设并用运行证据锁定根因（不凭猜测叠补丁） |
| [`dev-architect`](skills/dev-architect/README.md) | 跨模块/接口改动写代码前，先用调用示例和两套具体类型签名定清边界与状态所有权 |
| [`dev-arena`](skills/dev-arena/README.md) | 面对高代价或有实质分歧的设计/实现，并行生成多个独立候选、经独立裁判评判后选基并手工嫁接优点 |
| [`dev-tdd`](skills/dev-tdd/README.md) | 新增/修改自动化测试或要求先红后绿 TDD 回归保护，过滤锁内部实现的伪测试 |
| [`dev-review`](skills/dev-review/README.md) | 只读审查代码、PR、设计或变更影响面；可运行高危变更或显式压测请求自动升级多代理实测破防 |
| [`dev-verify`](skills/dev-verify/README.md) | 在真实 CLI、API、UI、存储或异步表面核验改动是否兑现承诺，拦截编译绿等代理指标伪通过 |
| [`dev-benchmark`](skills/dev-benchmark/README.md) | 按 7 项硬核检验核查延迟、吞吐、提速/回归声明，给出明确裁决 |

## 典型用法

```text
使用 $dev-design 为这套插件配置迁移形成可实施设计，说明状态所有权和未决项，先不写代码。
```

```text
使用 $dev-workflow 新增带并发上限和取消清理的导出命令，并用真实 60k 行样本验证。
```

```text
审查当前分支相对 main 的改动与隐蔽影响面；如果触及并发锁或持久格式，直接做实测压测。
```

```text
核验这次索引构建优化的提速数字是否可信，给出交替多轮中位数、极差和真实瓶颈。
```

## 统一候选池配置（零必填，支持 `common` 跨平台共享）

插件自身 0 必填。常规编码、调试与调查委派直接沿用 `agent-subagent` 的路由策略与自省选型；`dev-arena` 与 `dev-review` 默认优先跨模型家族异构（允许范围内仅单家族时保留多席同源隔离并如实披露）。如需指定专属成员池，可在 `common` 一次配置并按平台覆盖（仅给 `native` 精确锁模型或强度时须在目标平台层配置），每个池均采用统一 `CandidatePool` 对象 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..N] }`，条目支持 `{ executor?, model?, tiers?, efforts?, useWhen? }`（`tiers` 为 4 档集合，`efforts` 单选锁定、多选自适应）：

- `arenaPool`：`dev-arena` Phase B 竞争候选池（1–16 项，推荐 `scope: "prefer"`，偏向 `strong`）。留空按 `agent-subagent` 允许范围经自省组 2–3 席；可通过 `tiers`/`useWhen` 限定场景条件并在 `prefer` 模式下向基座补齐缺失家族（非匹配条目会被直接排除；在 `strict` 池中若需多席跨家族并行，请为补位成员留空 `useWhen` 或覆盖更宽场景）。
- `arenaJudgePool`：`dev-arena` Phase C 独立只读裁判候选池（1–8 项，推荐 `scope: "strict"`，偏向 `frontier`）。留空选 1 席深度推理裁判并优先避开 Phase B 参赛家族；`strict` 模式下严格限定裁判范围，绝不溢出池外。
- `reviewPool`：共用于 `dev-review` 常规独立视角审查（偏向 `strong`，择优 1 席与作者异构）与对抗实测（偏向 `frontier`，择优 2 席跨家族异构）的候选池（1–16 项，推荐 `scope: "prefer"`）；可通过 `tiers`/`useWhen` 为对抗压测等特定场景加条件，并为通用审查/第 2 席异构留空 `useWhen`（若设为 `strict` 且条目声明了 `tiers`，请同时覆盖 `strong` 与 `frontier` 或留空 `tiers`，避免对抗实测无可用条目）。

所有候选池均遵循 `agent-subagent` 统一 5 级决策主链路（任务禁外发最高，基座 `routingMode=native-only` 全局拦外部；基座允许外发时，入选候选放行池内 `explicit-only` 执行器，被 `useWhen` 排除的条目既不选中也不放行）。

## 升级说明（`0.2.0 → 0.3.0`）

`0.3.0` 将原平铺数组 `arenaCandidates`、`arenaJudgeCandidates`、`reviewCandidates` 升级为统一候选池对象 `arenaPool`、`arenaJudgePool`、`reviewPool`（含必填 `scope` 与带可选 `useWhen` 的 `candidates[]`）。此前若已保存旧字段，请按需清理并重新应用：

```bash
aw plugin config reset dev-workflow --yes                      # 清除 common 层旧配置
aw plugin config reset dev-workflow --platform <target> --yes  # 如曾在特定平台层保存过旧配置，按平台逐一清除
```

## 边界

- **只读与设计硬边界**：`dev-design` 严格停在写代码之前；`dev-investigate`、`dev-review`（含对抗破防）只读报告，不直接修改产品代码。
- **外部传输边界**：遵循 `agent-subagent` 统一裁决优先级——任务明确禁止外发时绝对限定宿主原生，基座将 `routingMode` 设为 `native-only` 时同样全局限定原生。
- **验证与防呆边界**：`dev-verify` 不会在缺少入口时越权建设整套验证资产（需显式启动 `$dev-verify-author`）；`dev-correct` 只固化重复出现 ≥2 次的错误类；不可逆外部动作（部署、删真实数据、强推共享分支、对外发信）仍需明确授权。
