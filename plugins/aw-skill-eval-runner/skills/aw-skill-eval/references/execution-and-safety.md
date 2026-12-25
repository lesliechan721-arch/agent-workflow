# 预演、预设、隔离与安全

准备执行、监控或恢复评测，查询预设与模型，或排查驱动与物化问题时读取。无 AW 的独立环境在不涉及物化或 `aw-plugins` 变体时可替换为 `aw-skill-eval`。

## 1. 用户预设、驱动体检与模型发现

- **用户级预设（`aw.eval-config.v1`）**：路径查找优先级为 `--no-config` > `--config <file>` > `$AW_SKILL_EVAL_CONFIG` > OS 用户配置目录（POSIX 为 `$XDG_CONFIG_HOME/aw-skill-eval/config.json` 或 `$HOME/.config/aw-skill-eval/config.json`；Windows 为 `%XDG_CONFIG_HOME%` 或 `%APPDATA%` 下同路径）。**所有配置路径（含 `--config <file>`、`$AW_SKILL_EVAL_CONFIG` 与默认环境变量根）均须为不含原始 `..` 段的绝对路径（命中即以 `invalidArguments` / 退出码 `2` 拒收）且拒绝符号链接，绝不回落当前目录**。`run`/`regrade`/`compare` 等命令只读预设文件；缺目标、评判或模拟用户时先运行 `aw dev eval config show --json` 查看已有预设。
- **驱动快查（默认盘点 6 个内建通道）**：
  - `aw dev eval drivers inspect --json` 与 `aw dev eval doctor --json` 默认盘点 `codex`、`pi`、`claude`、`acp/agy`、`acp/opencode`、`acp/copilot` 全部 6 个内建通道，不启动模型探测子进程，返回 `available`、`acpPreset`、`credentialState`（`present` / `missing` / `unknown`）、`level`、`detectedUserSkills`、`judgeSafety` 与 `readonlyFsEnforced`。
  - **凭据态语义与受限读取例外**：一般通道仅非侵入检查本地凭据文件或白名单环境变量存在性，不读凭据正文；`acp/opencode` 无白名单 API Key 环境变量时 `credentialState` 恒保持 `unknown`（即使 `--models` 发现免费模型也不覆写为 `present`）；`acp/copilot` 存在令牌环境变量（`COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`）时报 `present`，无令牌时受限只读 `~/.copilot/config.json` 的非敏感登录元数据（`loggedInUsers` / `lastLoggedInUser`）判 `present` 或 `missing`；`acp/custom` 恒为 `unknown`。
  - 筛选单驱动时可直接传裸 `driver` 或 `driver/preset`（如 `codex`、`acp/opencode`、`acp/copilot` 或 `acp/custom`，无需编造 `:model`）；检查自定义 ACP 须**同时指定单目标 `acp/custom` 与 `--acp-command <arg>`**（以 `-` 开头的参数写作 `--acp-command=--flag`；省略目标仅传 `--acp-command` 会报 `invalidArguments`，缺命令则诚实返回不可用）。
- **只读模型发现（`--models`）**：仅在缺模型或需确认可用模型 ID 时显式加 `--models`（`aw dev eval drivers inspect --models --json` 或 `aw dev eval doctor --models --json`），带 15s 超时保护且零模型生成费。仅 6 个内建通道复用受控临时认证并立即销毁；**严禁向 `acp/custom` 复制或透传任何其他驱动凭据**。探测失败或未登录时返回 `modelsSource: "unavailable"` 与脱敏诊断，绝不凭记忆编造模型。

- **真实工具冒烟**。仅用户明确发起时才用 `aw dev eval doctor --probe <spec-or-preset> --json`，传内联代理规格或唯一匹配的目标或评判预设，不与 `--models`、`--agent` 同传。它在临时隔离环境启动一次真实会话，可能计费或消耗配额。核对 `ok` 和 `toolRoundTripOk`，确认模型能调用只读工具、收到结果并收尾。失败先查脱敏诊断。默认体检和预演都不调用它。

## 2. 跑前预演决策卡与安全免确认门槛（`--dry-run --json`）

