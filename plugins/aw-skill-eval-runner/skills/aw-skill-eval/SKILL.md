---
name: aw-skill-eval
description: >-
  校验 aw.eval-suite.v1 套件、物化或排查 Eval 插件变体与单 Skill 消融、查看/管理 Skill Eval 预设或诊断评测驱动、执行跨宿主 Skill 评测/分档消融对照/离线重评/匿名盲评对比/结果解读，或对冻结评测异常归因时使用。不用于运行普通单元/集成测试或项目自有 evals 目录离线单测、验证评测 CLI 自身构建与运行面，也不用于编写、修改或只读评审 Skill 与 Eval 用例资产。
compatibility: 需要支持 aw.skill-eval.v6 的 aw（配套内置 @lesliechan721/agent-skill-eval >=0.1.0），或在无 AW 环境中独立安装 aw-skill-eval。
metadata:
  short-description: 校验套件、管理预设、预演与授权执行跨宿主 Skill Eval、离线重评、匿名盲评对比及异常归因
---

# AW Skill Eval

Skill Eval 工作流入口：负责 `aw.eval-suite.v1` 套件校验、驱动与用户预设查看/管理、跑前 `--dry-run` 预演决策卡与授权把关、跨宿主评测执行（`run` / `regrade` / `compare` / `report`）及冻结产物异常归因（`triage`）。底层 schema、告警检测、摘要计算、分档展开、预演核算与运行一律交给公开 CLI（优先 `aw dev eval`），不在对话或临时脚本中复制其实现。

评测与归因期间，被测 Skill 与用例文件保持只读；不为通过评测而修改用例、Oracle 或目标 Skill。

## 1. 按请求选择完成点

| 请求意图 | 核心动作与完成点 | 按需读取 |
| --- | --- | --- |
| 校验套件或排查字段/告警 | 运行 `aw dev eval cases validate`，交付用例键、双摘要与告警后结束；不启动模型 | 字段语义、分档、预设写入、消融与重评对齐读 套件与计划契约（`references/suite-and-plan.md`） |
| 查看/管理预设、排查驱动/模型或插件物化 | 运行 `aw dev eval config show`、`aw dev eval drivers inspect`（按需加 `--models`）、`aw dev eval doctor`、`aw dev eval materialize` 或经用户明确要求的 `config set-*` / `unset` 后结束 | 预设路径、模型发现、隔离与安全读 执行与安全（`references/execution-and-safety.md`）；预设写入骨架、分档展开与代理语法读 套件与计划契约（`references/suite-and-plan.md`） |
| 执行评测、按档消融对照、离线重评、匿名盲评对比 | 缺目标/评判/模拟用户时先查预设或探测模型确认 → 执行对应 `--dry-run --json` → 按授权门槛确认 → 运行 `run` / `regrade` / `compare` → 异常时按需 `triage` | 执行与安全（`references/execution-and-safety.md`）；计划、分档、多轮与模拟用户、`regrade` 与 `compare` 单/跨运行规则读 套件与计划契约（`references/suite-and-plan.md`）；需要跑后归因时读 跑后异常归因（`references/triage.md`） |
| 解读已有结果或归因异常 | 用 `report` 读取冻结结果，盲评遵守第 4 节。环境/工具/隔离/观测故障当场查冻结产物；模糊语义失败、回归或将驱动生产 Skill 修改时按下方独立归因边界处理 | 跑后异常归因（`references/triage.md`） |

已有冻结 `<runDir>` 时直接复用，不重复运行被测 Agent；改评判标准优先走 `regrade`，盲审两组冻结输出优劣优先走 `compare`。

## 2. 权威公开命令、入口分流与选型不变量

