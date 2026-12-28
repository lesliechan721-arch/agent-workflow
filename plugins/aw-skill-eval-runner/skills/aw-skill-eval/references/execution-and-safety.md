# 预演、隔离、安全准入、恢复与缓存清理

准备执行、监控、续跑评测或安全清理仓外缓存，查询预设与模型，或排查驱动、隔离与物化问题时读取。无 AW 的独立环境在不涉及物化或 `aw-plugins` 变体时可替换为 `aw-skill-eval`。

## 1. 用户预设、驱动能力自省与模型发现

- **用户级预设（`aw.eval-config.v1`）**：路径查找优先级为 `--no-config` > `--config <file>` > `$AW_SKILL_EVAL_CONFIG` > OS 用户配置目录（POSIX 为 `$XDG_CONFIG_HOME/aw-skill-eval/config.json` 或 `$HOME/.config/aw-skill-eval/config.json`；Windows 为 `%XDG_CONFIG_HOME%` 或 `%APPDATA%` 下同路径）。**所有配置路径均须为不含原始 `..` 段的绝对路径（命中报 `invalidArguments` / 退出 `2`）且拒绝符号链接，绝不回落当前目录**。`run`/`regrade`/`compare`/`runs` 等命令对预设严格只读；缺角色时先查 `aw dev eval config show --json`。
- **驱动快查与能力真相源（默认盘点 6 个内建通道）**：
  - `aw dev eval drivers inspect --json` 与 `aw dev eval doctor --json` 默认盘点 `codex`、`pi`、`claude`、`acp/agy`、`acp/opencode`、`acp/copilot` 全部 6 个内建通道，不启动模型探测子进程，返回 `available`、`acpPreset`、`credentialState`（`present` / `missing` / `unknown`）、`level`、`detectedUserSkills`、`judgeSafety`、`readonlyFsEnforced`，以及统一能力字段 `explicitSkillInjection`（`'native-prefix' | 'unsupported'`）、`instructionsInjection`（`'native' | 'unsupported'`）、`explicitCompaction`（`'native' | 'unsupported'`）与脱敏 `effectiveEndpoint`。
  - 筛选单驱动可传裸 `driver`、`driver/preset` 或带具体规格 `driver[/preset]:model[@effort]`（单提供商返回驱动级 `effectiveEndpoint`，多提供商如 `pi` 仅在指定具体模型或 `--models` 逐模型项中返回端点，不编造驱动级端点）；检查 `acp/custom` 须同时传 `--acp-command <arg>`（以 `-` 开头的参数写作 `--acp-command=--flag`）。
  - **凭据态语义与受限读取例外**：一般通道仅非侵入检查本地凭据文件或白名单环境变量存在性，不读凭据正文；`acp/opencode` 无白名单 API Key 环境变量时恒保持 `unknown`；`acp/copilot` 存在令牌环境变量时报 `present`，无令牌时受限只读 `~/.copilot/config.json` 非敏感登录元数据判 `present`/`missing`；`acp/custom` 恒为 `unknown`。
- **只读模型发现（`--models`）**：仅在缺模型或需确认可用模型 ID 时显式加 `--models`（15 秒超时保护、零模型生成费）。`acp/agy` 在时限内按逐模型探测确认各模型 `thought_level`（未确认的非当前模型省略 `efforts`，绝不虚报 `xhigh`）。仅 6 个内建通道复用临时认证并立即销毁；**严禁向 `acp/custom` 复制或透传任何其他驱动凭据**。探测失败返回 `modelsSource: "unavailable"` 与脱敏诊断，绝不凭记忆编造模型。
- **真实工具冒烟**：仅用户明确发起时才用 `aw dev eval doctor --probe <spec-or-preset> --json`（不与 `--models`、`--agent` 同传），在隔离环境启动一次真实会话（可能计费或耗配额），核对 `ok` 与 `toolRoundTripOk`。默认体检和预演均不调用它。

## 2. 跑前预演决策卡、三态能力核验与弱缓存估算（`--dry-run --json`）

