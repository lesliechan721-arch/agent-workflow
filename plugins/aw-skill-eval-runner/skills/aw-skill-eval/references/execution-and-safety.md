# 预演、预设、隔离与安全

准备执行 `aw dev eval run` / `aw dev eval regrade` / `aw dev eval compare`、查询预设与模型，或排查驱动/物化问题前读取。无 AW 的独立环境在不涉及物化或 `aw-plugins` 变体时可替换为 `aw-skill-eval`。

## 1. 用户预设、驱动体检与模型发现

- **用户级预设（`aw.eval-config.v1`）**：路径查找优先级为 `--no-config` > `--config <file>` > `$AW_SKILL_EVAL_CONFIG` > OS 用户配置目录（POSIX 为 `$XDG_CONFIG_HOME/aw-skill-eval/config.json` 或 `$HOME/.config/aw-skill-eval/config.json`；Windows 为 `%XDG_CONFIG_HOME%` 或 `%APPDATA%` 下同路径）。**所有配置路径（含 `--config <file>`、`$AW_SKILL_EVAL_CONFIG` 与默认环境变量根）均须为不含原始 `..` 段的绝对路径（命中即以 `invalidArguments` / 退出码 `2` 拒收）且拒绝符号链接，绝不回落当前目录**。`run`/`regrade`/`compare` 等命令严格只读；缺目标、评判或模拟用户时先运行 `aw dev eval config show --json` 查看已有预设。
- **驱动快查（默认盘点 6 个内建通道）**：
  - `aw dev eval drivers inspect --json` 与 `aw dev eval doctor --json` 默认盘点 `codex`、`pi`、`claude`、`acp/agy`、`acp/opencode`、`acp/copilot` 全部 6 个内建通道，不启动模型探测子进程，返回 `available`、`acpPreset`、`credentialState`（`present` / `missing` / `unknown`）、`level`、`detectedUserSkills`、`judgeSafety` 与 `readonlyFsEnforced`。
  - **凭据态语义与受限读取例外**：一般通道仅非侵入检查本地凭据文件或白名单环境变量存在性，不读凭据正文；`acp/opencode` 无白名单 API Key 环境变量时 `credentialState` 恒保持 `unknown`（即使 `--models` 发现免费模型也不覆写为 `present`）；`acp/copilot` 存在令牌环境变量（`COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`）时报 `present`，无令牌时受限只读 `~/.copilot/config.json` 的非敏感登录元数据（`loggedInUsers` / `lastLoggedInUser`）判 `present` 或 `missing`；`acp/custom` 恒为 `unknown`。
  - 筛选单驱动时可直接传裸 `driver` 或 `driver/preset`（如 `codex`、`acp/opencode`、`acp/copilot` 或 `acp/custom`，无需编造 `:model`）；检查自定义 ACP 须**同时指定单目标 `acp/custom` 与 `--acp-command <arg>`**（以 `-` 开头的参数写作 `--acp-command=--flag`；省略目标仅传 `--acp-command` 会报 `invalidArguments`，缺命令则诚实返回不可用）。
- **只读模型发现（`--models`）**：仅在缺模型或需确认可用模型 ID 时显式加 `--models`（`aw dev eval drivers inspect --models --json` 或 `aw dev eval doctor --models --json`），带 15s 超时保护且零模型生成费。仅 6 个内建通道复用受控临时认证并立即销毁；**严禁向 `acp/custom` 复制或透传任何其他驱动凭据**。探测失败或未登录时返回 `modelsSource: "unavailable"` 与脱敏诊断，绝不凭记忆编造模型。

## 2. 跑前预演决策卡与安全免确认门槛（`--dry-run --json`）

