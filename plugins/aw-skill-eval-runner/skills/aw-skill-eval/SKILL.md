---
name: aw-skill-eval
description: >-
  校验 aw.eval-suite.v1 套件、物化或排查 Eval 插件变体与单 Skill 消融、查看/管理 Skill Eval 预设或诊断评测驱动、执行或续跑跨宿主 Skill 评测、分档消融对照、离线重评与匿名盲评，查询进度与费用，或解读冻结结果、归因异常与复核评测决策时使用。不用于运行普通单元/集成测试或项目自有 evals 目录离线单测、验证评测 CLI 自身构建与运行面，也不用于编写、修改或只读评审 Skill 与 Eval 用例资产。
compatibility: 需要支持 aw.skill-eval.v7 的 aw（配套内置 @lesliechan721/agent-skill-eval >=0.1.0），或在无 AW 环境中独立安装支持 aw.eval-cli.v4 的 aw-skill-eval。
metadata:
  short-description: 预演、执行与续跑 Skill Eval，查进度与费用，离线重评、匿名盲评、异常归因与决策复核
---

# AW Skill Eval

套件校验、摘要、预演核算、执行与统计一律走公开 CLI。不要在对话或临时脚本中复制实现。评测与归因期间只读被测 Skill、用例和 Oracle。

## 1. 按请求选择完成点

| 用户要什么 | 做到哪里停 | 按需读取 |
| --- | --- | --- |
| 校验套件 | 用 `aw dev eval cases validate` 交付用例键、双摘要与告警，不启动模型 | 排查字段、告警或写预设读 `references/suite-and-plan.md` |
| 查预设、驱动、定价或物化 | 默认只查。用户明确发起真实工具冒烟才用 `doctor --probe <spec-or-preset>` | 选择探测方式、查隔离与副作用读 `references/execution-and-safety.md` |
| 查进度或解读结果 | 只查进度用 `status`，已有结果用 `report`，盲评先看第 4 节。只报事实到此结束 | 进度字段读 `references/execution-and-safety.md`，异常归因或决策复核按第 4 节分流 |
| 运行、续跑、重评或盲评 | 已冻结输出可用时，改判据走 `regrade`，比较两组输出走 `compare`，均不重跑被测模型。先预演并按第 3 节授权 | 实验卡、分档、消融、多轮与冻结对齐读 `references/suite-and-plan.md`，执行、巡检与恢复读 `references/execution-and-safety.md` |

## 2. 权威公开命令、入口分流与选型不变量

**入口二元分流规则**：
- 优先执行 `aw dev eval ...`（同版锁定 Eval 引擎并绑定当前 `aw`）。
- 仅当环境不存在 `aw` 命令、且任务不依赖 `materialize` 或 `aw-plugins` 变体时，改用独立 `aw-skill-eval ...`；涉及物化或 `aw-plugins` 变体却缺少 `aw` 时，直接报告缺失前置条件并停止。
- 任一入口返回校验、参数或执行错误时按报错信息处置，**绝不换另一 CLI 入口重试、绕过拒绝或手写回退脚本**（调用方自身传错参数如相对 `--config` 路径可按报错修正后同入口重调；套件、配置或环境失败须 fail-closed 停止）；若当前 `aw` 缺少下列子命令，停止并提示升级 `aw`（无 AW 独立环境则提示升级 `@lesliechan721/agent-skill-eval`）。

常用命令如下（预演加 `--dry-run` 且可省略 `--out`；完整参数见对应子命令 `--help`）。真实工具探针和手动同步定价仅按用户明确要求执行。

