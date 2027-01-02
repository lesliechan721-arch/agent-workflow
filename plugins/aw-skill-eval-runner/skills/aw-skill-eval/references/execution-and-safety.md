# 预演、隔离、安全准入、恢复与缓存清理

准备执行、监控、续跑评测或安全清理仓外缓存，查询预设与模型，或排查驱动、隔离与物化问题时读取。无 AW 的独立环境在不涉及物化或 `aw-plugins` 变体时可替换为 `aw-skill-eval`。完整子命令选项与退出码直接查对应子命令 `--help`（支持 `--help --json`）。

## 1. 预设路径、驱动能力自省、模型发现与探针红线

- **用户配置路径红线**：按 `--no-config` > `--config <file>` > `$AW_SKILL_EVAL_CONFIG` > OS 用户配置目录查找；所有配置路径均须为**不含 `..` 的绝对路径且拒绝符号链接**（违规退出 `2`），绝不回落当前目录。`run`/`regrade`/`compare`/`runs` 对用户配置严格只读；缺角色先查 `aw dev eval config show --json`。
- **只读驱动盘点**。`aw dev eval drivers inspect --json` 与 `aw dev eval doctor --json` 返回可用性、隔离等级、评判安全级、脱敏端点与注入/压缩能力，不启模型探测子进程。按 `driver[/preset][:model[@effort]]` 筛选。排查 `acp/custom` 须传 `--acp-command <arg>`（前导 `-` 写作 `--acp-command=--flag`）。严禁向自定义驱动复制或透传其他驱动凭据。
- **模型发现**。选型或配置时加 `--models`（15 秒超时，零模型生成费）。`modelsSource: "unavailable"` 表示发现失败，不能断定没有可用模型。
- **真实工具冒烟（`doctor --probe` 授权红线）**：仅用户明确要求实测工具往返时才执行 `aw dev eval doctor --probe <spec-or-preset> --json`（与 `--models`、`--agent` 互斥），该命令启动真实隔离会话并可能产生费用/配额消耗；普通体检与预演均严禁调用。

## 2. 跑前预演（`--dry-run --json`）、能力核验与免确认上限

- `run`（支持 `--plan -` 无盘草案）、`regrade`、`compare` 的 `--dry-run --json` 均不发布输出、不调用模型、不拉取价格、不执行用例脚本或自定义 ACP 命令。
- **三态能力与输出路径拦截**：
  - `capabilityChecks[]` 覆盖 `explicitSkill`、`instructions`、`compaction`：遇 `compactionUnsupported` 或非 `excluded` 的 `explicitSkillUnsupported` 报 `blocking` 阻断；`instructionsUnsupported` 报 `warn` 并取消自动放行；`aw-plugins` 动态变体中的 `pending-materialization` 须诚实标“待物化确认”，正式运行物化后首笔模型调用前完成核验。
  - 含 `aw-plugins` 变体时，输出目录不得落于其 `workspaceRoot`、`AW_HOME`、用户配置目录或平台配置根内（违规预演即报 `blocking` `unsafeOutputDirectory`）。
- **来源、额外参数与防呆告警**：
  - `configLoaded.exists === false` 且含内联/套件级角色时发 `unconfiguredRoleSelection` 取消自动放行；目标含 `extraArgs` 时发 `extraArgsDisclosed` 并取消自动放行。
  - 非阻断提醒：`judgeMatchesSubsetOfTargets`（存在同模型自评且另有他模目标）、`judgesDifferAcrossTargets`（跨目标异判，不可直接排名；两类告警均不落入匿名盲评摘要）、`ablatedRequiredTriggerPositive`、`compareMultiTurnFinalOnly`、`effortUnset`。
- **估算参考与取价披露**：`estimate` 基于历史样本给出耗时与分列的 API 等价/实报现金参考区间（样本不足或缓存损坏自动降级标未知，不阻断运行）；`willFetchPricingCache: true` 时提前说明正式运行将联网拉价一次（`--no-pricing-fetch` 禁用，`--no-config` 同时禁用预设与估算/价格缓存）；仅用户明确要求时调 `pricing show` / `pricing sync`。
- **免确认上限**。新运行最多 10 次引擎调用，重评或盲评最多 20 次评判（盲评最多 10 对）。低于上限仍按入口第 3 节的机器结论与用户授权判断。

### 冒烟的加载门槛

逐格核实目标技能（依次取显式调用、用例目标、变体目标）。结合实际物化集合、消融范围和题目触发要求，核对 `report --json` 的 `trials[].meta.loadedSkills`。旧档缺字段时查 `trajectory.jsonl` 的 `skill_load` 事件。

| 预期 | 推进前需要的证据 |
| --- | --- |
| 要求加载 | 每次命中目标本身，辅助技能不算。观测完整的格还要核对 `unloadedPassCount === 0`，只看通过率会漏掉未加载通过 |
| 纯负触发、无技能基线或已消融 | 按题核实禁加载目标确实未加载。精确集合逐项比对，零加载可以符合预期 |
| 观测不完整或截断 | 单列缺证，不能把没看到当未加载。无法核实门槛时暂停推进 |

## 3. 健康巡检、同配置续跑与仓外缓存清理

