---
name: aw-skill-eval
description: >-
  手动触发的 AW Skill Eval 入口：校验 cases.json、准备与验证 Spec/Audit/Result、在干净隔离上下文完成独立 Oracle 审核与异常归因，并经成本与环境预检后执行评测。
user-invocable: true
disable-model-invocation: true
compatibility: 需要 @lesliechan721/agent-skill-eval >=0.1.0，且 aw 与 aw-skill-eval 位于 PATH。
metadata:
  short-description: 校验用例、独立审核与准入、执行并归因 AW Skill Eval
---

# AW Skill Eval

手动显式启动的 AW Agent Skill Eval 入口：覆盖用例校验、Spec 准备与验证、独立隔离上下文的 Oracle 审核与异常归因，以及授权执行与结果校验。被测 Skill 与用例在审核和执行阶段保持只读；用例设计与修改不归本技能，也不为通过评测而修改用例或目标。

## 1. 按请求选择完成点

| 请求意图 | 核心动作与完成点 | 按需读取 |
| --- | --- | --- |
| 校验用例（`cases.json`） | 运行下方 `cases validate`，交付校验结果与 `casesDigest` 后结束；不启动模型 | 排错字段或写边界读 AW 格式与适配（`references/aw-eval-profile.md`） |
| 源用例审核或异常结果归因 | 按下方硬隔离约束在干净隔离上下文执行 `audit` / `triage`，交付结论与未验证项后结束 | 审核与归因（`references/audit-and-triage.md`） |
| 准备或验证 Spec / Audit / Result | 运行对应公开命令与 validator，报告绑定与诊断后结束；不启动模型 | AW 格式与适配（`references/aw-eval-profile.md`） |
| 执行 Eval | 依次完成 Spec 验证 → 独立 Audit 准入 → 成本/授权与环境预检 → 运行与结果验证 → 按需独立 `triage` | 执行与安全（`references/execution-and-safety.md`）；需准入或归因时由隔离上下文读 审核与归因（`references/audit-and-triage.md`） |

已有有效输入直接复用，不重建无关资产。

## 2. 校验用例、准备与验证输入

**校验用例文件。** 始终使用唯一权威 CLI 校验 Selected Cases v1，不自写或回退离线校验脚本：

```bash
aw-skill-eval cases validate <cases.json> [--strict]
```

退出 `0` 且 `valid=true` 为合法（输出 `casesDigest`、`caseCount`、`caseIds`、`suite.hasPolicy`）；退出 `1` 为用例非法；退出 `2` 为参数或读取错误；`--strict` 额外要求 `suite.policy` 四项完整。若 PATH 中的旧版 `aw-skill-eval` 缺少 `cases validate`（报 `Unknown command: cases` 或帮助中未列出该子命令），停止并提示用户升级 `@lesliechan721/agent-skill-eval`（或随附新版 `@lesliechan721/aw`）后重试。

**准备或验证 Spec / Audit / Result。** 已有 Spec 运行 `aw-skill-eval spec validate <spec.json>`。仅给出 plugin/Skill/suite/profile/case/split/runs/baseline 选择时，先查 `aw dev eval prepare --help`，再向尚不存在的新目录准备 Spec。AW 命令要求 `status=success` 并从 `data` 读取结果；`aw-skill-eval` 校验均要求零退出且 `valid=true`。验证 Audit 用 `aw-skill-eval audit validate <audit.json> --spec <spec.json>`；验证 Result 用下方完整命令。格式通过只证明机器合同，不证明 Oracle 或 Skill 质量。

## 3. 硬审计隔离与执行前置条件

**独立 Audit（硬隔离约束）。** 先检查用户指定的 Audit 或 Spec 同目录的 `audit.json`：通过 `aw-skill-eval audit validate <audit.json> --spec <spec.json>` 核验 provider、workspace、current/previous target、case digest 与全部 selected cases，**仅在精确绑定且 `status=pass` 时复用**。

缺少有效 Audit，或后续运行出现执行/评分失败、`current` 混合、相对 `baseline` 回归、或结果将驱动生产 Skill 修改时，**必须委派未参与本次 Oracle 或被测 Skill 设计的干净隔离上下文**，按 审核与归因（`references/audit-and-triage.md`） 执行 `audit`（含 `preflight`）或 `triage`；**严禁参与 Oracle 或被测 Skill 设计的上下文代签 passing Audit**。发起 `preflight` 时只交接客观合同与实际路径：validated Spec、所选用例、相关 fixture、AW 格式与适配（`references/aw-eval-profile.md`）、Audit 模板（`assets/eval-audit-template.json`）、验证命令与允许输出路径，不传作者预设结论。无法取得干净隔离上下文审核，或审核结果为 `fail`/`unknown`/`blocked`、覆盖不完整时立即停止。

**成本与授权。** 从 validated Spec 与 cases 计算 cases、runs、baseline variants 与预计真实模型调用量，披露 provider 进程类别、现有凭据环境的使用（绝不读取或显示凭据值）、模型网络、`custom-process` 的未知影响与 validator 解析出的 `outputDir`。明确请求执行且预计内置调用不超过 10 次时可继续；超过 10 次、调用数未知或使用 `custom-process`，须有覆盖当前 Spec、Audit、成本与副作用的明确授权（既有授权仍适用时沿用）。

**执行环境。** 执行前读取 执行与安全（`references/execution-and-safety.md`），采用其中的调用估算与 Engine 会话权限、macOS Codex/keychain、进程管理规则。Audit、成本授权与环境预检各自成立，互不替代。

## 4. 执行、验证结果与异常归因

只使用 canonical runner：

```bash
aw-skill-eval run <spec.json> --audit <audit.json>
aw-skill-eval result validate <result.json> --spec <spec.json> --audit <audit.json>
```

第二条使用本次运行实际返回的 Result 路径，要求零退出且 `valid=true`。不自动重试或续跑。Engine 阻断时保留原始诊断与恢复选项，不绕过检查或用单次提权重试；仅当用户明确接受本次非受管风险时才可传 `--allow-unmanaged-processes`。失败时保留并验证已有 Result；没有 Result 则报告诊断后停止。

交付实际 Spec/Audit/Result 路径、选择、summary 与副作用。clean success 在交付结果后结束。出现执行/评分失败、`current` 混合、相对 `baseline` 回归，或结果将驱动生产 Skill 修改时，用 `aw-skill-eval inspect-result <result.json> --spec <spec.json> --audit <audit.json>` 辅助分组，并委派干净隔离上下文按 审核与归因（`references/audit-and-triage.md`） 完成 `triage`；无法取得隔离上下文时明确标注尚未独立归因。普通回复无须另造结构化协议，机器事实由 Spec/Audit/Result 记录。