```bash
aw dev eval version --json
aw dev eval cases validate <suite.json...> --json
aw dev eval config show [--config <file>] [--no-config] --json
aw dev eval drivers inspect [driver[/preset][:model[@effort]]] [--models] [--acp-command <arg>...] --json
aw dev eval doctor [--models] [--config <file>] [--no-config] --json
aw dev eval doctor --probe <spec-or-preset> [--config <file>] [--no-config] --json
aw dev eval pricing show [--config <file>] [--no-config] --json
aw dev eval pricing sync [--source <url-or-preset>] [--config <file>] --json
aw dev eval status <dir> --json
aw dev eval run --plan <plan.json> --out <new-run-dir> [--suite <file>...] [--target <preset>...] [--tier <tier>] [--judge <spec-or-preset>] [--user-simulator <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--grade-id <id>] [--allow-partial] [--allow-unrestricted-judge] [--no-pricing-fetch] [--dry-run] --json
aw dev eval regrade <run-dir> [--suite <updated.json>...] [--grade-id <id>] [--judge <spec-or-preset>] [--concurrency <n>] [--config <file>] [--no-config] [--strict-isolation] [--allow-partial] [--allow-unrestricted-judge] [--compare-grade <base-id>] [--dry-run] --json
aw dev eval compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] [--case <key>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--concurrency <n>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--dry-run] --json
aw dev eval compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] --out <new-dir> [--case <key>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--concurrency <n>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--dry-run] --json
aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --json
aw dev eval report <run-dir> --compare <id> --no-reveal --json
aw dev eval report <cmp-dir> --no-reveal --json
aw dev eval materialize --help
```

- **`--config <file>` 路径约束**：区别于接受相对路径的 `--plan` / `--suite`，`--config <file>` 须为不含 `..` 且无符号链接的绝对路径（详见 执行与安全（`references/execution-and-safety.md`））。
- `cases validate` 退出 `0` 即合法，返回用例键、双摘要与告警；非零退出按错误信息报告并停止。
- **模型选型不变量**：模型 ID 只能来自用户当轮指定、计划文件、用户预设或带 `--models` 的只读探测输出，严禁凭记忆编造。仅当计划或请求缺少目标、评判或所需模拟用户时，先查 `aw dev eval config show --json`，无可用预设再查 `aw dev eval drivers inspect --models --json` 并向用户确认方案。
- **持久写配置授权边界**：仅当用户明确要求保存、修改或删除预设时，才按 套件与计划契约（`references/suite-and-plan.md`）调用 `config set-*` / `unset`；单次运行评测缺预设时不得静默写入用户配置文件。
- 单独排查多平台物化、单 Skill 消融或可执行托管命令模板时，先查 `aw dev eval materialize --help`；要求 JSON 外壳 `schemaVersion: 2` 且 `status: "success"`。

## 3. 跑前 `--dry-run` 预演护栏与授权闸门（硬门槛）

启动 `run`、`regrade` 或 `compare`（含续跑）前，**必须先按同一条件执行对应的 `--dry-run --json`**。普通体检或预演均不隐式触发真实探针。

**向用户展示预演决策卡**

- 逐角色核对模型、推理档位、脱敏端点和共享配额。未设推理档位时提醒用户，正式运行将首次联网取价时提前说明。发现错配时说明影响，区分提醒和阻断。
- 直接消费 `--dry-run --json` 返回的单一事实源 `humanSummary`，用通俗中文向用户传达评测/重评/盲评范围、调用规模（`run` 注明单轮内工具调用可能触发多次底层请求，含模拟用户时单列模拟用户模型与最大额外调用次数；`regrade` 与 `compare` 注明复用冻结结果且不重跑被测模型）、真实外部副作用或档位错配/轨迹泄密提醒，以及阻断或需要确认的原因；不向用户倾倒原始 JSON 键名、内部 schema 名或空项列表，绝不读取或显示凭据值。

