# AW Skill Eval

处理 `aw.eval-suite.v1` 套件校验、用户预设与驱动/模型排查、插件消融物化、跑前 `--dry-run` 预演核算、经授权的跨宿主评测执行、离线重评、静态 HTML 对比报告与跑后异常归因。支持模型自动触发，也可显式调用 `$aw-skill-eval` 或 `/aw-skill-eval`。

## 适合使用

- 使用 `aw-skill-eval cases validate` 校验一个或多个 `aw.eval-suite.v1` 套件并查看机器告警 `warnings[]`（不启动模型）。
- 使用 `aw-skill-eval config show`、`aw-skill-eval drivers inspect`（按需加 `--models`）、`aw-skill-eval doctor` 或 `aw dev eval materialize` 排查用户预设、驱动凭据态、真实隔离等级、可用模型与单 Skill 消融物化。
- 先运行 `--dry-run --json` 预演核算调用上限、外部脚本副作用、隔离分级与评判安全，经确认后执行 `aw-skill-eval run` / `aw-skill-eval regrade` 并用 `aw-skill-eval report --html` 生成单文件离线对比报告。
- 对冻结运行产物中的 `unscored`、`error`、跨重评改判或相对基线回归做跑后分层归因（`triage`）。

## 不适合使用

- 编写、重构或只读评审生产 Skill 与 Eval 用例/Oracle 资产。
- 运行普通业务单测、集成测试或项目自有 `evals/` 目录离线单测。
- 验证评测 CLI 自身构建与仓库端到端运行面。

## 边界

- **跑前预演与组合调用授权**：执行任何 `run` 或 `regrade` 前必先运行 `--dry-run --json`，直接依据 CLI 返回的预演报告披露成本、副作用、隔离与阻断项；存在硬阻断时先停下提示修正，若为上游工作流组合触发或非用户当轮直接明示开跑，无论调用量多少均须展示预演清单并获明确授权。
- **模型选型与独立归因**：模型 ID 只能来自用户当轮指定、计划文件、用户预设或 `drivers inspect --models` 实测结果，绝不编造；日常运行不设跑前独立审核门禁，但模糊语义失败、回归或将驱动生产 Skill 修改时须由未参与设计的干净隔离上下文完成独立 `triage`，否则必须显式标注“尚未独立归因”且不得据此改生产 Skill。
- **安全与失败处理**：不读取或打印凭据值；不自写替代校验脚本；失败不自动重试或绕过阻断；`host-shared`（含自定义 ACP）与严格隔离或同名冲突直接阻断；`advisory` 评判默认拒评，显式放行会提示沙箱临时凭据暴露风险，且 `readonly-agent` 模式必须具备强制只读文件系统。若 `PATH` 中旧版 `aw-skill-eval` 缺少公开子命令，停止并提示升级 `@lesliechan721/agent-skill-eval`。
