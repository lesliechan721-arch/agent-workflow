<!-- aw:compatibility-offline -->
@@COMPAT_HOST@@；当前离线产物不包含 AW 托管外部执行器与运行时 inspect。
<!-- /aw:compatibility-offline -->

<!-- aw:compatibility-native-only -->
@@COMPAT_HOST@@；当前仅启用宿主原生委派。
<!-- /aw:compatibility-native-only -->

<!-- aw:compatibility-with-external -->
@@COMPAT_HOST@@及所选执行器；外部执行与自省需要支持托管命令的 AW、已应用的平台配置和对应后端。
<!-- /aw:compatibility-with-external -->

<!-- aw:offline-description -->
description: 需要实际委派、沟通、等待或续接子代理时使用，包括其它技能要求委派，或需按任务复杂度/档位、专长偏好或指定模型确定原生执行方案、组织隔离上下文并管理等待与验收的情况。已有完整调度与生命周期约定、仅讨论是否委派，或自身只需完成已分配任务时不使用。
<!-- /aw:offline-description -->

<!-- aw:antigravity-description -->
description: 需要实际委派、沟通、等待或续接子代理时使用，包括其它技能要求委派，或需按任务复杂度/档位、专长偏好、指定模型/厂商、多席位并行或异构对比选择原生或外部执行器并准备隔离上下文的情况；Antigravity 顶层交互会话原生委派须按本技能优先经 swarm 调度（而非 invoke_subagent）。已有完整调度与生命周期约定、仅讨论是否委派，或自身只需完成已分配任务时不使用。
<!-- /aw:antigravity-description -->

<!-- aw:antigravity-offline-description -->
description: 需要实际委派、沟通、等待或续接子代理时使用，包括其它技能要求委派，或需按任务复杂度/档位、专长偏好、指定模型/厂商、多席位并行或异构对比确定原生执行方案并准备隔离上下文的情况；Antigravity 顶层交互会话原生委派须按本技能优先经 swarm 调度（而非 invoke_subagent）。已有完整调度与生命周期约定、仅讨论是否委派，或自身只需完成已分配任务时不使用。
<!-- /aw:antigravity-offline-description -->

<!-- aw:offline-short-description -->
short-description: 按任务复杂度/档位确定原生执行方案、组织隔离上下文并管理子代理生命周期
<!-- /aw:offline-short-description -->

<!-- aw:tier-quick-table -->
**4 档任务能力速查**（调用方未给档位、需按档位选模型或确定省略 `efforts` 的默认强度时按此归类）：

| 档位 | 一句话硬判据 |
| --- | --- |
| `fast` | 机械、低歧义，速度与成本优先，做错能立刻发现（如大范围只读检索、机械清理、单文件明确小改） |
| `standard` | 日常主力，中等复杂度，无高难并发或架构风险（如常规功能实现、常规测试、常规跨模块分析） |
| `strong` | 高频复杂工程与常规把关，主力模型易漏边界（如并发/状态机/跨边界重构、深度因果排查、代码审查、多方案竞争） |
| `frontier` | 低频、极高错误或返工代价的终极任务（如不可逆核心拍板、最终裁决、高危对抗验证、连败卡点破局） |
<!-- /aw:tier-quick-table -->

<!-- aw:routing-inline -->
@@SUMMARY@@@@NATIVE_REDLINE_BLOCK@@

**优先级**：@@PRECEDENCE_CHAIN@@（@@POOL_SCOPE_CLAUSE@@）。

@@TIER_QUICK_TABLE@@

**选型与自适应强度**（预算锚点：@@BUDGET_LABEL@@）：
- **池内过滤与排座**（调用方提供候选池时）：写了 `tiers` 且不含当前档位或写了 `useWhen` 且不匹配当前场景均直接排除（故障兜底仅首选不可用后启用）。单席按 `命中 useWhen > 仅命中 tiers > 通用项`，**同级优先满足异构/避让要求再按表序**；多席异构定首席后跨有效项凑不同家族；@@INLINE_STRICT_STOP_CLAUSE@@
- **原生选模型与缺档借位**：从@@NATIVE_SOURCES_LABEL@@匹配当前档位与专长描述的具体 `model`@@NATIVE_EFFORT_PHRASE@@@@NATIVE_REDLINE_FILTER_HINT@@；仅当轮明确要求沿用当前模型或宿主未暴露目录时才省略 `model`。允许目录内缺少目标档模型（绝不越过 `strict`）时，沿 `fast < standard < strong < frontier` 借最近可用档模型（等距优先高档）并透明披露。
- **按 `efforts` 形态定强度**：
  @@INLINE_LOCKED_EFFORT_LINE@@
  - **省略 `efforts`**：不再二次判难度，始终按**任务原始目标档位**（含缺档借位情形）查上方预算锚点。
  - **显式多项 `efforts`**：在 `efforts ∩ 模型支持强度` 内按本轮相对轻/中/重（结合预算倾向与调用方轻重提示）直选一档；空交集软偏好回退基线并披露，硬要求停报缺口。
