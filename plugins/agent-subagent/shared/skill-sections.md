<!-- aw:compatibility-generic -->
支持子代理委派的通用 Agent 宿主；本通用产物不包含 AW 托管外部执行器与运行时 inspect。
<!-- /aw:compatibility-generic -->

<!-- aw:compatibility-native-only -->
AW 支持的宿主；当前仅启用宿主原生委派。
<!-- /aw:compatibility-native-only -->

<!-- aw:compatibility-with-external -->
AW 支持的宿主及所选执行器；外部执行与自省需要支持托管命令的 AW、已应用的平台配置和对应后端。
<!-- /aw:compatibility-with-external -->

<!-- aw:generic-description -->
description: 需要实际委派、沟通、等待或续接子代理时使用，包括其它技能要求委派，或需按任务复杂度、长上下文或指定模型确定原生执行方案、组织隔离上下文并管理等待与验收的情况。已有完整调度与生命周期约定、仅讨论是否委派，或自身只需完成已分配任务时不使用。
<!-- /aw:generic-description -->

<!-- aw:generic-short-description -->
short-description: 按任务需求确定原生执行方案、组织隔离上下文并管理子代理生命周期
<!-- /aw:generic-short-description -->

<!-- aw:pool-quick-rule -->
**候选池与优先级速查**：
- **优先级**：按 @@PRECEDENCE_CHAIN@@ 裁决。
- **池内选席**：单席先取 ① 命中 `useWhen`，无命中取 ② 未写 `useWhen` 通用项；多席异构从桶 ① 定首席后，跨桶 ①/② 优先凑齐不同模型家族（同模型多强度只算 1 家族）。不匹配 `useWhen` 直接排除；故障兜底项仅首选不可用后启用；同级按数组顺序拍板。
- **池边界**：@@POOL_SCOPE_QUICK_CLAUSE@@
<!-- /aw:pool-quick-rule -->

<!-- aw:pool-buckets-detail -->
**池内两桶与异构补位**（任一候选池单趟执行）：
- **分桶与排除**：① **条件命中**（`useWhen` 明确匹配当前任务/能力档位） > ② **通用候选**（未写 `useWhen`）；`useWhen` 明确指向其他场景的条目**直接排除**@@EXPLICIT_ONLY_EXCLUSION_SUFFIX@@。
- **故障兜底**：标明故障前提的条目（如“外部不可用时兜底”）不抢占在线首选，仅在首选不可用或启动失败后启用。
- **单席拍板**：优先桶 ①，无命中取桶 ②；同桶按能力档位与预算护栏择优，难分伯仲按**数组顺序**拍板。
- **多席异构**：先从桶 ① 定首席，再**跨当前池的桶 ① 与桶 ② 优先凑齐不同模型家族**（同模型不同强度只算 1 个家族；省略 `model` 的执行器可提供多个家族）；穷尽本池两桶仍有缺口时，仅由 `scope: prefer` 向下一层补齐缺失席位。
<!-- /aw:pool-buckets-detail -->

<!-- aw:native-bias-rule -->
- **按任务偏向主动选型（禁止忽略直接沿用默认）**：必须先核对任务能力偏向（`fast` 轻量快模型 / `balanced` 常规均衡 / `strong` 复杂主力 / `deep` 深度强推理，来自调用方技能、用户要求或任务实际难度）与预算护栏（@@BUDGET_LABEL@@），从@@NATIVE_SOURCES_LABEL@@中显式选定并传入匹配的 `model`（及 `reasoningEffort`）。@@NATIVE_HETEROGENEITY_HINT@@
- **何时沿用默认与缺口确认**：仅当**本轮显式要求沿用宿主默认**，或任务确属常规均衡（`balanced`）且核对当前模型已匹配时，才省略参数沿用默认（若核对后枚举中最匹配该偏向的恰好就是当前模型，仍显式选定并配齐对应强度，不弹窗）。收到非默认偏向（`fast`/`strong`/`deep`）但@@NATIVE_SOURCES_LABEL@@均无匹配候选（或宿主未枚举模型）时，**严禁静默回退当前默认**：交互态停止并简短请用户确认（请用户指定本会话复用的模型@@NATIVE_MODELS_HINT@@，或明确允许改用当前模型/调强度）；非交互或无人值守态直接停报缺口。
<!-- /aw:native-bias-rule -->

