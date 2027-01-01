---
name: aw-skill-eval
description: >-
  校验 aw.eval-suite.v1 套件、物化或排查 Eval 插件变体与单 Skill 消融、查改 Skill Eval 预设与互评组合、跨批对账或诊断评测驱动、执行或续跑跨宿主 Skill 评测、分档消融对照、离线重评、匿名盲评与安全清理缓存，查询评测进度与费用，或解读冻结结果、归因异常与复核评测决策时使用。不用于运行普通单元/集成测试或项目自有 evals 目录离线单测、验证评测 CLI 自身构建与运行面，也不用于编写、修改或只读评审 Skill 与 Eval 用例资产。
compatibility: 需要支持 aw.skill-eval.v11 的 aw（配套内置 @lesliechan721/agent-skill-eval >=0.1.0），或在无 AW 环境中独立安装支持 aw.eval-cli.v8 的 aw-skill-eval。
metadata:
  short-description: 预演、执行与续跑 Skill Eval，查评测进度与费用，离线重评、匿名盲评、异常归因与决策复核
---

# AW Skill Eval

套件校验、摘要、预演核算、执行、清理与统计一律走公开 CLI，不在对话或临时脚本中复制实现。评测与归因期间只读被测 Skill、套件、用例和 Oracle。

## 1. 按请求选择完成点

| 用户要什么 | 做到哪里停 | 按需读取 |
| --- | --- | --- |
| 校验套件 | 用 `aw dev eval cases validate` 交付用例键、双摘要与告警，不启动模型 | 套件字段、告警与写预设读 `references/suite-and-plan.md` |
| 查改预设、驱动、定价、物化或清理缓存 | 默认只读核查。用户明确发起真实工具冒烟才用 `doctor --probe <spec-or-preset>`；清理过期缓存先用 `runs clean --dry-run` 预演并等确认 | 更改预设或互评组合读 `references/suite-and-plan.md`。探测、隔离、缓存清理与副作用读 `references/execution-and-safety.md` |
| 查进度或解读结果 | 只查进度用 `status`，已有结果用 `report`，跨批对账用 `reconcile`，盲评先看第 4 节。只报事实到此结束 | 进度口径读 `references/execution-and-safety.md`，统计/重评/盲评对照读 `references/analysis-and-comparison.md`，异常归因或决策复核按第 4 节分流 |
| 运行、续跑、重评或盲评 | 已有冻结输出可用时，改判据走 `regrade`，比较两组输出走 `compare`，均不重跑被测模型。先完成选型与预演并按第 3 节授权 | 计划、预设、分档与双目标选型读 `references/suite-and-plan.md`，重评与盲评对齐读 `references/analysis-and-comparison.md`，巡检、恢复与安全读 `references/execution-and-safety.md` |

## 2. 权威公开命令、入口分流与选型不变量

**入口二元分流规则**：
- 优先执行 `aw dev eval ...`（同版锁定 Eval 引擎并绑定当前 `aw`）。
- 仅当环境不存在 `aw` 命令、且任务不依赖 `materialize` 或 `aw-plugins` 变体时，改用独立 `aw-skill-eval ...`；涉及物化或 `aw-plugins` 变体却缺少 `aw` 时，直接报告缺失前置条件并停止。
- 任一入口返回校验、参数或执行错误时按报错信息处置，**绝不换另一 CLI 入口重试、绕过拒绝或手写回退脚本**（调用方自身传错参数如相对 `--config` 路径可按报错修正后同入口重调；套件、配置或环境失败须 fail-closed 停止）；若当前 `aw` 缺少下列子命令，停止并提示升级 `aw`（无 AW 独立环境提示升级 `@lesliechan721/agent-skill-eval`）。

高频常用命令如下（正式 `run` 与跨运行 `compare` 省略 `--out` 时默认写入仓外缓存目录；低频覆盖项与 `config set-*` / `unset` 按需查对应子命令 `--help` 或参考文档）。真实工具探针与手动同步定价仅按用户明确要求执行；正式清理缓存须先 `--dry-run` 汇报待删清单并获当轮确认后才可去掉 `--dry-run`。

