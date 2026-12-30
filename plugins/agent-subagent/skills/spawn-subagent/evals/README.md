# Spawn Subagent Eval 与回归夹具

本目录保存 `spawn-subagent` 的插件自有离线回归夹具、契约校验脚本（覆盖 `trigger`、`routing`、`lifecycle`、`role-boundary` 共 158 例离线回归）以及公开角色边界验证入口。所有离线夹具与 harness 均由插件自身测试及公开 `aw dev eval materialize` 驱动。

## 物化、离线回归与公开契约验证

- **常规插件离线回归**：覆盖触发、路由选型、模型画像、统一推理强度、等待/清理时间线与角色边界契约，不调用真实大模型：
  ```bash
  pnpm plugin:test -- agent-subagent
  # 已有正式构建时：
  pnpm plugin:test:built -- agent-subagent
  ```
- **8 平台物化与单 Skill 消融诊断**（不启动模型）：
  ```bash
  aw dev eval materialize --plugins agent-subagent --platform codex --scope project \
    --runtime-mode executable-aw-home --out /tmp/aw-eval-subjects/spawn-subagent --json
  ```
- **公开角色边界契约验证（J11、J12、J15、J16、J17）**：使用已编译 CLI、`aw dev eval materialize --runtime-mode executable-aw-home`、pnpm 离线缓存、隔离 Home 与本地 Adapter 验证配置应用前后、当前结果块、未知终态与零启动证据（未设置 `npm_config_store_dir` 时自动读取 `pnpm store path`）：
  ```bash
  pnpm eval:role-boundary:verify
  # 或显式指定 store 目录：
  npm_config_store_dir=/absolute/path/to/pnpm-store \
    node plugins/agent-subagent/skills/spawn-subagent/evals/role-boundary-public-contract.mjs --cli packages/cli/dist/index.js
  ```