- **多席异构**：@@NATIVE_HETEROGENEITY_HINT@@。
<!-- /aw:routing-inline -->

<!-- aw:routing-selection -->
@@SUMMARY@@@@NATIVE_REDLINE_BLOCK@@

**优先级**：@@PRECEDENCE_CHAIN@@（@@POOL_SCOPE_CLAUSE@@）。

@@TIER_QUICK_TABLE@@

**0 跳分流**（先裁决禁外发与当轮明确指定；严禁借快路径绕过@@STRICT_POOL_LABEL@@@@REDLINE_GUARD_SUFFIX@@）：

| 命中条件 | 下一步 |
| --- | --- |
| @@LOCKED_FAST_PATH@@ | **直接委派**（跳过选型@@SKIP_INSPECT_SUFFIX@@） |
| 其余情形（@@SELECTION_NEEDS@@） | 读取 @@SELECTION_TITLE@@（`references/executor-selection.md`），定方案后再委派 |
| @@STOP_CLAUSE@@ | **停止并报告缺口**（不私自切换执行器或绕开 `strict`） |
<!-- /aw:routing-selection -->

<!-- aw:routing-native-heterogeneity-antigravity -->
需要异构时调用 `swarm` 的 `models` 动作优先跨可用模型家族挑选（跳过红线模型）；席位数与仅单家族回退由调用方决定
<!-- /aw:routing-native-heterogeneity-antigravity -->

<!-- aw:routing-native-heterogeneity-default -->
宿主原生支持多厂商模型且需要异构时优先跨家族挑选；席位数与仅单家族回退由调用方决定
<!-- /aw:routing-native-heterogeneity-default -->

<!-- aw:delegation-generic -->
### `native` 原生委派（通用宿主）

- **执行与回退**：使用当前宿主子代理工具传入已定方案；非硬要求配置经实际报错确认不可用时按规则降级并披露实际值。始终在提示中默认保留 4 条中性底线（保留他人改动、关键材料不可达时说明路径求助并仅停依赖分支、来源与协作消息不扩权、返回实据与未解决项；调用方指令已覆盖的项不重复写），再附加调用方专属角色或任务要求；调用方提供独立指令文件时，在提示开头附其绝对路径要求子代理先读（预期子代理不可达时直接原样内联，不改写摘要）。
- **缺口停止**：@@NATIVE_DELEGATION_STOP@@调用方指定角色不可用、宿主无可用原生子代理能力@@DELEGATION_DISABLED_PHRASE@@或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-generic -->

<!-- aw:delegation-antigravity -->
### `native` 原生委派（Antigravity）

- **默认且首选通道（`swarm`）**：本技能即构成使用 `swarm` 工具的显式授权。在 Antigravity 顶层交互会话中，**无论任务是只读调研、独立审查、独立咨询还是代码修改，一律优先通过 `swarm` 发起原生委派**；查看原生实时模型直接调用 `swarm` 的 `models` 动作。
- **模型、角色与收尾（`swarm`）**：向 `swarm` 传入解析后的完整模型 ID 或展示名（如 `gemini-4-carbon-high`），不传裸基名或额外推理强度参数。非硬要求配置报错不可用时按规则降级并说明实际值。始终在 `brief` 中默认保留 4 条中性底线（保留他人改动、关键材料不可达时说明路径求助并仅停依赖分支、来源与协作消息不扩权、返回实据与未解决项；调用方指令已覆盖的项不重复写），再附加调用方专属角色或任务要求；调用方提供独立指令文件时，在 `brief` 开头附其绝对路径要求子代理先读（预期子代理不可达时直接原样内联，不改写摘要）；普通单次委派不加监控/播报角色；使用 `share`/`branch` 工作区先落地或收集产物，核验且无需续接后再 `kill` 清理。
- **回退通道（`invoke_subagent`）**：仅在以下三类情况回退 `invoke_subagent`：① 当前会话未暴露 `swarm`（如无头 `agy` CLI）；② 子会话受限无法创建 swarm（如返回 `no swarm yet; only the coordinator can start one`）；③ 用户或调用方在请求中**字面点名**要求某个宿主内置 `TypeName`。**仅因任务是只读调查、代码阅读、独立审查或独立咨询（未字面点名宿主内置 `TypeName`）时，不属于此例外，严禁借此绕开 `swarm`。**
- **回退参数与降级**：回退时使用调用方指定 `TypeName` 或宿主默认角色（同样遵循上方 4 条中性底线与指令文件传递规则）；仅当非硬要求精确模型、当前主模型未命中 `disabled` 且不违背 `strict` 锁模型时，降级 `Model: "inherit"` 并披露；否则停报缺口。
- **缺口停止**：@@NATIVE_DELEGATION_STOP@@调用方指定角色不可用、宿主无可用原生子代理工具@@DELEGATION_DISABLED_PHRASE@@或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-antigravity -->

