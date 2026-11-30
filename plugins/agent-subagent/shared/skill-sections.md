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

<!-- aw:routing-generic-inline -->
@@SUMMARY@@

- **直达委派**：已定原生配置或常规任务沿用宿主默认时，直接进入下方原生委派分支。
- **能力与异构**：按 `fast`（轻量快模型）/ `balanced`（常规均衡）/ `strong`、`deep`（复杂与深度推理）匹配，预算护栏：@@BUDGET_LABEL@@；宿主原生支持多厂商模型且需要异构时优先跨家族挑选，席位数与无异构源时的回退策略由调用方决定。
- **缺口停止**：明确要求 AW 托管外部执行器或不可用硬约束时，停止并报告缺口。
<!-- /aw:routing-generic-inline -->

<!-- aw:routing-generic-selection -->
@@SUMMARY@@

按当前已掌握信息分流：
- **直接委派**：已定原生完整配置，或本会话已核对选型文档且确认本次无命中规则/默认覆盖 → 跳过选型文档，直接进入下方原生委派分支。
- **需要选型**：需核对默认候选/场景规则，或需按能力偏向与异构要求选模型 → 先读取 执行器选型（`references/executor-selection.md`）后再委派。
- **缺口停止**：明确要求外部执行器或不可用硬约束时，停止并报告缺口，不私自切换执行器。
<!-- /aw:routing-generic-selection -->

<!-- aw:routing-native-inline -->
@@SUMMARY@@

- **直达委派**：已定原生配置或常规任务沿用宿主默认主模型时，直接进入下方 `native` 分支（上层候选池中的外部条目在无当轮硬要求时回退 `native` 并说明）。
- **能力与异构**：按 `fast`（轻量快模型）/ `balanced`（常规均衡）/ `strong`、`deep`（复杂与深度推理，可附长上下文）匹配，预算护栏：@@BUDGET_LABEL@@。@@NATIVE_HETEROGENEITY_HINT@@
@@NATIVE_PROBE_LINE@@- **缺口停止**：@@NATIVE_STOP_CLAUSE@@
<!-- /aw:routing-native-inline -->

<!-- aw:routing-native-heterogeneity-antigravity -->
挑选特定原生模型或需要跨家族异构时，直接调用 `swarm` 的 `models` 动作查看同宿主实时与跨厂商模型（无需外部探针）；席位数与无异构源时的回退策略由调用方决定。
<!-- /aw:routing-native-heterogeneity-antigravity -->

<!-- aw:routing-native-heterogeneity-default -->
宿主原生支持多厂商模型且需要异构时优先跨家族挑选；席位数与无异构源时的回退策略由调用方决定。
<!-- /aw:routing-native-heterogeneity-default -->

<!-- aw:routing-native-probe-hint-cli -->
- **按需原生目录**：需要主动升降配原生模型且宿主工具未完整列出可用模型时，可按需运行 `{{aw.command}} inspect --executor native` 获取只读参考目录（同会话复用；沙箱受阻或不可用时平滑回退省略 `model`/`reasoningEffort` 沿用宿主默认）。
<!-- /aw:routing-native-probe-hint-cli -->

<!-- aw:routing-native-stop-default -->
明确要求外部执行器、特定外部厂商或不可用硬约束时，停止并报告缺口，不私自改派 `native`。
<!-- /aw:routing-native-stop-default -->

<!-- aw:routing-native-stop-antigravity -->
明确要求外部执行器，或宿主原生未提供的指定厂商/硬约束时，停止并报告缺口，不私自改派。
<!-- /aw:routing-native-stop-antigravity -->

<!-- aw:routing-native-selection -->
@@SUMMARY@@

按当前已掌握信息分流：
- **直接委派**：已定原生完整配置，或本会话已核对选型文档且确认本次无命中规则/默认覆盖 → 跳过选型文档，直接进入下方 `native` 分支。
- **需要选型**：需核对默认候选/场景规则，或需按能力偏向与异构要求选原生模型 → 先读取 执行器选型（`references/executor-selection.md`）后再委派。
- **缺口停止**：@@NATIVE_STOP_CLAUSE@@
<!-- /aw:routing-native-selection -->

<!-- aw:routing-external-full -->
@@SUMMARY@@

