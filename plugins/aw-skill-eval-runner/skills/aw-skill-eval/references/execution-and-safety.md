# 预演、预设、隔离与安全

准备执行 `aw-skill-eval run` / `regrade`、查询预设与模型，或排查驱动/物化问题前读取。

## 1. 用户预设、驱动体检与模型发现

- **用户级预设（`aw.eval-config.v1`）**：CLI 只读消费，路径查找优先级为 `--no-config` > `--config <file>` > `$AW_SKILL_EVAL_CONFIG` > OS 用户配置目录（POSIX 为绝对路径 `$XDG_CONFIG_HOME/aw-skill-eval/config.json` 或 `$HOME/.config/aw-skill-eval/config.json`；Windows 为绝对 `%XDG_CONFIG_HOME%` 或 `%APPDATA%` 下同路径；拒绝相对路径与符号链接，绝不回落当前目录）。缺目标或评判时先运行 `aw-skill-eval config show --json` 查看已有预设。
- **驱动快查**：`aw-skill-eval drivers inspect --json` 默认快查不启动模型探测子进程，返回 `available`、`acpPreset`、`credentialState`（`present` / `missing` / `unknown`，仅非侵入检查本地凭据文件或白名单环境变量存在性，不读正文；`acp/custom` 恒为 `unknown`）、`level`、`detectedUserSkills`、`judgeSafety` 与 `readonlyFsEnforced`。检查自定义 ACP 须传 `--acp-command <arg>`（以 `-` 开头的参数写作 `--acp-command=--flag`），缺命令时诚实返回不可用。
- **只读模型发现（`--models`）**：仅在缺模型或需确认可用模型 ID 时显式加 `--models`（`aw-skill-eval drivers inspect --models --json` 或 `aw-skill-eval doctor --models --json`），带 15s 超时保护且零模型生成费。仅内建 4 驱动（`codex` / `pi` / `claude` / `acp(agy)`）复用受控临时认证并立即销毁；**严禁向 `acp/custom` 复制或透传任何其他驱动凭据**。探测失败或未登录时返回 `modelsSource: "unavailable"` 与脱敏诊断，绝不凭记忆编造模型。

## 2. 跑前预演核算（`--dry-run --json`）

- `run --dry-run --json`（可省略 `--out`）与 `regrade --dry-run --json` 严格零落盘、零物化、零执行外部脚本与零模型调用，输出 `EvalDryRunReportV1`。
- 直接依据以下机器字段披露风险并按 `SKILL.md` §3 执行授权把关，不在对话中手算调用量：
  - `estimatedCalls`：`subjectTrials`、`maxSubjectTurns`、`maxJudgeCalls`、`maxEngineInvocations`（`= maxSubjectTurns + maxJudgeCalls`，计量引擎调用上限；单轮内 Agent 工具循环可触发多次底层供应商请求）、`hasMultiTurn`、`hasShortCircuitableRubrics`（`regrade` 时 `subjectTrials` 恒为 `0`，并排除 `caseExecutionModified` 与 `missingFrozenTrial`）。
  - `sideEffects`：`setupCommands`、`pathPrepend`、`commandChecks`（标注 `runOnFrozenSnapshot`）、带 `role`（`target` / `judge`）的 `acpCommands`、`awMaterializeVariants` 与 `hasAnyExternalSideEffects`。
  - `targets`、`judges`、`warnings[]`、`canAutoAuthorizeForExplicitUserRequest` 与 `blockingReasons[]`。

## 3. 隔离分级与宿主机冲突

`aw-skill-eval` 为每次 Trial 分配独立可写临时沙箱（`trialHome`、`trialAwHome`、`trialWorkspace`），清理/覆写全部宿主配置覆盖环境变量，且临时认证目录位于 `<runDir>` 之外并在 Trial 结束后立即销毁。

隔离等级以 CLI 实际返回为准（全链路凡含 `acpCommand` 或 `acpPreset: "custom"` 均统一归一化为 `acp/custom`）：
- `strict`：`codex`（双隔离）、`pi`（独立 agent-dir 且禁用用户 Skill）、`acp` 的 `agy` 预设（独立 `HOME` 仅拷 OAuth token）。
- `project-only`：`claude` 使用环境变量或白名单独立凭据时屏蔽用户级配置。
- `host-shared`：`claude` 被迫复用宿主用户配置，以及**全部隐式或显式 `acp/custom`**。

**硬阻断规则**：当目标驱动为 `host-shared` 且（开启 `--strict-isolation` **或** 检出与目标/消融 Skill 同名的用户 Skill）时，CLI 在物化与任何子进程启动前即以 `hostIsolationConflict` 拒绝运行。严禁删除或修改用户本机 Skill 目录/凭据来绕过；向用户说明可改用独立认证、切换严格隔离驱动或由用户自行移走冲突 Skill。

## 4. 评判发送前安全准入与凭据风险

默认 `judge-rubric` 走 `mode: "zero-tool"`，驱动须在 `openSession()` 返回实证 `actualJudgeSafety` 后才允许发送 `<untrusted_candidate>` 证据：

- **默认放行**：仅 `zero-tool-enforced`（`claude` 无工具通道、`pi` 无工具模式）与 `os-readonly-enforced`（`codex` 只读沙箱）。
- **默认拒评**：未实证无工具/只读沙箱的通道（`advisory`，含 `acp`）零字节发送候选数据并记 `judgeSafetyInsufficient`（`error`）；`acp` 的 `acp-deny-all` 仅作纵深防御，不作为默认放行等级。
- **`readonly-agent` 硬约束**：`mode: "readonly-agent"` 强制要求 `readonlyFsEnforced === "enforced"`，否则预演报 `readonlyAgentEnforcementRequired` 并阻断，**不受 `--allow-unrestricted-judge` 豁免**。
- **非受限评判凭据外泄风险**：仅当用户明确知晓提示注入及**沙箱内复制的临时凭据可能被未受权限拦截的工具读取**（`unrestrictedJudgeCredentialRisk`）并明示授权时，才允许传 `--allow-unrestricted-judge`（`grade.json` 对应检查项标记 `unrestricted: true` 并附凭据风险诊断，HTML 报告显示非受限标牌）。

## 5. 物化模式、敏感配置与诊断边界

- **敏感配置与脱敏**：用户配置、计划校验与 `aw dev eval materialize` 均双向拒绝敏感键名与敏感字符串值（`sensitiveConfigRejected`），所有成功与错误输出统一脱敏，绝不回显或落盘真实凭据原值。
- **物化模式（`aw-plugins`）**：
  - `static`：多插件静态投影与非敏感配置；
  - `executable-aw-home`：含托管命令插件时生成隔离 `AW_HOME` 模板与命令选择器清单，每次 Trial 复制独立副本并由 `aw command run` 即时生成运行上下文；
  - `offline-export`：验证 `skill.managed-commands` 不支持时的纯原生降级；
  - `ablateSkills`：保留其余插件、工具与命令，仅从全投影移除目标 Skill；残留任意同名 Skill 即以 `ablationVerificationFailed` 失败。
- **失败与诊断边界**：
  - 不自动重试或覆盖已有输出目录；`config show`、`drivers inspect`、`doctor`、`--dry-run` 与物化排查均不构成执行授权；
  - `<runDir>` 整体为可删除重建的弱状态。