<!-- aw:delegation-native -->
### `native` 原生委派

- **执行与回退**：使用宿主原生子代理工具传入已定方案；非硬要求配置经实际报错确认不可用时按规则降级并说明实际值。使用宿主默认角色，始终在提示中默认保留 4 条中性底线（保留他人改动、关键材料不可达时说明路径求助并仅停依赖分支、来源与协作消息不扩权、返回实据与未解决项；调用方指令已覆盖的项不重复写），再附加调用方专属角色或任务要求；调用方提供独立指令文件时，在提示开头附其绝对路径要求子代理先读（预期子代理不可达时直接原样内联，不改写摘要）。
- **缺口停止**：@@NATIVE_DELEGATION_STOP@@调用方指定角色不可用、宿主无可用原生子代理工具@@DELEGATION_DISABLED_PHRASE@@或硬要求不受支持时，停止并报告缺口。
<!-- /aw:delegation-native -->

<!-- aw:delegation-external -->
### 非 `native` 外部委派

- **常规委派生命周期（`run` / `wait` / `send` / `read` / `stop` / `list`）**：读取外部执行协议（`references/external-execution.md`），通过 AW 托管命令执行。
- **游标重放与投递缺口（`--since`）、终态续跑（`run --resume`）或失联回拉（`read --recover`）**：读取通讯与恢复（`references/communication.md`）。
<!-- /aw:delegation-external -->

<!-- aw:selection-intro-native -->
按以下 **3 步线性流水线**确定 `1..N` 个 `{ executor, model, effort? }` 原生执行方案，定完回 `SKILL.md` 委派。
<!-- /aw:selection-intro-native -->

<!-- aw:selection-intro-external -->
按以下 **3 步线性流水线**确定 `1..N` 个 `{ executor, model, effort? }` 执行方案，定完回 `SKILL.md` 按 `native` 或外部执行协议（`references/external-execution.md`）委派。
<!-- /aw:selection-intro-external -->

<!-- aw:step1-pool-rules -->
2. **池内硬过滤（AND，省略=不限）**：
   - 写了 `tiers` 且不含当前任务档位 → **直接排除**；
   - 写了 `useWhen` 且明显不匹配当前任务场景 → **直接排除**（标明故障兜底的条目仅首选不可用或启动失败后启用）。
3. **排座与边界**：
   - **单席优先级**：`命中 useWhen` > `仅命中 tiers` > `通用项（两者均空）`；**同级优先满足调用方声明的异构/避让要求（如避开当前会话或前序已用模型家族）**，再按**表序**拍板。
   - **多席异构**：先按同优先级定首席，再跨当前池全部有效条目凑齐不同底层模型家族（同模型多强度只算 1 个家族；省略 `model` 的执行器可提供多家族）。
   - **池边界**：@@POOL_SCOPE_DETAIL@@
<!-- /aw:step1-pool-rules -->

<!-- aw:step3-effort-rules -->
## Step 3：@@STEP3_HEADING@@

模型支持强度按模型目录从低到高排序（目录未知时按 `minimal < low < medium < high < xhigh < max < ultra`）：

