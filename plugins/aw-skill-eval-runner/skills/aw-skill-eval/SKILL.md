---
name: aw-skill-eval
description: >-
  校验 aw.eval-suite.v1 套件、物化或排查 Eval 插件变体与单 Skill 消融、查看/管理 Skill Eval 预设或诊断评测驱动、执行或续跑跨宿主 Skill 评测、分档消融对照、离线重评、匿名盲评与安全清理缓存，查询评测进度与费用，或解读冻结结果、归因异常与复核评测决策时使用。不用于运行普通单元/集成测试或项目自有 evals 目录离线单测、验证评测 CLI 自身构建与运行面，也不用于编写、修改或只读评审 Skill 与 Eval 用例资产。
compatibility: 需要支持 aw.skill-eval.v10 的 aw（配套内置 @lesliechan721/agent-skill-eval >=0.1.0），或在无 AW 环境中独立安装支持 aw.eval-cli.v7 的 aw-skill-eval。
metadata:
  short-description: 预演、执行与续跑 Skill Eval，查评测进度与费用，离线重评、匿名盲评、异常归因与决策复核
---

# AW Skill Eval

套件校验、摘要、预演核算、执行、清理与统计一律走公开 CLI，不在对话或临时脚本中复制实现。评测与归因期间只读被测 Skill、用例和 Oracle。

## 1. 按请求选择完成点

| 用户要什么 | 做到哪里停 | 按需读取 |
| --- | --- | --- |
| 校验套件 | 用 `aw dev eval cases validate` 交付用例键、双摘要与告警，不启动模型 | 套件字段、告警与写预设读 `references/suite-and-plan.md` |
| 查预设、驱动、定价、物化或清理缓存 | 默认只读核查。用户明确发起真实工具冒烟才用 `doctor --probe <spec-or-preset>`；清理过期缓存先用 `runs clean --dry-run` 预演 | 探测、隔离、缓存清理与副作用读 `references/execution-and-safety.md` |
| 查进度或解读结果 | 只查进度用 `status`，已有结果用 `report`，盲评先看第 4 节。只报事实到此结束 | 进度口径读 `references/execution-and-safety.md`，统计/重评/盲评对照读 `references/analysis-and-comparison.md`，异常归因或决策复核按第 4 节分流 |
| 运行、续跑、重评或盲评 | 已有冻结输出可用时，改判据走 `regrade`，比较两组输出走 `compare`，均不重跑被测模型。先完成选型与预演并按第 3 节授权 | 计划、预设、分档与双目标选型读 `references/suite-and-plan.md`，重评与盲评对齐读 `references/analysis-and-comparison.md`，巡检、恢复与安全读 `references/execution-and-safety.md` |

## 2. 权威公开命令、入口分流与选型不变量

**入口二元分流规则**：
- 优先执行 `aw dev eval ...`（同版锁定 Eval 引擎并绑定当前 `aw`）。
- 仅当环境不存在 `aw` 命令、且任务不依赖 `materialize` 或 `aw-plugins` 变体时，改用独立 `aw-skill-eval ...`；涉及物化或 `aw-plugins` 变体却缺少 `aw` 时，直接报告缺失前置条件并停止。
- 任一入口返回校验、参数或执行错误时按报错信息处置，**绝不换另一 CLI 入口重试、绕过拒绝或手写回退脚本**（调用方自身传错参数如相对 `--config` 路径可按报错修正后同入口重调；套件、配置或环境失败须 fail-closed 停止）；若当前 `aw` 缺少下列子命令，停止并提示升级 `aw`（无 AW 独立环境提示升级 `@lesliechan721/agent-skill-eval`）。