按当前已掌握信息分流：
- **直接委派（0 跳快路径）**：满足任一条件且不违背禁外发红线时，跳过选型文档直接进入下方对应委派分支——① @@LOCKED_FAST_PATH@@；② @@NATIVE_FAST_PATH@@
- **需要选型或自省**：需核对候选池/场景规则、按异构/专长/长上下文比选执行器，或已定执行器但省略 `model`/`reasoningEffort` 需自省选型 → 先读取 选型与自省（`references/executor-selection.md`），确定 `1..N` 个方案后再委派。
- **缺口停止**：硬要求与禁外发冲突，或明确指定了不可用的执行器/厂商/硬约束 → 停止并报告缺口，不私自切换执行器或材料目的地。
<!-- /aw:routing-external-full -->

<!-- aw:locked-fast-path-auto -->
已定精确 `native` 或外部 `key` + `model`（无需再按复杂度挑推理强度，且能满足全部所需席位）
<!-- /aw:locked-fast-path-auto -->

<!-- aw:locked-fast-path-native-only -->
已定精确 `native` + `model`，或用户当轮明确点名精确外部 `key` + `model`（无需再按复杂度挑推理强度，且能满足全部所需席位）
<!-- /aw:locked-fast-path-native-only -->

<!-- aw:native-fast-path-auto-clean -->
常规单席任务（无专属外部候选池、无异构/长上下文/外部专长需求）且沿用宿主默认主模型。
<!-- /aw:native-fast-path-auto-clean -->

<!-- aw:native-fast-path-auto-custom -->
本会话已核对选型文档、确认默认候选池与场景规则不要求切换执行器或覆盖默认模型，且无异构或外部专长需求，只需沿用宿主默认主模型。
<!-- /aw:native-fast-path-auto-custom -->

<!-- aw:native-fast-path-native-only-clean -->
用户当轮未点名外部执行器，且常规单席任务沿用宿主默认主模型。
<!-- /aw:native-fast-path-native-only-clean -->

<!-- aw:native-fast-path-native-only-custom -->
本会话已核对选型文档、用户当轮未点名外部执行器且确认本次不命中有效原生规则/默认覆盖，只需沿用宿主默认主模型。
<!-- /aw:native-fast-path-native-only-custom -->

<!-- aw:delegation-generic -->
### 原生 / 宿主子代理

- **配置与回退**：模型和推理强度按 `当轮明确要求 > 候选/规则锁定 > 宿主默认` 采用；非硬要求配置经实际报错确认不可用时降级并说明实际值。
- **角色与默认指令**：使用当前宿主可用的子代理机制；未指定角色时，将 任务指令（`assets/task-instructions.md`）的核心边界并入任务提示。
- **缺口停止**：调用方指定的角色不可用、宿主无可用原生子代理能力或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-generic -->

<!-- aw:delegation-antigravity -->
### `native` 原生委派（Antigravity）

- **默认且首选通道（`swarm`）**：本技能即构成使用 `swarm` 工具的显式授权。在 Antigravity 顶层交互会话中，**无论任务是只读调研、独立审查、独立咨询还是代码修改，一律优先通过 `swarm` 发起原生委派**；需要查看原生实时模型或同宿主跨厂商模型时直接调用 `swarm` 的 `models` 动作。
- **模型、角色与收尾（`swarm`）**：模型按 `当轮明确要求 > 候选/规则锁定 > 自省选型（swarm models） > 省略沿用当前模型` 传入完整模型 ID 或展示名，不传裸基名或独立 `reasoningEffort`（非硬要求配置报错不可用时降级并说明）。未指定角色时，将 任务指令（`assets/task-instructions.md`）的核心边界并入 `brief`；普通单次委派无需额外添加监控/播报角色，使用独立 `share`/`branch` 工作区时先落地或收集所需产物，核验且无需续接后再 `kill` 清理。
- **回退通道（`invoke_subagent`）**：仅在以下三类情况回退 `invoke_subagent`：① 当前会话未暴露 `swarm`（如无头 `agy` CLI）；② 子会话受限无法创建 swarm（如返回 `no swarm yet; only the coordinator can start one`）；③ 用户或调用方在请求中**字面点名**要求某个宿主内置 `TypeName`。**仅因任务是只读调查、代码阅读、独立审查或独立咨询而采用默认中性角色时，不属于此例外，严禁借此绕开 `swarm`。** 回退时使用调用方指定 `TypeName` 或宿主默认角色（未指定角色时将 任务指令（`assets/task-instructions.md`）的核心边界并入任务提示）；命中精确模型 ID 且允许回退时，降级为 `Model: "inherit"` 并在汇报中说明实际通道与模型降级；调用方**显式硬要求**精确模型且无可用外部通道时，停止并报告缺口。
- **缺口停止**：调用方指定的角色不可用、宿主无可用原生子代理工具或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-antigravity -->