<!-- aw:routing-generic-inline -->
@@SUMMARY@@

@@POOL_QUICK_RULE@@

@@NATIVE_BIAS_RULE@@
- **直达委派**：经上述核对已锁定原生完整配置（或满足上述沿用默认条件）后，直接进入下方原生委派分支。
- **缺口停止**：明确要求 AW 托管外部执行器、不可用硬约束，或生效的 `scope: strict` 池无可用匹配项时，停止并报告缺口。
<!-- /aw:routing-generic-inline -->

<!-- aw:routing-generic-selection -->
@@SUMMARY@@

@@POOL_QUICK_RULE@@

完成上述前置过滤（严禁借快路径绕过生效的 `scope: strict` 池）后按以下分流：
- **直接委派**：实际入选候选已精确锁定全部所需席位的原生完整配置（`reasoningEffort` 留空默认沿用宿主默认），或无生效的上层候选池、本会话已核对选型文档确认无需覆盖，且**本轮显式要求沿用默认或任务确属常规均衡（`balanced`）并与当前模型匹配** → 跳过选型文档，直接进入下方原生委派分支。
- **需要选型**：@@SELECTION_NEEDS@@（收到 `fast`/`strong`/`deep` 等非默认偏向时禁止跳过选型直接沿用默认） → 先读取 执行器选型（`references/executor-selection.md`）后再委派。
- **缺口停止**：明确要求 AW 托管外部执行器、不可用硬约束，或生效的 `scope: strict` 池无可用匹配项时，停止并报告缺口，不私自切换执行器。
<!-- /aw:routing-generic-selection -->

<!-- aw:routing-native-inline -->
@@SUMMARY@@

@@POOL_QUICK_RULE@@

@@NATIVE_BIAS_RULE@@
- **直达委派**：经上述核对已锁定原生完整配置（或满足上述沿用默认条件）后，直接进入下方 `native` 分支。
- **缺口停止**：@@NATIVE_STOP_CLAUSE@@
<!-- /aw:routing-native-inline -->

<!-- aw:routing-native-heterogeneity-antigravity -->
需要异构时优先跨家族挑选；席位数与仅单家族时的回退策略由调用方决定。
<!-- /aw:routing-native-heterogeneity-antigravity -->

<!-- aw:routing-native-heterogeneity-default -->
宿主原生支持多厂商模型且需要异构时优先跨家族挑选；席位数与仅单家族时的回退策略由调用方决定。
<!-- /aw:routing-native-heterogeneity-default -->

<!-- aw:routing-native-stop-default -->
明确要求外部执行器、特定外部厂商、不可用硬约束，或生效的 `scope: strict` 池无可用匹配项（且无池内兜底）时，停止并报告缺口，不私自改派 `native`。
<!-- /aw:routing-native-stop-default -->

<!-- aw:routing-native-stop-antigravity -->
明确要求外部执行器、宿主原生未提供的指定厂商/硬约束，或生效的 `scope: strict` 池无可用匹配项（且无池内兜底）时，停止并报告缺口，不私自改派。
<!-- /aw:routing-native-stop-antigravity -->

<!-- aw:routing-native-selection -->
@@SUMMARY@@

@@POOL_QUICK_RULE@@

