# Review 与 Eval 架构说明

本文件面向仓库维护者，阐明 Review 取证与物化管线、5 包 7 边无环单向转发拓扑、`packages/cli/src/commands/eval-forward.ts` 薄转发与沙箱 `AW_BIN` 闭环、`packages/process-runtime` 共享进程生命周期监控，以及 `@lesliechan721/agent-skill-eval` 内部执行架构（含单一驱动能力真相源、无锁弱缓存估算、仓外默认运行目录与 `runs clean`、单/跨运行匿名盲评 `compare`、`scripted` 条件分支与受控模拟用户多轮、`acp/agy`/`acp/opencode`/`acp/copilot` 预设与 `claude` 发送前零工具准入）、脱敏先于截断红线与弱状态恢复策略。面向外部开发者与自动化工具的公开精确合同（`aw dev review inspect/prepare`、`aw-source-binding.json` schema 2、`aw dev eval` / `aw.skill-eval.v4`–`v10`、`aw.eval-config.v1`、`aw.eval-suite.v1`、`aw.eval-plan.v1`、`--dry-run` / `humanSummary`、评判与模拟用户安全、`regrade`、`compare` 与 `runs clean`）参见 [Review 取证与 Eval 评估合同](../../reference/review-and-eval.md)。各插件专属评测资产由对应插件维护。

---

## 1. 架构定位、单一事实源分工与 5 包无环拓扑

### 1.1 文档职责边界

- **公开机器与协议合同**：统一归属 [Review 取证与 Eval 评估合同](../../reference/review-and-eval.md)（Review 命令与回执、`aw-source-binding.json` schema 2、`aw dev eval` 透传与物化合同，以及 `@lesliechan721/agent-skill-eval` 全部公开子命令、预设读写、4 档确定性分档、套件与机器告警、多轮分支与受控模拟用户、计划、`--dry-run` 与 `humanSummary`、冻结包、评判与模拟用户准入、`regrade`、`compare` 双盲对比与统计口径）。本文件不重复公开 schema 全表。
- **内部实现与控制流**：本文件阐明包依赖拓扑、CLI 与 Eval 内部模块交互、共享进程树监控与弱状态恢复机制。

### 1.2 5 公开包 7 边无环拓扑、单向薄转发与私有运行私包

```mermaid
flowchart TD
    WJ["@lesliechan721/aw-windows-job-win32-{x64,arm64}<br/>(2 平台包，optionalDependencies)"]
    NR["@lesliechan721/aw-native-runtime<br/>(private，构建期嵌入)"]
    PR["@lesliechan721/aw-process-runtime<br/>(private，构建期嵌入)"]
    CORE["@lesliechan721/aw-plugin-core<br/>(Manifest/Schema/Catalog/确定性摘要)"]
    CLI["@lesliechan721/aw<br/>(CLI 主包)"]
    EVAL["@lesliechan721/agent-skill-eval<br/>(独立 Eval 引擎与 CLI)"]

    CORE --> CLI
    CORE --> EVAL
    EVAL -- "同版锁定依赖<br/>(仅 eval-forward.ts 解析 ./bin)" --> CLI
    WJ -. optional .-> CLI
    WJ -. optional .-> EVAL
    NR -. embed .-> CLI
    PR -. embed .-> CLI
    PR -. embed .-> EVAL
    EVAL -. "仅 aw-plugins 变体经子进程调用<br/>AW_BIN dev eval materialize" .-> CLI
```

- **单向薄转发与防回流门禁**：`@lesliechan721/aw` 在 `dependencies` 中锁定精确同版本 `@lesliechan721/agent-skill-eval`（7 边无环拓扑：`cli -> core + 2 win + eval`、`eval -> core + 2 win`），而 `@lesliechan721/agent-skill-eval` 零依赖 `@lesliechan721/aw` 且保持独立 npm 包、`aw-skill-eval` 独立 bin 与公共 ESM 导出。`scripts/verify-eval-runtime-owner.mjs` 强制门禁 `packages/cli/src/` 中**仅 `commands/eval-forward.ts` 允许调用 `import.meta.resolve('@lesliechan721/agent-skill-eval/bin')`**，严禁 `packages/cli/src/` 任何其他文件引用 Eval 包，亦严禁 `eval-forward.ts` 导入 Eval 内部库 API。
- **确定性摘要与并存能力归属 Core**：`canonicalJson`、`computeCanonicalDirectoryDigest`、`computeSkillDigest`、`computeSkillDigestFromTree`（保留 `includeOsMetadata` 历史分支）与 `createRuntimeSkillSnapshot` 集中归入 `@lesliechan721/aw-plugin-core/skill-digest`，同时并存注册 `aw.skill-eval.v4`（`dev eval materialize`）、`aw.skill-eval.v5`（8 条基础透传子命令及 `--version` 绕行）、`aw.skill-eval.v6`（`dev eval compare`）、`aw.skill-eval.v7`（`dev eval status`、`dev eval pricing`）、`aw.skill-eval.v8`（`dev eval runs`）、`aw.skill-eval.v9`（目标级评判，对应引擎 `aw.eval-cli.v6`）、`aw.skill-eval.v10`（长上下文评测，对应引擎 `aw.eval-cli.v7`）与 `aw.skill-eval.v11`（`dev eval reconcile`、命名组合与分变体报告，对应引擎 `aw.eval-cli.v8`）。Core 静态扫描将 `reconcile` 映射到 v11，已有命令按各自最低能力推导。依赖扩展选项或报告字段的插件须显式声明所需能力。
- **进程原语归属私有 `packages/process-runtime/`**：`@lesliechan721/aw-process-runtime` 为仓库私有包（不发布 npm），统一承载进程树监控、POSIX marker 采样与 Windows Job helper 调度；构建期由 `packages/process-runtime/scripts/embed.mjs` 分别嵌入 `packages/cli/dist/process-runtime/` 与 `packages/agent-skill-eval/dist/process-runtime/`，确保发布 tarball 零私有包外泄。
- **与 `agent-subagent` 驱动层解耦**：`plugins/agent-subagent` 的适配器与自省层保留在插件自身内，不与 Eval 引擎共享驱动抽象。

---

## 2. Review 取证与 AW 侧物化管线内部实现

### 2.1 只读取证器内部架构（`commands/review-inspection.ts`）

```mermaid
flowchart TD
    A["解析输入目标 (Target: Skill / Plugin / Catalog)"] --> B["探测 Catalog Snapshot (若存在)"]
    B --> C["筛选目标包含的 Skills 集合"]
    C --> D["读取已声明或显式传入的物化回执 (Materialization / Binding)"]
    D --> E["校验 Source Binding v2 匹配性 (Workspace / Review 或 Portable Profile / Artifacts)"]
    E --> F["组装并返回 ReviewInspectionNavigationReceipt (Schema 2)"]
```

1. **纯只读实现保证**：实现位于 `packages/cli/src/commands/review-inspection.ts`。取证逻辑仅读取文件系统元数据、源码文本、Catalog 快照与指定的物化回执，**绝对不执行被审插件的构建器、renderer 或脚本，不发起网络请求**。
2. **事实与缺口模型（Fact & Gap）**：依赖或物化现场缺失时不猜测，输出已知源码事实并在 `issues` 中记录缺口，仍正常退出 `0` 交由上层审阅者裁决。
3. **歧义防护**：同一输入选择下发现多个候选物化产物且 digest 不一致时，抛出 `ReviewInspectionInputError`（退出码 `2`）。