**结构化阻断与授权判定（依据 JSON 结构字段，不从自然语言 `humanSummary` 反推）**：
- **硬阻断**：若预演 JSON 存在 `warnings[].severity === "blocking"`、`targets[].isolation.blocked`、`judges[].blocked`、`userSimulator?.blocked` 或 `blockingReasons` 包含 `"emptyMatrix"`，属硬阻断——先报告阻断原因与修复选项并停止，不请求按原样直接开跑；
- **自动放行**：无硬阻断时，仅当**用户本人在当前轮直接明确请求执行**，且 `--dry-run --json` 返回 `canAutoAuthorizeForExplicitUserRequest: true` 时可直接继续；
- **显式确认**：其余情形（`canAutoAuthorizeForExplicitUserRequest` 为 `false`——含动态多轮/`simulated-user`、超额调用、外部副作用、轨迹摘要或共享认证等，或属于**上游工作流/其他 Skill 组合触发的执行请求**、用户未明示开跑，无论调用量多少均不算用户当轮直接明示执行），必须先展示上述预演决策卡并取得覆盖本次计划、副作用与风险的明确授权后才能正式运行。
- 隔离冲突、20 次安全离线重评/盲评门槛、受控模拟用户双闸门与非受限评判凭据风险见 执行与安全（`references/execution-and-safety.md`）。

**仅预演或未获正式执行授权前零写入**。多用例对照或正式消融获准后、开跑前，按 `references/suite-and-plan.md`「登记实验卡」将 `EXPERIMENT.md` 写入仓外或 Git 已忽略的专属实验目录。不得改动被测 Git 跟踪文件、写脏工作树或写入共享根目录。汇报先写白话名，内部 ID 只放括号，不用卡外代号。

## 4. 执行、报告与独立归因和决策复核边界

**巡检与恢复**。仅对后台运行的较长批次，在启动约 60–90 秒后按 `references/execution-and-safety.md` 第 3 节用 `status` 做首轮健康巡检并报进度。前台同步运行或批次已结束时直接核对终态，不为巡检额外等待。中断后按该节的 `--resume` 命令和恢复规则仅以原配置预演续跑。遇配置、隔离、安全或冻结条件阻断，保留错误码与恢复选项并停止。禁止自动重试、擅加 `--retry-errors`、`--allow-unrestricted-judge`、`--allow-partial` 或改动宿主目录和凭据。

**运行与重评**。从 JSON 和冻结证据报关键结果、运行目录、评分版本、生效评判器及真实副作用。说明共享宿主或非受限评判风险，单列未评分、出错和机械短路。分角色报运行期用量，分列被测现金与 API 等价估算，缺失标未知。常规成功结果不倾倒内部隔离/安全等级与错误码，仅在硬阻断、风险提醒或用户明确询问时附注。

按 `plan.metrics.primary` 先报主口径，默认全样本通过率（ITT），出错、超时和未评分均留在分母。并列完成率与另一种通过率，分母和多变体逐题对照见 `references/suite-and-plan.md`「主口径与逐题对照」。重评标明改判及依据。

**盲评**。交付对比目录、生效评判器、匿名结果与告警，列总对数、分出胜负、平局、位置偏差、出错和跳过对数，不套用通过率。用户明确要求揭晓前，查盲评报告必带 `--no-reveal`，直接取证只读匿名 `summary.json` 与 `comparison.json`。严禁读取来源映射（含 `reveal-map.json`）、推断或披露匿名候选来源。获准揭晓后才可按 `references/suite-and-plan.md` 做 `report --breakdown <dims>`，禁与 `--no-reveal` 同传。需要交互可视化且已安装时可用 `explain-clearly`，未揭盲只传匿名信息。

**先判用途，再给结论**。纯事实计数、`status`、`cases validate`、驱动排查和冒烟本身不触发独立复核。环境、工具、隔离或观测故障可当场排查。出现模糊语义失败、跨重评改判或相对基线回归，或准备作出以下任一结论（全绿与失败均适用），先按 `references/triage.md` 的独立性、意见复用与中性移交规则完成复核。

1. 裁决预注册门槛通过或失败。
2. 推荐合入、拒收或回退候选。
3. 建议追加一轮高成本或付费评测（冒烟除外）。
4. 据结果驱动修改生产 Skill、用例或 Oracle。

本会话已给过该结论或推荐，即使未参与设计也不能自审。无可用独立意见且无法隔离时，只报事实并标注 **尚未完成独立决策复核**，交用户拍板。每条归因标 `[实测]`、`[推断]` 或 `[未知]`。