完成上述前置过滤（严禁借快路径绕过生效的 `scope: strict` 池）后按以下分流：
- **直接委派**：实际入选候选已精确锁定全部所需席位的原生完整配置（`reasoningEffort` 留空默认沿用宿主默认），或无生效的上层候选池、本会话已核对选型文档确认无需覆盖，且**本轮显式要求沿用默认或任务确属常规均衡（`balanced`）并与当前模型匹配** → 跳过选型文档，直接进入下方 `native` 分支。
- **需要选型**：@@SELECTION_NEEDS@@（收到 `fast`/`strong`/`deep` 等非默认偏向时禁止跳过选型直接沿用默认） → 先读取 执行器选型（`references/executor-selection.md`）后再委派。
- **缺口停止**：@@NATIVE_STOP_CLAUSE@@
<!-- /aw:routing-native-selection -->

<!-- aw:routing-external-full -->
@@SUMMARY@@

@@POOL_QUICK_RULE@@

完成上述前置过滤（严禁借快路径绕过@@STRICT_POOL_LABEL@@）后按以下分流：
- **直接委派（0 跳快路径）**：满足任一条件且不违背禁外发红线时，跳过选型文档直接进入下方对应委派分支——
  - ① @@LOCKED_FAST_PATH@@
  - ② @@NATIVE_FAST_PATH@@
- **需要选型或自省**：@@SELECTION_NEEDS@@（收到 `fast`/`strong`/`deep` 等非默认偏向时禁止跳过选型直接沿用当前默认） → 先读取 选型与自省（`references/executor-selection.md`），确定 `1..N` 个方案后再委派。
- **缺口停止**：硬要求与禁外发冲突、指定执行器/厂商不可用，或@@STRICT_POOL_LABEL@@无可用匹配项（且无池内兜底）→ 停止并报告缺口，不私自切换执行器或材料目的地。
<!-- /aw:routing-external-full -->

<!-- aw:locked-fast-path-auto -->
实际入选候选已精确锁定全部所需席位的 `native` 或外部 `key` + `model`（`reasoningEffort` 留空默认省略、沿用后端默认，不为此读选型或跑 `inspect`；仅当调用方/当轮显式要求特定推理强度时才需自省）；
<!-- /aw:locked-fast-path-auto -->

<!-- aw:locked-fast-path-native-only -->
实际入选候选已精确锁定全部所需席位的 `native` + `model`，或用户当轮明确点名精确外部 `key` + `model`（`reasoningEffort` 留空默认省略、沿用后端默认；仅当调用方/当轮显式要求特定推理强度时才需自省）；
<!-- /aw:locked-fast-path-native-only -->

<!-- aw:native-fast-path-auto-clean -->
无生效的上层专属候选池、无异构/长上下文/外部专长或非默认升降配（`fast`/`strong`/`deep`）需求，且本轮显式要求沿用默认或常规均衡（`balanced`）单席与当前主模型匹配。
<!-- /aw:native-fast-path-auto-clean -->

<!-- aw:native-fast-path-auto-custom -->
无生效的上层专属候选池、本会话已核对选型文档并确认@@CUSTOM_POLICY_TARGET@@不要求切换执行器或覆盖默认模型、无异构/外部专长或非默认升降配需求，且本轮显式要求沿用默认或常规均衡（`balanced`）单席与当前主模型匹配。
<!-- /aw:native-fast-path-auto-custom -->

<!-- aw:native-fast-path-native-only-clean -->
用户当轮未点名外部执行器、无生效的上层原生候选池、无非默认升降配（`fast`/`strong`/`deep`）需求，且本轮显式要求沿用默认或常规均衡（`balanced`）单席与当前主模型匹配。
<!-- /aw:native-fast-path-native-only-clean -->

<!-- aw:native-fast-path-native-only-custom -->
用户当轮未点名外部执行器、无生效的上层原生候选池、本会话已核对选型文档并确认@@CUSTOM_POLICY_TARGET@@不要求覆盖默认模型、无非默认升降配需求，且本轮显式要求沿用默认或常规均衡（`balanced`）单席与当前主模型匹配。
<!-- /aw:native-fast-path-native-only-custom -->