**入口二元分流规则**：
- 优先执行 `aw dev eval ...`（同版锁定 Eval 引擎并绑定当前 `aw`）。
- 仅当环境不存在 `aw` 命令、且任务不依赖 `materialize` 或 `aw-plugins` 变体时，改用独立 `aw-skill-eval ...`；涉及物化或 `aw-plugins` 变体却缺少 `aw` 时，直接报告缺失前置条件并停止。
- 任一入口返回校验、参数或执行错误时按报错信息处置，**绝不换另一 CLI 入口重试、绕过拒绝或手写回退脚本**（调用方自身传错参数如相对 `--config` 路径可按报错修正后同入口重调；套件、配置或环境失败须 fail-closed 停止）；若当前 `aw` 缺少下列子命令，停止并提示升级 `aw`（无 AW 独立环境则提示升级 `@lesliechan721/agent-skill-eval`）。

始终通过公开 CLI 获取机器事实，绝不自写离线校验脚本或手工计算摘要：

```bash
aw dev eval version --json
aw dev eval cases validate <suite.json...> --json
aw dev eval config show [--config <file>] [--no-config] --json
aw dev eval drivers inspect [driver[/preset][:model[@effort]]] [--models] [--acp-command <arg>...] --json
aw dev eval doctor [--models] [--config <file>] [--no-config] --json
aw dev eval run --plan <plan.json> [--suite <file>...] [--target <preset>...] [--tier <tier>] [--judge <spec-or-preset>] [--user-simulator <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json
aw dev eval run --plan <plan.json> --out <new-run-dir> [--suite <file>...] [--target <preset>...] [--tier <tier>] [--judge <spec-or-preset>] [--user-simulator <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--grade-id <id>] [--allow-unrestricted-judge] --json
aw dev eval regrade <run-dir> [--suite <updated.json>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-partial] [--allow-unrestricted-judge] --dry-run --json
aw dev eval regrade <run-dir> [--suite <updated.json>...] [--grade-id <id>] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-partial] [--allow-unrestricted-judge] [--compare-grade <base-id>] --json
aw dev eval compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] [--case <key>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json
aw dev eval compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] [--case <key>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] --json
aw dev eval compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] [--case <key>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json
aw dev eval compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] --out <new-dir> [--case <key>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] --json
aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --json
aw dev eval report <run-dir> --compare <id> --no-reveal --json
aw dev eval report <cmp-dir> --no-reveal --json
aw dev eval materialize --help
```

- **`--config <file>` 路径约束**：区别于接受相对路径的 `--plan` / `--suite`，`--config <file>` 须为不含 `..` 且无符号链接的绝对路径（详见 执行与安全（`references/execution-and-safety.md`））。
- `cases validate` 退出 `0` 即合法，返回用例键、双摘要与告警；非零退出按错误信息报告并停止。
- **模型选型不变量**：模型 ID 只能来自用户当轮指定、计划文件、用户预设或带 `--models` 的只读探测输出，严禁凭记忆编造。仅当计划或请求缺少目标或评判时，先查 `aw dev eval config show --json`，无可用预设再查 `aw dev eval drivers inspect --models --json` 并向用户确认方案。
- **持久写配置授权边界**：仅当用户明确要求保存、修改或删除预设时，才按 套件与计划契约（`references/suite-and-plan.md`）调用 `config set-*` / `unset`；单次运行评测缺预设时不得静默写入用户配置文件。
- 单独排查多平台物化、单 Skill 消融或可执行托管命令模板时，先查 `aw dev eval materialize --help`；要求 JSON 外壳 `schemaVersion: 2` 且 `status: "success"`。

## 3. 跑前 `--dry-run` 预演护栏与授权闸门（硬门槛）

启动任何 `run`、`regrade` 或 `compare` 前，**必须先运行对应的 `--dry-run --json`**，不在对话中手算调用量或手工扫描 JSON。

**向用户展示预演决策卡**：
- 直接消费 `--dry-run --json` 返回的单一事实源 `humanSummary`，用通俗中文向用户传达评测/重评/盲评范围、调用规模（`run` 注明单轮内工具调用可能触发多次底层请求，含模拟用户时单列模拟用户模型与最大额外调用次数；`regrade` 与 `compare` 注明复用冻结结果且不重跑被测模型）、真实外部副作用或档位错配/轨迹泄密提醒，以及阻断或需要确认的原因；不向用户倾倒原始 JSON 键名、内部 schema 名或空项列表，绝不读取或显示凭据值。