```bash
aw dev eval cases validate <suite.json...> --json
aw dev eval config show --json
aw dev eval drivers inspect [--models] --json
aw dev eval doctor [--models] --json
aw dev eval status <dir> --json
aw dev eval runs clean [--older-than <duration>] [--root <abs-dir>] --dry-run --json
aw dev eval run --plan - [--plan-base-dir <dir>] [--profile <name>] --dry-run --json
aw dev eval run --plan <plan.json> [--out <new-dir>] [--target <preset>] [--judge <spec-or-preset>] [--dry-run] --json
aw dev eval run --resume <run-dir> [--retry-errors] --dry-run --json
aw dev eval regrade <run-dir> [--judge <spec-or-preset>] [--compare-grade <base-id>] [--dry-run] --json
aw dev eval compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] [--judge <spec-or-preset>] [--dry-run] --json
aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --json
aw dev eval report <run-dir> --compare <id> --no-reveal --json
aw dev eval reconcile --plan <plan.json> --run <dir-a> [--run <dir-b>...] --json
```

- **`--config <file>` 路径约束**：区别于接受相对路径的 `--plan` / `--suite`，`--config <file>` 须为不含 `..` 且无符号链接的绝对路径（详见 `references/execution-and-safety.md`）。
- **选型与保存**。模型 ID 只取当轮指定、计划、预设或只读探测结果。角色未锁定先查预设，缺可用项再查 `drivers inspect --models`。按 `references/suite-and-plan.md` 选档、核对配对，以无盘草案合并预演，不单独暂停选型。双目标始终用一份计划。
- 仅用户明确授权保存、修改或删除时才用 `config set-*` / `unset`。保存互评用 `config set-profile`，先读 `references/suite-and-plan.md`。同意运行不授权写预设或改默认裁判。
- 单独排查多平台物化、单 Skill 消融或可执行托管命令模板时，先查 `aw dev eval materialize --help`；要求 JSON 外壳 `schemaVersion: 2` 且 `status: "success"`。

## 3. 跑前 `--dry-run` 合一拍板卡与授权闸门（硬门槛）

启动 `run`、`regrade` 或 `compare`（含续跑与已批包络内的每一步）前，**必须先按同一条件执行对应的 `--dry-run --json`**。普通体检或预演均不隐式触发真实探针。

**一屏白话拍板卡**（据 `humanSummary` 与 `estimate` 白话呈现，不倾倒原始键名或空项；用户说“看用例”先展开明细并保持零执行）：
- **范围与上限**：假设、分步及累计调用上限（`regrade`/`compare` 注明不重跑被测；模拟用户单列模型与最大额外次数）、各角色模型/推理档位/脱敏端点/配对与自评重叠，以及耗时和 API 等价/实报现金参考区间（缺数据标未知，估算非硬上限）。
- **过线或探索声明**：新运行列冒烟通过率与各格预期加载；另列正式过线/合入门槛（主口径、阈值、高影响零退化）或明示纯探索（不可签发过线/合入）。
- **风险与独立勾选**：列首次联网取价、具体副作用与阻断；非受限裁判按 `references/execution-and-safety.md` 单列凭据风险勾选；按需独立勾选修题复验余量（至多 1 次离线重评 + 1 次受影响失败题定向冒烟，默认 0，细则见 `references/triage.md`）。
- **新运行额外项**：仅新运行选型补充与首次无预设保存提示见 `references/suite-and-plan.md`（纯 `regrade`/`compare` 无需读取）。

**结构化阻断与授权判定（严格依据 JSON 字段，不从自然语言 `humanSummary` 反推）**：
- **硬阻断**：存在 `warnings[].severity === "blocking"`、`targets[].isolation.blocked`、`judges[].blocked`、`userSimulator?.blocked` 或 `blockingReasons` 包含 `"emptyMatrix"` 时，先报告阻断原因与修复选项并停止，不请求按原样开跑。
- **自动放行**：无硬阻断时，仅当同时满足全部 3 项才可直接执行：① 机器返回 `canAutoAuthorizeForExplicitUserRequest === true`；② 用户本人在当前轮直接明示执行；③ 全部活跃角色及单评/互评配对均来自用户指定、既定计划或默认预设自动展开（Agent 临场代选预设或评判策略，或触发 `unconfiguredRoleSelection` 时均暂停待批）。
- **显式确认与预算包络**：其余情形（含 `canAutoAuthorizeForExplicitUserRequest === false`、Agent 临场拟定角色、动态多轮、外部副作用、或上游工作流/其他 Skill 组合触发）一律先展示拍板卡并取得当轮明确授权。
  - **承接上游预算包络**：仅承接本会话已展示预演卡并获当轮明确批准的步骤。上游泛泛任务指令不算授权。逐步预演核对累计上限、阻断和新增共享隔离风险。出现未披露的 `sideEffects`、`extraArgs`、`--include-trajectory`、`--allow-unrestricted-judge` 或 `--allow-partial` 时停回用户。