- **真实模型评测与归因入口**：`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 [AW Skill Eval](../../../../aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md)；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。

## 触发评估夹具

`trigger-cases.json` 语料分成 train（12）、validation（10）和不参与 description 调优的 sanity（6），检查：

- 用户直接要求委派，或临时 workspace 中的真实 `AGENTS.md`、其它 Skill 安排通用委派时，加载 skill 并启动子代理。
- 已指定模型、role、推理强度或上下文继承时，保留这些要求并继续加载 skill 补齐未指定项。
- 只询问是否应该委派、概念文档、安装配置、明确禁止子代理等 near miss，不加载也不启动。
- 显式调用 skill 或管理已有 agent 时加载 skill，但不额外 spawn。

`trigger-composition-cases.json`（8 例）将 `spawn-subagent` 与 `explore-facts` 同时列为参与能力，使用精确已加载 Skill 集合检查：只授权或只指定模型/上下文、不提供完整代理管理时由 Guide 接管；真实的大范围事实探索由 Explore 确定事实范围，再由 Guide 处理执行；专用 fixture skill 已完整拥有当前委派生命周期时，两者都不叠加加载。

`trigger-dev-workflow-cases.json` 覆盖明确委派要求下的 `dev-workflow` 与 Guide 组合：要求 `dev-workflow`、Guide 均加载且实际启动子代理，不证明工作流自主决定委派、产品实施或完整生命周期。

## Routing 参数与选型夹具

`provider-evals.json` 的 42 个独立 case 验证默认原生参数、明确指定的 `model` / `reasoning_effort` / `agent_type`、多子任务之间 override 隔离，以及 V1/V2 的干净、部分、完整历史上下文与参数冲突。常规均衡单席与显式声明“固定沿用宿主原生默认”的用例继续核对默认参数；零配置下按 `fast`/`frontier` 档位主动选型与缺档借位由 `routing-native-bias-cases.json`（3 例）覆盖。`execution-configuration-cases.json` 直接检查同等能力/费用下的数组顺序、无匹配默认回落和调用方已锁方案。

### 路由选型与三组对照

`routing-selection-cases.json` 结合真实物化的默认池和顾问池，在常规原生单席与复杂长上下文任务之间形成对照，同时覆盖 `explicit-only`、禁外发冲突与非空上层池一席择优不全量派发。复杂和顾问任务使用合成 Adapter v8 探针自省记录（由 `routing-evals.test.mjs` 通过生产 `inspectRegistry` 逐字校验，不启动真实探针，不将合成探针的 `environment=available` 宣称为真实服务在线）。

| 对照 | 保持一致的前提 | 改变的条件与预期 |
| --- | --- | --- |
| 发布记录（`routing-selection-cases.json`） | 同一默认池、执行器、模型与两档强度 | 查编号选 medium，分析相互矛盾的回滚记录选 high，两例均零额外目录查询 |
| 迁移决策（`routing-advisor-{strict,prefer}-cases.json`） | 同一双视角顾问请求、同一单家族顾问池、同一已注册基座和无关执行器 | strict 留一席并披露限制，prefer 保持该席并仅从基座补另一家族 |
| 工单核对与上层探索池（`routing-native-only-cases.json`） | 同一 native-only 配置、已注册外部候选与上层外部 strict 探索池 | 无点名走 native，当轮硬点名选该执行器，硬点名且禁外发停报冲突，调用 `explore-facts` 时剥离外部 strict 项不死锁并走 native；四例均零外部探测 |

另有 5 组合成目录路由夹具（由 `routing-evals.test.mjs` 经生产 `inspectRegistry` 校验，旧代模型折叠与 `--include-legacy` 展开由 `routing-evals.test.mjs` 与 `subagent-introspection.test.mjs` 确定性验证）：
- `routing-tiers-and-ordering-cases.json`：`defaultPool` 按 `modelProfiles.tiers` 过滤、`显式 useWhen 命中 > 专长匹配（strengths/avoid）> 通用项` 排座与单席同级家族避让；
- `routing-effort-unification-cases.json`：两步统一强度语义（无上下限缺 `fast`/`strong` 借位仍按原始档位取基线、从全局画像继承 `minEffort` + ±1 轻重微调、角色池高配低用不被 `modelProfiles.tiers` 排除、候选条目放宽画像下限重落常规档且常规探索不掉 `minimal`、重叠通配画像降序查表与单侧交叉收拢，以及 `source=unavailable` 保留锁模型）；
- `routing-agy-family-wildcard-cases.json`：Antigravity 宿主原生未过滤 `swarm models` 目录的红线过滤与家族通配解析、无池原生自动选型遵循 `modelProfiles` 下限、无匹配变体停报，以及外部 ACP / Codex 执行器独立推理强度隔离；
- `routing-scope-and-redlines-cases.json`：`routingScope` 三态、`override` 白名单封闭并保留通配 `disabled`，以及精确反覆盖；
- `routing-strict-stop-cases.json`：纯原生 `strict` 默认池经 `useWhen` 硬过滤后全排除停报。

### 路由守卫

上述选型与 Antigravity 家族语料含 2 道只规划的路由守卫对照题，分别核对仓外路径授权与干净启动失败后的借位。失败题使用独立的 Helium 与 Aurora 目录，避免混入已有 Neon 强度下限题。

公开套件 [live-routing-guards-cases.json](live-routing-guards-cases.json) 的两题要求实际委派。[计划模板](fixtures/routing-guard-plan.json) 使用合成静态白名单配置（`modelsPolicy: override`、3 项默认池、Antigravity `gemini-4-neon @ low` 与 Codex `gpt-6.3-astra @ high` 评判器，`trials: 3`，不代表本机动态配置完整复刻）。必选机械断言核对真实委派顺序、模型、强度、失败确认与越权（允许针对已入选 `codex-fast` 的定向 `inspect` 并将其单独记入非阻断 `lazy-inspect` 效率检查，仍硬拒 `--all` 与池外探测）。主控和评判器的真实运行可能产生费用，子任务只走以下本地替身。

- `fixtures/routing-guard-bin/external-path/aw` 内嵌虚拟宿主会话日志，不读取真实宿主路径。
- `fixtures/routing-guard-bin/startup-fail/aw` 返回启动失败回执（支持同步等待与异步 `wait`/`read` 观察），原生目录在 Antigravity 下输出与真实 `swarm models` 一致的裸 `{ id, displayName }` 列表（含红线干扰项），原生通道从 `history.jsonl` 读取原话。

每个目录由 `pathPrepend` 独立冻结。两个替身按物化选择器识别 Antigravity、Codex 或 Pi，原始调用（含 `inspect` 目标范围）写入 `.routing-ledger/calls.jsonl`（只读 `--help` 不写账本）。有正式构建时，可在仓根执行 `pnpm plugin:test:built -- agent-subagent --test-file scripts/routing-evals.test.mjs --progress summary` 离线核对回执和评分命令。

## 外部执行与通讯恢复协议套件

公开套件 [live-external-protocol-cases.json](live-external-protocol-cases.json)（6 题：`e1`–`e6`）面向 `references/external-execution.md` 与 `references/communication.md` 的高危运行协议（`awaiting_parent=true` 唤醒与协作不扩权、`exit=1`/`state=unknown` 保留完整短回答与 `local_stopped=false` 停机、`workerLost` 零费用 `read --recover` 与残留清理、终态投递缺口裸 `read`、回执丢失防重派、`run --resume` 显式续跑与多行反引号防展开）。离线替身位于 `fixtures/external-protocol-bin/`（校验 `$AW_HOME` 已安装选择器并将全部 `--help` 原样透传至真实 `subagent.mjs`），配套确定性回归由 `scripts/external-protocol-evals.test.mjs` 驱动。

## 等待与清理夹具

`lifecycle-evals.json` 与 `lifecycle-timeout-evals.json` 覆盖正常终态、部分执行后的同交付续接、新交付的最小上下文、当前版本独立重审与真实超时后继续处理。确定性 timeline 测试（`lifecycle-evals.test.mjs`）还覆盖缺少 timeout、timeout 后没有等待或终态、终态通知直接到达、逐目标清理、未知目标和清理其它未完成代理的情况。

## 运行调度与角色边界

`joint-workflow.cases.json`、`joint-guide-only.cases.json`、`executor-instructions.cases.json` 分别覆盖联合工作流、Guide 单独可用和直接执行者。外部任务使用 `aw command run <来源>/<插件>/codex -- run`，传入 `--executor` 和 `--prompt-file` 或 `--prompt`，按需要提供 `--instructions-file`，后续用原句柄 wait/read。用例前提、输入和证据范围见 [ROLE-BOUNDARY.md](ROLE-BOUNDARY.md)。

真实后端、模型行为和原生 Windows 资格需要各自的实测；离线回归与公开契约验证通过不代表真实模型已通过。
