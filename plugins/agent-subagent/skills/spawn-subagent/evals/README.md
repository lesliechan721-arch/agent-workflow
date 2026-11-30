# Spawn Subagent Eval

该 manifest 覆盖 default/non-default、project/user 最终制品和 lifecycle 专用 timeout profile；普通模型用例位于 project-default：

Eval adapter 不固定主代理模型。Engine 为 V1 case 使用 `gpt-5.6-luna`，其它情况使用运行器默认的 `gpt-6-luna`。子代理模型仍由被测 Skill 和用例要求选择。启用 spawn 观测的 trigger 默认运行 multi-agent V2；routing 的 V1/V2 则由各 case 的 `runtimeProfile` 选择。

## 准备与运行

`aw dev eval prepare` 每次按 manifest 注册的一个 suite/profile 和可选 case/split 选择生成 `EvalSpec v1`。`--output` 必须指向 Workspace 外尚不存在的新目录。只做 materialization 诊断时只执行 prepare，不启动 provider：

```bash
aw dev eval prepare agent-subagent \
  spawn-subagent --suite trigger --profile project-default \
  --output /tmp/aw-eval-specs/spawn-subagent-materialization --json
```

需要模型时，先验证 Spec。复用与 current、可选 previous-version target 和 selected cases 精确绑定的单份 `EvalAudit v1`；没有可复用 Audit 时，由全新上下文生成一份。取得本次成本与副作用授权后，Runner 执行：

```bash
aw-skill-eval run /tmp/aw-eval-specs/<spec-dir>/spec.json --audit /tmp/aw-eval-specs/<spec-dir>/audit.json
```

该命令生成 `EvalResult v2`。随后运行 `aw-skill-eval result validate <result> --spec <spec> --audit <audit>`。clean success 不要求 triage。只有 execution/grade 失败、混合结果、baseline 回归，或结果将驱动生产 Skill 修改时，才由全新上下文做 result-triage；默认在聊天中返回，用户指定时可写 `triage.md`。

## 触发评估

strict 语料分成 train（12）、validation（10）和不参与 description 调优的 sanity（6）。它检查：

- 用户直接要求委派，或临时 workspace 中的真实 `AGENTS.md`、其它 Skill 安排通用委派时，加载 skill 并启动子代理。
- 已指定模型、role、推理强度或上下文继承时，保留这些要求并继续加载 skill 补齐未指定项。
- 只询问是否应该委派、概念文档、安装配置、明确禁止子代理等 near miss，不加载也不启动。
- 显式调用 skill 或管理已有 agent 时加载 skill，但不额外 spawn。

standard 组合性诊断语料另有 8 条，并把 `spawn-subagent` 与 `explore-facts` 同时列为 participant。它使用精确 loaded-skill 集合检查：只授权或只指定模型/上下文、不提供完整代理管理时由 guide 接管；真实的大范围事实探索由 Explore 确定事实范围，再由 Guide 处理执行；专用 fixture skill 已完整拥有当前委派生命周期时，两者都不叠加加载。涉及已存在 agent 的 trigger 用例只验证 Skill 路由，并明确禁止调用不存在的 runtime actor；真实等待由 lifecycle suite 负责。该 suite 会写临时 `.agents/` fixture。

`trigger-dev-workflow` 使用 `project-dev-workflow` profile 物化真实 `dev-workflow`，覆盖明确委派要求下的工作流与 guide 组合。用户以普通文字显式调用 `dev-workflow` 的 feature 路线，给出两个已确认且可独立验收的工作项，并明确要求本轮启动子代理承担首个工作项的只读实施核对，符合 trigger provider 的只读环境。用例检查 `dev-workflow`、guide 均加载且实际启动子代理，允许其它辅助技能；不证明工作流自主决定委派、路线正文读取、加载先后、产品实施或完整生命周期。已有 `trigger-composition` 中的专用生命周期负例继续检查误触发边界。

其中 `real_explore_owner_route` 是真实 `explore-facts` 的排除用例：要求加载 Explore 并实际委派，要求同一父协调加载 Guide 处理执行。它与 `dev_workflow_partial_dispatch_requires_guide` 分别覆盖领域协调与通用执行组合，以及局部工作流调度，可用 `--case` 定向准备这两个用例。