| 入选条目的 `efforts` 形态 | 强度确定规则（已绑定下方预算锚点） |
| --- | --- |
| @@SINGLE_OR_NONE_EFFORT_LABEL@@ | @@SINGLE_OR_NONE_EFFORT_RULE@@ |
| **省略 `efforts`**（无子集限制 / 无池选型） | **不再二次判难度**（除非当轮显式要求升降强度）。始终按**任务原始目标档位**（含 Step 2 缺档借位情形）取当前预算基线（@@ADAPTIVE_EFFORT_RULE@@）。 |
| **显式多项 `efforts`**（如 `[low, high, max]`、`[high, xhigh]`） | 模型已在 Step 1–2 确定，直接在 `efforts ∩ 模型支持强度` 内按本轮任务相对轻/中/重（结合当前预算倾向与调用方轻重提示）直选一档；交集为空时软偏好回退基线并披露，硬要求停报缺口。 |@@FAMILY_WILDCARD_BLOCK@@
<!-- /aw:step3-effort-rules -->

<!-- aw:intent-routing-native -->
## Step 1：划定范围并选定候选条目

按 @@PRECEDENCE_CHAIN@@ 逐层解析：

1. **前置护栏**：
   - `禁外发` 仅保留 `native`（静态候选池先剥离外部项，因剥离受损的 `strict` 池降级 `prefer` 防死锁）；与当轮硬要求外部执行器冲突立即停报缺口。
   - 当轮明确点名的原生模型或候选池中显式锁定的具体非通配模型 ID：@@MODEL_GUARD_RULE@@
@@STEP1_POOL_RULES@@

## Step 2：目录过滤、按 4 档选模型与缺档借位

- **目录过滤与画像叠加**：@@NATIVE_CATALOG_STEP@@
- **按 4 档与专长选模型**（仅在 Step 1 允许目录内执行，绝不越过 `strict` 池过滤）：模型未定时优先匹配标注了当前档位 `tiers` 的可用模型；调用方附带专长提示（如前端/视觉、后端逻辑）时，按目录描述优先匹配并避开明确不擅长项。仅当轮明确要求沿用当前模型或宿主未暴露目录时才省略 `model`。
- **缺档借位**：若宿主缺少目标档位独立模型，沿 `fast < standard < strong < frontier` 单调轴在允许目录内借最近可用档模型（等距优先高档）并透明披露，不中断任务；强度留待 Step 3 仍按任务原始目标档位确定。
- **多席异构**：@@NATIVE_MULTI_HINT@@。

@@STEP3_EFFORT_RULES@@
<!-- /aw:intent-routing-native -->

<!-- aw:intent-routing-external-auto -->
## Step 1：划定范围并选定候选条目

按 @@PRECEDENCE_CHAIN@@ 逐层解析：

1. **前置护栏**：
   - `禁外发` 仅保留 `native`（静态候选池先剥离外部项，因剥离受损的 `strict` 池降级 `prefer` 防死锁）；与当轮硬要求外部执行器冲突立即停报缺口。
   - 当轮明确点名的执行器/模型或候选池中显式锁定的具体非通配模型 ID：@@MODEL_GUARD_RULE@@
@@STEP1_POOL_RULES@@
   - **默认范围与 `explicit-only` 执行器**：无专属外部池且无需异构或外部专长时，常规单席优先选定 `native` 省冷启动（不为此触发外部 `inspect`，若 `native` 缺目标档直接走原生缺档借位）；`explicit-only` 执行器仅当轮点名或入选池条目显式列出时启用，不参与兜底自动扩散。

## Step 2：懒加载定向自省（`inspect`）与目录选模型

仅对**进入本轮范围的外部执行器**，且满足“需要挑模型”或“需要核验模型支持强度 / 预算默认基线且静态目录未声明”时并发执行定向 `inspect`（单批最多 16 个 key；已有结果覆盖本次查询范围时直接复用，**绝不为 `scope: prefer` 预扫池外执行器**）：

```text
{{aw.command}} inspect --executor "<k1>" --executor "<k2>"
{{aw.command}} inspect --all
{{aw.command}} inspect --executor "<k1>" --include-explicit
```