### 2.2 Review 准备器、Eval 物化与同版薄转发（`commands/review-preparation.ts` / `commands/skill-eval.ts` / `commands/eval-forward.ts`）

Review 准备与 Eval 物化共用底层隔离物化能力（`packages/cli/src/review/skill-materialization.ts`），同版 Eval 转发由 `packages/cli/src/commands/eval-forward.ts` 独占承接，职责保持清晰分离：

1. **隔离环境与敏感配置门禁**：
   - `createIsolatedSkillEnv` 清理并覆写全量宿主配置覆盖环境变量（`HOME`、`AW_HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`PI_CODING_AGENT_DIR`、`COPILOT_HOME`、`GROK_HOME`、`OPENCODE_CONFIG_DIR`、`OPENCODE_CONFIG`、`OPENCODE_CONFIG_CONTENT`、`OPENCODE_CONFIG_PROJECT_DISABLE`、`OPENCODE_DISABLE_PROJECT_CONFIG`、`XDG_*` 及 Windows 大小写不敏感的 `USERPROFILE`/`APPDATA`/`LOCALAPPDATA`），确保配置仅由 manifest 默认值与显式 `--config <file>` 决定，不读取真实用户 Store。
   - `commands/skill-eval.ts` 在编译前（`checkUncompiledOverrides`）与选择后（`rejectSensitive`）双重拦截 `sensitive: true` 字段与嵌套敏感属性，命中即返回 `sensitiveConfigRejected`（`blocked` / 退出码 `3`）。
2. **`aw dev review prepare`（单插件只读审阅副本）**：
   - 物理路径无 symlink 校验 → `prepareSkillPluginBundle` + `preparePlatformComponents`（固定作者 profile 确定性能力，见 [交付映射与能力要求](../../reference/plugin-runtime.md#33-平台能力与具体要求)）→ `writeAwSourceBinding` 写出 `aw-source-binding.json`（schema 2，仅支持 `review` / `portable` 两类 profile）→ 原子移动提交。
3. **`aw dev eval materialize`（多插件 8 平台 Eval 模板）**：
   - 解析依赖闭包与 common/平台分层配置，按 `runtimeMode`（`static` / `executable-aw-home` / `offline-export`）物化到临时 staging；
   - `executable-aw-home` 仅发布隔离 `aw-home/` 模板与命令包并验证 `commandSelectors` 可解析，严禁预写 `AW_NATIVE_TOOL_CONTEXT`；
   - 消融单个 Skill 保留插件级 `extensions.instructions`。同时消融单 Skill 插件及其常驻规则时，从 `plugins` 移除并核对依赖闭包。传入 `--ablate-skill` 时向 `materializeProfilePluginComponents` 传入 `excludeSkills`，并在发布前对整个物理模板目录执行 `{ osMetadata: 'include' }` 深度扫描（`verifyAblation`，覆盖目录名、frontmatter `name` 与部署资源键别名），核验缺失或残留即 fail closed；
   - Codex 的 `projectPlatform()` 在 `supplements` 中返回 `policy:*` 对应的 `.rules`。物化器单独收集 `codexRuleFiles`，由 CLI 在原生投影进入工作树前移至模板根 `.aw-codex-rules/`，稳定文件名与内容参与 `materializationDigest`。`offline-export` 和无权限投影的模板省略该目录。
   - `materializeProfilePluginComponents` 从各渲染单元已解析组件中选出适用于主会话、无路径条件的常驻指令。非 `offline-export` 模式按插件依赖闭包与组件顺序合并，有正文才写模板根 `.aw-instructions.md`，内容摘要单独计入 `materializationDigest`，不扩展公开回执；
   - 通过 `computeCanonicalDirectoryDigest` 计算工作区摘要并纳入 `materializationDigest` 后原子重命名至 `--out`，返回 `CommandResult<EvalMaterializeDataV1>`。
4. **`aw dev eval` 单向薄转发与沙箱 `AW_BIN` 闭环（`commands/eval-forward.ts` + `utils/passthrough.ts`）**：
   - `packages/cli/src/index.ts` 在 Commander 解析之前拦截 `dev eval <cases|config|drivers|doctor|run|runs|regrade|reconcile|compare|status|pricing|report|version>` 与 `dev eval --version`，动态加载 `commands/eval-forward.ts`，避免 AW 全局 `--version`、`--json` 或帮助层截胡；`dev eval --help [--json]` 继续由 AW CLI 返回 Schema v2 组帮助并标记 13 条透传项 `passthroughExitCode: true`。
   - `output/public-command-ids.ts` 的 `EVAL_FORWARD_COMMANDS` 同时驱动命令注册、组帮助、透传判定与绕过统一结果外壳的 ID。`scripts/verify-eval-runtime-owner.mjs` 独立核验 CLI 已实现能力（v4–v11）和 Runner 物化包要求（v4–v10，拒绝集合外的 Eval 声明）。两套离线夹具对账以真实构建的命令、帮助、引擎能力和驱动描述为准。
   - `eval-forward.ts` 通过 `import.meta.resolve('@lesliechan721/agent-skill-eval/bin')` 定位同版入口，从 CLI 包自身物理根定位 `dist/index.js`（`realpathSync(path.join(resolveCliPackageRoot(), 'dist', 'index.js'))`）写入 `env.AW_BIN`（Windows 先清除大小写变体；确保 CLI 与编程式 `runCli()` 调用均精确绑定当前 `aw`），并交由 `runPassthrough` 以当前 `process.execPath`（`shell: false`）继承 stdio、透传退出码与 POSIX 原信号；
   - Eval 引擎侧 `runner/files.ts#instantiate` 将 `if (process.env.AW_BIN) writeBinShim(binDir, 'aw', process.env.AW_BIN)` 置于通用 Trial 沙箱准备路径（在 `prepend(box, root, c)` 之前，不限于 `subject.executable`），确保含纯静态插件在内的全部 Trial 均命中同一 `aw` 版本，同时保持用例 `workspace.pathPrepend` 替身的最高优先级。

### 2.3 快照复用与锁内执行隔离机制

在 CLI 生命周期与 Review 观察流程中，状态快照严格区分预览与执行两阶段：

- **预览阶段（Preview Session）**：按 Marketplace 复用 operation-local exact/neutral list snapshot，只创建并清理一个独立的 neutral 临时 cwd。
- **执行阶段（Locked Execution Session）**：
  - 预览快照**严禁跨入锁内执行阶段复用**；
  - 锁内执行启动时捕获 pre-snapshot；
  - 全部 native registration 与 activation 修改完成后，每个发生了实际变更的 marketplace 仅捕获一代 post-snapshot，供该市场下所有 target 的后置校验复用；无实际变更（no-op）时不捕获 post-snapshot。

---

## 3. Eval 评测引擎内部架构（`packages/agent-skill-eval`）

评测引擎位于 `packages/agent-skill-eval/src/`，采用单向、薄分层结构：