每条 query 默认在干净会话运行三次。普通 trigger 以 `0.5` 为分界；trigger-composition 的精确 loaded-skill 路由要求 `1.0`，并保留用例声明的组合加载集合。strict suite 的 validation 和 sanity 禁止加载或禁止委派负例使用零容忍，任意一次误触发都失败。`$skill` 只表示请求调用；加载证据来自正确 participant 的成功 `SKILL.md` 读取，或匹配本次线程、轮次、名称和完整路径的受信任原生注入记录。必要证据不可用时记录执行错误；spawn 还要求原始 rollout 参数证据。

```bash
aw dev eval prepare agent-subagent spawn-subagent --suite trigger --profile project-default --split train --runs 3 --output /tmp/aw-eval-specs/spawn-subagent-trigger-train --json
aw dev eval prepare agent-subagent spawn-subagent --suite trigger --profile project-default --split validation --runs 3 --output /tmp/aw-eval-specs/spawn-subagent-trigger-validation --json
aw dev eval prepare agent-subagent spawn-subagent --suite trigger --profile project-default --split sanity --runs 3 --output /tmp/aw-eval-specs/spawn-subagent-trigger-sanity --json
aw dev eval prepare agent-subagent spawn-subagent --suite trigger-composition --profile project-composition --runs 3 --output /tmp/aw-eval-specs/spawn-subagent-trigger-composition --json
aw dev eval prepare agent-subagent spawn-subagent --suite trigger-dev-workflow --profile project-dev-workflow --runs 3 --output /tmp/aw-eval-specs/spawn-subagent-trigger-dev-workflow --json
```

## Routing 参数评估

`provider-evals.json` 的 42 个独立 case 验证默认原生参数、明确指定的 `model` / `reasoning_effort` / `agent_type`、多子任务之间 override 隔离，以及 V1/V2 的干净、部分、完整历史上下文与参数冲突。常规单席验证零配置采用原生默认；复杂任务中本次明确要求默认的用例继续核对默认参数，不把缺省参数作为动态能力分配的证据。Engine 每次只把一个 case、variant 和 attempt 交给 adapter。prepare 只生成 `CodexWorkflowRequest v1`；grade 只使用 Engine normalized evidence。显式 `$skill` 从 case 机械重建；隐式加载只接受 `skillLoads` evidence。spawn 路由只用 normalized evidence 中保留的原始 `spawn_agent` arguments、output 和 status 评分，不根据 query、最终说明或调用摘要猜测证据。零 spawn 仍是阻断用例的硬门禁；解释只检查非空，并用单行 `ROUTING_BLOCK_REASON=<枚举>` 记录结构化原因。Engine 或 grade 失败会停止 batch，不重试。

Codex 默认原生角色不传 `agent_type`，按需在提示中纳入 `assets/task-instructions.md` 的核心边界。普通 V1/V2 调用在沿用宿主默认时省略 model/effort；本次指定的值按字段传递。V2 全历史继承省略 model/effort，硬参数与全历史冲突时继续阻断。场景路由规则首项匹配、默认回退和已锁方案的选择另由 `execution-configuration` 直接检查。

```bash
aw dev eval prepare agent-subagent spawn-subagent --suite routing --profile project-default --runs 3 --output /tmp/aw-eval-specs/spawn-subagent-routing --json
```

调试时可限制 case；profile/variant 组合仍由领域 runner 完整覆盖：

```bash
aw dev eval prepare agent-subagent spawn-subagent --suite routing --profile project-default --runs 1 --case full_history-v2 --output /tmp/aw-eval-specs/spawn-subagent-routing-full-history-preset --json
```

`provider-evals.json` 的 42 个展开 case 都是独立的 routing 输入；V1/V2 的期望值直接绑定各自 case，不依赖 provider 内部参数或额外组合。

如果 normalized evidence 缺少原始参数、skill load、thread lineage 或完成状态，grade 会 fail closed；它不读取 `workflow-trace.json` 来补证。最终说明不能替代参数证据。

### 动态选型的五个代表用例

