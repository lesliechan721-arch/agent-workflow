# 执行估算、副作用、隔离与安全

准备执行 `aw-skill-eval run`、`regrade` 或排查驱动/物化问题前读取。

## 1. 调用量估算

启动前根据计划与已选套件核算真实上限：

- **被测主体调用**：`selectedCases × applicableCells × trials`（轮次级 `scripted` 多轮在单次 Trial 内至多运行 `maxTurns` 轮，默认 `6`）。
- **语义评判调用上限**：含 `judge-rubric` 的 `(case, cell, trial)` 组合数 × 该题 `judge-rubric` 项数；必选机械检查失败并启用短路时会跳过后续评判（实际调用可降至 `0`）。
- **离线重评（`regrade`）**：被测主体调用恒为 `0`，仅计算需要运行的 `judge-rubric` 上限与 `runOnFrozenSnapshot: true` 命令检查。

按上述结果与外部命令/隔离/评判放行项，统一按 `SKILL.md` §3 授权门槛判定是否可直接继续或须先获明确授权。

## 2. 隔离分级与宿主机冲突

`aw-skill-eval` 为每次 Trial 分配独立可写临时沙箱（`trialHome`、`trialAwHome`、`trialWorkspace`），清理/覆写全部宿主配置覆盖环境变量，且临时认证目录位于 `<runDir>` 之外并在 Trial 结束后立即清理。

驱动启动前按实际能力声明隔离等级；执行前以 `aw-skill-eval drivers inspect --json` 返回的 `level` 与 `detectedUserSkills`（直接对照目标与消融 Skill 名，不依赖空的 `conflictingSkills`）作为唯一事实源：
- `strict`：`codex`（双隔离）、`pi`（`--agent-dir --no-skills`）、`acp(agy)`（独立 `HOME` 仅拷 OAuth token）。
- `project-only`：`claude` 在使用环境变量或白名单透传独立凭证时屏蔽用户级配置。
- `host-shared`：例如 `claude` 本机认证无法白名单分离而被迫复用宿主用户配置。

**硬阻断规则**：当驱动为 `host-shared` 且（开启 `--strict-isolation` **或** 检出与目标/消融 Skill 同名的用户 Skill）时，CLI 直接以 `hostIsolationConflict` 拒绝运行。严禁删除或修改用户本机 Skill 目录/凭据来绕过；向用户说明可改用独立认证环境变量或移走冲突用户 Skill。

## 3. 评判发送前安全准入

默认 `judge-rubric` 走 `mode: "zero-tool"`，驱动须在 `openSession()` 返回实证的 `actualJudgeSafety` 后才允许发送 `<untrusted_candidate>` 证据：

- **默认放行**：`zero-tool-enforced`（`claude` 无工具通道、`pi --no-tools`）与 `os-readonly-enforced`（`codex exec -s read-only`）。`mode: "readonly-agent"` 额外要求 `readonlyFsEnforced === "enforced"`。
- **默认拒评**：未实证无工具/只读沙箱的通道（含当前 `acp`）零字节发送候选数据并记 `judgeSafetyInsufficient`（`error`）。
- 仅在用户明确知晓提示注入风险并授权本次放行时，才允许传 `--allow-unrestricted-judge`（`grade.json` 对应检查项标记 `unrestricted: true`，HTML 报告检查明细显示「非受限」标牌）。

## 4. 物化模式、敏感配置与诊断

- **敏感配置拒绝**：计划校验与 `aw dev eval materialize` 均拒绝敏感字段或嵌套敏感属性（`sensitiveConfigRejected`），且绝不读取、回显或落盘真实凭据值。
- **物化模式（`aw-plugins`）**：
  - `static`：多插件静态投影与非敏感配置；
  - `executable-aw-home`：含托管命令插件时生成隔离 `AW_HOME` 模板与命令选择器清单，每次 Trial 复制独立副本并由 `aw command run` 即时生成运行上下文；
  - `offline-export`：验证 `skill.managed-commands` 不支持时的纯原生降级；
  - `ablateSkills`：保留其余插件、工具与命令，仅从全投影移除目标 Skill；残留任意同名 Skill 即以 `ablationVerificationFailed` 失败。
- **失败与诊断边界**：
  - 不自动重试或覆盖已有输出目录；`drivers inspect` / `doctor` 与物化排查不构成运行授权；
  - `<runDir>` 整体为可删除重建的弱状态。