- `run --dry-run --json`（支持 `--plan - [--plan-base-dir <dir>]` 无盘草案，可省略 `--out`）、`regrade --dry-run --json` 与 `compare --dry-run --json`（跨运行可省略 `--out`）不发布输出、不调用模型、不拉取价格、不执行用例脚本或自定义 ACP 命令。新运行预演不触发物化，`run --resume` 预演在临时目录重新物化核对摘要后清理。
- **三态能力核验与输出路径拦截**：
  - 新运行预演按 `kind`（`explicitSkill` / `instructions` / `compaction`）输出 `capabilityChecks[]`。适用组合中的活跃压缩用例记为 `verified-applicable`，若驱动的 `explicitCompaction === "unsupported"`，预演报 `blocking` 级 `compactionUnsupported`，正式运行在首个 Trial 前退出。技能与指令注入区分 `verified-applicable`、`excluded`（如 `none` 基线、`ablateSkills` 对应 Skill、`offline-export` 的 `instructions`）与 `pending-materialization`（`aw-plugins` 动态变体待物化项，诚实标“待物化确认”绝不假绿，正式运行物化后首笔模型调用前完成最终核验）；非 `excluded` 组合遇 `explicitSkillInjection === "unsupported"` 报 `blocking` `explicitSkillUnsupported`，遇 `instructionsInjection === "unsupported"` 报 `warn` `instructionsUnsupported` 并取消自动放行。
  - 含 `aw-plugins` 变体时，生效输出目录不得落于其 `workspaceRoot`、`AW_HOME`、用户配置目录或平台配置根内，违规在预演即报 `blocking` `unsafeOutputDirectory`。
- **角色来源、额外参数与防呆告警**：
  - 每个角色返回 `configOrigin`（`'preset' | 'inline-plan' | 'suite-check' | 'cli-override' | 'frozen-snapshot'`）与 `configLoaded: { exists, source }`；当 `configLoaded.exists === false`（含 `--no-config`）且存在 `'inline-plan'` 或 `'suite-check'` 角色时，发 `unconfiguredRoleSelection` 告警并取消自动放行。
  - 目标含内联 `extraArgs` 时经脱敏写入 `sideEffects.targetExtraArgs`、发 `extraArgsDisclosed` 并取消自动放行。
  - 防呆非阻断告警：`judgeMatchesSubsetOfTargets`（实际配对存在同模型自评且另有不同模型目标）、`judgesDifferAcrossTargets`（同题同检查跨目标使用不同裁判，纯交叉互评只触发此项，两类告警都不写入匿名盲评摘要）、`ablatedRequiredTriggerPositive`（基线/消融变体命中必选正例触发检查）、`compareMultiTurnFinalOnly`（盲评多轮仅比首轮问题与末轮回答）、`effortUnset`（未锁思考档位）。
- **无锁弱缓存耗时与费用参考（`usage-cache.json`）**：与 `pricing-cache.json` 同目录（`--no-config` 禁用），按 `(role, driver, acpPreset?, model, effort, channel)` 隔离缓存单次新增调用样本（每桶滑窗 ≤32 条，满 3 条样本才输出参考区间）；`EvalDryRunReportV1.estimate` 给出 `basis`（`'history' | 'partial-history' | 'insufficient-history'`）、并发折算后的 `durationMsRange`、分列的 `estimatedApiCostUsdRange` 与 `billedCostUsdRange`、`pricedInvocationRatio` 与 `unpricedModels`。缺失或损坏时自动降级标冷启动未知，绝不阻断运行；`humanSummary` 保持 3–5 行核心人话摘要。
- **取价披露**：`run --dry-run --json` 返回 `willFetchPricingCache: true` 时说明正式运行将联网尝试一次（超时 10 秒，失败仅告警 `pricingFetchFailed`）；有可用缓存不自动刷新，`--no-pricing-fetch` 禁用自动拉取，`--no-config` 同时禁用预设、价格缓存与弱估算缓存。仅用户单独要求时用 `pricing show` / `pricing sync`。
- **三模式免确认上限**：
  - `mode === "run"`：`autoAuthorizeLimit = 10`（`maxEngineInvocations <= 10`），须零外部副作用、无多轮（含 `simulated-user` 恒取消自动放行）、无阻断/共享认证/未配置内联角色/额外参数/非受限评判/不支持指令告警；
  - `mode === "regrade"`：`autoAuthorizeLimit = 20`（`maxJudgeCalls <= 20`），须全部安全前提且评判器非 `host-shared`、未传 `--allow-unrestricted-judge`/`--allow-partial`；
  - `mode === "compare"`：`autoAuthorizeLimit = 20`（`maxJudgeCalls = pairedCount * 2`，≤10 对），另须未传 `--include-trajectory`。
  - 机器 `canAutoAuthorizeForExplicitUserRequest === true` 之外，仍须遵守 `SKILL.md` 第 3 节的当轮用户明示与非 Agent 临场角色闸门。

## 3. 健康巡检、同配置续跑与仓外缓存安全清理