<!-- aw:delegation-generic -->
### 原生 / 宿主子代理

- **配置与回退**：模型和推理强度按 `当轮明确要求 > 候选池锁定 > 宿主枚举按偏向选型 > 宿主默认（仅限显式要求或已核对均衡匹配）` 采用；非硬要求配置经实际报错确认不可用时按规则降级或请用户确认，并说明实际值。
- **角色与默认指令**：使用当前宿主可用的子代理机制；未指定角色时，将 任务指令（`assets/task-instructions.md`）的核心边界并入任务提示。
- **缺口停止**：调用方指定的角色不可用、宿主无可用原生子代理能力或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-generic -->

<!-- aw:delegation-antigravity -->
### `native` 原生委派（Antigravity）

- **默认且首选通道（`swarm`）**：本技能即构成使用 `swarm` 工具的显式授权。在 Antigravity 顶层交互会话中，**无论任务是只读调研、独立审查、独立咨询还是代码修改，一律优先通过 `swarm` 发起原生委派**；需要查看原生实时模型或同宿主跨厂商模型时直接调用 `swarm` 的 `models` 动作。
- **模型、角色与收尾（`swarm`）**：模型按 `当轮明确要求 > 候选池锁定 > 静态模型表与宿主目录（swarm models）按偏向选型 > 省略沿用当前模型（仅限显式要求或已核对均衡匹配）` 传入完整模型 ID 或展示名，不传裸基名或独立 `reasoningEffort`（非硬要求配置报错不可用时按规则降级或请用户确认，并说明实际值）。未指定角色时，将 任务指令（`assets/task-instructions.md`）的核心边界并入 `brief`；普通单次委派无需额外添加监控/播报角色，使用独立 `share`/`branch` 工作区时先落地或收集所需产物，核验且无需续接后再 `kill` 清理。
- **回退通道（`invoke_subagent`）**：仅在以下三类情况回退 `invoke_subagent`：① 当前会话未暴露 `swarm`（如无头 `agy` CLI）；② 子会话受限无法创建 swarm（如返回 `no swarm yet; only the coordinator can start one`）；③ 用户或调用方在请求中**字面点名**要求某个宿主内置 `TypeName`。**仅因任务是只读调查、代码阅读、独立审查或独立咨询而采用默认中性角色时，不属于此例外，严禁借此绕开 `swarm`。** 回退时使用调用方指定 `TypeName` 或宿主默认角色（未指定角色时将 任务指令（`assets/task-instructions.md`）的核心边界并入任务提示）；命中精确模型 ID 且允许回退时，降级为 `Model: "inherit"` 并在汇报中说明实际通道与模型降级；调用方**显式硬要求**精确模型且无可用外部通道时，停止并报告缺口。
- **缺口停止**：调用方指定的角色不可用、宿主无可用原生子代理工具或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-antigravity -->

<!-- aw:delegation-native -->
### `native` 原生委派

- **配置与回退**：使用宿主原生子代理工具，模型和推理强度按 `当轮明确要求 > 候选池锁定 > 静态模型表与宿主枚举按偏向选型 > 宿主默认（仅限显式要求或已核对均衡匹配）` 采用；非硬要求配置经实际报错确认不可用时按规则降级或请用户确认，并说明实际值。
- **角色与默认指令**：使用宿主默认角色；未指定角色时，将 任务指令（`assets/task-instructions.md`）的核心边界并入任务提示。
- **缺口停止**：调用方指定的角色不可用、宿主无可用原生子代理工具或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-native -->

<!-- aw:delegation-external -->
### 非 `native` 外部委派

- **启动、等待、取结果或停止**：读取 外部执行协议（`references/external-execution.md`），通过 AW 托管命令执行。
- **向已有外部 `run` 发消息或终态恢复**：直接读取 通讯与恢复（`references/communication.md`）。
<!-- /aw:delegation-external -->