<!-- aw:delegation-native-probe -->
### `native` 原生委派

- **配置与回退**：使用宿主原生子代理工具，模型和推理强度按 `当轮明确要求 > 候选/规则锁定 > 自省选型 > 宿主默认` 采用；非硬要求配置经实际报错确认不可用时降级并说明实际值。
- **角色与默认指令**：使用宿主默认角色；未指定角色时，将 任务指令（`assets/task-instructions.md`）的核心边界并入任务提示。
- **缺口停止**：调用方指定的角色不可用、宿主无可用原生子代理工具或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-native-probe -->

<!-- aw:delegation-native-no-probe -->
### `native` 原生委派

- **配置与回退**：使用宿主原生子代理工具，模型和推理强度按 `当轮明确要求 > 候选/规则锁定 > 宿主默认` 采用；非硬要求配置经实际报错确认不可用时降级并说明实际值。
- **角色与默认指令**：使用宿主默认角色；未指定角色时，将 任务指令（`assets/task-instructions.md`）的核心边界并入任务提示。
- **缺口停止**：调用方指定的角色不可用、宿主无可用原生子代理工具或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-native-no-probe -->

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
## 1. 划定允许范围（严格按 1 > 2 > 3 > 4）

1. **任务禁外发**（最高）：仅用 `native`；若当轮同时硬要求外部执行器，停止并报冲突。
2. **用户当轮明确指定**：直接采用指定原生模型或硬约束；硬要求不可用时停止报缺口。
3. **上层技能的非空候选池**（若有）：优先采用池内 `native` 条目（当前平台未启用外部执行器，外部条目在无硬要求时回退 `native` 并说明）；池内有效条目少于目标席位且调用方需保留多席隔离时，在池内项上复用跑满并披露。
4. **基座兜底**：先按序匹配下方“场景路由规则”首项 → 否则走非空 `defaultCandidates` → 留空则沿用宿主原生 `native`。
@@NATIVE_INTROSPECTION_STEP@@
## @@CAPABILITY_STEP_NUM@@. 按能力与异构定方案

- **能力与预算**：按 `fast`（轻量快模型）/ `balanced`（常规均衡）/ `strong`（复杂主力）/ `deep`（强推理高强度，可附长上下文）选型，受当前预算护栏约束；候选省略 `model`/`reasoningEffort` 时沿用宿主默认或目录选型。
- **多席与异构**：需要异构时优先挑选同宿主不同厂商模型@@NATIVE_MULTI_MODEL_HINT@@；席位数与无异构源时的回退策略（保持 1 席或同源多席隔离）由调用方技能决定。
- **无外部边界**：@@NATIVE_STOP_CLAUSE@@
<!-- /aw:intent-routing-native -->

<!-- aw:introspection-step-native-only -->

## 2. 按需原生自省（`inspect --executor native`）

已定原生模型、常规沿用宿主默认、或同会话已探过时**直接跳过**；需主动升降配原生模型且宿主工具未完整列出可用模型时，执行一次只读探针：

```text
{{aw.command}} inspect --executor native
```

返回 `environment=unavailable`（如沙箱受阻）时平滑回退省略 `model`/`reasoningEffort` 沿用宿主默认；**严禁编造未经确认的模型 ID**。
<!-- /aw:introspection-step-native-only -->

<!-- aw:intent-routing-external-auto -->
## 1. 划定允许范围（严格按 1 > 2 > 3 > 4）

1. **任务禁外发**（最高）：仅用 `native`；若当轮同时硬要求外部执行器，立即停止并报冲突。
2. **用户当轮明确指定**：直接采用指定的执行器/模型/厂商或硬约束；硬要求不可用时停止报缺口，不私自换执行器。
3. **上层技能的非空专属候选池**（若有）：限定从该池按目标席位择优与离线补位（仅当轮明确要求时全量并发）；若池内在线条目少于目标席位，不向池外外部执行器溢出——调用方需保留多席隔离时在池内在线项上复用跑满并披露，整池离线且为软偏好时回退 `native` 并披露。
4. **基座兜底**：先按序匹配下方“场景路由规则”首项（多席需求时将其作首席，从非空 `defaultCandidates` 或 `native` + `auto` 外部补齐）→ 否则走非空 `defaultCandidates` → 留空则纳入 `native` + 全部 `routingScope=auto` 外部执行器。