- `run --dry-run --json`（可省略 `--out`）、`regrade --dry-run --json` 与 `compare --dry-run --json`（跨运行可省略 `--out`）严格零落盘、零物化、零执行外部脚本与零模型调用，输出 `EvalDryRunReportV1`（包含单一事实源人话决策卡 `humanSummary`、冻结完成数 `completedFrozenTrials`、`pairedCount`（仅 `compare`）、`userSimulator?`、`autoAuthorizeLimit`、`targetResolutionSource`、`resolvedTargetTier?` 与完整结构化判定字段）。
- **三模式免确认上限**：
  - `mode === "run"`：`autoAuthorizeLimit = 10`（`maxEngineInvocations <= 10`，计入 `maxSubjectTurns + maxJudgeCalls + maxUserSimulatorCalls`），须零外部副作用、无多轮（含 `simulated-user` 动态多轮恒设 `hasMultiTurn: true` 并强制人工确认）、无阻断或共享认证风险、无非受限评判；
  - `mode === "regrade"`：满足全部安全前提（零外部副作用、无阻塞警告、非空矩阵、全部评判器满足强制安全且**非 `host-shared`**、未启用 `--allow-unrestricted-judge` / `--allow-partial`）时，免确认上限为 **`autoAuthorizeLimit = 20`**（`maxJudgeCalls <= 20`）；
  - `mode === "compare"`：沿用 **`autoAuthorizeLimit = 20`**（`maxJudgeCalls = pairedCount * 2`，即 ≤10 对），须 `pairedCount > 0`、无阻塞告警、评判器安全且**非 `host-shared`**、未传 `--include-trajectory` / `--allow-unrestricted-judge` / `--allow-partial` 且无外部副作用（`compare` 绝不自动继承冻结 `allowUnrestrictedJudge`）。
- **重评与盲评计数语义**：`regrade` 与 `compare` 的 `subjectTrials` 恒为 `0`，不重跑被测模型；`regrade` 的 `maxJudgeCalls` 与 `commandChecks` 自动排除未完成冻结 Trial、`caseExecutionModified` 与 `missingFrozenTrial`，仅当 `hasShortCircuitableRubrics === true` 时提示必选机械检查未通过项自动跳过。硬阻断（含 `userSimulator?.blocked`）与组合调用授权闸门遵循 `SKILL.md` §3（不因 20 次上限放宽）。

## 3. 隔离分级与宿主机冲突

Eval 引擎为每次 Trial 分配独立可写临时沙箱（`trialHome`、`trialAwHome`、`trialWorkspace`），清理/覆写全部宿主配置覆盖环境变量，且临时认证目录位于 `<runDir>` 之外并在 Trial 结束后立即销毁。经 `aw dev eval` 启动时自动绑定当前 `aw` 二进制到全部 Trial 沙箱（静态与可执行插件均生效，用例 `pathPrepend` 替身优先级更高）。

隔离等级以 CLI 实际返回为准（全链路凡含 `acpCommand` 或 `acpPreset: "custom"` 均统一归一化为 `acp/custom`）：
- `strict`：`codex`（双隔离）、`pi`（独立 agent-dir 且禁用用户 Skill）、`acp/agy`（独立 `HOME` 仅拷 OAuth token）、`acp/opencode`（独立 `HOME` 与 `XDG_*`，仅白名单透传厂商 API Key，**绝不读取 `opencode.db` 或调用 `opencode auth export`**）、以及通过环境变量令牌（`COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`）鉴权的 `acp/copilot`。
- `project-only`：`claude` 使用环境变量或白名单独立凭据时屏蔽用户级配置。
- `host-shared`：`claude` 被迫复用宿主用户配置（如依赖 `apiKeyHelper` 或共享宿主设置）、仅靠 OS 钥匙串登录的 `acp/copilot`（保留宿主 `HOME` 供钥匙串鉴权，仅向隔离 `COPILOT_HOME/config.json` 复制最小非敏感登录记录并扫描 `~/.copilot` / `~/.agents` / `~/.claude` 用户 Skill，绝不自动提取钥匙串凭据），以及**全部隐式或显式 `acp/custom`**。