<!-- aw:selection-intro-native -->
按以下步骤确定 `1..N` 个 `{ executor, model?, reasoningEffort? }` 原生执行方案，确定后回 `SKILL.md` 委派。
<!-- /aw:selection-intro-native -->

<!-- aw:selection-intro-external -->
按以下 **3 步顺序**确定 `1..N` 个 `{ executor, model?, reasoningEffort? }` 执行方案，确定后回 `SKILL.md` 按 `native` 或 外部执行协议（`references/external-execution.md`）委派。
<!-- /aw:selection-intro-external -->

<!-- aw:native-multi-model-hint-swarm -->
（调用 `swarm` 的 `models` 动作查看同宿主跨厂商原生模型）
<!-- /aw:native-multi-model-hint-swarm -->

<!-- aw:native-multi-model-hint-generic -->
（仅当宿主原生提供多厂商模型时）
<!-- /aw:native-multi-model-hint-generic -->

<!-- aw:intent-routing-native -->
## 1. 划定范围与池内选席（严格按 1 > 2 > 3 > 4）

1. **任务禁外发**（最高）：仅用 `native`；若当轮同时硬要求外部执行器，停止并报冲突。
2. **用户当轮明确指定**：直接采用指定原生模型或硬约束；硬要求不可用时停止报缺口。
3. **上层技能已配原生候选池**（若有）：按下方“池内两桶与异构补位”选席——`scope: strict`（仅限池内）止于本池，全不可用（且无池内兜底）或全部被 `useWhen` 排除时停止报缺口；`scope: prefer`（优先池内）仅对缺口落入第 4 级。
4. **基座 `defaultPool` 与宿主原生**：若下方已配有效原生 `defaultPool`，按同样两桶规则与 `scope` 选席（`scope: strict` 止于基座池，全不可用或全排除即停报缺口）；未配置或 `scope: prefer` 仍有缺口时进入宿主原生按偏向选型。

@@POOL_BUCKETS_DETAIL@@

## 2. 按能力偏向与异构定方案

- **主动选型（禁止忽略直接沿用默认）**：必须按任务偏向（`fast` 轻量快模型 / `balanced` 常规均衡 / `strong` 复杂主力 / `deep` 深度强推理，可附长上下文）@@ANNOTATED_MODELS_HINT@@，从@@NATIVE_SOURCES_LABEL@@中显式选定并传入匹配的 `model`（及 `reasoningEffort`）；仅当本轮显式要求沿用默认，或任务确属 `balanced` 且核对当前模型已匹配时才省略参数沿用默认（若核对后枚举中最匹配该偏向的恰好就是当前模型，显式选定并配齐对应强度，不弹窗）。
- **无法匹配偏向时禁止静默回退**：收到非默认偏向（`fast`/`strong`/`deep`）但@@NATIVE_SOURCES_LABEL@@均无匹配候选（或宿主未枚举模型）时，**严禁静默回退当前默认**：交互态停止并简短请用户确认（请用户指定本会话复用的模型@@NATIVE_MODELS_HINT@@，或明确允许改用当前模型/调强度）；非交互或无人值守态直接停报缺口，严禁编造模型 ID。
- **多席与异构**：需要异构时优先挑选同宿主不同厂商模型@@NATIVE_MULTI_MODEL_HINT@@；席位数与仅单家族时的回退策略（保持 1 席或同源多席隔离）由调用方技能决定。
- **无外部边界**：@@NATIVE_STOP_CLAUSE@@
<!-- /aw:intent-routing-native -->

<!-- aw:intent-routing-external-auto -->
## 1. 划定范围与池内选席（严格按 1 > 2 > 3 > 4）