- **巡检**：后台运行的较长批次优先等待宿主结束通知，禁止 `sleep` 轮询或设 1–2 分钟短提醒；仅在无完成通知宿主、用户询问或运行数分钟后做中期查询，前台同步或批次已结束直接核终态。新建 `run` 与跨运行 `compare` 在准备期先于目标父目录（省略 `--out` 时为预演返回的 `defaultOutputRoot`）内 `.stage-*` 完成物化与冻结（多变体可达数分钟），再原子发布目标目录并初始化 `progress.jsonl`（目录初现、日志尚未落盘时 `status` 可暂报 `incomplete`）；续跑复用原目录，单运行对比查预演返回的 `outputDir`，重评查本次 `grades/<gradeId>/`（未指定 `--grade-id` 无法确认本次评分目录时等待结束通知）。仅对已确认属于本批次的正式运行目录、`grades/<gradeId>/` 或对比目录只读执行 `aw dev eval status <dir> --json`，严禁对 `.stage-*` 调 `status` 或盲取无关历史旧目录：

> 评测批次〈白话名〉（〈登记 ID〉）· 〈mode〉〈state〉。共〈total〉项，完成〈completed〉项（其中未通过〈failed〉项），出错〈errored〉项，剩〈remaining〉项。错误分布〈errorHistogram〉。已用〈elapsedMs〉，单项中位〈medianItemMs〉，预计还需〈estimatedRemainingMs〉。

  - `elapsedMs` 按 `progress.jsonl` 活跃 `[started, settled/aborted]` 分段累加，不再把两次 `--resume` 之间的人工停顿计入耗时；`failed` 已含于完成数；日志不能证明进程存活。连续同类错误达阈值时 `run` 停派并记 `aborted` 与 `failFastTriggered`（省略 `--out` 报错或中断时，错误 JSON 仍附已分配 `outputDir` 便于接续）。
- **同配置续跑**：确认原进程已退出且单目录单写者，按原配置与原覆盖参数先预演待办量，遵守 `SKILL.md` 第 3 节授权后去掉 `--dry-run` 续跑，不另传新目的地参数：

```bash
aw dev eval run --resume <run-dir> [--retry-errors] [--no-pricing-fetch] --dry-run --json
aw dev eval regrade <run-dir> --resume <grade-id> [--concurrency <n>] [--retry-errors] --dry-run --json
aw dev eval compare <run-dir> --resume <id> [--concurrency <n>] [--retry-errors] --dry-run --json
aw dev eval compare --resume <cmp-dir> [--concurrency <n>] [--retry-errors] --dry-run --json
```

  - 默认补缺项、复用合法产物；仅用户明确要求重试错误项时联用 `--retry-errors`（只重跑 `error`，不重跑普通未通过项）。遇 `resumeConfigMismatch`（退出 `2`）停止，恢复原条件或另存计划另开目录，不改快照或日志混跑；仅重评已完成部分按 `references/analysis-and-comparison.md` 处理 `incompleteFrozenRun`。
- **仓外默认缓存与安全清理（`runs clean`）**：
  - 正式 `run` 与跨运行 `compare` 省略 `--out` 时，自动在仓外默认缓存根（macOS/Linux `$XDG_CACHE_HOME/aw-skill-eval/runs` 或 `~/.cache/aw-skill-eval/runs`，Windows `%LOCALAPPDATA%\aw-skill-eval\runs`，`AW_SKILL_EVAL_CACHE_DIR` 可覆写且受仓外/配置根保护）分配唯一子目录并写入 `.aw-eval-cache-owner.json`（显式 `--out` 永不写此标记）。
  - 清理过期缓存先用 `aw dev eval runs clean [--older-than <duration>] [--root <abs-dir>] --dry-run --json`（默认 `14d`）预演确认 `plannedDelete`、`keptRecentCount`、`skippedReferencedCount`、`skippedForeignCount`，获准后再去掉 `--dry-run` 执行。
  - `runs clean` 仅清理同时满足 6 项不变量的直接子目录：合法 `.aw-eval-cache-owner.json` + 非 symlink 且无 `.stage-*` + 父及嵌套 `grades/*`/`comparisons/*` 均达终态且早于保留期 + 未被同根活跃或未到期 `compare` 引用 + 树内无未知文件/symlink/多硬链/特殊节点 + 删除前二次复核。**勿在显式 `--out` 位于缓存根外的跨运行盲评活跃期间并发运行 `runs clean`**；部分失败退出 `1` 并返回完整 JSON 回执。

## 4. 隔离分级与宿主机冲突

Eval 引擎为每次 Trial 分配独立可写临时沙箱（`trialHome`、`trialAwHome`、`trialWorkspace`），覆写全部宿主配置覆盖环境变量，临时认证目录在 Trial 结束后立即销毁。经 `aw dev eval` 启动时自动绑定当前 `aw` 到全部 Trial 沙箱（`pathPrepend` 优先级更高）。