- **冒烟后直推**。仅已批包络内、冒烟达到预注册通过率且各变体与用例满足预期加载行为时，才直推后续预注册批次。按 `references/execution-and-safety.md` 核验加载。未达标、连续错误或拟超包络时熔断，按 `references/triage.md` 独立复核并核对剩余授权。

**零写盘与中性留存边界**：预演不落盘。未经授权不写入。正式执行默认在对话输出紧凑摘要（或写入调用方指定路径），仅多批正式消融或用户明确要求留档时按 `references/suite-and-plan.md` 落极简实验卡 `EXPERIMENT.md`（仓外或 Git 已忽略专属目录）。不得改动被测 Git 跟踪文件、写脏工作树或写入共享根目录。

## 4. 执行、报告、白话自包含与独立复核边界

**巡检与恢复**。后台长批先等完成通知，查进度、恢复与清理按 `references/execution-and-safety.md` 第 3 节。前台同步或已结束直接核终态。遇阻断报告可得的错误码、退出码、已分配目录与恢复选项并停止。禁止自动重试、改宿主目录或凭据、擅加 `--retry-errors` / `--allow-unrestricted-judge` / `--allow-partial`。

**跑后白话自包含（单条回复自足）**。凡跑后汇报、异常归因或需要用户拍板下一步时，本条回复内**首次出现任何变体、用例或批次代号一律写成 `白话含义（内部代号）`**（默认用户已忘前文），先用人话讲清“测了什么 → 结果如何 → 选下一步会改变什么”。未完成独立决策复核时只报事实，严禁越权推荐合入或过线。

**运行与重评**。按 `references/analysis-and-comparison.md` 分变体报候选成绩、基线差值、异常与用量。跨批或穿插改稿时按该文判断是否附全景账。常规成功结果省略内部安全等级与错误码，阻断、风险提醒或用户询问时再附。

**盲评与揭晓授权闭合**。交付对比目录、生效评判器、匿名结果与告警（列总对数、分出胜负、平局、位置偏差、出错与跳过，不套用通过率）。未获揭晓授权前，查盲评报告必带 `--no-reveal`，直接取证只读匿名 `summary.json` 与 `comparison.json`，严禁读取 `reveal-map.json`、穿透源 Trial、推断或披露归属、附来源全景账，亦不得提前发起过线或合入复核。仅以下两种情形视同已获揭晓授权：① 用户当轮明确要求揭晓；② 跑前拍板卡**显式写明“纯盲评判完毕后自动揭盲送独立复核”**并已获用户当轮明确批准。获准揭晓后按 `references/analysis-and-comparison.md` 使用 `report --breakdown <dims>`（禁与 `--no-reveal` 同传）。

**先判用途，再给结论**。纯事实计数、`status`、`cases validate`、驱动排查和冒烟本身不触发独立复核；环境、工具、隔离或观测故障可当场排查。出现模糊语义失败、跨重评改判、相对基线回归或高影响持续失败，或准备作出以下任一结论（全绿与失败均适用），先按 `references/triage.md` 完成独立复核：
1. 裁决预注册门槛通过或失败；
2. 推荐合入、拒收或回退候选；
3. 建议追加一轮高成本或付费评测（冒烟除外）或突破已批包络追加付费轮次；
4. 据结果驱动修改生产 Skill、用例或 Oracle。

参与设计或本会话已给过该结论/推荐均不能自审；无可用独立复核时只报事实并标注 **尚未完成独立决策复核**，严禁据此修改生产资产，由用户拍板。每条归因标 `[实测]`、`[推断]` 或 `[未知]`。