> **默认倾向与显式范围**：无专属外部池且无需异构、超长上下文或外部专长时，单席常规任务优先 `native` 省冷启动；其余场景在允许范围内择优启用外部执行器。`explicit-only` 执行器仅在当轮点名或被规则/候选池显式列出时启用，不参与兜底自动扩散。

## 2. 按需一次自省（`inspect`）

目标已全部锁 `model` 且无需选强度、常规原生沿用主模型、或同会话已探过目标时**直接跳过**；否则用**单次命令**并发获取目录（同会话复用，**严禁编造模型 ID**）：

```text
{{aw.command}} inspect --all
{{aw.command}} inspect --executor "<k1>" --executor "<k2>"
{{aw.command}} inspect
```

- **选命令**：多 `auto` 外部择优跑 `inspect --all`；精确探测指定池（含 `explicit-only`）跑多 `--executor`；@@NATIVE_PROBE_INLINE@@
- **强度与降级**：按 `effortSupport` 传参（`[efforts=low,...]` 可传 `--reasoning-effort`、`[efforts=none]` 勿传、未标则省）。`environment=unavailable` 时软偏好改选其他在线候选或回退原生并说明，硬要求停报缺口；`environment=skipped` 且 `source=configured` 按静态白名单选型；`source=unavailable` 省略模型/强度沿用后端默认。

## 3. 按能力与异构定方案

- **能力与预算**：按 `fast`（轻量快模型）/ `balanced`（常规均衡）/ `strong`（复杂主力）/ `deep`（强推理高强度，可附长上下文）选模型，受当前预算护栏约束；候选省略 `model`/`reasoningEffort` 时按能力自省或沿用默认。
- **多席与异构**：需要异构时，按**底层模型家族与执行器**拉开差异（不同模型家族 + 不同外部执行器 > 同宿主多厂商原生模型或“1 外部 + 1 原生” > 同源隔离）。**席位数与无异构源时的处理（保持 1 席或同源多席隔离）由调用方技能决定**，本技能按请求的席位与约束返回方案。
<!-- /aw:intent-routing-external-auto -->

<!-- aw:intent-routing-external-native-only -->
## 1. 划定允许范围（严格按 1 > 2 > 3）

1. **任务禁外发**（最高）：仅用 `native`；若当轮同时硬要求外部执行器，立即停止并报冲突。
2. **用户当轮明确指定**：直接采用当轮点名的执行器/模型/厂商或硬约束；硬要求不可用时停止报缺口，不私自换执行器。
3. **其余情况（全局 `routingMode=native-only` 生效）**：仅用 `native`，忽略所有插件候选池与规则中的外部条目；优先采用上层池或基座中的有效原生项（少于目标席位且调用方需保留多席隔离时在有效原生项上复用跑满并披露），否则在宿主原生内按能力与预算选型。

## 2. 按需自省

目标已全部锁 `model` 且无需选强度、常规原生沿用主模型、或同会话已探过目标时**直接跳过**（同会话复用，**严禁编造模型 ID**）：

```text
{{aw.command}} inspect --executor "<key>"
```

- **外部与原生目录**：仅当轮明确点名外部执行器且未锁模型时，用 `--executor` 探测（可重复传入多个已点名目标并发探测）；@@NATIVE_PROBE_INLINE@@
- **强度与降级**：按 `effortSupport` 传参（`[efforts=low,...]` 可传 `--reasoning-effort`、`[efforts=none]` 勿传、未标则省）；探针不可用或受阻时，软偏好回退宿主/后端默认并说明，硬要求停报缺口。

## 3. 按能力与异构定方案

- **能力与预算**：按 `fast`（轻量快模型）/ `balanced`（常规均衡）/ `strong`（复杂主力）/ `deep`（强推理高强度，可附长上下文）选模型，受当前预算护栏约束；候选省略 `model`/`reasoningEffort` 时按能力自省或沿用默认。
- **多席与异构**：默认在宿主原生内优先跨厂商模型@@NATIVE_MULTI_MODEL_HINT@@；仅当用户当轮明确点名外部执行器时，才将其纳入跨家族组合。**席位数与无异构源时的处理（保持 1 席或同源多席隔离）由调用方技能决定**，本技能按请求的席位与约束返回方案。
<!-- /aw:intent-routing-external-native-only -->