### 3.1 模块边界与执行流

```mermaid
flowchart TD
    C["config/ · loadUserConfig &amp; editUserConfig<br/>aw.eval-config.v1（原始根 .. / noLinks / 损坏拒写 / 原子落盘）"] --> P["plan/ · preparePlan<br/>活跃套件筛选 + 7 级目标选择 + 角色解析 + 敏感插件校验"]
    S["suite/ · loadSuites &amp; collectSuiteWarnings<br/>解析 aw.eval-suite.v1 + 双摘要 + 静态陷阱告警"] --> DR["runner/dry-run.ts + report/dry-run-text.ts<br/>run / regrade / compare 预演核算 + humanSummary"]
    S --> R["runner/ · runPlan<br/>模拟用户准备期静态硬门禁 + 隔离检查 + 原子冻结 + 并发调度"]
    P --> DR
    P --> R
    R --> M["materialize/ · materialize<br/>none / skill-dirs / 子进程调用 AW_BIN dev eval materialize"]
    R --> T["runner/trial.ts + simulator.ts<br/>每 Trial 独立可写沙箱 + scripted 分支 / 受控模拟用户多轮"]
    T --> D["drivers/ · EvalDriver / events.ts / process.ts<br/>4 驱动 6 预设 + 磁盘归因 skill_load + 先脱敏后截断"]
    T --> F["冻结 Trial 证据包<br/>trials/&lt;caseDir&gt;/&lt;cellId&gt;/attempt-&lt;n&gt;/"]
    F --> G["grader/ · structured-session.ts / judge.ts / index.ts<br/>8 类机械检查 + 短路 + 准入评判（3 份内置 Schema）"]
    F --> CMP["compare/ · compareRuns<br/>单/跨运行对齐 + AB/BA 双序盲评 + 分盘发布 comparison/reveal-map"]
    P --> REC["reconcile/ · reconcileRuns<br/>当前矩阵与冻结尝试只读对账"]
    F --> REC
    G --> REC
    G --> MT["metrics/ · summarize<br/>ITT 与有效口径 + 三账用量 + 现金与等价估算"]
    MT --> RP["report/index.ts<br/>终端表 / 评分 JSON / 可揭晓与纯盲对比 JSON"]
    CMP --> RP
```