1. **任务禁外发**（最高）：仅用 `native`；若当轮同时硬要求外部执行器，立即停止并报冲突。
2. **用户当轮明确指定**：直接采用指定的执行器/模型/厂商或硬约束；硬要求不可用时停止报缺口，不私自换执行器。
3. **上层技能已配候选池**（若有）：先在本池内按下方“池内两桶与异构补位”选席——
   - `scope: strict`（仅限池内）：止于本池，绝不向池外溢出；全池候选不可用（且无池内故障兜底项）或全部被 `useWhen` 排除时，**立即停止并报告缺口**。
   - `scope: prefer`（优先池内）：仅当本池两桶均无匹配项、首选离线且无池内兜底，或两桶穷尽后仍缺少调用方所需席位/不同模型家族时，**只为缺失席位**落入第 4 级。
4. **基座 `defaultPool` 与自动范围**：若下方已配 `defaultPool`，按同样两桶规则与 `scope` 选席（`scope: strict` 止于基座池，全不可用或全排除即停报缺口；`scope: prefer` 仅缺口落入自动范围）；未配 `defaultPool` 或 `scope: prefer` 仍有缺口时，纳入 `native` + 全部 `routingScope=auto` 外部执行器。

@@POOL_BUCKETS_DETAIL@@
- **默认倾向与 `explicit-only`**：无专属外部池且无需异构、超长上下文或外部专长时，常规单席优先 `native` 省冷启动（仍须按任务偏向在原生目录中主动选型，禁止忽略偏向）；`explicit-only` 执行器仅在当轮点名或被入选的池条目显式列出时启用，不参与兜底自动扩散。

## 2. 懒加载定向自省（`inspect`）

- **跳过条件**：入选候选已精确锁 `model`（`reasoningEffort` 留空默认省略、沿用后端默认，仅显式要求挑强度时再查）、仅走 `native`（直接看宿主枚举与静态清单），或本会话已探过外部目标时**直接跳过**。
- **定向与分批**：**绝不为 `scope: prefer` 池预先扫描池外执行器**；仅对进入本轮范围且省略 `model`（或显式需核验强度支持）的外部执行器去重后定向并发查询（单次最多 16 个不同 key，超出时每批最多 16 个；每个 key 本会话最多查 1 次并复用；**严禁编造模型 ID**）：

```text
{{aw.command}} inspect --executor "<k1>" --executor "<k2>"
{{aw.command}} inspect --all
{{aw.command}} inspect
```

- **选命令**：进入范围的指定外部执行器（含 `explicit-only`）用多 `--executor` 定向查；仅当已落入自动范围且需在多个 `auto` 外部间比选时才跑 `inspect --all`；首选离线或确认缺家族时，再对新进入范围的下一层执行器补查一次。@@NATIVE_PROBE_INLINE@@
- **强度传参**：按 `effortSupport` 传参——`[efforts=low,...]` 可传 `--reasoning-effort`、`[efforts=none]` 勿传、未标则省。
- **不可用处理**：`environment=unavailable` 时，当轮硬要求直接停报缺口；`scope: strict` 池在探针筛选阶段优先改选池内其余在线适用候选或故障兜底项，全池不可用时停报缺口（启动阶段失败口径见 `references/external-execution.md`）；其余改选池内兜底/在线候选或补查下一层并说明；`environment=skipped` 且 `source=configured` 按静态白名单选型；`source=unavailable` 省略模型与强度沿用后端默认。

## 3. 按能力偏向与异构定方案