<!-- aw:native-probe-inline-cli -->
原生需升降配且宿主未完整枚举时加 `--include-native` 或单独跑 `{{aw.command}} inspect --executor native`（不可用时平滑回退宿主默认）。
<!-- /aw:native-probe-inline-cli -->

<!-- aw:native-probe-inline-cli-single -->
原生需升降配且宿主未完整枚举时跑 `{{aw.command}} inspect --executor native`（不可用时平滑回退宿主默认）。
<!-- /aw:native-probe-inline-cli-single -->

<!-- aw:native-probe-inline-swarm -->
原生实时模型或同宿主跨厂商模型直接调 `swarm` 的 `models` 动作（无需外部探针）。
<!-- /aw:native-probe-inline-swarm -->

<!-- aw:native-probe-inline-none -->
当前宿主无内建原生探针，原生以宿主工具暴露选项为准，未指定时沿用宿主默认。
<!-- /aw:native-probe-inline-none -->

<!-- aw:routing-policy-summary-auto -->
- **外部执行器策略（`routingMode`）**：`auto`（允许自动使用外部执行器）
- **费用与推理护栏（`budgetProfile`）**：@@BUDGET_PROFILE@@
- **默认候选池（`defaultCandidates`）**：@@DEFAULT_CANDIDATES@@
<!-- /aw:routing-policy-summary-auto -->

<!-- aw:routing-policy-summary-native-only -->
- **费用与推理护栏（`budgetProfile`）**：@@BUDGET_PROFILE@@@@NATIVE_DEFAULT_LINE@@
<!-- /aw:routing-policy-summary-native-only -->

<!-- aw:routing-policy-summary-native -->
- **费用与推理护栏（`budgetProfile`）**：@@BUDGET_PROFILE@@
- **默认候选池（`defaultCandidates`）**：@@DEFAULT_CANDIDATES@@
<!-- /aw:routing-policy-summary-native -->

<!-- aw:routing-rules-section -->
### 场景路由规则

按数组顺序匹配首个适用场景；@@RULES_NOTE@@

| 适用场景 | 执行器 | 模型与强度 | 补充说明 |
| --- | --- | --- | --- |
@@ROWS@@
<!-- /aw:routing-rules-section -->

<!-- aw:readme-references-generic-inline -->
完整执行规范见 [SKILL.md](SKILL.md)；当前为 `generic` 通用产物且未配置自定义路由，已自动省略选型与外部协议文档：

- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派纳入任务提示。
<!-- /aw:readme-references-generic-inline -->

<!-- aw:readme-references-generic-selection -->
完整执行规范见 [SKILL.md](SKILL.md)；当前为 `generic` 通用产物，不含 AW 托管外部执行器与 `inspect`：

- 需要按场景规则、候选池或能力需求选型时，读取 [执行器选型](references/executor-selection.md)。
- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派纳入任务提示。
<!-- /aw:readme-references-generic-selection -->

<!-- aw:readme-references-native-inline -->
完整执行规范见 [SKILL.md](SKILL.md)；当前平台未启用外部执行器且无自定义路由，已自动内联原生路由并省略外部执行与通讯文档：

- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派纳入任务提示。
<!-- /aw:readme-references-native-inline -->

<!-- aw:readme-references-native-selection -->
完整执行规范见 [SKILL.md](SKILL.md)；当前平台未启用外部执行器，已自动省略外部执行协议与通讯文档：

- 需要按场景规则、候选池或能力需求选型时，读取 [执行器选型](references/executor-selection.md)。
- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派纳入任务提示。
<!-- /aw:readme-references-native-selection -->

<!-- aw:readme-references-external -->
完整执行规范见 [SKILL.md](SKILL.md)；按决策阶段按需读取资料，已有确定方案时无需预读选型或外部协议：

- 需要按允许范围、候选池或场景规则选型，或运行 `inspect` 自省时，读取 [选型与自省](references/executor-selection.md)。
- 选定非 `native` 外部执行器后，读取 [外部执行协议](references/external-execution.md)：`start`/`wait`/`result`/`stop`、共用回执格式、三态 `--instructions-file` 与预算边界。
- 需要向运行中外部代理发消息（`communication=true`）、恢复已结束任务（`resume=true`），或收到过程消息与投递缺口时，读取 [通讯与恢复](references/communication.md)。
- [任务指令](assets/task-instructions.md) 为中性默认角色正文，供无专属角色或需内联默认角色的原生委派与省略 `--instructions-file` 的外部委派共用。
<!-- /aw:readme-references-external -->
