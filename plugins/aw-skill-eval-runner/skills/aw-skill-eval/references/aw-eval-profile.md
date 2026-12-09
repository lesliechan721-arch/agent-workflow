# AW Skill Eval 格式与适配说明

校验或排错 AW 格式资产、准备 Spec 或执行 AW 正式准入时读取。

## 格式基线与权威

Selected Cases 外层、Manifest、Spec/Audit/Result 的最终权威是实际安装的 `@lesliechan721/agent-skill-eval` CLI 与 parser。版本差异先以实际 CLI 行为核对；只更新本 profile 与适配测试，不修改通用 Oracle 原则来迁就字段。底层 provider 支持某能力，不代表外层 Selected Cases 已公开它。

普通源用例设计与源审核不要求先生成 AW Spec，也不因此启动模型。

## 用例校验入口

唯一公开校验命令为：

```bash
aw-skill-eval cases validate <cases.json> [--strict]
```

- **退出码与输出**：合法退出 `0`（JSON 含 `valid: true`、`errors: []`、`strict` 及 `calculated.{version,suite,caseCount,caseIds,casesDigest}`）；用例非法退出 `1`（`valid: false`）；参数非法或文件不可读/symlink 退出 `2`（错误输出至 stderr）。
- **`--strict` 语义**：仅 `--strict` 额外要求 `suite.policy` 四项（`optimization`、`falseNegativeCost`、`falsePositiveCost`、`rationale`）完整声明；未传 `--strict` 时普通 `cases validate` 与 `spec validate` 保持 `suite.policy` 可选，兼容既有合法夹具。
- **旧版 CLI 提示**：若 PATH 中旧版 `aw-skill-eval` 未提供 `cases validate`（报 `Unknown command: cases`），提示用户升级 `@lesliechan721/agent-skill-eval`（或随附新版 `@lesliechan721/aw`）后重试，不在插件内回退手写校验脚本。

## Selected Cases v1

根对象只含 `version: 1`、`suite`、`cases`。`suite` 使用 `kind`、`unitUnderTest`，按需带 `participants`、`policy`、`runtime`。`kind` 支持 `trigger`、`conversation`、`custom-process` 或 `codex-workflow`；未知字段以真实 parser 核验，不靠猜测。

所有 case 使用 `id`、`split`、`tags`。Trigger ID 必须小写 `snake_case`，`split` 为 `train`/`validation`/`sanity`；其他 kind 按其 parser。

### Trigger

使用 `input.query` 与**二选一**预期：

- `input.expectedLoad`：观测期是否加载被测 Skill；`false` 不表示“不是顶层 owner”。
- `input.expected.loadedSkills`：精确加载集合，不是允许集合；不得排除合法的可选辅助能力。

外层没有 `firstLoaded` 字段（provider 层仍保留内部 `expected_first_loaded_skill` 能力）。验证首次入口或组合使用行为测试及真实 trace，不自行向 Selected Cases v1 外层加字段。

显式 `$name` 只证明请求调用，不证明加载。加载取自本次受控运行中匹配 participant、线程和目标路径的真实注入记录，或成功读取目标 `SKILL.md` 的事件；不由 query、expected 值、最终自述或可用列表预填。原生注入不要求再制造一次文件读取。完整且受支持的证据中未观察到加载，按未加载评分；必要观测缺失、损坏或无法可靠归属时记录 `execution_error`，不当作通过的负例。

原生 manual 调用须用真实客户端注入路径验收；伪造注入文本和 fake app-server 只适合验证拒绝或观察器行为，不能证明客户端实际加载。仅 observer 已启用时使用 `shouldSpawnAgent`；`workspaceFixture` 需对应 fixture 模块。

### Conversation 与写边界

case 使用 `prompt` 和非空可观察 `assertions`，按需使用 `input.workspaceFiles`、`input.scriptedReplies`（对象项须提供非空白字符串 `input.scriptedReplies[].unexpectedQuestionAnswer`）、`input.pathPrepend` 及 `expected.{output,workspaceUnchanged,allowedWorkspaceChanges,artifacts}`。

权威 parser 强制以下边界：

- `expected.workspaceUnchanged: false` 时，**必须显式提供 `allowedWorkspaceChanges` 数组**；`false` 只选择可写工具环境，不赋予用户写入授权。
- `allowedWorkspaceChanges` 非空时，**必须至少提供 1 条 `artifacts` 断言**，且每条 `artifacts[].path` 必须落在允许写范围内。
- 测试“工具可写但模型主动不写”时使用 `allowedWorkspaceChanges: []`：合法且不要求 `artifacts`，但任何最终文件变化仍判为越界（另从实际轨迹核查写入尝试，不把写后恢复当作主动不写）。
- `input.workspaceFiles` 键路径首段**禁止 `.git`、`.agents`、`.codex`**；`artifacts` 路径同样不得越界或修改测试控制目录。空工作区不证明不存在的仓库、Spec、target 或授权状态。

### 条件 audit metadata 与 Manifest v1

parser 支持 4 个 audit 字段：`rationale`、`minimalCounterexample`、`allowedVariance`、`errorCost`。`boundary`/`regression` 要求前两项；`high-cost`/`release-critical` 要求 `errorCost`（`high`/`medium`/`low`）；`high-variance` 要求 `allowedVariance`。其余说明放伴随文档，不向严格外层增加自定义键。

`evals/manifest.json` 使用 Manifest v1，按实际 parser 校验并拒绝未知字段。每个 profile 必须显式声明八平台之一（`codex`、`claude`、`antigravity`、`opencode`、`pi`、`copilot`、`grok`、`generic`）的 `platform`，与 executor/backend 独立（内置 backend 仅支持 `codex`，非 Codex 仅支持显式 `custom-process`）。`plugins` 按所选平台 schema 提供非敏感配置；既有 `configByScope` 仅是隔离 Eval 材料输入，按顶层键覆盖，不创建生产项目配置层。prepare 不读真实用户 Store；平台或输入变化后须重新核验来源绑定。

## 正式 Spec / Audit / Result

- **`EvalSpec v1`**：`aw-skill-eval spec validate <spec.json>` 的成功 receipt 提供 workspace、provider、`calculated.providerDigest`、current/previous target、case digest 与 selected cases 绑定事实。
- **`EvalAudit v1`**：Audit 模板（`assets/eval-audit-template.json`）仅是形状样例，全零 digest 与空批准集合不是证据。准入须与上述身份精确绑定、覆盖全部 selected cases、且 `status=pass` 无 blocked case，经 `aw-skill-eval audit validate <audit.json> --spec <spec.json>` 验证零退出且 `valid=true`；具体审核与签发约束见 审核与归因（`references/audit-and-triage.md`）。
- **`EvalResult v2`**：经 `aw-skill-eval result validate <result.json> --spec <spec.json> --audit <audit.json>` 校验机器绑定；实际执行与安全边界见 执行与安全（`references/execution-and-safety.md`）。