- **巡检边界**：后台较长批次优先等待宿主结束通知，禁止 `sleep` 轮询或 1–2 分钟短提醒；仅无完成通知宿主、用户询问或运行数分钟后，对已确认属于本批次的正式运行目录、`grades/<gradeId>/` 或对比目录执行 `aw dev eval status <dir> --json`（**严禁对准备期 `.stage-*` 目录调 `status`** 或盲取历史目录）：

> 评测批次〈白话名〉（〈登记 ID〉）· 〈mode〉〈state〉。共〈total〉项，完成〈completed〉项（其中未通过〈failed〉项），出错〈errored〉项，剩〈remaining〉项。错误分布〈errorHistogram〉。已用〈elapsedMs〉，单项中位〈medianItemMs〉，预计还需〈estimatedRemainingMs〉。

  - `elapsedMs` 仅累加活跃执行分段（不含续跑间人工停顿）；`failed` 已含于完成数；连续同类错误达阈值触发 `failFastTriggered`（省略 `--out` 报错/中断时错误 JSON 仍附已分配 `outputDir`）。
- **同配置续跑（`--resume`）**：确认原进程已退出且单写者，按原配置先执行 `--resume ... --dry-run --json`（`regrade`/`compare` 续跑语法见各自 `--help`），不另传新目的地参数。默认补缺项并复用合法产物；**仅用户明确要求重试错误项时加 `--retry-errors`**（只重跑 `error`，不重跑普通未通过项）。遇 `resumeConfigMismatch`（退出 `2`）立即停止，恢复原条件或另开目录，不改快照混跑。
- **仓外默认缓存与安全清理（`runs clean`）**：
  - 正式 `run` 与跨运行 `compare` 省略 `--out` 时自动落仓外缓存根并写 `.aw-eval-cache-owner.json`（显式 `--out` 永不写此标记）。
  - 清理前**必须先执行 `aw dev eval runs clean [--older-than <duration>] [--root <abs-dir>] --dry-run --json`**（默认 `14d`），汇报 `plannedDelete`、`keptRecentCount`、`skippedReferencedCount`、`skippedForeignCount` 并获当轮确认后再去掉 `--dry-run`。仅清理带合法归属标记、全终态且超期、未被同根引用、无 symlink/未知节点的目录；**勿在显式 `--out` 位于缓存根外的跨运行盲评活跃期间并发运行 `runs clean`**。

## 4. 隔离分级与宿主机冲突

每次 Trial 用独立临时沙箱，结束后立即销毁临时认证。经 `aw dev eval` 启动自动绑定当前 `aw`（`pathPrepend` 优先）。按实际回执区分 `strict`、`project-only` 与 `host-shared`。认证方式可改变等级，勿凭驱动名称推断。`acp/custom` 恒为 `host-shared`。

**硬阻断边界**：目标或模拟用户为 `host-shared` 且（开启 `--strict-isolation` **或** 检出同名用户 Skill）时，启动前即报 `hostIsolationConflict` 拒跑；**严禁删除或修改用户本机 Skill/凭据绕过**（建议改用独立认证、切换严格隔离驱动或由用户自行处理）。`host-shared` 评判器或模拟用户发射 `hostSharedIsolation` 并取消自动放行。

## 5. 评判与模拟用户安全准入与凭据风险

发送候选字节前核实 `actualJudgeSafety`。优先 `zero-tool-enforced` 或 `os-readonly-enforced`。缺失或不满足准入时拒评，查 `judgeSafetyInsufficient`。绝不读取或打印凭据值。

- 逐项看 `judges[]`。可豁免的 `zero-tool` 检查遇 `advisory` 时，预演可返回 `blocked: false`、`requiresExplicitOptIn: "allowUnrestrictedJudge"` 与 `credentialExposureRisk: true`。此时 `canAutoAuthorizeForExplicitUserRequest: false`，仅可呈卡，未获批不得执行。
- 单列勾选并说明提示注入可能让不受限工具读取临时凭据。用户当轮明确同意后，带 `--allow-unrestricted-judge` 按最终参数重跑预演，核对无新增阻断、风险或预算越界再执行。未同意则换安全裁判重新呈卡或停下。
- `readonly-agent` 要求 `readonlyFsEnforced === "enforced"`。模拟用户拒收 `extraArgs`。两者的强制隔离均不可豁免。
- `regrade` 含续跑按用例、检查 ID 和目标逐项核对。仅原计划快照与运行指纹均已授权、原检查可豁免且实际裁判身份和端点摘要完全匹配才可沿用。经 `--judge` 或 `--suite` 改派、新增检查、绑定缺失或冲突时不继承，仍需豁免就重新明批。`compare` 从不继承。

## 6. 物化模式、敏感配置与诊断边界

- **版本与脱敏**：用 `aw dev eval version --json` 核验版本；配置、计划与 `materialize` 双向拒绝敏感键名或敏感值（`sensitiveConfigRejected` 退出 `3`），所有输出先全量脱敏再截断。
- **物化模式（`aw-plugins`）**：支持 `static`、`executable-aw-home`、`offline-export`（无托管命令纯原生降级）与 `ablateSkills`（残留同名 Skill 报 `ablationVerificationFailed`）。
- **fail-closed 边界**：新运行不覆盖已有显式 `--out`；失败不自动重试；只读排查与预演均不构成执行授权；保留原目录供续跑、重评或复核。