隔离等级以 CLI 实际返回为准（含 `acpCommand` 或 `acpPreset: "custom"` 统一归一为 `acp/custom`）：
- `strict`：`codex`（双隔离）、`pi`（独立 agent-dir 禁用户 Skill）、`acp/agy`（`agy acp --include-default-customizations=false --disable-telemetry`，独立 `HOME` 仅拷 OAuth token、屏蔽宿主用户插件 Skill 且支持 `.gemini/AGENTS.md` 规则注入；不含 AGY 应用内建 builtin skills 之外的用户插件）、`acp/opencode`（独立 `HOME` + `XDG_*` 仅白名单 API Key）、环境变量令牌鉴权的 `acp/copilot`。
- `project-only`：`claude` 使用独立凭据或白名单环境变量（精确列举认证/端点与 `ANTHROPIC_MODEL`/`ANTHROPIC_DEFAULT_*`/`ANTHROPIC_SMALL_FAST_MODEL`，禁开放 `CLAUDE_CODE_*`）时屏蔽宿主用户 Skill；被测主体态禁加 `--bare` 并用 `--append-system-prompt-file` 注入 `.aw-instructions.md`。
- `host-shared`：`claude` 含 `apiKeyHelper`/非法设置/未知代理键、仅靠 OS 钥匙串登录的 `acp/copilot`，以及全部 `acp/custom`。

**硬阻断与评判器/模拟用户限制**：
- 目标或模拟用户为 `host-shared` 且（开启 `--strict-isolation` **或** 检出同名用户 Skill）时，物化与启动前即以 `hostIsolationConflict` 拒绝。严禁删除或修改用户本机 Skill/凭据绕过；建议改用独立认证、切换严格隔离驱动或由用户自行移走冲突 Skill。
- `host-shared` 评判器或模拟用户发射 `hostSharedIsolation` 并取消自动放行（严格隔离下硬阻断）。

## 5. 评判与模拟用户安全准入与凭据风险

默认 `judge-rubric` 走 `mode: "zero-tool"`，评判（`run`/`regrade`/`compare`）与模拟用户须在发送任何 `<untrusted_candidate>` / `<untrusted_assistant>` 字节前完成工具面与 `actualJudgeSafety` 实证核验（`claude` 零工具态附加 `--bare --tools "" --disable-slash-commands` 并在发送首字节前核验 `tools` 仅含 `StructuredOutput` 或为空，缺失或越界立即 fail-closed 报 `judgeSafetyInsufficient`）：

- **默认放行**：仅 `zero-tool-enforced`（`claude`、`pi` 无工具通道）与 `os-readonly-enforced`（`codex` 只读沙箱）。
- **默认拒评**：全部 `acp/*` 预设报告 `advisory`，零字节发送候选数据并记 `judgeSafetyInsufficient`；`acp-deny-all` 仅作纵深防御。
- **受控模拟用户双闸门（永不豁免）**：在独立空目录运行，准备期与发送前双重核验 `zero-tool-enforced` 或 `os-readonly-enforced` 且拒收 `extraArgs`，不合格在物化前即退出 `1`，**绝不受 `--allow-unrestricted-judge` 豁免**。
- **`readonly-agent` 硬约束**：强制要求 `readonlyFsEnforced === "enforced"`，否则预演阻断 `readonlyAgentEnforcementRequired`，**不受 `--allow-unrestricted-judge` 豁免**。
- **非受限评判凭据外泄风险**：仅用户明确知晓提示注入与临时凭据被读取风险（`unrestrictedJudgeCredentialRisk`）并明示授权时才允许 `--allow-unrestricted-judge`（`compare` 绝不继承冻结计划开关）。

## 6. 物化模式、敏感配置与诊断边界

- **同版锁定与版本核验**：用 `aw dev eval version --json` 核验引擎版本与能力（`aw.eval-cli.v7`）。
- **敏感配置与脱敏**：配置、计划与 `materialize` 双向拒绝敏感键名与敏感字符串值（含 `://<userinfo>@`，报 `sensitiveConfigRejected` 退出 `3`）；所有输出先全量脱敏再截断，绝不回显或落盘真实凭据。
- **物化模式（`aw-plugins`）**：`static`（静态投影与非敏感配置）、`executable-aw-home`（隔离 `AW_HOME` 与命令选择器，Trial 运行期即时生成上下文）、`offline-export`（`skill.managed-commands` 不可用时的纯原生降级）与 `ablateSkills`（残留任意同名 Skill 报 `ablationVerificationFailed`）。
- **失败与诊断边界**：新运行不覆盖已有显式 `--out`（区分已存在 / symlink 或非目录 / 重叠受保护根三类脱敏提示）；失败不自动重试；只读排查与预演均不构成执行授权；保留原目录供续跑、重评或复核。