- **命令分流与目录过滤**：指定外部执行器（含 `explicit-only`）用 `--executor` 定向查；**仅落入自动范围且需在多个 `auto` 外部间比选时才跑 `inspect --all`**。外部 `inspect` 的 `<models>` 已剔除 `explicit-only` 与 `disabled` 模型，底部附 `explicit_only_models` 规则行；需核验显式锁定 `explicit-only` 模型的支持强度时，查询时加 `--include-explicit`。@@NATIVE_CATALOG_FILTER_NOTE@@
- **按 4 档、专长选模型与缺档借位**（仅在 Step 1 允许集合内执行，绝不越过 `strict` 池过滤）：模型未定时优先匹配目录标注的 `tiers`（未标注时采用 `inspect` 推断的 `[tiers=...]` 与描述）；调用方附带专长提示（如前端/视觉、后端逻辑）时，按执行器 `说明` 与目录描述优先匹配并避开明确标明不擅长的执行器。若某执行器缺少目标档位独立模型：
  - 当前范围含多个进入比选的可用 `auto` 执行器 → 优先选真实拥有该档位模型的执行器；
  - 受限于单一执行器（含常规单席选定 `native` 省冷启动，或全部允许执行器均缺该档）→ 沿 `fast < standard < strong < frontier` 单调轴在允许目录内借最近可用档模型（等距优先高档）并透明披露，不中断任务；强度留待 Step 3 仍按任务原始目标档位确定。
- **环境或目录不可用处理**：
  - `environment=unavailable`：硬要求直接停报缺口；`strict` 池改选池内其余在线有效项或兜底项，全池不可用停报缺口；其余改选下一层并说明。
  - `source=configured`：直接按静态白名单选型。
  - `source=unavailable`：未锁具体模型时省略模型与强度沿用后端默认；已锁具体非通配模型（含 `strict` 池）保留 `--model`——省略 `efforts` 时省略 `--reasoning-effort`，显式声明 `efforts` 时仍按 Step 3 兜底序选定并传 `--reasoning-effort`（后端拒绝按外部执行协议降级或停报；硬要求特定且不可核验强度时停报缺口）。
- **多席异构优先级**：按**底层模型家族与执行器**拉开差异（不同家族 + 不同外部执行器 > 同宿主多厂商原生模型或“1 外部 + 1 原生” > 同源隔离），席位数与仅单家族回退由调用方决定。

@@STEP3_EFFORT_RULES@@
<!-- /aw:intent-routing-external-auto -->

<!-- aw:intent-routing-external-native-only -->
## Step 1：划定范围并选定候选条目

按 @@PRECEDENCE_CHAIN@@ 逐层解析：

1. **前置护栏**：
   - `禁外发` 仅保留 `native`；与当轮硬要求外部执行器冲突立即停报缺口。
   - 当轮明确点名的执行器/模型或留存原生池中显式锁定的具体非通配模型 ID：@@MODEL_GUARD_RULE@@
   - 其余情况受全局仅原生策略约束，仅用 `native` 并剥离所有候选池中的外部项。
@@STEP1_POOL_RULES@@

## Step 2：按需外部定向自省与原生目录选模型

仅当用户**当轮明确点名**外部执行器且需要挑模型或核验支持强度时，定向探测该目标（已有结果覆盖本次查询范围时复用；点名 `explicit-only` 模型需核验强度时查询加 `--include-explicit`）：

```text
{{aw.command}} inspect --executor "<key>"
{{aw.command}} inspect --executor "<key>" --include-explicit
```

- **目录过滤、专长与缺档借位**（仅在 Step 1 允许目录内执行，绝不越过纯原生 `strict` 池过滤）：@@NATIVE_CATALOG_FILTER_NOTE@@模型未定时优先匹配标注的 `tiers`，调用方附带专长提示时按执行器 `说明` 与目录描述优先匹配并避开明确不擅长项；若原生缺少目标档位独立模型，沿 `fast < standard < strong < frontier` 单调轴借最近可用档模型（等距优先高档）并透明披露，强度留待 Step 3 仍按任务原始目标档位确定。
- **多席异构**：@@NATIVE_ONLY_MULTI_HINT@@
- **外部探针不可用或 `source=unavailable`**：未锁模型且属软偏好时回退后端默认并说明；已锁具体非通配模型保留 `--model`（省略 `efforts` 则省略 `--reasoning-effort`，显式声明 `efforts` 仍按 Step 3 兜底序传入并在后端拒绝时按外部执行协议处理）；硬要求不可满足时停报缺口。

@@STEP3_EFFORT_RULES@@
<!-- /aw:intent-routing-external-native-only -->

<!-- aw:routing-policy-summary -->
@@ROUTING_MODE_LINE@@- **费用与推理锚点**：@@BUDGET_PROFILE@@
<!-- /aw:routing-policy-summary -->

<!-- aw:default-pool-section -->
### @@POOL_HEADING@@