**结构化阻断与授权判定（依据 JSON 结构字段，不从自然语言 `humanSummary` 反推）**：
- **硬阻断**：若预演 JSON 存在 `warnings[].severity === "blocking"`、`targets[].isolation.blocked`、`judges[].blocked`、`userSimulator?.blocked` 或 `blockingReasons` 包含 `"emptyMatrix"`，属硬阻断——先报告阻断原因与修复选项并停止，不请求按原样直接开跑；
- **自动放行**：无硬阻断时，仅当**用户本人在当前轮直接明确请求执行**，且 `--dry-run --json` 返回 `canAutoAuthorizeForExplicitUserRequest: true` 时可直接继续；
- **显式确认**：其余情形（`canAutoAuthorizeForExplicitUserRequest` 为 `false`——含动态多轮/`simulated-user`、超额调用、外部副作用、轨迹摘要或共享认证等，或属于**上游工作流/其他 Skill 组合触发的执行请求**、用户未明示开跑，无论调用量多少均不算用户当轮直接明示执行），必须先展示上述预演决策卡并取得覆盖本次计划、副作用与风险的明确授权后才能正式运行。
- 隔离冲突、20 次安全离线重评/盲评门槛、受控模拟用户双闸门与非受限评判凭据风险见 执行与安全（`references/execution-and-safety.md`）。

## 4. 执行、报告与跑后异常归因（`triage`）

- **不自动重试、不绕过拒绝**：命中配置损坏/敏感拦截、未知预设/档位、宿主隔离冲突、消融校验失败、评判或模拟用户安全不足、或冻结执行条件变更等阻断时，保留原始错误码与恢复选项并停止，严禁擅自追加 `--allow-unrestricted-judge`、`--allow-partial` 或改动用户宿主目录/凭据。
- **先讲结论和关键异常**。读取 `run`、`regrade`、`compare` 或 `report` 的 `--json` 输出，结合冻结证据，用用户能理解的话说明结果、哪些用例影响判断、原因与尚不确定之处。需要交互式可视化且当前环境已安装时，可按需借助 `explain-clearly`，盲评只传匿名信息。
- **运行与重评**。给出运行目录、评判版本、生效评判器、各组合有效通过率和实际外部副作用。单列未评分、出错、机械短路数量及共享宿主机或非受限评判提醒，未评分和出错不计入通过率分母。重评时指出相对基线的改判及依据。仅在报告硬阻断故障或用户明确询问时附公开隔离或安全等级、错误码。
- **盲评交付与不剧透纪律**。未获用户明确要求揭晓前，严禁读取 `reveal-map.json`、推断或披露匿名候选与变体、目标、运行来源的对应关系。`compare` 自身仅输出匿名统计；未获揭晓要求时，查询盲评报告必带 `--no-reveal`（单运行用 `report <run-dir> --compare <id> --no-reveal --json`，跨运行用 `report <cmp-dir> --no-reveal --json`，仅用户明确要求揭晓后才省略 `--no-reveal`）。直接查证只读匿名 `summary.json` 和 `comparison.json`。交付对比目录、生效评判器、匿名结论和告警，说明总对数、分出胜负、平局、位置偏差、出错与跳过对数，不套用通过率。
- **跑后 `triage` 与独立归因边界**：
  - 环境、工具、隔离或观测故障（如超时、隔离冲突、观测缺口、脱敏评判报错）允许当场诊断交付；仅含预期的无 Skill / 消融基线失败且不修改生产 Skill 时可直接交付。
  - 若出现模糊语义失败、跨重评改判、相对基线回归或结果将驱动生产 Skill 修改，须由**独立上下文**（未参与本次被测 Skill 或 Oracle 设计、且未接收作者预设结论）读取 跑后异常归因（`references/triage.md`）完成独立归因：当前上下文满足该条件时可直接执行；否则须另启干净隔离上下文，仅传客观路径与冻结证据，不传作者预设结论。
  - 若当前上下文不满足上述独立条件且无法另启干净隔离上下文，交付结果**必须显式标注“尚未独立归因”**，且任何消费者在完成独立归因前不得据此修改生产 Skill。
