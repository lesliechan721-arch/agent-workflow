# AW Skill Eval

手动显式启动的 AW Agent Skill Eval 入口：处理 `aw.eval-suite.v1` 套件校验、干净隔离上下文的独立 Oracle 审核与异常归因，以及经授权的跨宿主评测执行、离线重评与静态 HTML 对比报告生成。

## 适合使用

- 使用 `aw-skill-eval cases validate` 校验一个或多个 `aw.eval-suite.v1` 套件（不启动模型）。
- 在未参与 Skill 或 Oracle 设计的干净隔离上下文中，只读审核用例前提、边界与评判标准，或对已有运行结果的失败/未评分/出错/改判做根因归因。
- 核查驱动可用性与隔离分级（`drivers inspect` / `doctor`），披露成本、外部脚本副作用与评判安全后执行 `aw-skill-eval run`。
- 调整判据后运行 `aw-skill-eval regrade`（零次重跑被测 Agent）并用 `aw-skill-eval report --html` 生成单文件离线对比报告。

## 不适合使用

- 创作、重构或修订生产 Skill 正文与 Eval 用例本身。
- 运行普通业务代码单元测试或集成测试。

## 调用方式与边界

本 Skill 仅支持用户显式调用（如 `$aw-skill-eval` 或 `/aw-skill-eval`），默认关闭模型隐式触发。

- **独立上下文红线**：审核 Oracle，或针对失败、未评分、出错、回归及将驱动生产 Skill 修改的结果做归因时，必须委派干净隔离上下文；严禁参与设计的上下文代签通过。
- **成本与外部脚本授权**：执行前必须披露预计被测试验次数、评判调用上限、输出目录、隔离分级，以及用例/计划中声明的 `setupCommands`、`command`、`pathPrepend` 与自定义 `acpCommand` 副作用；高调用量、未知副作用或需显式放行标志（如 `--allow-unrestricted-judge`）时必须先获得明确授权。
- **安全与失败处理**：不读取或展示凭据值；不自写替代校验脚本；失败不自动重试；若 `PATH` 中旧版 `aw-skill-eval` 不支持 `aw.eval-suite.v1` 公开子命令，停止并提示升级 `@lesliechan721/agent-skill-eval`。