@@POOL_SCOPE_NOTE@@

@@POOL_TABLE@@
<!-- /aw:default-pool-section -->

<!-- aw:readme-body-external -->
用于已授权的实际子代理委派：按 4 档任务能力（`fast` / `standard` / `strong` / `frontier`）、自适应 `efforts`、领域专长、多席位并行或异构对比需求选定 1..N 个原生或外部执行方案，准备隔离上下文、管理等待与续接，并由主会话亲自核验结果。

## 适合使用

- 需要将已授权的独立任务、只读调查、独立咨询或并行子工作委派给子代理执行。
- 需要按任务复杂度/档位、适用场景、自适应推理强度、指定模型/厂商、领域专长或跨模型异构要求，在宿主原生与已注册外部执行器之间选型并管理外部任务生命周期。
- 需要向运行中的子代理追加纠偏信息、长窗口等待结果或按需续接既有会话。

## 不适合使用

- 仅讨论“要不要拆子代理”而尚未决定实际委派。
- 上游流程已提供完整且自洽的调度与生命周期约定。
- 当前会话本身就是已获派子任务的执行者，只需直接完成分配范围。

## 工作方式与结果

1. **选型与按需定向自省**：遵守禁外发、目录模型红线与跨插件优先级；候选锁定具体模型与单一强度时 0 跳直达；仅对进入范围的外部执行器定向并发自省，按 `efforts` 形态一步确定推理强度（1 项锁死、省略读 4 档预算基线、多项按相对轻重直选），不预扫池外执行器，不编造模型 ID。
2. **上下文与隔离**：传递完整目标、范围、写入边界与可达材料路径，默认启动全新干净上下文子代理。
3. **等待与验收**：优先使用宿主响应式唤醒或长窗口等待；回收结果后由主会话亲自核对真实产物，不直接转述摘要。

## 边界

- 外部执行与动态自省会使用对应 CLI 的真实认证与配置并可能访问网络或产生费用；任务声明禁止外发时始终限定宿主原生。
- 硬约束无法满足（如指定执行器不可用、模型被 `disabled`、与禁外发冲突，或 `strict` 封闭池无可用匹配项）时直接停止并报告缺口，不私自切换执行器或材料目的地。
<!-- /aw:readme-body-external -->

<!-- aw:readme-body-native -->
用于已授权的实际子代理委派：按 4 档任务能力（`fast` / `standard` / `strong` / `frontier`）、自适应 `efforts`、领域专长、多席位并行或跨家族异构需求确定宿主原生执行方案，准备隔离上下文、管理等待与续接，并由主会话亲自核验结果。

## 适合使用

- 需要将已授权的独立任务、只读调查、独立咨询或并行子工作委派给宿主原生子代理执行。
- 需要按任务复杂度/档位、目录画像与红线规则、自适应推理强度或同宿主多家族异构要求确定原生执行方案。
- 需要管理隔离上下文、长窗口等待结果或按需续接既有子会话。

## 不适合使用

- 仅讨论“要不要拆子代理”而尚未决定实际委派。
- 上游流程已提供完整且自洽的调度与生命周期约定。
- 当前会话本身就是已获派子任务的执行者，只需直接完成分配范围。

## 工作方式与结果

1. **按 4 档与 `efforts` 形态选型**：遵守禁外发、原生模型红线与跨插件候选池优先级，从宿主目录选定真实模型 ID，不编造模型 ID；缺档时按单调轴借最近可用模型并透明披露，强度仍按任务原始档位或允许梯度确定。
2. **上下文与隔离**：传递完整目标、范围、写入边界与可达材料路径，默认启动全新干净上下文子代理。
3. **等待与验收**：优先使用宿主响应式唤醒或长窗口等待；回收结果后由主会话亲自核对真实产物，不直接转述摘要。

## 边界

- 当前平台未启用 AW 托管外部执行器；明确要求外部执行器、模型命中 `disabled`、宿主原生未提供的硬约束，或生效的 `strict` 封闭池无可用匹配项时直接停止并报告缺口。
<!-- /aw:readme-body-native -->

<!-- aw:readme-body-offline -->
用于已授权的实际子代理委派：按 4 档任务能力（`fast` / `standard` / `strong` / `frontier`）、自适应 `efforts` 或指定模型需求确定宿主原生执行方案，准备隔离上下文、管理等待与验收。

## 适合使用