- **主动选型（禁止忽略直接沿用默认）**：按 `fast`（轻量快模型）/ `balanced`（常规均衡）/ `strong`（复杂主力）/ `deep`（强推理高强度，可附长上下文）@@ANNOTATED_MODELS_HINT@@显式选定并传入匹配的 `model`（及 `reasoningEffort`）；外部候选省略模型时按自省目录或后端默认确定；原生仅在显式要求沿用默认或 `balanced` 且核对当前模型匹配时才省略参数（核对后当前模型恰好最匹配该偏向时，显式选定并配齐对应强度，不弹窗）。收到非默认偏向（`fast`/`strong`/`deep`）但原生静态表与宿主枚举（及可用外部候选）均无匹配模型时，**严禁静默回退当前默认**：交互态停止并简短请用户确认（指定本会话复用的模型并可写入 `nativeModels` 长期生效，或明确允许改用当前模型/调强度），非交互或无人值守态直接停报缺口。
- **多席与异构**：需要异构时按**底层模型家族与执行器**拉开差异（不同家族 + 不同外部执行器 > 同宿主多厂商原生模型或“1 外部 + 1 原生” > 同源隔离）。**席位数与仅单家族时的处理（保持 1 席或同源多席隔离）由调用方技能决定**，本技能按请求的席位与约束返回方案。
<!-- /aw:intent-routing-external-auto -->

<!-- aw:intent-routing-external-native-only -->
## 1. 划定范围与池内选席（严格按 1 > 2 > 3）

1. **任务禁外发**（最高）：仅用 `native`；若当轮同时硬要求外部执行器，立即停止并报冲突。
2. **用户当轮明确指定**：直接采用当轮点名的执行器/模型/厂商或硬约束；硬要求不可用时停止报缺口，不私自换执行器。
3. **其余情况（全局 `routingMode=native-only` 生效）**：仅用 `native`，剥离所有插件候选池中的外部条目；对上层池或基座池留存的有效原生项按下方“池内两桶与异构补位”选席。纯原生 `scope: strict` 池无可用匹配项时停报缺口；外部条目已被本级剥离时，未命中则在宿主原生内按能力偏向主动选型（不因外部项死锁）。

@@POOL_BUCKETS_DETAIL@@

## 2. 按需外部定向自省

- **跳过条件**：仅使用 `native`（直接看宿主枚举与静态清单）、当轮点名外部已精确锁 `model`（`reasoningEffort` 留空默认省略、沿用后端默认，仅显式要求挑强度时再查），或本会话已探过目标时**直接跳过**（每个 key 本会话最多查 1 次并复用，**严禁编造模型 ID**）：

```text
{{aw.command}} inspect --executor "<key>"
```

- **外部与原生目录**：仅当轮明确点名外部执行器且未锁模型时，用 `--executor` 定向探测（可重复传入最多 16 个已点名目标并发探测）；@@NATIVE_PROBE_INLINE@@
- **强度与降级**：按 `effortSupport` 传参（`[efforts=low,...]` 可传 `--reasoning-effort`、`[efforts=none]` 勿传、未标则省）；外部探针不可用或受阻时，软偏好回退后端默认并说明，硬要求停报缺口。

## 3. 按能力偏向与异构定方案

- **主动选型（禁止忽略直接沿用默认）**：按 `fast`（轻量快模型）/ `balanced`（常规均衡）/ `strong`（复杂主力）/ `deep`（强推理高强度，可附长上下文）@@ANNOTATED_MODELS_HINT@@显式选定并传入匹配的 `model`（及 `reasoningEffort`）；原生仅在显式要求沿用默认或 `balanced` 且核对当前模型匹配时才省略参数（核对后当前模型恰好最匹配该偏向时，显式选定并配齐对应强度，不弹窗）。收到非默认偏向（`fast`/`strong`/`deep`）但原生静态表与宿主枚举均无匹配候选（或宿主未枚举模型）时，**严禁静默回退当前默认**：交互态停止并简短请用户确认（指定本会话复用的模型并可写入 `nativeModels` 长期生效，或明确允许改用当前模型/调强度），非交互或无人值守态直接停报缺口。
- **多席与异构**：默认在宿主原生内优先跨厂商模型@@NATIVE_MULTI_MODEL_HINT@@；仅当用户当轮明确点名外部执行器时，才将其纳入跨家族组合。**席位数与仅单家族时的处理（保持 1 席或同源多席隔离）由调用方技能决定**，本技能按请求的席位与约束返回方案。
<!-- /aw:intent-routing-external-native-only -->