- `run --dry-run --json`（可省略 `--out`）、`regrade --dry-run --json` 与 `compare --dry-run --json`（跨运行可省略 `--out`）不发布输出、不调用模型、不拉取价格、不执行用例脚本或自定义 ACP 命令。新运行预演不物化，`run --resume` 预演会在临时目录重新物化核对摘要后清理。预演输出 `EvalDryRunReportV1`（包含单一事实源人话决策卡 `humanSummary`、冻结完成数 `completedFrozenTrials`、`pairedCount`（仅 `compare`）、`userSimulator?`、`autoAuthorizeLimit`、`targetResolutionSource`、`resolvedTargetTier?` 与完整结构化判定字段）。
- **预演核对**。逐项查看 `targets[]`、`judges[]` 和 `userSimulator` 的模型、档位及 `effectiveEndpoint`，只用脱敏的提供方、渠道与主机（`provider`、`channel`、`baseUrlHost`），未知项保留未知。`effortUnset` 是非阻断提醒，不猜默认推理档位。改条件后重新预演。
- **取价披露**。核对 `run --dry-run --json` 返回的 `willFetchPricingCache`。为真时，按同一预演的 `humanSummary` 向用户说明正式运行将联网尝试一次，默认从 models.dev 取公开定价表，写入配置目录旁的 `pricing-cache.json`。超时上限 10 秒，失败告警 `pricingFetchFailed`，不阻断运行。未定价的估算记为未知。
  - 有可用缓存不自动刷新。`--no-pricing-fetch` 禁止自动拉取，保留本地价格。`--no-config` 同时禁用预设和价格缓存。重评、盲评、报告均不隐式取价。
  - 仅在用户单独查询价格缓存状态或手动同步后，用 `aw dev eval pricing show --json` 只读核对缓存。手动同步仅按用户明确要求执行 `aw dev eval pricing sync --json`（可指定 `--source`）。模型单价优先采用 `pricingOverrides`。
- **三模式免确认上限**：
  - `mode === "run"`：`autoAuthorizeLimit = 10`（`maxEngineInvocations <= 10`，计入 `maxSubjectTurns + maxJudgeCalls + maxUserSimulatorCalls`），须零外部副作用、无多轮（含 `simulated-user` 动态多轮恒设 `hasMultiTurn: true` 并强制人工确认）、无阻断或共享认证风险、无非受限评判；
  - `mode === "regrade"`：满足全部安全前提（零外部副作用、无阻塞警告、非空矩阵、全部评判器满足强制安全且**非 `host-shared`**、未启用 `--allow-unrestricted-judge` / `--allow-partial`）时，免确认上限为 **`autoAuthorizeLimit = 20`**（`maxJudgeCalls <= 20`）；
  - `mode === "compare"`：沿用 **`autoAuthorizeLimit = 20`**（`maxJudgeCalls = pairedCount * 2`，即 ≤10 对），须 `pairedCount > 0`、无阻塞告警、评判器安全且**非 `host-shared`**、未传 `--include-trajectory` / `--allow-unrestricted-judge` / `--allow-partial` 且无外部副作用。
- **重评与盲评计数语义**：`regrade` 与 `compare` 的 `subjectTrials` 恒为 `0`，不重跑被测模型；`regrade` 的 `maxJudgeCalls` 与 `commandChecks` 自动排除未完成冻结 Trial、`caseExecutionModified` 与 `missingFrozenTrial`，仅当 `hasShortCircuitableRubrics === true` 时提示必选机械检查未通过项自动跳过。硬阻断（含 `userSimulator?.blocked`）与组合调用授权闸门遵循 `SKILL.md` §3（不因 20 次上限放宽）。

## 3. 健康巡检与同配置续跑

仅后台运行的较长批次在启动约 60–90 秒后做首轮健康巡检。前台同步运行或批次已结束时直接核对终态，不为巡检阻塞等待或调用 `sleep`。

巡检或查询进度时，对当前运行目录、重评目录（`grades/<gradeId>/`）或盲评目录执行只读的 `aw dev eval status <dir> --json`。用下列字段汇报，有实验卡时沿用卡上白话名，时间从毫秒换成易读单位，`null` 表示尚无法估计。