- 需要将已授权的独立任务、只读调查、独立咨询或并行子工作委派给当前宿主子代理执行。
- 需要按任务复杂度/档位、目录画像与红线规则、上层候选池规则或自适应推理强度确定宿主原生执行方案。

## 不适合使用

- 仅讨论“要不要拆子代理”而尚未决定实际委派。
- 上游流程已提供完整且自洽的调度与生命周期约定。
- 当前会话本身就是已获派子任务的执行者，只需直接完成分配范围。

## 工作方式与结果

1. **按 4 档与 `efforts` 形态选型**：遵守禁外发、原生模型红线与跨插件候选池优先级，从宿主目录选定真实模型 ID，不编造模型 ID；宿主缺档时按单调轴借最近可用模型并透明披露，强度仍按任务原始档位或允许梯度确定。
2. **上下文与隔离**：传递完整目标、范围、写入边界与可达材料路径，默认启动全新干净上下文子代理。
3. **等待与验收**：优先使用宿主响应式唤醒或长窗口等待；回收结果后由主会话亲自核对真实产物，不直接转述摘要。

## 边界

- 当前离线产物不包含 AW 托管外部执行器与运行时 `inspect`；明确要求外部执行器、模型命中 `disabled`、不可用硬约束，或生效的 `strict` 封闭池无可用匹配项时直接停止并报告缺口。
<!-- /aw:readme-body-offline -->

<!-- aw:readme-references-offline-inline -->
完整执行规范见 [SKILL.md](SKILL.md)；当前离线产物不含 AW 托管外部执行器且未配置自定义默认池或目录画像，已自动内联原生路由并省略选型与外部协议文档：

- [任务指令](assets/task-instructions.md) 为通用中性底线完整文本（原生委派的 4 条核心底线已直接内联在 `SKILL.md`）。
<!-- /aw:readme-references-offline-inline -->

<!-- aw:readme-references-offline-selection -->
完整执行规范见 [SKILL.md](SKILL.md)；当前离线产物不含 AW 托管外部执行器与 `inspect`：

- 需要按默认候选池、目录画像或 4 档能力选型时，读取 [执行器选型](references/executor-selection.md)。
- [任务指令](assets/task-instructions.md) 为通用中性底线完整文本（原生委派的 4 条核心底线已直接内联在 `SKILL.md`）。
<!-- /aw:readme-references-offline-selection -->

<!-- aw:readme-references-native-inline -->
完整执行规范见 [SKILL.md](SKILL.md)；当前平台未启用外部执行器且无自定义默认池或额外目录画像，已自动内联原生路由并省略外部执行与通讯文档：

- [任务指令](assets/task-instructions.md) 为通用中性底线完整文本（原生委派的 4 条核心底线已直接内联在 `SKILL.md`）。
<!-- /aw:readme-references-native-inline -->

<!-- aw:readme-references-native-selection -->
完整执行规范见 [SKILL.md](SKILL.md)；当前平台未启用外部执行器，已自动省略外部执行协议与通讯文档：

- 需要按默认候选池、原生目录画像或 4 档能力选型时，读取 [执行器选型](references/executor-selection.md)。
- [任务指令](assets/task-instructions.md) 为通用中性底线完整文本（原生委派的 4 条核心底线已直接内联在 `SKILL.md`）。
<!-- /aw:readme-references-native-selection -->

<!-- aw:readme-references-external -->
完整执行规范见 [SKILL.md](SKILL.md)；按决策阶段按需读取资料，命中 0 跳快路径时无需预读选型文档：

- 需要按默认候选池、目录画像、4 档能力或自适应 `efforts` 选型，或运行 `inspect` 自省时，读取 [选型与自省](references/executor-selection.md)。
- 选定非 `native` 外部执行器后，读取 [外部执行协议](references/external-execution.md)：`run` / `wait` / `send` / `read` / `stop` / `list`、遇阻自动唤醒、极简回执与短回答内联、分段读与导出及运行边界。
- 需要按 `--since` 游标重放事件或核对投递缺口、终态续跑（`run --resume`）或失联零费用只读回拉（`read --recover`）时，读取 [通讯与恢复](references/communication.md)。
- [任务指令](assets/task-instructions.md) 为通用中性底线完整文本，所有外部委派均自动前置注入，可按序重复传入 `--instructions-file` 在其后原样附加（原生委派的 4 条核心底线已直接内联在 `SKILL.md`）。
<!-- /aw:readme-references-external -->