<!-- aw:native-probe-inline-swarm -->
原生实时与跨厂商模型直接调 `swarm` 的 `models` 动作@@NATIVE_ANNOTATED_SUFFIX@@（无需外部探针）。
<!-- /aw:native-probe-inline-swarm -->

<!-- aw:native-probe-inline-host -->
原生模型直接以宿主工具暴露的枚举选项@@NATIVE_ANNOTATED_SUFFIX@@为准，不运行 `inspect` 探测宿主。
<!-- /aw:native-probe-inline-host -->

<!-- aw:routing-policy-summary-auto -->
- **外部执行器策略（`routingMode`）**：`auto`（允许自动使用外部执行器）
- **费用与推理护栏（`budgetProfile`）**：@@BUDGET_PROFILE@@@@DEFAULT_POOL_SUMMARY_LINE@@
<!-- /aw:routing-policy-summary-auto -->

<!-- aw:routing-policy-summary-native-only -->
- **费用与推理护栏（`budgetProfile`）**：@@BUDGET_PROFILE@@
<!-- /aw:routing-policy-summary-native-only -->

<!-- aw:routing-policy-summary-native -->
- **费用与推理护栏（`budgetProfile`）**：@@BUDGET_PROFILE@@@@DEFAULT_POOL_SUMMARY_LINE@@
<!-- /aw:routing-policy-summary-native -->

<!-- aw:default-pool-section -->
### @@POOL_HEADING@@

@@POOL_SCOPE_NOTE@@

@@POOL_TABLE@@
<!-- /aw:default-pool-section -->

<!-- aw:readme-references-generic-inline -->
完整执行规范见 [SKILL.md](SKILL.md)；当前为 `generic` 通用产物且未配置自定义默认池，已自动省略选型与外部协议文档：

- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派纳入任务提示。
<!-- /aw:readme-references-generic-inline -->

<!-- aw:readme-references-generic-selection -->
完整执行规范见 [SKILL.md](SKILL.md)；当前为 `generic` 通用产物，不含 AW 托管外部执行器与 `inspect`：

- 需要按默认候选池或能力需求选型时，读取 [执行器选型](references/executor-selection.md)。
- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派纳入任务提示。
<!-- /aw:readme-references-generic-selection -->

<!-- aw:readme-references-native-inline -->
完整执行规范见 [SKILL.md](SKILL.md)；当前平台未启用外部执行器且无自定义默认池或模型说明，已自动内联原生路由并省略外部执行与通讯文档：

- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派纳入任务提示。
<!-- /aw:readme-references-native-inline -->

<!-- aw:readme-references-native-selection -->
完整执行规范见 [SKILL.md](SKILL.md)；当前平台未启用外部执行器，已自动省略外部执行协议与通讯文档：

- 需要按默认候选池、原生模型说明或能力需求选型时，读取 [执行器选型](references/executor-selection.md)。
- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派纳入任务提示。
<!-- /aw:readme-references-native-selection -->

<!-- aw:readme-references-external -->
完整执行规范见 [SKILL.md](SKILL.md)；按决策阶段按需读取资料，已有确定方案时无需预读选型或外部协议：

- 需要按允许范围、默认候选池或模型说明选型，或运行 `inspect` 自省时，读取 [选型与自省](references/executor-selection.md)。
- 选定非 `native` 外部执行器后，读取 [外部执行协议](references/external-execution.md)：`start`/`wait`/`result`/`stop`、共用回执格式、三态 `--instructions-file` 与预算边界。
- 需要向运行中外部代理发消息（`communication=true`）、恢复已结束任务（`resume=true`），或收到过程消息与投递缺口时，读取 [通讯与恢复](references/communication.md)。
- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派与省略 `--instructions-file` 的外部委派共用。
<!-- /aw:readme-references-external -->