- **启动与运行边界**。`bin.ts`、`index.ts` 与 `drivers/native.ts` 静态加载 `schemas.ts`，模块初始化时一次读入评判、盲评和模拟用户的输出 Schema。`outputSchema(name)` 只返回内存深拷贝。已启动进程开新会话时无需再访问可能正由另一轮构建清理的 `dist/schemas/`。`scripts/embed-schemas.mjs` 仍生成三份文件与 `digests.json`，由 `scripts/verify-eval-runtime-owner.mjs` 核对源文件和制品摘要。
- **单写者与状态隔离**：
  - `config/` 仅在显式调用 `config set-*` / `config unset` 时通过 `fs.open(temp, 'wx', 0o600)` + 原子 `rename` 写盘（且对损坏/symlink/敏感既有文件 fail-closed 退出 3，异常仅删本次成功创建的临时文件）；其余所有命令对用户配置严格只读且绝不回落 `cwd`；
  - `plan/index.ts#preparePlan` 在准备期先加载并按 `filter` 筛选活跃套件，再依次按 `--profile`、`--target`、`--tier`、`plan.profile`、`plan.targets`、`plan.targetTier`、`suite.targetTier` 唯一选定目标来源。只有生效的 `profiles` 项能提供目标级配对、默认评判器和模拟用户。默认评判器在计划默认值之后、配置默认值之前回退，模拟用户在 CLI 和计划值之后回退。命令行覆盖清空或改变目标级配对时发 `targetJudgeOverridesCleared`，禁止自动授权。准备期完成 `resolveAcpPreset` 归一化，将目标级评判器展开为代理对象写入冻结计划，来源表 `targetJudgeOrigins` 只供预演使用，随后对最终目标 `materializationPlatform` 校验敏感插件配置并断言零未展开 `ref`；
  - `runner/dry-run.ts` 与 `report/dry-run-text.ts` 为紧凑人话决策卡 `humanSummary` 单一事实源（覆盖 `run` / `regrade` / `compare` 三模式，含 `--plan -` stdin 无盘草案、按 `kind` 分判的三态 `capabilityChecks`、`configOrigin` / `unconfiguredRoleSelection`、`targetExtraArgs` 脱敏披露、按实际配对判断的 `judgeMatchesSubsetOfTargets`、跨目标异判 `judgesDifferAcrossTargets` 与 `ablatedRequiredTriggerPositive` 告警），同时结合 `metrics/usage-cache.ts` 计算耗时与费用参考区间，并核验 `regrade` / `compare` 评判器与 `userSimulator` 的真实 `authIsolation` 与安全准入（`compare` 绝不继承冻结 `allowUnrestrictedJudge`）；
  - `runner/cache-paths.ts` 负责解析仓外默认运行根（`resolveDefaultEvalRunsRoot`，受仓外/配置根/Git 根/无符号链接保护）、分配唯一运行目录并写入独立版本化归属标记 `.aw-eval-cache-owner.json`（不改动 `run.fingerprint.json`/`compare.snapshot.json` 摘要，显式 `--out` 永不写此标记），以及实现 `cleanEvalRuns`（`runs clean`）的 6 项安全清理不变量与内部 `now` 确定性仿真接缝；
  - `runner/index.ts#runPlan` 在物化或启动任何被测 Trial 前，先对解析后的 `userSimulator` 执行准备期静态硬门禁（强制 `zero-tool-enforced`/`os-readonly-enforced`、拒收 `extraArgs`、核验隔离冲突，绝不受 `allowUnrestrictedJudge` 豁免）；`runner/simulator.ts` 复用 `grader/structured-session.ts`（在独立空目录打开受控会话并在 `openSession()` 启动期绑定 `schemas/simulated-user-output.schema.json`），发送对话历史前仅保留用户/助手文本并经被测脱敏器与沙箱路径清洗；
  - `<runDir>` 根下的 `plan.snapshot.json`（冻结展开终值、`targetResolutionSource`、`resolvedTargetTier?` 与 `userSimulator?`）、`suites.snapshot.json`、`run.fingerprint.json`、`trials.json`、`expected-files/`、`case-workspaces/`、`case-path-fixtures/` 与 `subjects/` 仅在准备期经 `publish()` 原子写入并以只读权限落盘；
  - 每个 Trial 在 `<runDir>` 之外的系统临时目录持有独占可写沙箱（`trialHome`、`trialAwHome`、`trialAuth`、`trialWork`），注入全量 `AW_BIN` shim（优先级低于 `pathPrepend`），避免并发 Trial 串写共享状态目录；结束后仅将脱敏产物原子发布至 `trials/<caseDir>/<cellId>/attempt-<n>/` 并销毁临时沙箱与认证目录；
  - `runner/git-fixture.ts` 独占可选 `workspace.git` 建仓、排除评测目录与 `git-state.json` 双态采集。`runner/files.ts#instantiate` 复制冻结静态树后调用 `initGit`，依次完成提交、暂存、未暂存写入和 `workspace.git.setupCommands`。`initGit` 返回前用 `lstat` 确认顶层 `.git` 为真实目录，再用 `walk` 跳过该目录、拒绝工作树中的符号链接、多硬链文件、特殊节点和嵌套 `.git`，防止后续写入沿链接越界。只有通过校验，`instantiate` 才注入插件并通过 `excludeProjections` 覆盖仓库的反匹配。随后才采集试前文件与 Git 状态。
  - `initGit` 和采样均从 `isolatedEnv` 构造环境，绕开用例 PATH 和驱动凭据。仅引擎自己的 Git 进程固定 `GIT_DIR`、`GIT_WORK_TREE` 并临时禁用钩子，避免干扰准备命令创建独立 bare 仓和后续会话触发钩子。Git 准备命令复用 `prepareSetupCommand` 和受管 `execute`，Windows 批处理文件使用独立的 `git-setup` 前缀并在执行后尽力删除。`restore` 透传评分取消信号，`instantiate` 将信号和用例时限传给 `initGit`。建仓失败记 `gitFixtureInitFailed`，采样失败记 `gitSnapshotFailed`，进程清理未确认保留 `processCleanupUnconfirmed`。
  - `grader/index.ts` 与 `runner/dry-run.ts` 共用 `git-fixture.ts` 的恢复条件。`needsWorkspaceForChecks` 判断是否恢复共用工作区，`replaysGitFixtureOnRegrade` 另计独立恢复的冻结命令，用于预演按题合并披露准备命令并取消自动放行。`restore` 重建初始仓并叠加终态文件差异，终态 Git 判定只消费校验完整的冻结证据，缺失或畸形（含冲突状态缺少对应索引阶段）记 `missingGitStateEvidence`。`readonly-agent` 复制时跳过顶层 `.git/`、`.aw/`，冻结命令保留独立重放目录。
  - `grader/index.ts` 将共用和独立恢复的建仓失败、进程清理未确认统一映射为带原错误码与脱敏诊断的检查错误。共用恢复失败后仍读 `workspace-diff.json`，仅跳过依赖该工作区的文件读取和模型调用，保留机械短路规则。按 `trialStatus(checks)` 落盘，供续跑核验与复用。取消和共用恢复中的其他异常继续上抛。
  - `materialize/index.ts` 通过 `safePath` 读取模板根指令和 Codex 规则，两者仅随 `runTrial` 进入被测会话，写 `trials.json` 前剥离。可写被测 Codex 会话核对临时认证目录归属后以独占模式写入 `$CODEX_HOME/rules/*.rules`，只读、评判、盲评与模拟用户不加载。被测会话按 `drivers/capabilities.ts` 单一能力真相源注入 `.aw-instructions.md`：Codex 写临时 `CODEX_HOME/AGENTS.md`、Pi 写 `--append-system-prompt` 临时文件（保留 `--no-context-files`）、Claude 用 `--append-system-prompt-file`、`acp/agy` 写隔离 `trialHome/.gemini/AGENTS.md`（不写入 `trialWork`）。指令文件不进入工作树、只读评判副本或模拟与盲评会话；
  - 初评与重评按用例、检查和单元的目标调用 `selectJudge`。严格隔离仅核验对应目标使用的评判器。运行指纹和评分快照绑定全部适用目标的评判器端点，含复用行。预演按单元累计待运行与已完成待评次数，按评判分项直接向估算器传调用数，不能以可重复的展示字段 `ref` 为键。最终从复用行和新增行共同汇总实际评判器和异判告警。
  - `grader/structured-session.ts` 区分预演与正式准入。普通 `zero-tool` 的 `advisory` 评判器无额外参数与严格隔离冲突时，预演可展示 `requiresExplicitOptIn`，保留风险与禁止自动授权的结论。正式会话在发送证据前仍核验实际能力和授权。强制只读与模拟用户的安全要求不可豁免。
  - `grader/index.ts` 在构造 `grade.snapshot.json` 时按用例、检查和目标核准授权，预演在合并展示行前复用同一判定。显式拒绝优先。继承须同时有冻结计划与原运行指纹的授权，按原套件和计划还原对应评判器，用 `run.fingerprint.json.judges[]` 的 `identity + endpointDigest` 对比当前绑定。不得以当前环境重算原端点。部分授权以 `unrestrictedJudgeAssignments` 摘要绑定，恢复时复核。
  - `grader/trajectory-summary.ts` 按转义字节和证据份数分配预算，工具与对话字段上限分别为 2048、8192，首尾轮额度不低于中间轮。`judge.ts` 将截断轮与省略事件数写入检查结果，`report/index.ts` 展示 `evidenceTruncated` 诊断。
  - 初评、重评与盲评通过 `grader/workers.ts` 限制并发。先确定 Trial 槽位或配对编号与匿名方向，再并行处理，按输入顺序汇总评判器、揭盲映射和用量。异常或取消时停止分派并等待在途任务清理，发布前再次核验取消信号。
  - 初评或 `regrade` 在 `grades/<gradeId>/` 独占写入 `EvalJudgeIdentity`、三账用量（`usage.subject`/`usage.grader`/`usage.userSimulator`）与脱敏诊断，永不改写已冻结 Trial；`regrade` 严禁隐式读取本机 `config.defaultJudge` 且复用冻结 `usage.userSimulator`（新增 0 次模拟调用）；
  - `compare/index.ts` 在配对与校验执行摘要前，对两侧冻结用例复用计划的过滤校验和匹配逻辑。`--case`、`--tag`、`--split` 映射到 `CompareOptions.filter`，预演与正式执行共用 `prepareCompare` 的配对和计数。省略 `--judge` 时，先按各侧单元取冻结目标评判器或冻结默认值，只有两侧规范一致才复用。模块复用冻结 Trial 身份校验与 `grader/structured-session.ts`（启动期绑定 `schemas/compare-output.schema.json`），在单运行 `<runDir>/comparisons/<compareId>/` 或跨运行独立 `--out` 内逐文件原子发布 `comparison.json`（写出前断言零结构来源键）、`reveal-map.json` 与匿名 `summary.json`（不含 `sideAWins`/`sideBWins`）。
  - `reconcile/index.ts#reconcileRuns` 复用 `prepareRun` 解析当前矩阵与静态宿主信息，只在临时目录物化并清理。跳过 Trial 准备、`setupCommands`、模型调用及持久化。以真实目录去重，按 `trials.json` 的用例、单元与尝试编号索引，核对冻结执行身份、物化与用例摘要、清理状态和每个活检查的 `checkDigest`。先用 `sameExecution` 和当前 `gradingDigest` 排除占位与被替换的执行，再逐尝试择最新评分。保留最新错误与未评分，按来源及检查级绑定分账。缺绑定或来源异质时省略合并结果。四态判定与字段见[只读对账合同](../../reference/review-and-eval.md#按当前计划只读对账reconcile)。
  - `report/index.ts` 读取冻结评分与对比结果，生成终端表或结构化数据。`report --compare-grade --json` 附加 Trial 级结构化 `flips`（`gradeFlips`）且非 JSON 分支保留 `warnings`。单运行与跨运行的 `report --no-reveal` 均跳过评分和 `reveal-map.json`，只加载匿名对比和摘要，通过来源键检查及 `BlindComparisonReport` 字段白名单（匿名告警白名单含无 `ref` 的 `compareMultiTurnFinalOnly`，严禁落盘 `judgeMatchesSubsetOfTargets` 或 `judgesDifferAcrossTargets`）后返回。`--breakdown` 仅走揭盲路径，按真实来源聚合并计算精确双侧符号检验。
  - `runner/probe.ts` 只响应显式 `doctor --probe`，复用会话的隔离认证和端点解析，校验实际只读工具往返与随机文件内容。普通诊断和预演只披露可用信息，预演按实际转发的配置解析各角色脱敏端点。
  - `drivers/events.ts` 与 `drivers/native.ts` 归一四类 Token，在 Codex 边界扣除缓存输入并去除重复的空参 `exec`。`metrics/usage.ts` 兼容历史用量，`metrics/usage-cache.ts` 在真实单次新增调用点（`subject` / `grader` / `userSimulator` / `compareJudge`）按通道隔离采样维护无锁弱缓存 `usage-cache.json`，`pricing/` 负责价格来源、覆写、缓存与估算。`metrics/index.ts` 统一计算被测现金与等价成本、完成率、ITT 和有效口径，并在切分 cell 前按目标和用例配对基线。
  - `gradeMetrics` 在完整矩阵上确定唯一同目标基线，再生成按单元和变体的汇总。有效通过率决定七态区分度，ITT 差值与 `auditNotes.errorCost` 决定高影响退化和持续失败。技能加载统计同时要求物化集合、用例期望与完整观测。`report/index.ts` 只读补齐旧评分，优先取评分级套件快照，避免套用其他版本的审计信息。
  - `runner/progress.ts` 负责进度写入、回放和 `status`（`elapsedMs` 按 `progress.jsonl` 活跃 `[started, settled/aborted]` 分段累加，不再把两次 `--resume` 之间的人工停顿计入耗时，已移除 `birthtime`/`stat` 回退）。`runner/resume.ts` 提供快照一致性校验与检查点清理，由运行、评分和对比各自核实任务身份及可复用产物。

### 3.2 4 驱动 6 内建通道架构（`src/drivers/`）

引擎通过统一 `EvalDriver` / `EvalSession` 接口（`types.ts`）驱动 4 类后端（6 个内建通道：`codex`、`pi`、`claude`、`acp/agy`、`acp/opencode`、`acp/copilot`，加自定义 `acp/custom`），不引入第三方通用驱动中间层：

| 驱动 | 传输与隔离实现（`native.ts` / `acp.ts` / `auth.ts`） | 评判与模拟用户安全能力（`actualJudgeSafety`） |
| --- | --- | --- |
| `codex` | `codex exec --json` / `resume`（非交互统一传 `-c approval_policy="never"`；可写被测会话按每轮 `lstat` 确认 `<cwd>/.git` 缺省或为普通目录后额外传 `-c sandbox_workspace_write.writable_roots=[<cwdReal>/.git]`，拒绝向符号链接或 gitfile 开放写根；宿主后置 `gitSnapshot` 与实时 `commandCheck` 在运行 Git 前用 `lstat` 校验 `.git/` 顶层的 `config`、`config.worktree`、`index` 和 `sharedindex.*`（忽略共享索引文件名大小写），存在时必须为非符号链接的普通文件且 `nlink === 1`。隔离系统与全局配置后，用 `git config --includes --list` 枚举并中和本地配置及其引用中的 `filter.*`、`diff.*`、`merge.*.driver`、`core.*` 等可执行配置，强制关闭 `core.fsmonitor`、`core.ignoreStat`、`core.untrackedCache`、`core.splitIndex`、`gc.auto`、`gc.autoDetach`、`maintenance.auto` 和 `maintenance.autoDetach`（沙箱默认环境与 `initGit` 夹具同样禁用自动维护与后台分离，防止 `git commit` 派生 `daemonize` 维护进程脱离 `verified-observed` 进程组）。`gitSnapshot` 只读原索引，用临时索引采样。`gitCheckEnvironment` 在副本上清理后原子替换夹具的 `.git/index`，保留冲突恢复记录（`REUC`），并通过 `GIT_CONFIG_COUNT` 向实时命令传递配置覆盖。两条路径均清除过期文件元数据缓存、`assume-unchanged` 和 `skip-worktree` 标志，保留 `intent-to-add` 和冲突阶段；无 `outputSchema` 且 `extraArgs` 不含 `--output-schema` 的可写被测轮次拼接同轮多条 `agent_message` 保留完整回复）；`CODEX_HOME` + `HOME` 双隔离，临时认证根只接收 `auth.json` 与 `drivers/codex-provider.ts` 按白名单重建的当前提供商配置，模型探测与会话共用认证准备和凭据脱敏（`strict`）；`openSession()` 启动期绑定调用方 `outputSchema` | `os-readonly-enforced`（`-s read-only -c approval_policy="never" --output-schema`，绝不附加 `writable_roots`，仅保留末条消息供结构化解析，`readonlyFsEnforced: 'enforced'`；可用作安全评判器与模拟用户） |
| `pi` | `pi --mode json -p --session` + `--agent-dir --no-extensions --no-mcp --no-context-files --no-prompt-templates --no-skills --skill`（`strict`）。会话和模型探测共用隔离的 `auth.json` 与 `drivers/pi-models.ts` 按白名单重建的 `models.json`，凭据变量与 Codex 共用 `drivers/provider-env.ts` 校验 | `zero-tool-enforced`（附加 `--no-tools`；可用作安全评判器与模拟用户） |
| `claude` | `claude -p --verbose --output-format stream-json --setting-sources project --strict-mcp-config`；`auth.ts` 精确白名单透传认证/端点与 `ANTHROPIC_MODEL`/`ANTHROPIC_DEFAULT_*`/`ANTHROPIC_SMALL_FAST_MODEL`（禁开放 `CLAUDE_CODE_*`）达 `project-only`，仅 `apiKeyHelper`/非法设置/未知键降级 `host-shared`；被测主体态禁 `--bare` 并经 `--append-system-prompt-file` 注入指令；`drivers/claude.ts` 承载零工具握手准入 | `zero-tool-enforced`（评判/盲评/模拟用户态附加 `--bare --tools "" --disable-slash-commands --json-schema`，发送首字节不可信内容前经 `--input-format stream-json` 触发 `system/init` 核验 `tools` 仅含 `StructuredOutput` 或为空，缺失/越界立即 fail-closed 报 `judgeSafetyInsufficient`） |
| `acp` | JSON-RPC 2.0 `initialize` → `session/new` → `session/prompt`；`resolveAcpPreset` 支持 `agy` / `opencode` / `copilot` / `custom`：`agy`（`agy acp --include-default-customizations=false --disable-telemetry`，独立 `HOME` 仅拷 OAuth token、支持 `/` 显式技能前缀与 `trialHome/.gemini/AGENTS.md` 指令注入、屏蔽宿主用户插件 Skill 并区分 AGY 内建 builtin skills）报 `strict`；`opencode`（`opencode acp`，独立 `HOME` + `XDG_*` 仅白名单透传厂商 API Key，绝不读 `opencode.db` 或 `opencode auth export`）报 `strict`；`copilot`（`copilot --acp --no-auto-update --disable-builtin-mcps --no-custom-instructions`，无 `--trust-folder`）按令牌环境变量报 `strict` 或按 JSONC `~/.copilot/config.json` 钥匙串登录态降级 `host-shared`（`acp.ts` 运行时同步反映真实 `actualIsolation`）；隐式/显式 `acp/custom` 统一报 `host-shared` | 全部预设均报告 `advisory`、`readonlyFsEnforced: 'none'`，默认拒评。放行须显式启用 `--allow-unrestricted-judge`（评分也可在计划中设 `grader.allowUnrestrictedJudge: true`），不豁免 `readonly-agent` 或 `simulated-user`。`acp-deny-all` 和 `zero-tool` 取消所有权限请求（含读取）。在这两种策略下，`agy` 还在隔离 `trialHome` 独占写入 `.gemini/antigravity-cli/settings.json` 和 `.gemini/config/agents/aw-eval-judge.md`，分别拒止工具权限和定义空工具列表，以 `--agent aw-eval-judge` 启动。第二份写入失败时撤回本次新建的配置文件。写配置或注入指令前，要求 `trialHome` 为绝对路径，按键名忽略大小写核对所有 `HOME` 和 `USERPROFILE` 值均与之相同（非 Windows 可省略 `USERPROFILE`）。上述措施仅作纵深防御。禁工具会话在握手或切模时收到当前会话或会话归属尚未明确的工具通知，立即关闭并确认清理，不读取或发送候选证据。评判或盲评发现工具调用或工具轨迹不完整时，分别报 `judgeSafetyInsufficient` 或 `compareSafetyInsufficient` |

- **单一能力真相源与按需只读模型探测（`drivers/capabilities.ts`、`drivers/index.ts`、`drivers/auth.ts`、`drivers/models.ts`）**：`getDriverCapabilities()` 统一声明 6 个内建通道的 `explicitSkillInjection`、`instructionsInjection`、`explicitCompaction`、`judgeSafety`、`readonlyFsEnforced` 与 `supportsPerModelEffort`。`drivers inspect`（仅在用户显式指定规格时透传 `model`/`effort`，不拼接 `:default`）与 `doctor` 默认盘点全部 6 个内建通道并输出能力字段与脱敏 `effectiveEndpoint`（`pi` 多 provider 仅在指定模型或 `--models` 逐模型项返回端点）。显式传入 `--models` 时，由 `drivers/models.ts` 在 15 秒超时内执行零生成费只读模型发现并对 ACP 模型按 `id` 去重（`acpModels()` 在总时限内按单在途 RPC 逐模型读取 `thought_level`，切换失败或超限时对未确认的非当前模型省略 `efforts`，绝不广播虚报 `xhigh`）；仅 6 个内建通道复用受控 `prepareAuth` 并在探测结束后立即销毁临时凭据，严禁向 `acp/custom` 复制或透传任何凭据，全部输出与诊断经 `redactor` 脱敏。
  - Pi 的 `supportsPerModelEffort` 属于能力 API。`--models` 在隔离临时目录启动 `pi --mode rpc --no-session --no-extensions`，按请求 ID 匹配响应，忽略异步事件。`get_available_models` 保留 `provider/id`，对需要查询的模型串行 `set_model` 和 `get_available_thinking_levels`，共享 15 秒预算。排除 `off`，无推理能力返回空数组，未确认则省略档位。启动失败返回 `unavailable` 及诊断，退出清理临时凭据。不能用映射键或当前会话强度推定模型档位或默认值。
- **显式压缩**。脚本步与对话轮分别计数。每次压缩独占 Trial 的原生会话，复用同一工作目录、隔离认证目录和总时限。压缩进程与对话进程互斥，均由 `drivers/process.ts` 回收，清理结果累计入 `cleanupConfirmed`。`drivers/compaction.ts` 在 Codex app-server 恢复同一线程后关联 `contextCompaction` 和同轮成功完成通知，在 Claude 关联同一会话的 `compact_boundary` 与成功结果，在 Pi 独占 RPC 进程中关联手动完成事件与唯一请求的成功响应。仅写结构化元数据及可用用量，丢弃摘要正文。ACP 缺少已验证的完成证据，运行前阻断。
- **诚实观测、通用 ACP 协议兼容与先脱敏后截断防线**：
  - `drivers/acp.ts` 仅当 RPC 响应本身显式回传确认模型 ID 时更新 `observedModel`，否则保持 `null`；在 `tool_call` 缺失 `name` 且 `rawInput.skill` 为字符串时归一化 `name = 'skill'`；在 `session/set_config_option` 切换 `model` 后以最新 `reply.configOptions` 刷新选项列表再设置 `thought_level`。`TrialMeta.observedEffort` 仅取已获确认的 `thought_level.currentValue`，缺失为 `null`。发现模型时不把继承的会话强度当作 `defaultEffort`。
  - `explicitSkill` 绑定执行摘要。首轮按 `getDriverCapabilities()` 渲染 Codex `$name`、Pi `/skill:name`、Claude `/name` 与 `acp/agy` `/name`，缺少该 Skill 或驱动不支持时保留原输入（正式运行物化后、首笔调用前二次核验真实可用性）。Pi 用户 `message_end` 与 Codex rollout 独立注入的 `<skill>` 块经 `drivers/events.ts` 核对试前快照。加载证据与调用意图分别记录。
  - `drivers/codex-rollout.ts` 仅在隔离的 `CODEX_HOME/sessions/` 内按轮读取新增字节，在清理认证目录前核对当前会话。stdout 与 rollout 的调用 ID 不同，按同名工具的数量与顺序匹配，借 `ImageView` 与 `function_call_output` 补齐工作区相对路径及结果。协作参数合并启动和完成事件。
  - `drivers/events.ts` 兼容 `skill` 工具的 `args.skill ?? args.id ?? args.name`、读文件工具的 `Path` / `file_path` / `filePath` / `path`，以及用量 `cost.total ?? (无币种或 USD 时的 cost.amount)`；在解除 shell 包装后、过滤读命令前统计完整段数 `totalSegmentCount`，复合命令尾部非零退出时仅对无前置门控/早退的顺序读段经沙箱磁盘真实 `SKILL.md` 归因匹配后发射 `skill_load`；
  - `drivers/process.ts#connect` 为原始 stderr 缓冲设置 16 KiB 硬上限：未超上限时先全量执行 `scrub`（`redactor(secrets)` + 进程 marker 替换）再截留尾部 2048 字符；一旦原始 stderr 超出 16 KiB，立即置位溢出并舍弃原文仅输出安全摘要，杜绝跨截断边界凭据残片；`grader/structured-session.ts` 统一承载 `judge` / `compare` / `simulated-user` 三方的先核验能力再发证据、全量脱敏再归一化截断至 512 字符红线。
- **发送前准入与逐轮观测聚合**：评判与模拟用户在 `openSession()` 返回 `runtimeCapabilities` 后立即核验 `actualJudgeSafety` 与 `readonlyFsEnforced`，未达标直接关闭会话并零字节发送不可信内容。执行阶段 `runner/trial.ts` 经 `grader/results.ts#aggregate` 对初始能力与全部 `turn_end` 事件做保守最低档聚合，并与 `regrade` 共用同一 `grader/mechanical.ts#eventCheck` 与 `trialStatus` 终态判定逻辑。

---

## 4. 共享进程生命周期监控与收尾实现（`packages/process-runtime`）

CLI 托管命令/插件脚本、Native 客户端资格以及 Eval 驱动子进程共用私有包 `packages/process-runtime/src/` 提供的进程树观察与收尾原语（构建期嵌入消费包 `dist/process-runtime/`）。

### 4.1 POSIX 进程树监控与标记采样

- **严格无环模块分层**：
  - `process-tree.ts`（薄公共门面）← `process-tree-types.ts`（公开/内部类型、超时常量与 Windows 表纯辅助）← `process-tree-posix-query.ts`（POSIX `ps` 统一附 `LC_ALL=C` 查询解析、Darwin `KERN_PROCARGS2` marker 补证与 Linux `/proc` 桥接）← `process-tree-posix-reconcile.ts`（单观测器快照调和、不可读 PID 单次复查、Linux `ps` 退出占位独立二次确认与诊断生成）← `process-tree-posix-sampler.ts`（共享采样器注册表、独立解耦的 250ms `identityTimer` 与 1,000ms `markerTimer` 双定时调度、订阅者交付队列与 lease 管理）← `process-tree-termination.ts`（即时快照、Windows `taskkill` 与 POSIX 信号/进程组终态确认）。
  - `process.ts` 提供统一受管子进程执行器 `runProviderProcess`（CLI 与 Eval 均通过嵌入导出调用）；`darwin-process-marker.ts` 与 `linux-process-marker.ts` 分别封装平台 marker 核验细节。
- **Marker 三值语义与补证边界**：
  - `markerMatches` 严格区分 `true`（可读且匹配）、`false`（可读但缺匹配标记）与 `null`（不可读或查询失败）；已退出与僵尸进程（状态 `Z`）免于复查，存活且不可读候选在当轮截止内最多执行一次复查。
  - **Linux `/proc` 直接观察**：通过同一 PID 目录文件描述符顺序读取 `stat → environ → stat`，核对启动 ticks、环境区间与字节数后匹配精确 NUL 分隔环境项，覆盖自建进程组但仍持本次标记的后代。进程被回收瞬间 `stat` 返回 `ppid=0, pgid=-1, sid=-1, threads=0` 时在原截止内对同句柄最多重读一次；持续缺身份、启动时间变化、超字节上限或缺观察器自身身份均保留失败。
    - 真实 `/proc` 每批同步扫描最多 64 个 PID，批间让出事件循环并检查取消。遇不可中断睡眠（`D`）的进程，单独异步读取并核对原启动 ticks。同步读取发现环境起止地址均为零，或读取 `environ` 遭拒（`EACCES`、`EPERM`）时，保留首次身份并标为不可读，省去第二次 `stat`。
    - `queryLinuxMarkers` 全量扫描遇到 `PROCFS_INVALID_IDENTITY` 时，若查询未取消且原截止前还剩超过 50ms，则等待 50ms 后重扫一次。等待可取消，重扫共用原截止。定向 PID 读取及 `EIO`、`PROCFS_BYTE_LIMIT`、`PROCFS_IDENTITY_CHANGED` 等其他错误不触发重扫，复检失败仍阻断。
  - **Linux `ps` 不可读形式与退出占位身份**：`ps` 未匹配正标记且完整 command 为 `[comm]`（可带 `<defunct>`）按不可读形式在原预算内复查一次；运行期复查后仍为 `null` 的同身份候选，或读取到退出占位行（状态 `X`、PPID `0`、PGID `4294967295`）时，在原截止内共用一次直接启动的完整新身份查询（不复用共享在途查询）；仅新表完整可解析、观察器/哨兵锚点有效且原 PID 完全缺行时排除本次失败判断，绝不覆盖已锁存离组违规或授权新信号。
  - **macOS `KERN_PROCARGS2` 标题改写补证**：当 `process.title` NUL 填充导致 `ps` 截断漏读标记时，对相关存活且缺失/不可读 PID 通过系统 JXA 调用 `KERN_PROCARGS2` 在内核返回启动字符串区匹配 NUL 边界精确随机标记，并立即核对新 PID/启动时间；不跨次缓存成功，原行与新表离组违规均保留。
  - **预算上限**：终止开始、升级信号与最终核验各自立即发起新查询，不复用边界前共享查询。本轮 marker 查询或补证失败即停止后续阶段。已锁存的历史失败仍保留，当前查询成功时仍可按已验证身份尽力清理。
    - Linux 每个终止阶段的原始读取、新身份查询、复查与等待共用 2 秒。Provider 的 `observed` 与 `verified-observed` 清理确认上限为 4 秒，Native CLI 的进程组清理与审计共用 4.5 秒。
    - macOS 预检、运行期采样与各终止阶段均从该轮首次查询起最多 7 秒，同时受调用方截止约束。首次查表和第二次完整查表各最多 5 秒，`KERN_PROCARGS2` 精确补证与随后的身份确认共用 2 秒。终止开始时等待在途观测也计入该阶段。
    - macOS 的 `observed` 与 `verified-observed` 清理确认上限为 21.8 秒，涵盖三阶段各 7 秒、`SIGTERM` 后 250 毫秒宽限、`SIGKILL` 后 50 毫秒等待和 500 毫秒调度余量。Native CLI 先用最多 4.5 秒确认进程组退出，需要 marker 审计时再单独给 21.8 秒。正常退出且进程组已确认消失时，允许对检查不可用的错误降级。
    - 两个平台的 Provider 在等待直系子进程关闭时，均在清理确认上限之外再留 750 毫秒。
- **共享采样器租约与显式收尾条件**：
  - Linux 原生 `verified-observed` 默认使用带租约的 `procfs`，注入 `execFile` 或 `posixSamplerExecFile` 时保留 `ps` 路径。启动前，`procfs` 预检核验 `/proc` 挂载、`hidepid` 和 PID 命名空间，只定向读取观察器自身与哨兵 PID，确认身份和哨兵标记。每张 marker 表先核验本租约哨兵再检查协作进程组。首次并发查询以 marker 表建立归属后再核对身份表。不可读复查中，经锚点确认的完整身份表和 50ms 局部复核恢复的标记都要检查组归属，换表不能抹去已证实的离组，局部表缺行不能推断 root 已退出。
  - root PID 复用后仍按原 PGID 核对已知及带标后代，禁止向复用的进程组发信号。身份表和复查中的替代 PID 均不能授权信号。哨兵失效、失标、离组、正常完成时后代仍存活或清理未确认均阻断。
  - 同一进程内，带租约的 `procfs` 观察器按 `markerEnvironmentVariable` 共享周期采样器，每轮只查启动时活跃的标记，最后一个订阅者离开时移除采样器。预检成功前已启动、已开始投递或未查询自身标记的扫描不能作为新租约证据。新观察器独立完成首次 marker 读取并按原序在其专属交付队列处理后续共享投递，不阻塞其他订阅者。
  - `procfs` 首次独立读取、终止边界与不可读复查的全表请求在剩余预算至少 20ms 时按环境变量名合批，在下一微任务启动（显式启用 `coalescePosixMarkerScans` 时收集 2ms）。每个请求保留自身截止，启动后到达的请求另起扫描。
  - 带租约的 `procfs` 在终止开始时等待本观察器的重叠查询并核验完成边界。若存活身份、哨兵以外的存活带标进程和可安全发信号的进程组均为空，则保留已锁存失败并结束，无需再次扫描。仅在存在重叠查询、仍有目标且边界表尚未复查时，才在原截止内重读全表，以新表重新确认信号授权。
  - 内部选项 `requireDescendantsExitedBeforeCompletion` 独立于共享进程组要求。显式启用时，正常完成瞬间仍存活的已归属后代（不含 root 与 zombie）即使随后清理完毕仍判失败。带租约的 `procfs` 按 PID 和启动 ticks 保留曾确认的正标记，完成时标记暂不可读仍可判定存活。仅凭父子关系发现的候选仍须核验标记，发信号须有当前表的正标记。公开 AW 兼容性探针与独立 procfs 租约的额外 50ms 局部复核边界见 [CI 无认证资格](../ci.md#6-无认证-native-客户端资格)。
- **Fail-Closed 与诊断脱敏**：
  - 发现离组、marker 缺失或清理未确认时立即 fail closed，绝不盲杀 foreign 进程。
  - `ProviderProcessCleanupError.processTreeDiagnostics` 最多保留首次与末次两条 verified-observed 观察器诊断（仅含 PID、PPID、PGID、启动身份、状态、哨兵核对与三值 marker 字段，不含命令正文、环境变量或 marker 值）；身份扫描未验证 marker 时对应字段保持 `null`，不被早先扫描覆盖。

### 4.2 Windows 原生 Job 隔离机制

在 Windows 环境下，引擎通过 `packages/process-runtime/src/windows-job.ts` 与 `windows-native.ts` 驱动专用原生 helper：

- **Helper 动态解析**：启动前通过 `prepareWindowsJobHelper` 从当前消费包（`@lesliechan721/aw` 或 `@lesliechan721/agent-skill-eval`）自身已安装的 `optionalDependencies` 解析当前架构的 `aw-windows-job.exe`；缺失时立即报错提示重装（含 optional dependencies），绝不联网下载或回退至伪受管模式。
- **挂起启动与 `KILL_ON_JOB_CLOSE` 绑定**：Helper 以挂起状态启动 root 进程，将其绑定至配置 `KILL_ON_JOB_CLOSE` 的 Windows Job 对象后再恢复执行；无论正常退出、超时或父进程异常终止，内核强制终止 Job 内全部后代。
- **Job 清空确认**：停止后通过 Windows Job accounting 确认活跃进程计数归零；未确认归零时抛出清理未确认错误。

### 4.3 Git 凭据与临时 HOME 隔离机制

- CLI 物化与 Eval 执行均为子进程构造独立临时 `HOME` 与最小 Git 环境，显式注入 `GIT_TERMINAL_PROMPT=0` 并禁用宿主 Git system/global 配置与 credential helper，避免触发 macOS SecurityAgent 弹窗或读写开发者私有凭据。

---

## 5. 弱状态与恢复策略

审阅准备、Eval 物化、运行、评分与对比目录都是可重建的弱状态。删除运行目录会丢失冻结证据与续跑依据。中断后先保留现场，核实原进程已经退出，避免两个进程同时写同一目录。

- **进度与快停**。每个输出目录由一个协调进程通过 `ProgressWriter` 串行追加 `progress.jsonl`。`status <dir>` 只读回放，按任务键取最新记录，`elapsedMs` 仅累加活跃 `[started, settled/aborted]` 分段（不含续跑间人工停顿），收尾后可用最终产物补齐计数。状态来自文件，无法证明进程仍存活。`run` 连续同类错误达到计划阈值后停止派发，等待在途清理并记录 `aborted` 和 `failFastTriggered`（省略 `--out` 时错误回执仍附已分配 `outputDir` 供续跑）。
- **续跑前核对**。`run --resume <run-dir>` 重读原计划和套件，在临时目录重新物化以核对 `run.fingerprint.json`、冻结快照和任务摘要，预演也执行此校验。`regrade <run-dir> --resume <grade-id>` 和 `compare --resume <cmp-dir>` 分别校验 `grade.snapshot.json` 和 `compare.snapshot.json`。配置、评判器、端点、准则或输入漂移报 `resumeConfigMismatch` 并退出 `2`。恢复原条件或换新目录，禁止混跑。详见[公开合同](../../reference/review-and-eval.md)。
- **按产物恢复**。跳过已有合法结果，显式 `--retry-errors` 才重试出错项。Trial 替换期间保留 `.previous` 以便恢复。评分用 `.items/`，盲评用 `.pairs/`，逐对分开保存来源映射与匿名结果。`compare.snapshot.json` 也含来源，不能作为纯盲材料。最终文件发布后仅清理已知检查点。评分输入缺失时可先续跑，或用 `--allow-partial` 保留未评分项。改变评判条件时用新评分 ID 或另开对比复用冻结证据。
- **定价缓存与无锁弱估算缓存**。Eval 配置文件同目录存放 `pricing-cache.json` 与 `usage-cache.json`（均与用户预设分开，`--no-config` 一并禁用）。`pricing sync` 或缺可用缓存时的正式 `run` 经同目录私有临时文件和原子重命名更新 `pricing-cache.json`。`usage-cache.json`（`aw.eval-usage-cache.v1`，单桶 ≤32 条、总桶 ≤256 条 LRU，满 3 条样本输出参考区间）采用无锁可丢弃弱缓存设计：缺失或损坏静默降级并在下次成功采样后经 `publishPrivateJson()` 原子重建，仅未知高版本或不安全路径跳过写回绝不覆写高版本，无锁并发容许偶发丢样本且绝不阻断主流程。
- **仓外默认缓存与安全清理（`runs clean`）**。正式 `run` 与跨运行 `compare` 省略 `--out` 时自动分配仓外缓存子目录并写入独立 `.aw-eval-cache-owner.json`（不改动冻结快照摘要，显式 `--out` 永不写此标记）。`aw dev eval runs clean` 默认保留 14 天，逐目录校验 6 项不变量（合法归属标记、非 symlink 且无 `.stage-*`、父及嵌套 `grades/*`/`comparisons/*` 均达终态且早于保留期、未被同根活跃/未到期 `compare` 引用、无未知文件/symlink/硬链/特殊节点、删除前二次复核）；不引入新跨进程锁，明示勿在显式外部 `--out` 跨运行盲评活跃期间并发清理。
- **诊断入口**。`config show` 查看预设，`drivers inspect` 和默认 `doctor` 盘点通道与能力真相源，显式 `--models` 查询可用模型。`materialize` 用于排查插件模板与消融。执行前按 `--dry-run --json`（支持 `--plan -` 无盘草案）复核预算和阻断项，冻结证据归因与独立决策复核见[维护入口与工具归属](../README.md#维护入口与工具归属)。