**硬阻断与评判器/模拟用户限制**：
- 当目标或模拟用户驱动为 `host-shared` 且（开启 `--strict-isolation` **或** 检出与目标/消融 Skill 同名的用户 Skill）时，CLI 在物化与任何子进程启动前即以 `hostIsolationConflict` 拒绝运行。严禁删除或修改用户本机 Skill 目录/凭据来绕过；向用户说明可改用独立认证（如为 `acp/copilot` 设置 `COPILOT_GITHUB_TOKEN`）、切换严格隔离驱动或由用户自行移走冲突 Skill。
- **`host-shared` 评判器与模拟用户取消免确认**：`run`、`regrade` 与 `compare` 均核验生效评判器与模拟用户的真实认证隔离；凡处于 `host-shared`，CLI 发射 `hostSharedIsolation` 并**取消自动放行资格**（即使 20 次以内的离线重评或盲评也必须用户明确确认；严格隔离下直接硬阻断）。

## 4. 评判与模拟用户安全准入与凭据风险

默认 `judge-rubric` 走 `mode: "zero-tool"`，评判（`run`/`regrade`/`compare`）与模拟用户须在 `openSession()` 返回实证 `actualJudgeSafety` 后才允许发送 `<untrusted_candidate>` 或 `<untrusted_assistant>` 证据：

- **默认放行**：仅 `zero-tool-enforced`（`claude` 无工具通道、`pi` 无工具模式）与 `os-readonly-enforced`（`codex` 只读沙箱）。
- **默认拒评**：未实证无工具/只读沙箱的通道（`advisory`，含全部 `acp/*` 预设：`agy` / `opencode` / `copilot` / `custom`）零字节发送候选数据并记 `judgeSafetyInsufficient`（`error`）；`acp` 的 `acp-deny-all` 仅作纵深防御，不作为默认放行等级。
- **受控模拟用户双闸门（永不豁免）**：含 `simulated-user` 用例时，模拟用户在独立空目录运行（不暴露被测沙箱路径，对话历史仅含经被测脱敏器与路径清洗的用户/助手正文），准备期与发送前双重强制核验 `zero-tool-enforced` 或 `os-readonly-enforced` 且拒收 `extraArgs`；不合格者在任何物化或被测调用前即以退出码 `1` 硬拒，**绝不受 `--allow-unrestricted-judge` 或 `plan.grader.allowUnrestrictedJudge` 豁免**。
- **`readonly-agent` 硬约束**：`mode: "readonly-agent"` 强制要求 `readonlyFsEnforced === "enforced"`，否则预演报 `readonlyAgentEnforcementRequired` 并阻断，**不受 `--allow-unrestricted-judge` 豁免**。
- **非受限评判凭据外泄风险**：仅当用户明确知晓提示注入及**沙箱内复制的临时凭据可能被未受权限拦截的工具读取**（`unrestrictedJudgeCredentialRisk`）并明示授权时，才允许传 `--allow-unrestricted-judge`（`compare` 绝不从冻结计划自动继承该开关；`grade.json` 对应检查项标记 `unrestricted: true` 并附凭据风险诊断，HTML 报告显示非受限标牌）。

## 5. 物化模式、敏感配置与诊断边界

- **同版锁定与版本核验**：用 `aw dev eval version --json` 核验当前 `aw` 绑定的 Eval 引擎版本与能力。
- **敏感配置与脱敏**：用户配置、计划校验与 `aw dev eval materialize` 均双向拒绝敏感键名与敏感字符串值（含通用 URL userinfo `://<userinfo>@`，报 `sensitiveConfigRejected`、退出码 `3`；脱敏输出为 `://[REDACTED]@`），所有成功、错误与诊断输出严格先全量脱敏再截断，绝不回显或落盘真实凭据原值。
- **物化模式（`aw-plugins`）**：
  - `static`：多插件静态投影与非敏感配置；
  - `executable-aw-home`：含托管命令插件时生成隔离 `AW_HOME` 模板与命令选择器清单，每次 Trial 复制独立副本并由 `aw command run` 即时生成运行上下文；
  - `offline-export`：验证 `skill.managed-commands` 不支持时的纯原生降级；
  - `ablateSkills`：保留其余插件、工具与命令，仅从全投影移除目标 Skill；残留任意同名 Skill 即以 `ablationVerificationFailed` 失败。
- **失败与诊断边界**：
  - 不自动重试或覆盖已有输出目录；`config show`、`drivers inspect`、`doctor`、`--dry-run` 与物化排查均不构成执行授权；
  - `<runDir>` 整体为可删除重建的弱状态。