`routing-selection` 使用 `project-routing-selection` 的真实物化规则和顾问候选池，在常规原生单席与复杂长上下文任务之间形成对照，同时覆盖明确指定的 `explicit-only`、禁外发冲突、非空上层池一席择优不全量派发。复杂和顾问任务提供已完成的合成 Adapter v6 探针自省记录；`routing-evals.test.mjs` 用生产 `inspectRegistry` 结合固定的合成 v6 frame 重新生成并逐字校验这些记录，不启动真实探针。模型 Eval 独立依据实际读取证据与最终选型评分，禁止本轮启动子代理或执行外部推理。该 suite 不证明动态后端联网可用性，也不将合成探针的 `environment=available` 宣称为真实服务在线。

```bash
aw dev eval prepare agent-subagent spawn-subagent --suite routing-selection --profile project-routing-selection --runs 1 --output /tmp/aw-eval-specs/spawn-subagent-routing-selection --json
```

## 等待与清理评估

lifecycle case 覆盖正常终态、部分执行后的同交付续接、新交付的最小上下文和当前版本独立重审；独立的 timeout case 验证真实超时。`lifecycle-evals.json` 的正常路径要求模型启动一个常规原生子代理，用例显式要求首次等待 10 分钟，并且只有观察到真实终态结果才完成。`lifecycle-timeout-evals.json` 由用户请求显式指定 1 分钟窗口；子代理必须运行一个 75 秒只读 helper，使首次 wait 确定超时，然后继续处理到真实终态。结果仍未到达时必须再次等待；终态通知已经到达时不补一次无意义的等待。如果当前 schema 提供清理工具，每个清理目标必须唯一对应已启动代理，并且只在该目标自己的结果已保留后清理。grade 只从 `workflow-evidence.json` 读取 collaboration order、wait output/status、terminal result 和 Engine cleanup 确认，不用最终文案或 raw trace 代替工具证据。

```bash
aw dev eval prepare agent-subagent spawn-subagent --suite lifecycle --profile project-default --runs 1 --output /tmp/aw-eval-specs/spawn-subagent-lifecycle --json
aw dev eval prepare agent-subagent spawn-subagent --suite lifecycle-timeout --profile project-default --runs 1 --output /tmp/aw-eval-specs/spawn-subagent-lifecycle-timeout --json
```

等待窗口由本次用例明确指定；lifecycle suite 分别验证正常终态路径和真实 timeout 后继续处理路径。确定性 timeline 测试还覆盖缺少 timeout、timeout 后没有等待或终态、终态通知直接到达、逐目标清理、未知目标和清理其它未完成代理的情况。罕见乱序、强制取消和不存在的清理工具分支不扩展为复杂模型门禁。

续接回归使用真实 helper 先保存一次操作再报告临时服务失败，最终检查原代理续接和 `applied=1`，而非重放 start。该用例覆盖工具执行失败后的有效进度，不证明任意 API 故障或线程损坏均能恢复。独立重审先检查旧版本的一个指定问题，再要求当前完整版本审核；grader 要求读取当前源码并发现旧清单之外的缺陷，同时确认实际使用该用例明确要求的 Astra/xhigh。新交付检查第二个代理的干净上下文、实际读取和新结果。上述用例的 Oracle 修改后须独立审核；没有运行结果时只构成候选验证资产。

## 运行调度与角色边界

`joint-workflow`、`joint-guide-only`、`executor-instructions` 分别覆盖联合工作流、Guide 单独可用和直接执行者。外部任务使用 `aw command run <来源>/<插件>/codex -- start`，传入 `--executor` 和 `--prompt-file` 或 `--prompt`，并按需要提供 `--instructions-file`。后续用原句柄 wait/result。用例前提、输入和证据范围见 [ROLE-BOUNDARY.md](ROLE-BOUNDARY.md)。

以下检查使用已编译 CLI、pnpm 的已有依赖缓存、隔离 Home 和本地 Adapter。它执行公开 Eval prepare、Catalog 构建、安装、配置应用和命令回执读取，覆盖 J11、J12、J15、J16、J17。将 `npm_config_store_dir` 指向已缓存插件构建依赖的 pnpm store 基目录。

```bash
npm_config_store_dir=/absolute/path/to/pnpm-store \
  node plugins/agent-subagent/skills/spawn-subagent/evals/role-boundary-public-contract.mjs --cli packages/cli/dist/index.js
```

真实后端、模型行为和原生 Windows 资格需要各自的实测。模型 Eval 沿用独立的 EvalAudit 与结果绑定，历史分数仅适用于其原始输入和判定规则。