> 评测批次〈白话名〉（〈登记 ID〉）· 〈mode〉〈state〉。共〈total〉项，完成〈completed〉项（其中未通过〈failed〉项），出错〈errored〉项，剩〈remaining〉项。错误分布〈errorHistogram〉。已用〈elapsedMs〉，单项中位〈medianItemMs〉，预计还需〈estimatedRemainingMs〉。

- `failed` 已包含在完成数中。进度不能代替评分完成率，日志状态也不能证明进程存活。零进展、同错集中或中止时，先核查原进程、超时设置与脱敏诊断，及时报告，避免继续空跑。连续同类执行错误达到计划阈值时，`run` 停派并等待在途清理，记录 `aborted` 和 `failFastTriggered`。
- 中断后确认原进程已退出，一个目录只留一个写者。复用原计划、套件、物化内容、角色模型与档位、端点、评判准则、过滤与并发，重传原覆盖参数（含 `regrade`/`compare` 的 `--concurrency` 及 `run` 的 `--grade-id`、`--allow-partial` 等，完整参数见 `--help`）。按下列形式预演待办量，遵守 `SKILL.md` 第 3 节授权，正式续跑只去掉 `--dry-run`。不要另传新目的地参数。

```bash
aw dev eval run --resume <run-dir> [--retry-errors] [--no-pricing-fetch] --dry-run --json
aw dev eval regrade <run-dir> --resume <grade-id> [--concurrency <n>] [--retry-errors] --dry-run --json
aw dev eval compare <run-dir> --resume <id> [--concurrency <n>] [--retry-errors] --dry-run --json
aw dev eval compare --resume <cmp-dir> [--concurrency <n>] [--retry-errors] --dry-run --json
```

- 默认补缺项、复用合法产物。仅明确重试错误时联用 `--retry-errors`，重跑 `status: "error"` 或盲评 `winner: "error"`，不重跑普通未通过项。
- `resumeConfigMismatch`（退出 2）时停止，恢复原条件或按新条件另存计划、登记新批次并另开目录，不修改快照或日志混跑。只需重评已完成部分时按 `references/suite-and-plan.md` 处理 `incompleteFrozenRun`。

## 4. 隔离分级与宿主机冲突

Eval 引擎为每次 Trial 分配独立可写临时沙箱（`trialHome`、`trialAwHome`、`trialWorkspace`），清理/覆写全部宿主配置覆盖环境变量，且临时认证目录位于 `<runDir>` 之外并在 Trial 结束后立即销毁。经 `aw dev eval` 启动时自动绑定当前 `aw` 二进制到全部 Trial 沙箱（静态与可执行插件均生效，用例 `pathPrepend` 替身优先级更高）。

隔离等级以 CLI 实际返回为准（全链路凡含 `acpCommand` 或 `acpPreset: "custom"` 均统一归一化为 `acp/custom`）：
- `strict`：`codex`（双隔离）、`pi`（独立 agent-dir 且禁用用户 Skill）、`acp/agy`（独立 `HOME` 仅拷 OAuth token）、`acp/opencode`（独立 `HOME` 与 `XDG_*`，仅白名单透传厂商 API Key，**绝不读取 `opencode.db` 或调用 `opencode auth export`**）、以及通过环境变量令牌（`COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`）鉴权的 `acp/copilot`。
- `project-only`：`claude` 使用环境变量或白名单独立凭据时屏蔽用户级配置。
- `host-shared`：`claude` 被迫复用宿主用户配置（如依赖 `apiKeyHelper` 或共享宿主设置）、仅靠 OS 钥匙串登录的 `acp/copilot`（保留宿主 `HOME` 供钥匙串鉴权，仅向隔离 `COPILOT_HOME/config.json` 复制最小非敏感登录记录并扫描 `~/.copilot` / `~/.agents` / `~/.claude` 用户 Skill，绝不自动提取钥匙串凭据），以及**全部隐式或显式 `acp/custom`**。