常用命令如下（正式 `run` 与跨运行 `compare` 省略 `--out` 时默认写入仓外缓存目录；无盘草案预演经 stdin 传入计划 JSON；完整参数见对应子命令 `--help`）。真实工具探针、手动同步定价与正式清理仅按用户明确要求执行。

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
aw dev eval runs clean [--older-than <duration>] [--root <abs-dir>] [--dry-run] --json
aw dev eval run --plan - [--plan-base-dir <dir>] [--suite <file>...] [--target <preset>...] [--tier <tier>] [--judge <spec-or-preset>] [--user-simulator <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--grade-id <id>] [--allow-partial] [--allow-unrestricted-judge] [--no-pricing-fetch] --dry-run --json
aw dev eval run --plan <plan.json> [--out <new-dir>] [--suite <file>...] [--target <preset>...] [--tier <tier>] [--judge <spec-or-preset>] [--user-simulator <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--grade-id <id>] [--allow-partial] [--allow-unrestricted-judge] [--no-pricing-fetch] [--dry-run] --json
aw dev eval regrade <run-dir> [--suite <updated.json>...] [--grade-id <id>] [--judge <spec-or-preset>] [--concurrency <n>] [--config <file>] [--no-config] [--strict-isolation] [--allow-partial] [--allow-unrestricted-judge] [--compare-grade <base-id>] [--dry-run] --json
aw dev eval compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] [--case <key>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--concurrency <n>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--dry-run] --json
aw dev eval compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] [--out <new-dir>] [--case <key>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--concurrency <n>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--dry-run] --json
aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --json
aw dev eval report <run-dir> --compare <id> [--no-reveal] --json
aw dev eval report <cmp-dir> --no-reveal --json
aw dev eval report <cmp-dir> --json
aw dev eval materialize --help
```

- **`--config <file>` 路径约束**：区别于接受相对路径的 `--plan` / `--suite`，`--config <file>` 须为不含 `..` 且无符号链接的绝对路径（详见 `references/execution-and-safety.md`）。
- **合并选型核对与无盘草案预演**：模型 ID 只能来自用户当轮指定、计划文件、用户预设或带 `--models` 的只读探测输出，严禁凭记忆编造。计划或请求缺少锁定的目标、评判或模拟用户时，先只读查 `aw dev eval config show --json`，无可用预设再查 `aw dev eval drivers inspect --models --json`；随后直接构造内存计划草案，通过标准输入执行 `aw dev eval run --plan - --plan-base-dir <dir> --dry-run --json` 完成零落盘预演，与角色选型合并呈一屏白话拍板卡（不为角色选型单独暂停一次）。
  - **双目标始终用一份计划，严禁拆两套互评**。优先选第 3 家严格安全的评判器。只有两家时，跨目标排名或仅一方可安全评判，用单一高档 `grader.defaultJudge`，披露自评重叠。要零自评地对照同目标变体或分别过线，且双方都有合格高档评判器，用 `targets[].judge` 交叉互评，披露评分尺度不同、不可直接跨目标排名。非受限驱动须无 `readonly-agent` 且获批 `--allow-unrestricted-judge`。按 `references/suite-and-plan.md` 核实实际分配，跑后按 `references/analysis-and-comparison.md` 核算同目录复核。
- **持久写配置授权边界**：仅当用户明确要求保存、修改或删除预设时，才按 `references/suite-and-plan.md` 调用 `config set-*` / `unset`；单次运行评测缺预设时不得静默写入用户配置文件或私改 `defaultJudge`。
- 单独排查多平台物化、单 Skill 消融或可执行托管命令模板时，先查 `aw dev eval materialize --help`；要求 JSON 外壳 `schemaVersion: 2` 且 `status: "success"`。

## 3. 跑前 `--dry-run` 合一拍板卡与授权闸门（硬门槛）

启动 `run`、`regrade` 或 `compare`（含续跑与已批包络内的每一步）前，**必须先按同一条件执行对应的 `--dry-run --json`**。普通体检或预演均不隐式触发真实探针。

**一屏白话拍板卡**

- 逐角色核对模型、推理档位、脱敏端点、共享配额与能力状态（`pending-materialization` 诚实标“待物化确认”，未设档位或正式运行将首次联网取价时提前说明）。
- 基于 `--dry-run --json` 的 `humanSummary` 与 `estimate` 呈一屏白话拍板卡，覆盖范围与分步调用上限（`regrade`/`compare` 注明不重跑被测，含模拟用户单列模型与最大额外次数）、耗时与 API 等价/现金参考（样本不足标未知且非硬上限）、真实副作用、模型重叠与阻断原因；不倾倒原始 JSON 键名、内部 schema 名或空数组，绝不读取或显示凭据值。
- 支持用户在拍板前说“看用例”展开逐题与矩阵明细，展开期间保持零模型执行并继续等待批准。
- **可选保存预设勾选**：仅当本会话首次拍板、`configLoaded.exists === false` 且 `configLoaded.source !== "disabled"`，并且为 `mode === "run"`（或已查 `config show` 确认 `exists === false`）时，在卡尾附 1 句独立勾选（如“当前无本机预设，如需保存为具名预设请单独说明”）。严禁从“同意运行”推断保存预设，严禁私改 `defaultJudge`，用户拒绝后同会话不再复问。

**结构化阻断与授权判定（严格依据 JSON 字段，不从自然语言 `humanSummary` 反推）**：
- **硬阻断**：存在 `warnings[].severity === "blocking"`、`targets[].isolation.blocked`、`judges[].blocked`、`userSimulator?.blocked` 或 `blockingReasons` 包含 `"emptyMatrix"` 时，先报告阻断原因与修复选项并停止，不请求按原样开跑。
- **自动放行**：无硬阻断时，仅当同时满足全部 3 项才可直接执行：① 机器返回 `canAutoAuthorizeForExplicitUserRequest === true`；② 用户本人在当前轮直接明示执行；③ 全部活跃角色及单评/互评配对均来自用户指定、既定计划或默认预设自动展开（Agent 临场代选预设或评判策略，或触发 `unconfiguredRoleSelection` 时均暂停待批）。
- **显式确认与预算包络**：其余情形（含 `canAutoAuthorizeForExplicitUserRequest === false`、Agent 临场拟定角色、动态多轮、外部副作用、或上游工作流/其他 Skill 组合触发）一律先展示拍板卡并取得当轮明确授权。
  - **承接上游预算包络**：仅当本会话已向用户展示 `--dry-run` 拍板卡并获当轮明确批准（上游泛泛任务指令不算，严守组合调用显式授权红线）才构成有效包络；包络内各预注册步执行前仍须跑 `--dry-run --json` 核验零 `blocking`、无新 `hostSharedIsolation`、无未披露 `sideEffects`/`extraArgs`/`--include-trajectory`/`--allow-unrestricted-judge`/`--allow-partial` 且累计调用轮数不超批准上限。
  - **冒烟后直推条件**：已批包络内冒烟完成后，仅当**冒烟通过率达到拍板卡预注册阈值且目标 `skill_load > 0`（核对 `report --json` 的 `trials[].meta.loadedSkills`，旧存档缺省改查轨迹）** 时才自动推进后续预注册批次；未达标、遇连续错误或拟突破包络追加付费轮次一律熔断停下，按 `references/triage.md` 独立复核，修正与再验证须重新拍板。
- 隔离冲突、20 次安全离线重评/盲评门槛、受控模拟用户双闸门与非受限评判凭据风险见 `references/execution-and-safety.md`。

**零写盘与中性留存边界**：仅预演或未获正式执行授权前零写入；正式执行默认在对话输出紧凑摘要（或写入调用方指定路径），仅多批正式消融或用户明确要求留档时按 `references/suite-and-plan.md` 落极简实验卡 `EXPERIMENT.md`（仓外或 Git 已忽略专属目录）。不得改动被测 Git 跟踪文件、写脏工作树或写入共享根目录。

## 4. 执行、报告、白话自包含与独立复核边界

**巡检、恢复与清理**。后台运行的较长批次优先等待宿主进程结束通知；仅在无完成通知宿主、用户询问或运行数分钟后，按 `references/execution-and-safety.md` 第 3 节用 `status` 查已确认属于本批次的正式目录（`elapsedMs` 仅计活跃执行分段，不含续跑间人工停顿；物化期 `.stage-*` 勿调 `status`）。前台同步或已结束直接核终态。中断后按该节仅以原配置预演续跑；遇阻断保留错误码、已分配的 `outputDir` 与恢复选项并停止，禁止自动重试、擅加 `--retry-errors` / `--allow-unrestricted-judge` / `--allow-partial` 或改动宿主目录与凭据。仓外默认缓存过期后按 `references/execution-and-safety.md` 用 `runs clean` 预演并经确认安全清理。

**跑后白话自包含（单条回复自足）**。凡跑后汇报、异常归因或需要用户拍板下一步时，本条回复内**首次出现任何变体、用例或批次代号一律写成 `白话含义（内部代号）`**（默认用户已忘前文），先用人话讲清“测了什么 → 结果如何 → 选下一步会改变什么”。未完成独立决策复核时只报事实，严禁越权推荐合入或过线。

**运行与重评**。从 JSON 与冻结证据报关键结果、运行目录、评分版本、生效评判器及真实副作用，单列未评分、出错和机械短路；分角色报运行期用量，分列被测实报现金与 API 等价估算，缺失标未知。按 `plan.metrics.primary` 先报主口径（默认全样本通过率 ITT，出错、超时和未评分均留在分母），并列完成率、有效通过率与多变体逐题基线对照；跨评分版本重评直接核对 `report --compare-grade --json` 的 `flips` 翻判明细（详见 `references/analysis-and-comparison.md`）。常规成功结果不倾倒内部隔离/安全等级与错误码，仅在硬阻断、风险提醒或用户询问时附注。

**盲评与揭晓授权闭合**。交付对比目录、生效评判器、匿名结果与告警（列总对数、分出胜负、平局、位置偏差、出错与跳过，不套用通过率）。未获揭晓授权前，查盲评报告必带 `--no-reveal`，直接取证只读匿名 `summary.json` 与 `comparison.json`，严禁读取 `reveal-map.json`、推断或披露来源，亦不得提前发起过线或合入复核。仅以下两种情形视同已获揭晓授权：① 用户当轮明确要求揭晓；② 跑前拍板卡**显式写明“纯盲评判完毕后自动揭盲送独立复核”**并已获用户当轮明确批准。获准揭晓后按 `references/analysis-and-comparison.md` 使用 `report --breakdown <dims>`（禁与 `--no-reveal` 同传）。

**先判用途，再给结论**。纯事实计数、`status`、`cases validate`、驱动排查和冒烟本身不触发独立复核；环境、工具、隔离或观测故障可当场排查。出现模糊语义失败、跨重评改判或相对基线回归，或准备作出以下任一结论（全绿与失败均适用），先按 `references/triage.md` 完成独立复核：
1. 裁决预注册门槛通过或失败；
2. 推荐合入、拒收或回退候选；
3. 建议追加一轮高成本或付费评测（冒烟除外）或突破已批包络追加付费轮次；
4. 据结果驱动修改生产 Skill、用例或 Oracle。

参与设计或本会话已给过该结论/推荐均不能自审；无可用独立复核时只报事实并标注 **尚未完成独立决策复核**，严禁据此修改生产资产，由用户拍板。每条归因标 `[实测]`、`[推断]` 或 `[未知]`。
