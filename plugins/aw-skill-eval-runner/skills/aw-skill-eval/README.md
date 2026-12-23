# AW Skill Eval

处理 `aw.eval-suite.v1` 套件校验、用户预设查看与管理、驱动/模型排查、插件消融物化、跑前 `--dry-run` 人话决策卡预演核算、经授权的跨宿主评测执行（含多轮分支与受控模拟用户）、离线重评、单/跨运行匿名盲评对比、结果解读与跑后异常归因。支持模型自动触发，也可显式调用 `$aw-skill-eval` 或 `/aw-skill-eval`。

## 适合使用

- 使用 `aw dev eval cases validate` 校验一个或多个 `aw.eval-suite.v1` 套件并查看机器告警（不启动模型）。
- 使用 `aw dev eval config show`（或按用户明确要求使用 `aw dev eval config set-target` / `aw dev eval config set-judge` / `aw dev eval config set-default-judge` / `aw dev eval config unset`）、`aw dev eval drivers inspect`、`aw dev eval doctor` 或 `aw dev eval materialize` 排查或管理用户预设、驱动凭据态、隔离等级、可用模型与单 Skill 消融物化。
- 先运行 `--dry-run --json` 获取人话预演决策卡与结构化授权结论，经确认后执行 `aw dev eval run` / `aw dev eval regrade` / `aw dev eval compare`，由 Agent 根据 JSON 说明结论与关键异常。已有结果可直接用 `aw dev eval report` 加 `--json` 复查，无需重跑。
- 对冻结运行产物中的未评分、出错、跨重评改判或相对基线回归做跑后分层归因（`triage`）。

## 不适合使用

- 编写、重构或只读评审生产 Skill 与 Eval 用例/Oracle 资产。
- 运行普通业务单测、集成测试或项目自有 `evals/` 目录离线单测。
- 验证评测 CLI 自身构建与仓库端到端运行面。

## 边界

- **入口分流与版本锁定**：优先通过 `aw dev eval` 调用同版锁定引擎；仅当环境不存在 `aw` 且任务不依赖 `materialize` 或 `aw-plugins` 变体时改用独立 `aw-skill-eval`。任一入口出错直接 fail-closed 停止，不换入口重试；缺少子命令时停止并提示升级 `aw`（无 AW 独立环境提示升级 `@lesliechan721/agent-skill-eval`）。
- **跑前预演、组合调用与写预设授权**：执行任何 `run`、`regrade` 或 `compare` 前必先运行 `--dry-run --json`，以 CLI `humanSummary` 通俗披露范围、规模与真实风险，同时以结构化阻断与授权字段把关；存在硬阻断先停下提示修正，含模拟用户动态多轮、上游工作流组合触发或非用户当轮直接明示开跑时无论调用量多少均须先展示预演决策卡并获明确授权。仅当用户明确要求保存、修改或删除预设时才写用户配置，绝不静默写盘。
- **匿名盲评不剧透边界**：`compare` 交付匿名统计（总对数、分出胜负对数、平局与位置偏差等），未获用户明确要求揭晓前严禁读取或剧透 `reveal-map.json`；未获揭晓要求时查询盲评报告必带 `--no-reveal`。
- **模型选型与独立归因**：模型 ID 只能来自用户当轮指定、计划文件、用户预设或带 `--models` 的只读探测实测结果，绝不编造；模糊语义失败、回归或将驱动生产 Skill 修改时须由未参与设计的干净隔离上下文完成独立 `triage`，否则必须显式标注“尚未独立归因”且不得据此改生产 Skill。
- **安全与失败处理**：不读取或打印凭据值；不自写替代校验脚本；失败不自动重试或绕过阻断；与宿主共享认证的驱动在严格隔离或同名冲突时直接阻断，用于评判时亦不具备免确认放行资格；未实证安全评判默认拒评，显式放行须披露沙箱临时凭据暴露风险，且只读探索评判模式与受控模拟用户必须满足强制安全约束（永不豁免）。