**硬阻断与评判器/模拟用户限制**：
- 当目标或模拟用户驱动为 `host-shared` 且（开启 `--strict-isolation` **或** 检出与目标/消融 Skill 同名的用户 Skill）时，CLI 在物化与任何子进程启动前即以 `hostIsolationConflict` 拒绝运行。严禁删除或修改用户本机 Skill 目录/凭据来绕过；向用户说明可改用独立认证（如为 `acp/copilot` 设置 `COPILOT_GITHUB_TOKEN`）、切换严格隔离驱动或由用户自行移走冲突 Skill。
- **`host-shared` 评判器与模拟用户取消免确认**：`run`、`regrade` 与 `compare` 均核验生效评判器与模拟用户的真实认证隔离；凡处于 `host-shared`，CLI 发射 `hostSharedIsolation` 并**取消自动放行资格**（即使 20 次以内的离线重评或盲评也必须用户明确确认；严格隔离下直接硬阻断）。

## 5. 评判与模拟用户安全准入与凭据风险

默认 `judge-rubric` 走 `mode: "zero-tool"`，评判（`run`/`regrade`/`compare`）与模拟用户须在 `openSession()` 返回实证 `actualJudgeSafety` 后才允许发送 `<untrusted_candidate>` 或 `<untrusted_assistant>` 证据：

- **默认放行**：仅 `zero-tool-enforced`（`claude` 无工具通道、`pi` 无工具模式）与 `os-readonly-enforced`（`codex` 只读沙箱）。
- **默认拒评**：未实证无工具/只读沙箱的通道（`advisory`，含全部 `acp/*` 预设：`agy` / `opencode` / `copilot` / `custom`）零字节发送候选数据并记 `judgeSafetyInsufficient`（`error`）；`acp` 的 `acp-deny-all` 仅作纵深防御，不作为默认放行等级。
- **受控模拟用户双闸门（永不豁免）**：含 `simulated-user` 用例时，模拟用户在独立空目录运行（不暴露被测沙箱路径，对话历史仅含经被测脱敏器与路径清洗的用户/助手正文），准备期与发送前双重强制核验 `zero-tool-enforced` 或 `os-readonly-enforced` 且拒收 `extraArgs`；不合格者在任何物化或被测调用前即以退出码 `1` 硬拒，**绝不受 `--allow-unrestricted-judge` 或 `plan.grader.allowUnrestrictedJudge` 豁免**。
- **`readonly-agent` 硬约束**：`mode: "readonly-agent"` 强制要求 `readonlyFsEnforced === "enforced"`，否则预演报 `readonlyAgentEnforcementRequired` 并阻断，**不受 `--allow-unrestricted-judge` 豁免**。
- **非受限评判凭据外泄风险**：仅当用户明确知晓提示注入及**沙箱内复制的临时凭据可能被未受权限拦截的工具读取**（`unrestrictedJudgeCredentialRisk`）并明示授权时，才允许传 `--allow-unrestricted-judge`（`compare` 绝不从冻结计划自动继承该开关；`grade.json` 对应检查项标记 `unrestricted: true` 并附凭据风险诊断，交付时须明确提示该风险）。

## 6. 物化模式、敏感配置与诊断边界

- **同版锁定与版本核验**：用 `aw dev eval version --json` 核验当前 `aw` 绑定的 Eval 引擎版本与能力。
- **敏感配置与脱敏**：用户配置、计划校验与 `aw dev eval materialize` 均双向拒绝敏感键名与敏感字符串值（含通用 URL userinfo `://<userinfo>@`，报 `sensitiveConfigRejected`、退出码 `3`；脱敏输出为 `://[REDACTED]@`），所有成功、错误与诊断输出严格先全量脱敏再截断，绝不回显或落盘真实凭据原值。
- **物化模式（`aw-plugins`）**：
  - `static`：多插件静态投影与非敏感配置；
  - `executable-aw-home`：含托管命令插件时生成隔离 `AW_HOME` 模板与命令选择器清单，每次 Trial 复制独立副本并由 `aw command run` 即时生成运行上下文；
  - `offline-export`：验证 `skill.managed-commands` 不支持时的纯原生降级；
  - `ablateSkills`：保留其余插件、工具与命令，仅从全投影移除目标 Skill；残留任意同名 Skill 即以 `ablationVerificationFailed` 失败。
- **失败与诊断边界**：
  - 新运行不覆盖已有输出目录，失败不自动重试；`config show`、`drivers inspect`、`doctor`、`--dry-run` 与物化排查均不构成执行授权；
  - 保留原目录供续跑、重评或复核。
