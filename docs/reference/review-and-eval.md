# Review 取证与 Eval 评估合同

本文件是面向代码审阅者、外部评测工具与自动化审计者的公开精确合同，定义 AW 只读 Review 取证接口、Review 准备与来源绑定凭据合同、人读报告边界、AW Eval 多平台物化与同版转发合同（`aw dev eval materialize` / `aw.skill-eval.v4`、`aw dev eval` 基础透传子命令组 / `aw.skill-eval.v5`、`aw dev eval compare` / `aw.skill-eval.v6`、`status` 与 `pricing` / `aw.skill-eval.v7`、`runs` / `aw.skill-eval.v8`、目标级评判 / `aw.skill-eval.v9`、长上下文评测 / `aw.skill-eval.v10`、命名预设组合与只读对账 / `aw.skill-eval.v11`），以及独立评测工具 `@lesliechan721/agent-skill-eval`（`aw dev eval` 主入口与独立 `aw-skill-eval` CLI）的公开子命令、单一驱动能力真相源、用户级预设读写、4 档确定性分档、套件与静态告警、多轮分支与受控模拟用户、实验计划、无盘草案预演与弱缓存估算、紧凑人话预演决策卡（`humanSummary`）、仓外默认输出与 `runs clean` 安全清理、冻结证据包、混合评判、安全离线重评（含翻判明细）、单/跨运行匿名双盲对比、评判器身份与统计报告合同。内部包拓扑、进程生命周期监控与弱状态恢复架构参见 [Review 与 Eval 架构说明](../maintainers/architecture/review-eval.md)。各插件专属评测资产归各插件维护。

---

## 1. 只读 Review 取证合同（`aw dev review inspect`）

Review 机制为插件质量与安全审计提供一致、纯只读的静态取证入口。

### 1.1 命令与输入对象

```bash
aw dev review inspect <target> [--materialization <receipt>]... [--skill <name>]... [--platform <platform>] [--scope <scope>] [--config <file>] [--workspace-root <root>] [--view review] [--json]
```

- **受支持目标**：`target` 可以是源 Skill 路径（`<workspace>/plugins/<plugin>/skills/<skill>`）、插件路径（`<workspace>/plugins/<plugin>`）或 Catalog 快照。
- **纯只读保证**：读取目标源码树、Catalog 快照与指定的物化回执，**绝对不执行被审插件的任何代码**，不运行 build、renderer 或 test，不发起网络请求，不修改磁盘上的配置或状态。
- **输入选项与选择门禁**：
  - **可重复 `--skill <name>`**：显式筛选本次审阅的一个或多个声明 Skill；省略时审阅目标中包含的全部 Skill。默认**绝不把单个 Skill 静默扩大到整个插件**；
  - **可重复 `--materialization <receipt>`**：指定一个或多个 `aw-source-binding.json` 物化回执文件路径；
  - **`--config <file>`**：传入审阅配置 JSON 文件路径，顶层对象须按插件名嵌套 `{ "<plugin>": { "<key>": <value> } }`；
  - **`--workspace-root <root>`**：显式指定 Catalog Workspace 根路径；
  - **`--platform <platform>` 与 `--scope <scope>`**：未显式指定 profile 时，从 manifest 声明的 profiles 中自动枚举解析，不无据猜测；
  - **`--view <view>`**：合法域仅为 `'review'`（默认为 `'review'`）；
  - **动态来源映射与歧义报错**：动态源按 artifact、sourceDirs 与 renderer 映射；当发现多个候选物化产物具有相同输入选择但 digest 不一致时，抛出歧义错误（`ReviewInspectionInputError`，退出码 2）；
  - 默认配置不被已有的自定义旧 binding 覆盖；
  - **规范路径去重**：同选择、同 digest 时稳定选择证据路径；
  - 相同内容的不同 profile 仍保持为独立覆盖项。

### 1.2 取证结果

```json
{
  "schemaVersion": 2,
  "command": "dev.review.inspect",
  "status": "success",
  "data": {
    "view": "review",
    "target": {
      "kind": "plugin",
      "path": "plugins/example-plugin"
    },
    "sources": [
      "plugins/example-plugin"
    ],
    "skills": [
      {
        "skill": "example-skill",
        "sourcePath": "plugins/example-plugin/skills/example-skill",
        "profile": {
          "platform": "codex",
          "scope": "user",
          "inputDigest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        },
        "finalPath": "out/skills/example-skill",
        "digest": "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
        "state": "ready",
        "evidencePath": "out/aw-source-binding.json"
      }
    ],
    "issues": []
  },
  "diagnostics": [],
  "nextActions": []
}
```

- **`status` 语义**：`success` 仅表示静态取证请求完成，不代表语义质量通过或发布合格。质量结论由审阅者判断。统一外壳和退出码见 [CLI 合同](cli.md)，source-binding 文件继续使用自身 schema 2。
- **退出状态码语义**：
  - `0`：取证成功（即使存在 missing、stale 或 invalid final，也正常退出 0，并在回执中如实记录缺口事实）；
  - `2`：非法选择或参数；合法请求因缺少来源、路径或能力而无法开始时返回 `blocked` / `3`；
  - `3`：缺少必要配置或准备期间检测到来源变化（`sourceChanged`）。

---

## 2. Review 准备合同（`aw dev review prepare`）

当审阅者需要检查实际物化产物（final）而本地尚未生成时，使用准备命令生成隔离的单插件审核副本。

### 2.1 命令与执行隔离

```bash
aw dev review prepare <plugin-or-source-skill> --platform <platform> --scope <scope> --out <new-dir> [--skill <name>]... [--config <file>] [--workspace-root <root>] [--json]
```

- **目标与平台**：准备单插件、单平台（`codex`、`claude`、`antigravity`、`opencode`、`pi`、`copilot`、`grok`、`generic`）的所选 Skill；`--platform`、`--scope` 与 `--out` 为必填项。
- **Skill 与配置选项**：支持可重复的 `--skill <name>` 筛选具体 Skill；配置覆盖使用 `--config <file>`（传入普通 JSON 文件的非敏感覆盖，顶层对象须按插件名嵌套 `{ "<plugin>": { "<key>": <value> } }`）；支持 `--workspace-root <root>` 显式指定工作区根。
- **配置来源隔离**：配置仅来自对应平台 manifest 默认值与 `--config <file>` 显式非敏感覆盖，**绝不读取真实用户的持久配置 Store**。
- **安全新目录门禁（`--out`）**：
  - 输出路径 `--out` 必须是一个**全新的、尚不存在的安全目录**；
  - 严禁覆盖源码、共享输入、已有产物或真实安装位置；
  - 路径链中任何组件包含符号链接（symlink）直接失败拒绝。
- **执行与物化验证**：
  - 在隔离临时环境和 staging 中执行本次必要的 build 和 renderer，复用 bundle 与 runtime imports；
  - 全部所选 final 必须通过布局、metadata、资源闭包和普通节点检查，且来源及配置在准备期间未变化，才原子提交至 `--out`；
  - 准备不提供真实安装、发布或大模型运行授权。
- **失败清理与残留保留**：
  - 准备失败时仅清理自己的临时 staging 目录，如实报告实际错误与未清理的 residue；
  - 发现源码变化（`sourceChanged`）时不自动回滚源码。
- **退出状态码**：
  - `0`：准备成功，返回 `ReviewPreparationV1` 回执（包含 `sourceBindingPath`、`skills` 列表等）；
  - `1`：构建失败或最终包检查失败；
  - `2`：参数错误、路径不安全（含 symlink）或不支持的能力；
  - `3`：缺少必要配置或准备期间检测到来源变化（`sourceChanged`）。

### 2.2 跨插件 `valueRef` 依赖闭包扩展

- **依赖扩展**：从 renderer 的 `artifacts.configKeys` 和所需真实命令声明的 `refreshKeys` 扩展实际校验依赖闭包。
- **配置来源**：依赖定义来自同次 Workspace 或 Catalog snapshot；依赖配置只取 defaults 和同一 config 文件的非敏感覆盖。
- **凭据绑定**：实际消费的依赖覆盖进入规范化 profile，`source-binding v2` 的 `inputDigest` 与 source evidence 覆盖其有效值、来源及相关 provider 定义；`inspect` 用同一选择算法重算。
- **失效与漂移**：provider 变化使旧绑定失效，准备期间变化仍返回 `sourceChanged`。
- **产物边界收敛**：闭包扩展**绝对不扩大所选产物范围**，也不向消费方 renderer 公开 provider 数组或无关配置。

---

## 3. 来源绑定凭据合同（`aw-source-binding.json` schema 2）

由 `aw dev review prepare`、`aw dev skill export` 与本机 `generic` 生命周期物化统一生成，位于被审或导出 Skill 内容之外，其路径由命令回执返回。

### 3.1 凭据结构与版本门禁

```json
{
  "schemaVersion": 2,
  "kind": "aw-source-binding",
  "source": {
    "kind": "workspace",
    "workspaceIdentity": "0123456789abcdef0123456789abcdef",
    "sourceIdentity": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  },
  "subject": {
    "plugin": "example-plugin",
    "skill": "example-skill"
  },
  "profile": {
    "kind": "review",
    "id": "codex-user",
    "platform": "codex",
    "scope": "user",
    "inputDigest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "config": {},
    "requestedSkills": ["example-skill"]
  },
  "preparation": [
    {
      "plugin": "example-plugin",
      "platform": "codex",
      "renderScope": "user",
      "profileId": "codex:0.155.0",
      "capabilitiesDigest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "expectedDigest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "resourceDigest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "renderInputDigest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "outputs": [],
      "components": [{"id": "skill.example-skill", "kind": "skill", "name": "example-skill", "source": "static"}],
      "omitted": [],
      "unmet": []
    }
  ],
  "artifacts": [
    {
      "kind": "review-skill",
      "plugin": "example-plugin",
      "skill": "example-skill",
      "path": "skills/example-skill",
      "digest": "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
    }
  ],
  "finalDigest": "sha256:aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899"
}
```

- **统一使用 Version 2**：读取器遇到旧版 schema 1 凭据直接拒绝（提示必须通过 `aw dev review prepare` 或 `aw dev skill export` 在新目录重新生成），**严禁原地修改版本号或手工补写 digest**。
- **身份与输入绑定**：
  - `source`：绑定实际 Workspace source（`workspaceIdentity`、`sourceIdentity`）或 Catalog snapshot 身份；
  - `subject`：绑定被审插件名称及可选 `skill`；
  - `profile`：保存 `kind`（`review` | `portable`）、`id`、`platform`、`scope`、`inputDigest` 和已验证的非敏感配置覆盖；
  - `artifacts`：数组形式，记录生成物的 `kind`（`review-skill` | `portable-skill`）、来源 `plugin`、`skill`、相对 `path` 与 `sha256` 摘要；
  - `preparation`：必填非空数组；每个实际准备的平台/插件记录 `plugin`、`platform`、`renderScope`、`profileId`（平台与接口基线，不绑定取证宿主）、`capabilitiesDigest`、`expectedDigest`、`resourceDigest`、`renderInputDigest`、`outputs: [{path,digest}]`、`components: [{id,kind,name,source}]`、`omitted` 与 `unmet`。`source` 为 `static` / `dynamic`，输出路径是相对路径。只记录摘要和规范身份，不记录配置原值或私有绝对路径。Review 保留并核验原生投影摘要；Portable 导出的 `outputs` 为空，最终 Skill 由 `artifacts` 绑定。缺少 `preparation` 的绑定须重新 prepare。
  - `preparation[].declaredGapIds?: string[]`：用于 `generic` 恢复，列出在本次准备中具有完整组件声明的 `unmet[].id`。每个 ID 必须关联同一单元的一个 `unmet`。旧 renderer 若只返回缺项且未提供完整内容，恢复继续保护相关旧输出。删除还须按现场证明 AW 独占归属。[旧输出保护](../maintainers/architecture/lifecycle.md#平台执行入口与结果)
  - Review profile 的 `requestedSkills` 记录显式选择；其 `inputDigest` 包含固定 capabilities。动态集合通过真实准备及绑定取得，`inspect` 不运行 renderer。
  - `finalDigest`：对整个去掉 `finalDigest` 的 binding envelope 对象执行规范化 JSON 摘要（`bindingDigest`），覆盖 `source`、`subject`、`profile`、`preparation` 与 `artifacts` 的完整内容。
- **两类 Profile 与产物组合门禁**：
  - **Review profile（`kind: 'review'`）**：`profile.id` 必须为 `${platform}-${scope}`（如 `codex-user`）；`artifacts` 全部为 `review-skill`，`plugin` 匹配 `subject.plugin`，Skill 名称唯一；若指定 `subject.skill`，产物必须严格包含且仅包含该 Skill；
  - **Portable profile（`kind: 'portable'`）**：`subject.skill` 必须未定义；`artifacts` 全部为 `portable-skill`，Skill 名称唯一且每个 Skill 保留真实来源插件身份。本机 `generic` 生命周期物化在 `profile` 中写入 `managedCommands: true`（对应 `skill.managed-commands: supported`），离线 `aw dev skill export` 省略该字段（对应 `skill.managed-commands: unsupported`）；`validateAwSourceBindingForWorkspace` 按此口径分别校验两者。`aw dev review inspect` 仅在 `portable` 绑定的 `preparation[].capabilitiesDigest` 与目标 `review` profile 精确一致时才接受其作为终态候选，离线降级导出在全 8 平台绝不替代 `review`。
- **Portable 依赖归属与配置来源绑定**：
  - Portable 输出中每个 Skill **必须保留实际来源插件身份**，依赖 Skill 绝不能被归类给根插件；
  - Portable profile 摘要同时绑定有效配置值及其物理来源：**相同配置值从 common 改由具体平台覆盖提供时，旧凭据必须重新物化**（因为 Renderer 可以读取配置来源）。
- **弱证据合同定位**：
  - 来源绑定是**可删除、可重建的现场弱证据**，专供后续只读消费者重新核验，**绝不是签名、安装 ledger 或运行授权**；
  - 旧产物缺少绑定时直接重新 prepare/export；检查器绝不能凭同名路径或模型填写的文本推断 currentness。

### 3.2 典型审核走查场景（Walkthrough Scenarios）

1. **已有匹配 final**：直接传入 `--materialization <path>`，`aw dev review inspect` 核验 binding 与当前源码及配置完全匹配，输出 `state: 'ready'`，退出 0。
2. **缺 final 本地 prepare**：运行 `aw dev review prepare <source-target> --platform codex --scope user --out <new-dir> --skill <name> --config <file> --json` 在指定新目录生成 final 与 binding v2；随后对**原源目标**运行 `inspect` 并传入生成的回执路径：`aw dev review inspect <source-target> --platform codex --scope user --skill <name> --config <file> --materialization <new-dir>/aw-source-binding.json --json` 完成闭环核验。
3. **配置/provider 漂移**：配置值未变但配置来源从 common 改为平台覆盖，或 provider 定义发生变化，旧 binding 判定为 `sourceBindingProfileDrift` 或 `sourceBindingSourceDrift`，必须重新 prepare。
4. **v1 旧凭据**：`inspect` 检测到 `schemaVersion` 为 1 时明确报错拒绝，提示必须在新目录重新 prepare，不就地升级。
5. **Portable 依赖归属**：检查器核验 Portable 产物时，沿依赖闭包校验各 Skill 的真实来源插件归属，发现依赖被篡改为根插件时拒绝通过。

---

## 4. 人读 Review 报告合同

人读 Review 按任务交付，形式为对话交互或指定 Markdown 文件：
- **报告内容**：明确说明设计判断、系统复杂度、findings、证据覆盖边界、未知项和最小改动建议。
- **纯只读原则**：质量判断只读取 source、final 与已有 Eval 证据，**不计算发布准备度**。
- **非发布门禁**：报告是一次性审阅产物，**不构成插件发布门禁，也不自动更新 production README**。
- **授权边界**：完整审核需要本地 prepare 时，必须在用户明确授权下在隔离输出目录执行，严禁修改用户源码、运行大模型、执行安装或发布操作。

---

## 5. AW Eval 物化与同版转发合同（`aw dev eval`）

`@lesliechan721/aw` 在 `dependencies` 中单向锁定精确同版本 `@lesliechan721/agent-skill-eval`，仅通过薄透传入口 `aw dev eval`（能力 ID：`aw.skill-eval.v5` 覆盖 8 条基础透传子命令与 `--version`，`aw.skill-eval.v6` 覆盖 `compare`，`aw.skill-eval.v7` 覆盖 `status` 与 `pricing`，`aw.skill-eval.v8` 覆盖 `runs`，依赖目标级评判时另声明 `aw.skill-eval.v9`，依赖长上下文评测时另声明 `aw.skill-eval.v10`，`reconcile`、命名 `profiles` 和分变体报告需要 `aw.skill-eval.v11`）将 13 个 Eval 子命令与 `--version` 转发至同版引擎并自动注入 `AW_BIN`；`@lesliechan721/agent-skill-eval` 保持零依赖 `aw` 且可独立安装。AW CLI 自身直接实现的 Eval 物化命令为 `aw dev eval materialize`（能力 ID：`aw.skill-eval.v4`，八项能力均可通过 `aw self describe --json` 核验），负责按 Workspace 插件闭包含 8 平台物化、单 Skill 全投影消融与可执行隔离托管命令模板生成，**绝不启动大模型或第三方 Agent 客户端**。`aw dev eval` 透传协议与 `passthroughExitCode` 帮助合同见 [CLI 合同](cli.md#6-stdoutstderr-与英文文本)。

### 5.1 命令接口与输入门禁

```bash
aw dev eval materialize \
  --platform <codex|claude|antigravity|opencode|pi|copilot|grok|generic> \
  --scope <user|project> \
  (--plugin <name>... | --plugins <a,b>) \
  --out <new-dir> \
  [--runtime-mode <static|executable-aw-home|offline-export>] \
  [--ablate-skill <name>]... \
  [--config <file>] \
  [--workspace-root <root>] \
  [--json]
```

- **8 平台与依赖闭包**：支持全部 8 个 `PlatformTarget`（7 Native + `generic`）；自动展开所选插件的传递依赖闭包，验证全部非独立命令插件支持目标 `--platform`。
- **三类 `runtimeMode`**（默认 `static`）：
  - `static`：渲染所选插件闭包的全部静态/动态 Skill（写入 `<out>/workspace/.agents/skills/`）、Codex 角色文件（`<out>/workspace/.codex/agents/`）及原生平台投影（`<out>/workspace/.aw/native/`）。
  - `executable-aw-home`：面向含托管命令的插件（独立 `kind: "command"` 插件或声明目标平台 `command` 的宿主插件）。在隔离 `<out>/aw-home/` 中写入只读 Catalog 来源（`sourceId: "eval-local"`）并发布托管命令包，验证至少 1 条可执行 `commandSelectors` 且 `resolveManagedCommand` 通过；**严禁在模板中预写或固化 `AW_NATIVE_TOOL_CONTEXT`**（实际运行时由各 Trial 复制独立可写 `AW_HOME` 并经 `aw command run` 即时生成）。若所选闭包无可运行托管命令，返回 `executableRuntimeUnavailable`。
  - `offline-export`：沿用 `aw dev skill export` 的离线降级语义（`portable: true`、仅物化 Skill 并通过 `validateExportedSkill` 校验），用于验证 `skill.managed-commands` 不可用时的纯原生降级。
- **常驻指令**：非 `offline-export` 模式按插件依赖闭包与组件顺序聚合目标平台和作用域下生效的主会话指令（`coverage` 含 `main` 且无路径限制）。仅有正文时写 `<out>/.aw-instructions.md` 并将内容摘要纳入 `materializationDigest`。此文件与 `workspace/` 同级，不进入工作树。仅可写被测会话按能力注入：Codex 写临时 `CODEX_HOME/AGENTS.md`、Pi 用 `--append-system-prompt <临时文件>`（保留 `--no-context-files`）、Claude 用 `--append-system-prompt-file`、`acp/agy` 写隔离 `trialHome/.gemini/AGENTS.md`。评判、盲评与模拟用户均不注入。该投射验证规则对行为的影响，原生安装资格需另行验证。
- **Codex 命令权限**。非 `offline-export` 的 Codex 物化在存在权限投影时生成 `<out>/.aw-codex-rules/*.rules`。文件名与内容计入 `materializationDigest`，与 `workspace/` 隔离。仅可写的被测 Codex 会话把这些文件写入独占的 `$CODEX_HOME/rules/`。保留 `workspace-write`，匹配插件允许前缀的命令可能在沙箱外运行。只读、评判、盲评与模拟用户会话均不接收规则。
- **单 Skill 全投影消融（`--ablate-skill <name>`，可重复）**：仅移除目标 Skill，保留参与插件、工具、资料、配置、托管命令及插件级 `extensions.instructions`。若要连同单 Skill 插件的常驻规则一起消融，须从变体 `plugins` 中移除该插件，并确认依赖闭包没有重新引入它。
  - 若任一请求消融的 Skill 不在所选插件闭包实际解析出的 Skill 集合内，返回 `ablationTargetMissing`（`blocked`，退出码 3）；
  - 物化完成后对整个 `<out>` 物理目录树（含托管命令资源、原生投影与部署资源键别名，使用 `{ osMetadata: 'include' }`）执行后置扫描校验，发现任何残留 `SKILL.md`（匹配目录名或 frontmatter `name`）或异常节点时必须失败返回 `ablationVerificationFailed`（`failed`，退出码 1），绝不静默返回成功。
- **敏感配置拒绝**：`--config <file>` 仅接受非敏感 JSON 覆盖（按插件名嵌套 `{ "<plugin>": { "<key>": <value> } }`），禁止引用未在依赖闭包中的插件。任何 `sensitive: true` 字段或嵌套敏感属性在编译前与选择后均直接拒绝，返回 `sensitiveConfigRejected`（`blocked`，退出码 3），绝不静默剥离。
- **全量隔离环境与安全输出目录**：
  - 物化前通过 `createIsolatedSkillEnv` 清理/覆写全部宿主配置覆盖环境变量（`HOME`、`AW_HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`PI_CODING_AGENT_DIR`、`COPILOT_HOME`、`GROK_HOME`、`OPENCODE_CONFIG_DIR`、`OPENCODE_CONFIG`、`OPENCODE_CONFIG_CONTENT`、`OPENCODE_CONFIG_PROJECT_DISABLE`、`OPENCODE_DISABLE_PROJECT_CONFIG`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_CACHE_HOME` 及 Windows 大小写不敏感的 `USERPROFILE`/`APPDATA`/`LOCALAPPDATA`），不读取用户持久配置 Store。
  - `--out` 必须是尚不存在的安全新目录（至少 2 层路径段，位于 `workspaceRoot`、`cwd`、`AW_HOME` 及全部 8 个平台配置根之外，路径链零符号链接）；在同父目录临时 staging 完成全部校验后原子重命名提交。

### 5.2 公开 JSON 回执（`CommandResult<EvalMaterializeDataV1>`）与错误码

顶层严格遵循 AW CLI `schemaVersion: 2` 统一结果外壳（见 [CLI 合同](cli.md#2-统一结果结构)），`command` 固定为 `"dev.eval.materialize"`，`data` 结构如下：

```typescript
export type EvalMaterializeRuntimeMode = 'static' | 'executable-aw-home' | 'offline-export';

export interface EvalMaterializeBaseData {
  readonly dataSchemaVersion: 'aw.eval-materialize.v1';
  readonly platform: PlatformTarget;
  readonly scope: 'project' | 'user';
  readonly materializationDigest: string; // sha256:...
  readonly workspaceTemplateDir: string;  // <out>/workspace
  readonly resolvedPlugins: ReadonlyArray<{
    readonly pluginName: string;
    readonly version: string;
    readonly sourceDigest: string;
    readonly configDigest: string;
  }>;
  readonly materializedSkills: ReadonlyArray<{
    readonly skillName: string;
    readonly pluginName: string;
    readonly relativePath: string; // .agents/skills/<skillName>
    readonly digest: string;
  }>;
  readonly ablatedSkills: ReadonlyArray<{
    readonly skillName: string;
    readonly verifiedAbsentFromAllProjections: true;
  }>;
}

export interface ExecutableAwHomeTemplate {
  readonly awHomeTemplateDir: string; // <out>/aw-home
  readonly sourceId: string;          // "eval-local"
  readonly commandSelectors: readonly string[];
  readonly requiresAwOnPath: boolean;
}

export type EvalMaterializeDataV1 =
  | (EvalMaterializeBaseData & { readonly runtimeMode: 'static' | 'offline-export'; readonly executableAwHomeTemplate?: undefined })
  | (EvalMaterializeBaseData & { readonly runtimeMode: 'executable-aw-home'; readonly executableAwHomeTemplate: ExecutableAwHomeTemplate });
```

| 诊断码 | `status` | 退出码 | 触发条件 |
| --- | --- | ---: | --- |
| `invalidArguments` | `failed` | 2 | 缺少必填选项、插件/Skill 名称非法、插件不支持目标平台或 `--out` 路径不安全（脱敏区分已存在、经由 symlink/非目录（提示 realpath 如 `/private/tmp`）或重叠受保护根三类说明） |
| `invalidConfig` | `blocked` | 3 | Workspace 不可用、`--config` 非普通文件/JSON 无效、或覆盖了不在闭包内的插件 |
| `sensitiveConfigRejected` | `blocked` | 3 | 覆盖中包含声明为 `sensitive: true` 的配置字段或嵌套敏感属性 |
| `ablationTargetMissing` | `blocked` | 3 | 请求消融的 Skill 不在所选插件闭包实际产出的 Skill 集合中 |
| `ablationVerificationFailed` | `failed` | 1 | 后置全投影物理扫描发现任一消融目标残留或模板存在异常节点 |
| `executableRuntimeUnavailable` | `failed` | 1 | `executable-aw-home` 模式下无可用托管命令或命令路由/选择器解析失败 |
| `materializationFailed` | `failed` | 1 | 隔离构建、渲染或原子发布阶段失败 |

---

## 6. Agent Skill Eval 机器合同（`@lesliechan721/agent-skill-eval`）

Eval 评测系统的机器合同与执行引擎归属独立 npm 包 `@lesliechan721/agent-skill-eval`（保留 `loadSuites`、`runPlan`、`regrade`、`compareRuns`、`buildComparisonReport` 等 ESM 公开导出与 `./bin` 子入口）。在已安装 `aw` 的环境中统一优先通过同版锁定的 `aw dev eval <子命令>` 调用；在无 AW 环境且不涉及物化或 `aw-plugins` 变体时，可直接调用独立 CLI `aw-skill-eval <子命令>`，两者字节级同协议。

### 6.1 公开 CLI 入口、驱动语法与诊断探测

```mermaid
flowchart LR
    Config["aw.eval-config.v1<br/>(config show / set-* / unset)"] --> DryRun["run / regrade / compare --dry-run<br/>(预演核算 + humanSummary)"]
    Suite["aw.eval-suite.v1<br/>(targetTier? / 分支 / 模拟用户)"] --> Validate["aw dev eval cases validate<br/>(双摘要 + warnings[])"]
    Plan["aw.eval-plan.v1<br/>(profile? / targetTier? / userSimulator?)"] --> DryRun
    DryRun --> Run["aw dev eval run"]
    Run -- "仅 aw-plugins 变体" --> Mat["aw dev eval materialize"]
    Run --> Bundle["冻结证据包 &lt;runDir&gt;"]
    Bundle --> Grade["机械短路 + 发送前安全准入评判"]
    Grade --> Report["aw dev eval report (终端/JSON)"]
    Bundle --> Regrade["aw dev eval regrade (零重跑被测 Agent)"]
    Bundle --> Compare["aw dev eval compare (单/跨运行双盲对比)"]
    Plan --> Ledger["aw dev eval reconcile (只读对账)"]
    Bundle --> Ledger
    Regrade --> Report
    Compare --> Report
```

公开子命令（以主入口 `aw dev eval` 展示，无 AW 独立环境等价使用 `aw-skill-eval`；全部支持 `--json` 及逐子命令 `--help` / `--help --json`，成功与错误输出统一经凭据脱敏器过滤）：

```bash
aw dev eval version [--json]
aw dev eval --version [--json]
aw dev eval cases validate <suite.json...> [--suite <file>...] [--json]
aw dev eval config show [--config <file> | --no-config] [--json]
aw dev eval config set-target <name> --platform <platform> --agent <spec> [--tier <tier>...] [--label <text>] [--default | --no-default] [--config <file>] [--json]
aw dev eval config set-profile <name> --target <targetRef[:judgeRef]>... [--default-judge <judgeRef>] [--user-simulator <judgeRef>] [--label <text>] [--config <file>] [--json]
aw dev eval config set-judge <name> --agent <spec> [--label <text>] [--default] [--config <file>] [--json]
aw dev eval config set-default-judge <preset-or-spec> [--config <file>] [--json]
aw dev eval config unset (target <name> | judge <name> | profile <name> | default-judge) [--config <file>] [--json]
aw dev eval drivers inspect [driver[/preset][:model[@effort]]] [--agent <spec>] [--acp-command <arg>...] [--models] [--config <file> | --no-config] [--json]
aw dev eval status <dir> [--json]
aw dev eval runs clean [--older-than <duration>] [--root <abs-dir>] [--dry-run] [--json]
aw dev eval pricing show [--config <file> | --no-config] [--json]
aw dev eval pricing sync [--source <url-or-preset>] [--config <file>] [--json]
aw dev eval doctor --probe <spec-or-preset> [--acp-command <arg>...] [--config <file> | --no-config] [--json]
aw dev eval doctor [--agent <spec>] [--acp-command <arg>...] [--models] [--config <file> | --no-config] [--json]
aw dev eval run [--plan <plan.json>|-] [--plan-base-dir <dir>] [--suite <file>...] [--profile <name> | --target <name>... | --tier <tier>] [--judge <agent-or-preset>] [--user-simulator <spec-or-preset>] [--config <file> | --no-config] [--strict-isolation] [--grade-id <id>] [--allow-partial] [--allow-unrestricted-judge] [--no-pricing-fetch] [--out <new-run-dir> | --resume <run-dir> [--retry-errors]] [--dry-run] [--json]
aw dev eval regrade <run-dir> [--grade-id <id> | --resume <grade-id> [--retry-errors]] [--concurrency <n>] [--suite <updated.json>...] [--case <caseKey>...] [--judge <agent-or-preset>] [--config <file> | --no-config] [--strict-isolation] [--allow-partial] [--allow-unrestricted-judge] [--compare-grade <id>] [--dry-run] [--json]
aw dev eval reconcile --plan <plan.json|-> [--plan-base-dir <dir>] --run <run-dir>... [--grade <id>] [--suite <file>...] [--profile <name> | --target <name>... | --tier <tier>] [--judge <agent-or-preset>] [--user-simulator <spec-or-preset>] [--config <file> | --no-config] [--strict-isolation] [--json]
aw dev eval compare [<run-dir>] [--concurrency <n>] [--cells <cellA,cellB>] [--compare-id <id> | --resume <dir-or-id> [--retry-errors]] [--case <caseKey>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--config <file> | --no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--no-reveal] [--dry-run] [--json]
aw dev eval compare <run-dir-a> <run-dir-b> [--concurrency <n>] [--cell-a <id>] [--cell-b <id>] [--out <new-dir> | --resume <cmp-dir> [--retry-errors]] [--case <caseKey>...] [--tag <tag>...] [--split <split>...] [--judge <spec-or-preset>] [--config <file> | --no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--no-reveal] [--dry-run] [--json]
aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] [--compare <id>] [--no-reveal | --breakdown <dims>...] [--json]
aw dev eval report <cmp-dir> [--no-reveal | --breakdown <dims>...] [--json]
```

- **版本查询**。`version` 与 `--version` 输出引擎版本号。加 `--json` 返回 `{ name: "@lesliechan721/agent-skill-eval", version, capabilities: ["aw.eval-cli.v2", "aw.eval-cli.v3", "aw.eval-cli.v4", "aw.eval-cli.v5", "aw.eval-cli.v6", "aw.eval-cli.v7", "aw.eval-cli.v8"] }`。`aw.eval-cli.v3` 覆盖 `compare`、模拟用户与 ACP 预设，`aw.eval-cli.v4` 覆盖进度、续跑、定价、工具探针和揭盲切片，`aw.eval-cli.v5` 覆盖驱动能力真相源、无盘 `--plan -` 预演、无锁弱缓存估算、仓外默认 `--out`、`runs clean` 与 `report --compare-grade` `flips`。`aw.eval-cli.v6` 支持单计划按目标评判、预演分项和冻结后重评与盲评。`aw.eval-cli.v7` 支持评判轨迹预算、用例超时与显式压缩。`aw.eval-cli.v8` 支持命名 `profiles`、逐检查授权、模型档位自省、分变体报告与只读 `reconcile`。
- **只读进度**。`status <dir>` 接受运行目录、`grades/<gradeId>/` 或对比目录。按 `progress.jsonl` 每个 `key` 的最新记录统计，完成后可从最终产物补齐计数。`mode` 为 `run | regrade | compare`，`state` 为 `running | completed | aborted | incomplete`，反映文件记录，不能据此判定进程存活。返回 `total`、`completed`、`failed`（已完成中的未通过项）、`errored`、`remaining`、`errorHistogram`、`elapsedMs`（按 `progress.jsonl` 活跃 `[started, settled/aborted]` 分段累加，不再把两次 `--resume` 之间的人工停顿计入耗时）、`medianItemMs` 和 `estimatedRemainingMs`。余时按单项耗时中位数乘剩余量估算，无样本时为 `null`，无剩余时为 `0`。进度中的已执行数量与评分完成率分开解释。

- **统一代理参数语法（`parseAgent`）**：`driver[/preset]:model[@effort]`。
  - `driver` 仅支持 4 类：`codex`、`pi`、`claude`、`acp`；
  - `preset` 仅限 `acp` 使用，封闭为 `agy | opencode | copilot | custom`（裸 `acp` 等价 `acp/agy`）；隐式提供 `acpCommand` 或显式声明 `acpPreset: 'custom'` 时，全链路经统一 `resolveAcpPreset` 归一化为 `custom`（无 `acpCommand` 的 `acp/custom` 在需要打开会话的命令中明确拒绝）；
  - `model` 必填非空字符串且不能以 `-` 开头；
  - `effort` 按最后一个 `@` 拆分，须匹配 `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`（解析期即拒绝 `-x` 等非法参数；若模型 ID 本身含 `@`，可在 `plan.json` / `config.json` 中使用结构化 `{ model, effort }` 字段表达）。
- **`drivers inspect` 与 `doctor` 诊断合同**：
  - `drivers inspect`（无参数）与 `doctor` 默认盘点全部 **6 个内建通道**：`codex`、`pi`、`claude`、`acp/agy`、`acp/opencode`、`acp/copilot`。
  - `drivers inspect` 返回 `{ drivers }`，支持单个位置参数或 `--agent <spec>` 选择单驱动（二者不可同时传入；仅当显式传入模型规格如 `pi:google-ai-ultra/gemini-4-neon@low` 时透传 `model`/`effort`，绝不拼接 `:default`）；仅在显式传入 `--config <file>` 时加载并校验用户配置，不因未使用的损坏默认配置而阻断纯驱动检查（同时接受 `--no-config`）。
  - `doctor` 默认返回 `{ drivers, config }`（同时包含经脱敏的用户配置解析结果），**不接受位置参数**（传入位置参数报 `invalidArguments` 退出码 `2`；筛选单驱动须使用 `--agent <spec>`）。
  - 仅在用户明确发起时使用 `doctor --probe <spec-or-preset>`。传入内联代理规格，或唯一匹配的目标或评判预设。不得与 `--models`、`--agent` 同用。探针在临时隔离环境发起一次真实会话，可能消耗配额或费用。成功要求只读工具调用有对应成功结果，模型回传随机文件内容并正常收尾。JSON 返回 `{ ok, driver, acpPreset?, model, effort, effectiveEndpoint, toolRoundTripOk, durationMs, diagnostic? }`。探测失败返回脱敏诊断并退出 `1`。默认诊断和预演均不触发探针。
  - 每条驱动记录保留既有扁平字段（`driver`、`available`、`version`、`level`、`detectedUserSkills`、`conflictingSkills`、`notes`），并包含：
    - `acpPreset?: 'agy' | 'opencode' | 'copilot' | 'custom'`（仅 `acp` 驱动输出）；
    - `explicitCompaction: 'native' | 'unsupported'`，仅 `codex`、`claude`、`pi` 支持原生显式压缩，全部 ACP 预设及自定义 ACP 均不支持。
    - `explicitSkillInjection: 'native-prefix' | 'unsupported'` 与 `instructionsInjection: 'native' | 'unsupported'`（来自单一真相源 `getDriverCapabilities()`：`codex`/`pi`/`claude`/`acp/agy` 均为 `'native-prefix'`/`'native'`，`acp/opencode`/`acp/copilot`/`acp/custom` 均为 `'unsupported'`/`'unsupported'`）；
    - `effectiveEndpoint?: EffectiveEndpointSummary` 与 `requestedModel?: string`（单提供商通道返回驱动级脱敏端点，`pi` 等多 provider 仅在显式指定具体模型或 `--models` 逐模型项中返回，绝不编造驱动级端点）；
    - `credentialState: 'present' | 'missing' | 'unknown'`：默认快查不启动模型探测子进程，优先检查凭据文件或白名单环境变量是否存在，不验证凭据有效期。未找到凭据时，Codex 和 Pi 还会按第 6.4 节的规则只读检查提供商配置，无法安全解析时返回 `unknown`；`acp/opencode` 无白名单 API Key 环境变量时恒保持 `'unknown'`（即使 `--models` 成功发现免费模型也不覆写为 `'present'`）；**`acp/copilot` 快查受限只读例外**：存在令牌环境变量（`COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`）时返回 `'present'`，未设置令牌时允许受限只读宿主 `~/.copilot/config.json`（剥离 JSONC `//` 注释）中的非敏感登录元数据（`loggedInUsers` / `lastLoggedInUser`）以区分 `'present'` 与 `'missing'`（绝不读取或提取 OS 钥匙串凭据，亦不证明钥匙串登录未过期）；`acp/custom` 恒为 `'unknown'`；
    - `judgeSafety: 'zero-tool-enforced' | 'os-readonly-enforced' | 'advisory'`（`acp/opencode` 与 `acp/copilot` 均报告 `'advisory'`）；
    - `readonlyFsEnforced: 'enforced' | 'none'`（`acp/opencode` 与 `acp/copilot` 均报告 `'none'`）。
  - 探测自定义 ACP 时通过可重复参数 `--acp-command <arg>` 传入（传递以 `-` 开头的参数写作 `--acp-command=--flag`，仅限单个 `acp` 目标）；查 `acp/custom` 且未传 `--acp-command` 时返回 `available: false`、`credentialState: 'unknown'`、`level: 'host-shared'` 及诊断提示，不误探 `agy`。
  - **显式只读模型发现（`--models`）**：仅在显式传入 `--models` 时，对 `available: true` 且非 `credentialState: 'missing'` 的驱动在 **15 秒超时**保护下执行零模型生成费的只读探测，返回 `modelsSource: 'dynamic' | 'builtin' | 'unavailable'`、`models?: EvalDriverModelInfo[]`（`id`、`displayName?`、`description?`、`efforts?`、`defaultEffort?`、`isDefault?`、`source`、`effectiveEndpoint?`，ACP 模型列表按 `id` 去重）与经脱敏的 `modelsDiagnostic?`：
    - 名称和说明经过脱敏，分别最多 120 和 240 个字符。敏感文本可单独省略，结构标识（含端点、档位）命中敏感特征时丢弃整条模型。省略 `efforts` 表示未知，`[]` 表示明确不支持，非空数组只列已核实档位。会话继承的强度不能作为 `defaultEffort`。
    - 仅对 6 个内建通道（`codex` / `pi` / `claude` / `acp/agy` / `acp/opencode` / `acp/copilot`）复用隔离临时认证（探测结束立即销毁、全部输出与诊断脱敏）；**严禁向 `acp/custom` 复制或透传任何其他驱动凭据**；
    - 只读探测路径：Pi 在隔离临时目录以 `pi --mode rpc --no-session --no-extensions` 获取 `provider/id` 清单，逐模型查询可用思考档位（排除 `off`，明确无推理或仅有 `off` 时返回 `[]`，个别查询失败或超时则省略该项 `efforts`）、`acp`（`agy` / `opencode` / `copilot` 及带 `--acp-command` 的 `custom`）只读 `initialize` + `session/new`（零 `session/prompt` 立即关闭；`acp/agy` 在 15 秒总时限内按单在途 RPC 经 `session/set_config_option` 逐模型读取对应 `thought_level`，切换失败或超限时对未确认的非当前模型省略 `efforts`，绝不广播默认模型档位）、`codex app-server` 只读 `initialize` + `model/list`、`claude --print --input-format stream-json --output-format stream-json --verbose` 只读 `control_request: initialize`；未登录、超时或协议不可用时诚实返回 `modelsSource: 'unavailable'`、`models: []` 与脱敏诊断。
- **职责分层与覆盖边界**：
  - CLI 负责校验、预演、执行与报告。日常运行无跑前独立准入门禁。通用用例与 Oracle 质量复核归 `agent-skill`，授权、运行编排、冻结证据归因与决策复核归 `aw-skill-eval-runner`。
  - **无头评测覆盖缺口**：无头评测引擎支持 `single-turn`、轮次级 `scripted`（含条件分支）与受控 `simulated-user` 多轮交互，**不拦截单轮中途提问（`mid-turn prompt`）**（该类交互超出无头评测边界，不在 CLI 引擎内实现）。
- **逐子命令帮助与严格参数校验**：顶级 `--help` 与任意命令/分组 `<command> --help` 均由单一声明源生成（文本模式保持 ≤45 行紧凑摘要，加 `--json` 返回结构化选项、示例、输入骨架与退出码表）；未知命令、无位置参数命令的多余位置词、跨命令未声明选项及拼写错误均以 `invalidArguments`（退出码 `2`）拒绝并附带纠错建议与 `<command> --help` 指针。
- **退出码与错误 JSON 外壳**：命令行错误统一输出脱敏 JSON `{ code, exitCode, message, outputDir? }`，`exitCode` 与进程退出码一致。`0` 命令正常完成（包含带失败/出错 Trial 的完整评判或盲评报告正常返回）、`1` 执行、隔离冲突、模拟用户准备期安全拒绝或评判/清理失败（含 `hostIsolationConflict`、`simulatorSafetyInsufficient`、`caseExecutionModified`、`incompleteFrozenRun`、`failFastTriggered`）、`2` 续跑条件漂移（`resumeConfigMismatch`）、参数、未知预设（`unknownPreset`）、缺目标/缺模拟用户/分档冲突/无匹配分档预设/空矩阵（`missingTargets`、`missingUserSimulator`、`tierConflict`、`unknownTierTarget`、`emptyMatrix`）或结构解析错误、`3` 敏感或非法配置拒绝（`sensitiveConfigRejected`、`invalidConfig`，含损坏配置文件拒写与删除被引用默认评判器，及物化配置阻断）、`130` / `143` 对应 `SIGINT` / `SIGTERM` 取消（`interrupted`）。若命令因进程清理未确认而中止，即使同时收到 `SIGINT` 或 `SIGTERM`，也优先报告 `processCleanupUnconfirmed` 并以 `1` 退出。已开始记录进度时，`progress.jsonl` 的 `aborted` 事件也保留该错误码。

### 6.2 套件合同（`aw.eval-suite.v1`）、用例寻址与机器告警

- **最小合法用例**：仅需 `id`、`prompt` 与至少 1 项 `required: true` 检查（`checks` 默认 `required: true`）。
- **完整顶层与用例字段**：
  - `schemaVersion: "aw.eval-suite.v1"`
  - `suite`: `{ id, title?, targetSkill?, targetTier?, defaults?: { timeoutMs?, maxTurns?, shortCircuitOnRequiredMechanicalFailure? } }`（`suite.id` 禁止含 `:`；`targetTier` 为可选 4 档封闭枚举 `EvalTier = 'fast' | 'standard' | 'strong' | 'frontier'`，**不参与 `caseExecutionDigest` 或 `gradingDigest` 计算**，为存量套件补标不会使已有冻结 `<runDir>` 重评失效）
  - `cases[]`:
    - `id`（禁止含 `:`）、`title?`、`split?`（`train | validation | regression | capability | sanity`）、`tags?`、`applicableVariants?`（显式声明适用变体，避免跨配置误套 Oracle）；
    - 可选 `timeoutMs`。用例、套件默认值和计划均须为 1 至 2,147,483,647 的整数毫秒。依次取 `case.timeoutMs`、`suite.defaults.timeoutMs`、`plan.timeoutMs`，缺省 300000。每次 Trial 共享一个总时限，覆盖所有对话、显式压缩、模拟用户和实时命令检查。每项 `judge-rubric` 评判复用同一时长。
    - `prompt` 与可选 `explicitSkill`。后者限单个名称 `/^[a-z0-9][a-z0-9-]*$/`。当前变体已物化同名 Skill 且目标驱动具备 `explicitSkillInjection: "native-prefix"` 时，首轮在原始 `prompt` 前加 Codex 的 `$<skill>`、Pi 的 `/skill:<skill>`、Claude 或 `acp/agy` 的 `/<skill>`，以空格分隔，已有相同前缀时不重复添加。未物化或被消融时原样发送；驱动不支持原生显式前缀（`acp/opencode`/`acp/copilot`/`acp/custom`）时预演即报阻断告警 `explicitSkillUnsupported`。后续轮次沿用交互输入。`run --dry-run` 用 `explicitSkills?: { caseKey, skill }[]` 列出声明，实际加载另行取证。
    - `workspace?`: `{ files?, fixtureDir?, setupCommands?, pathPrepend?, git? }`；
    - `interaction?`（三态可区分联合）：
      - `{ mode: 'single-turn' }`（默认）；
      - `{ mode: 'scripted', replies: Array<string | { action: 'compact' } | { matchPattern?: string; reply: string } | { branches: ReadonlyArray<{ matchPattern: string; reply: string }>; defaultReply?: string }>, maxTurns?: number }`（轮次级多轮，默认 `maxTurns = 6`；`branches` 须为非空数组、每项 `matchPattern` 为非空合法 JS 正则且 `reply` 非空，`defaultReply` 可选非空，同一步禁止同时声明 `branches` 与 `reply`/`matchPattern`；按序首命中发送对应 `reply`，全未命中发 `defaultReply` 或正常结束，`trajectory.jsonl` 的 `user_turn` 记 `source: 'scripted'` 与 `branchIndex?: number | 'default'`）；
        - `{ action: 'compact' }` 只能包含这一项，要求 `turn-complete` 停止策略。压缩不占对话轮，下一步必须是非空字符串、无条件 `{ reply }` 或带 `defaultReply` 的分支。禁止连续压缩或以压缩结尾。`maxTurns` 必须足以执行最后一次压缩后的回复（计入首轮）。
        - 助手正常结束后才在同一会话执行压缩。轨迹记 `{ type: 'compaction', turnIndex, trigger: 'explicit', preTokens?, postTokens? }`，用量计入 `executionUsage`。会话未建立、驱动拒绝、无法核验完成、压缩中超时或取消时报 `compactionFailed`。前置条件未命中导致漏执行或压缩后没有实际用户轮及对应结束事件时报 `compactionNotExecuted`。两者均使 Trial 出错，进程清理未确认时优先报 `processCleanupUnconfirmed`。
      - `{ mode: 'simulated-user', persona: string, goal: string, stopCondition: string, maxTurns?: number }`（三项文本必填非空；`maxTurns` 按 `case.interaction.maxTurns ?? suite.defaults.maxTurns ?? 6` 解析且须为 `2..20` 正整数；仅当助手以 `completed` 结束且当前轮次 `< maxTurns` 时调用受控模拟用户，返回 `schemas/simulated-user-output.schema.json` `{ action: 'reply' | 'stop', reply?, reason }`，`'stop'` 记 `user_simulator_stop` 正常结束，回复记 `user_turn` 与脱敏 `simulatorReason`）；
      - 全部 `branches` / `defaultReply` 与 `simulated-user` 字段均计入 `caseExecutionDigest`（不支持单轮中途 `mid-turn prompt` 拦截）。
    - `stopPolicy?`: `{ kind: 'turn-complete' }`（默认）或 `{ kind: 'after-first-skill-load', maxSeconds?: number }`，与 `checks` 严格正交；
    - `checks`: 确定性检查（8 类）与语义评判检查（`judge-rubric`）的非空数组，每项含唯一 `id` 与默认 `required: true`，且每题至少包含 1 条 `required: true` 检查；
    - `gradingPolicy?`: `{ shortCircuitOnRequiredMechanicalFailure?: boolean }`（默认 `true`）；
    - `auditNotes?`: `{ rationale?, minimalCounterexample?, errorCost?: 'high' | 'medium' | 'low' }`。
- **全局寻址与防碰撞**：
  - 全局唯一键 `caseKey = "<suiteId>::<caseId>"`（因 `suite.id` 与 `case.id` 均禁止含 `:`，`(suiteId, caseId) -> caseKey` 严格单射）；
  - 落盘目录名 `caseDir = "<sanitized-suite>__<sanitized-case>__<sha256-8hex(suiteId + '\0' + caseId)>"`；
  - 校验阶段强制核对全部 `caseKey` 唯一且 `caseDir`（忽略大小写）零碰撞，碰撞直接报错拒绝。
- **安全相对路径**：所有工作区文件路径、`fixtureDir`、`pathPrepend`、`expectedFile` 与检查路径禁止符号链接、绝对路径、逃逸段、Windows 保留设备名，且工作区路径禁止落入 `.git`、`.agents`、`.codex`、`.aw`、`.claude`、`.gemini`、`.pi`、`.copilot`、`.grok`、`.opencode` 及 `.github/skills`。
- **可选 Git 夹具**通过 `workspace.git = { defaultBranch?, commits, staged?, unstaged?, setupCommands? }` 声明。分支默认 `main`，每段须满足 Git 和 Windows 文件名限制，禁止尾点与设备名。必填的非空 `commits` 数组按序提供 `{ message, files?, delete? }`，消息非空，`delete` 为相对文件路径数组，`files`、`staged`、`unstaged` 均为相对文件路径到文本的映射。全部路径遵循上述工作区限制。非法声明在创建输出前以 `invalidArguments`（退出码 2）拒绝。
  - 先冻结 `fixtureDir`、`files` 与 `workspace.setupCommands` 的结果，作为首提交基底。每个提交先删除指定路径及其空出的父目录，再用 `files` 覆盖同名文件。Git 声明中的文件文本统一 LF，提交使用固定作者与递增 UTC 时间。提交完成后依次写入并暂存 `staged`、仅写入 `unstaged`。
  - `workspace.git.setupCommands` 是可选字符串数组，每项必须含非空白字符且不得含 NUL。每次建仓在写完 `unstaged` 后，按数组顺序在工作树根目录逐条执行（POSIX 用 `/bin/sh`，Windows 用 `cmd.exe`），可创建分支、本地 bare remote 或可执行 Git 钩子。建仓完成后，顶层 `.git` 必须是实际目录。工作树其余部分不得含符号链接、多硬链文件、特殊节点或嵌套 `.git`。通过校验后才注入插件、排除评测目录并采集初始文件与 Git 状态。每条命令受用例 `timeoutMs` 与取消信号约束，执行 Trial 时还受总时限约束。命令非零退出或完整性校验失败即停止建仓，Trial 记 `error` 和 `gitFixtureInitFailed`，不启动被测会话。进程清理未确认时优先记 `processCleanupUnconfirmed`。
  - 建仓（含 Git 准备命令）与采样均使用隔离的基础环境，绕开 `pathPrepend`。评测目录 `.agents/`、`.claude/`、`.codex/`、`.aw/` 由 `.git/info/exclude` 与各注入目录的本地忽略规则排除，避免项目反匹配规则引入噪音。文件差异忽略顶层真实 `.git/` 目录，仍拒绝链接、gitdir 文件与嵌套 `.git`。
- **双摘要与静态陷阱告警（`aw dev eval cases validate --json`）**：
  - 返回 `{ cases, warnings }`：每条用例附带 `caseExecutionDigest`（绑定 `prompt`、`explicitSkill`、规范化 `workspace` 含完整 `git` 声明及 `fixtureDir`/`pathPrepend` 规范目录内容摘要、生效 `interaction`、`stopPolicy`、`timeoutMs` 与 `maxTurns`）与 `gradingDigest`（绑定 `checks`（含完整 `git-state` 约束）、`gradingPolicy` 与全部 `expectedFile` 原始字节 SHA-256）；
  - 顶层 `warnings: EvalWarning[]` 确定性检出 `stopPolicyMayCauseUnscored`（`stopPolicy.kind === 'after-first-skill-load'` 与 `trigger-loaded` 的 `expectedLoaded: false` / `expectedLoadedSkills` 或 `tool-trace` 的 `forbidCall` / `maxCalls` 等缺席/全程尾部断言同处一题）与 `broadCommandBanMayBlockReadOnlyShell`（`prompt` 含笼统禁命令短语如“不要运行任何命令”且未限定为写入/修改/构建/发布/业务/测试命令，提醒跨宿主只读 shell 阻塞风险）。

### 6.3 用户级预设（`aw.eval-config.v1`）、4 档确定性分档、实验计划与预演核算（`--dry-run`）

#### 用户级预设（`aw.eval-config.v1`）与 `config show / set-* / unset`

- **白名单格式**：用户级预设 `EvalUserConfigV1` 仅允许以下顶层键：
  - `schemaVersion: "aw.eval-config.v1"`；
  - `defaultJudge?`: 引用 `judges` 具名 key 或内联 `EvalConfiguredAgentRef`；
  - `judges?`: `Record<string, EvalConfiguredAgentRef & { label?: string }>`（键名非空且不含 `:`；**严禁为 `judges` 声明 `tiers`**，评判器与被测档位彻底解耦）；
  - `targets?`: `Record<string, { label?: string; materializationPlatform: PlatformTarget; agent: EvalConfiguredAgentRef; tiers?: readonly EvalTier[]; default?: boolean }>`（键名须为合法路径段标识符；`tiers` 为可选非空无重复 `EvalTier` 数组；`default?: boolean` 在分档展开时作为同档默认筛选标记，并供 `config show` 选型参考）。
  - `profiles?` 以名称索引预设组合。每项只接受可选的 `label`、`defaultJudge`、`userSimulator` 和必填的非空 `targets` 数组。数组元素只含 `ref` 和可选的 `judge`。`ref` 必须引用本配置已有的 `targets` 键且不得重复。三个评判器或模拟用户引用都必须是本配置已有的 `judges` 键。`config.targets` 本身禁止 `judge`。组合中禁止内联代理、命令、隔离或授权选项。
  - `pricingOverrides?` 为模型 ID 到单价对象的映射，字段为 `inputPerMillionUsd`、`outputPerMillionUsd` 和可选的 `cacheReadPerMillionUsd`、`thinkingPerMillionUsd`，单位为美元每百万 Token。仅接受非负有限数值。缓存读取和思考单价缺省时分别沿用输入和输出单价。
- **配置代理与安全拒绝**：
  - `EvalConfiguredAgentRef` 仅允许 `driver`（`codex | pi | claude | acp`）、`model`（必填非空且不以 `-` 开头）、`effort?`（`/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`）与 `acpPreset?: 'agy' | 'opencode' | 'copilot'`；严格禁止 `'custom'`、`acpCommand`、`extraArgs`、`allowUnrestrictedJudge`、`allowPartial`、`isolation` 降级、自动授权阈值与 `trials`/`concurrency`/`suites`/`variants`。
  - **敏感键名 + 字符串值双向拦截**：递归检查任意键名（如 `secret`/`password`/`token`/`apiKey`/`credential`/`authorization`）与任意字符串值（含通用 URL userinfo `://<userinfo>@`（任意 `://[^/\s@]+@` 形式，脱敏输出 `://[REDACTED]@`）、`sk-`、`gh[pousr]_`/`github_pat_`、`bearer ` 及 `token|password|secret|api_key` 赋值特征），命中即以 `sensitiveConfigRejected`（退出码 `3`）拒绝且**错误消息绝不回显原值**；其余结构错误以 `invalidConfig`（退出码 `3`）拒绝。
- **路径查找、原始根 `..` 校验与 `noLinks` 守卫**：
  - 优先级：`--no-config`（直接禁用，返回 `source: 'disabled', configPath: null, exists: false`）> `--config <file>`（须为绝对路径，只读时文件缺失报 `invalidArguments` 退出码 `2`）> `$AW_SKILL_EVAL_CONFIG`（非空时须为绝对路径，只读时文件缺失报 `invalidArguments` 退出码 `2`）> 默认 OS 用户路径（POSIX：绝对 `$XDG_CONFIG_HOME/aw-skill-eval/config.json` 或绝对 `$HOME/.config/aw-skill-eval/config.json`；Windows：绝对 `%XDG_CONFIG_HOME%` 或绝对 `%APPDATA%` 下的 `aw-skill-eval/config.json`）；
  - 拼接路径前即校验 `--config`、`$AW_SKILL_EVAL_CONFIG`、`$XDG_CONFIG_HOME`、`$HOME`/`%APPDATA%` 原始路径段不含 `..`（命中即报 `invalidArguments`，退出码 `2`）；拒绝相对路径、Windows 盘符相对路径（如 `C:foo`）与无盘符根相对路径（如 `\foo`）；默认路径对应环境变量缺失或默认文件不存在时只读返回 `exists: false` 空配置，**绝不回落 `cwd`**；所有读写路径均执行 `noLinks` 检查。
  - `aw dev eval config show [--config <file> | --no-config] --json` 返回经脱敏的 `{ configPath, source, exists, config }`。
- **原子安全写预设子命令（`config set-target` / `set-profile` / `set-judge` / `set-default-judge` / `unset`）**：
  - 仅此 5 条子命令允许写用户预设文件（`run`、`regrade`、`doctor`、`drivers inspect` 仍严格只读）；传入 `--no-config` 或无法解析可用配置路径时直接报 `invalidArguments`（退出码 `2`），绝不回落 `cwd`；`set-target` 的 `--default` 与 `--no-default` 互斥；
  - **损坏保护（fail-closed）**：目标路径已存在但非普通文件、含符号链接（`noLinks`）、JSON 损坏、schema 非法或含敏感凭据时，一律报 `invalidConfig` / `sensitiveConfigRejected`（退出码 `3`），**绝不覆盖原文件**；文件不存在时初始化为新 `aw.eval-config.v1`；
  - 内存中经 `parseUserConfig` 全量校验后，通过同目录 `fs.open(temp, 'wx', 0o600)` 写临时文件并原子 `rename` 落盘，异常时仅清理本次成功创建的临时文件；
  - `config set-target --default` 支持跨档并存，若同档已有其他 `default: true` 目标则在回执 `warnings` 与文本输出明确提醒共存默认清单；
  - `config set-profile` 整条替换同名组合，重复传 `--target` 指定各目标与可选评判器。例如 `aw dev eval config set-profile cross --target a:judge-b --target b:judge-a --default-judge shared`。之后用 `run --plan plan.json --profile cross --dry-run --json` 核对配对。`config unset profile cross` 只删除组合。
  - `unset target` 或 `unset judge` 删除任何组合仍引用的预设时返回 `invalidConfig`，退出 `2`。请先修改或删除引用它的组合。
  - `config unset judge <name>` 支持删除既有合法键名，若该键正被 `defaultJudge` 字符串引用则报 `invalidConfig`（退出码 `3`）拒绝删除；删除不存在键报 `unknownPreset`（退出码 `2`）。

- **价格缓存与离线运行**。`pricing show` 只读返回 `cachePath`、`exists`、`source`、`fetchedAt`、`modelCount`、`overrideCount`。`pricing sync` 从 `models.dev`（默认 `https://models.dev/api.json`）或指定的无用户凭据 HTTP(S) 同格式来源拉取，原子更新配置文件同目录的 `pricing-cache.json`（`aw.eval-pricing-cache.v1`），返回缓存信息，不含 `overrideCount`。显式同步失败报 `pricingFetchFailed`，检查来源、代理与目录权限后重试。
  - 正式 `run` 在可定位缓存且没有可用缓存时自动尝试一次拉取，超时 10 秒，遵循 `HTTPS_PROXY` / `NO_PROXY`。失败仅告警 `pricingFetchFailed`，未能定价的估算为 `null`。`--no-pricing-fetch` 保留本地价格但禁止自动拉取。`--no-config` 同时禁用预设和价格缓存。已有可用缓存时不自动刷新。预演、`regrade`、`report`、`compare` 均不隐式联网取价。
  - 定价先匹配 `pricingOverrides`，再查缓存，支持去除模型 ID 首个提供商前缀。CLI 重评仅在显式 `--config <file>` 时应用价格覆写。`report` 读取已冻结的统计。

#### 实验计划合同（`aw.eval-plan.v1`）与 4 档确定性展开

- `EvalRunPlanV1` 的 `schemaVersion` 固定为 `"aw.eval-plan.v1"`。
- `metrics?` 支持 `primary?: "itt" | "valid"`（默认 `"itt"`）及 `baselineVariant?: string`（须为已有变体 ID，默认首变体）。主口径决定报告主列，不影响其他指标的计算。
- `failFastConsecutiveErrors?` 是非负整数，默认 `5`，设为 `0` 关闭。按完成顺序累计连续同类 Trial 错误，成功清零，错误类别变化重新计数。达到阈值停止派发，等待在途清理，记录 `status: "aborted"`、`code: "failFastTriggered"` 并退出 `1`。
- `suite`: 单个或多个 `aw.eval-suite.v1` 路径（相对计划文件解析；`run --suite <file>...` 可覆盖 `plan.suite`，此时相对调用者 `cwd` 解析）
- `filter?`: `{ caseKeys?, splits?, tags? }`
- `variants[]`: `{ id, label?, subject: SubjectVariantSpec }`，其中 `SubjectVariantSpec` 为判别联合：
  - `{ kind: 'none' }`（纯无 Skill 基线，零依赖 `aw` CLI）；
  - `{ kind: 'skill-dirs', dirs: string[], targetSkill? }`（直接加载指定 Skill 目录，零依赖 `aw` CLI）；
  - `{ kind: 'aw-plugins', plugins: Record<string, Record<string, unknown>>, scope?, targetSkill?, ablateSkills?, runtimeMode?, workspaceRoot? }`（经子进程调用公开 `aw dev eval materialize` 生成只读模板）。
- `profile?: string`、`targets?` 与 `targetTier?`：
  - `targets[]` 严格分离 **`materializationPlatform: PlatformTarget`** 与 **`agent: EvalAgentRef`**（`driver`、`acpPreset?`、`acpCommand?`、`model?`、`effort?`、`extraArgs?`），另支持 `isolation?: 'default' | 'strict'` 及 `{ ref: "<targetPresetName>", id?, label?, isolation?, judge? }` 预设引用；存在有效组合或分档来源时允许省略 `plan.targets`；
  - 内联目标和 `{ ref }` 均可在计划中指定 `judge`，接受 `config.judges` 预设名、`driver[/preset]:model[@effort]` 或内联 `EvalAgentRef`。例如 `"targets": [{"ref":"a","judge":"judge-b"},{"ref":"b","judge":"judge-a"}]` 在同一运行目录交叉评判。目标预设 `config.targets` 禁止写入 `judge`。传 `--target` 或 `--tier` 会重建目标集合，原目标上的评判器随之失效。
  - 每条 `judge-rubric` 依次取本次 `--judge`、`check.judge`、生效目标的 `judge`、`plan.grader.defaultJudge`、生效组合的 `defaultJudge`、`config.defaultJudge`。应在一次预演中核对各目标的实际评判器，避免检查级或命令行设置覆盖互评。
  - `targetTier?: EvalTier`（`'fast' | 'standard' | 'strong' | 'frontier'`）声明计划级目标档位；
  - 计划内 `profile`、`targets`、`targetTier` 三者互斥，CLI 的 `--profile`、`--target`、`--tier` 也互斥。显式 `cells[]` 要求固定 `plan.targets`，禁止计划指定组合或分档，也禁止 CLI 通过上述任一选项覆盖。冲突返回 `invalidArguments`，退出 `2`。
- `cells?`: 可选显式 `(variant, target)` 矩阵单元列表，省略时自动取 `variants × targets` 笛卡尔积（ID 为 `<variant>__<target>`）。
- `trials`（正整数）、`concurrency?`（正整数，默认 `1`，分别限制被测 Trial 和结尾初评的并发数）、`timeoutMs?`（默认 `300000`）、`userSimulator?`（内联 `EvalAgentRef`、具名评判预设名或 `driver[/preset]:model[@effort]`）、`grader?`（`defaultJudge?` 支持内联 `EvalAgentRef`、具名评判预设名或 `driver[/preset]:model[@effort]`；`allowUnrestrictedJudge?`）。
- **模拟用户配置解析（复用 `config.judges` 安全预设池）**：`--user-simulator <spec-or-preset>` > `plan.userSimulator` > 生效组合的 `userSimulator`（含 `:` 按 `parseAgent` 解析，不含 `:` 查 `config.judges[name]`，未命中报 `unknownPreset` 退出码 `2`；不新增第三套用户预设表）。活跃用例含 `simulated-user` 但未解析出模拟器时，`--dry-run` 发射阻塞告警 `missingUserSimulator`，`run` 退出码 `2`。
- **7 级目标来源优先级**。按 `plan.filter` 筛选活跃用例与套件后，只选首个生效来源。`targetResolutionSource` 记录选择结果。

  | 顺序 | 目标来源 | 记录值 |
  | --- | --- | --- |
  | 1 | `--profile` | `cli-profile` |
  | 2 | `--target`，可重复指定目标预设 | `cli-target` |
  | 3 | `--tier` | `cli-tier` |
  | 4 | `plan.profile` | `plan-profile` |
  | 5 | `plan.targets` | `plan-targets` |
  | 6 | `plan.targetTier` | `plan-tier` |
  | 7 | 活跃套件的 `suite.targetTier` | `suite-tier` |

  - 仅第 1、4 级选中的组合参与角色解析。用 `--target` 或 `--tier` 覆盖 `plan.profile` 时，原组合的默认评判器和模拟用户同时失效。CLI 覆盖导致原目标级互评配对丢失或改变时，预演与运行发出 `targetJudgeOverridesCleared`，预演禁止自动授权。
  - 第 7 级无档位时报 `missingTargets`，多个不同档位时报 `tierConflict`，均退出 `2`。
  - **单档展开规则**：筛选 `config.targets` 中 `tiers?.includes(tier)` 的预设——0 命中报 `unknownTierTarget`（退出 `2`，零借档回退）；命中中存在 `default: true` 则仅取全部 `default: true` 项，否则展开该档全部命中项（保持配置顺序）；
  - **档位错配提醒（`targetTierMismatch`，`severity: 'warn'`，非阻断）**：仅按实际生效目标与解析来源对照各活跃套件的 `suite.targetTier = T`（忽略已被 CLI 覆写的旧 `plan.targetTier`）——经分档展开且 `resolvedTargetTier !== T`，或经预设引用且该预设声明了 `tiers` 但不含 `T` 时发射提醒；
  - `run` / `regrade` 的 `--judge <agent-or-preset>`：含 `:` 时按 `parseAgent` 解析，不含 `:` 时按具名键查 `config.judges[name]`（未命中报 `unknownPreset` 退出码 `2`）。
- **敏感插件拒绝与自包含冻结**：展开全部目标、评判与模拟用户并完成 `resolveAcpPreset` 归一化后，基于最终展开出的全部目标 `materializationPlatform` 执行敏感键名规则及目标插件 manifest `sensitive: true` 校验（命中抛出 `sensitiveConfigRejected` 退出码 `3`）并计算 `cells`，最后将展开终值 `targets[]`、`targetResolutionSource`、`resolvedTargetTier?` 与生效 `userSimulator?` 冻结写入 `<runDir>/plan.snapshot.json`。

`regrade` 和单运行 `compare` 默认沿用冻结计划的 `concurrency`，跨运行对比取两份计划中的较小值，缺省按 `1` 计算。可用 `--concurrency <n>` 或 API 的 `GradeOptions.concurrency`、`CompareOptions.concurrency` 覆盖本次上限。CLI 要求十进制正安全整数，`--dry-run` 同样校验，非法值退出 `2`。重评按 Trial 并发，盲评按配对并发，每对内部仍依次执行 AB 和 BA。并发度不改变调用预算或结果排列。

#### 预演核算、无盘草案预演、弱缓存估算与紧凑人话决策卡（`run / regrade / compare --dry-run`）

- 新运行须传 `--plan`（正式执行可省略 `--out` 自动落仓外默认缓存，或显式传安全新目录）；**无盘草案预演**支持 `run --plan - --dry-run [--plan-base-dir <dir>] --json` 从 `stdin` 读取 UTF-8 JSON 计划草案（上限 1 MiB，拒绝空输入/非 JSON，相对 `suite`/`workspaceRoot`/`dirs` 按 `--plan-base-dir` 解析，默认 `process.cwd()`，正式执行禁止 `--plan -`）。`run`、`regrade`、`compare` 的 `--dry-run` 不调用模型、不拉定价、不执行用例脚本或 `acpCommand`、不发布输出。新运行预演不物化，`run --resume <run-dir> --dry-run` 在临时目录重新物化核对摘要，完成后清理。
- **紧凑单一事实源 `humanSummary`（3–5 行核心摘要）**：未传 `--json` 时直接输出确定性生成的中文决策卡 `report.humanSummary`；传 `--json` 时返回完整 `EvalDryRunReportV1`（`schemaVersion: 'aw.eval-dry-run.v1'`，`mode: 'run' | 'regrade' | 'compare'`）并内含同源 `humanSummary`：
  - 3–5 行涵盖判定与范围/分角色调用上限、各角色模型/档位/渠道要点、历史参考耗时与 API 等价/实报现金区间（或冷启动提示）及取价说明、真实风险/阻断注意项；严禁包含内部 schema 名、JSON 键名或原始英文错误码，逐题明细留在 JSON；
  - `regrade` 与 `compare` 预演卡仅陈述确定事实与调用上限（不重跑被测模型；`regrade` 报告复用的 `completedFrozenTrials` 条已完成结果、最多重新评分 M 次及短路说明；`compare` 报告对齐用例数、配对数 `pairedCount`、正反双序每个待评配对最多两次评判与默认不传来源标签或轨迹）；`run --dry-run` 含 `simulated-user` 时按 `effectiveMaxTurns` 核算 `maxSubjectTurns` 与 `maxUserSimulatorCalls` 并在 `humanSummary` 单列模拟用户模型、最大额外调用次数与“含动态多轮须人工确认”。
- **三态能力核验、配置来源与防呆字段**：
  - `capabilityChecks[]` 按 `(cellId, caseKey?, kind: 'explicitSkill' | 'instructions' | 'compaction')` 输出三态 `applicability: 'verified-applicable' | 'excluded' | 'pending-materialization'` 与 `supported`：适用变体中的活跃压缩用例均记 `compaction` 且为 `verified-applicable`，不支持时发出目标级阻断告警 `compactionUnsupported`，正式执行在任何 Trial 开始前退出 2。对技能与指令注入，`none` 基线排除两项、`ablateSkills` 排除对应 Skill、`offline-export` 仅排除 `instructions`、`aw-plugins` 动态变体标 `pending-materialization`（绝不假绿，正式运行物化后首笔模型调用前完成最终核验）；非 `excluded` 组合遇不支持显式技能报阻断 `explicitSkillUnsupported`，遇不支持指令注入报警告 `instructionsUnsupported` 并取消自动放行；
  - `configLoaded: { exists, source }` 与角色级 `configOrigin: 'preset' | 'inline-plan' | 'suite-check' | 'cli-override' | 'frozen-snapshot'`：当 `configLoaded.exists === false`（含 `--no-config`）且存在 `'inline-plan'`/`'suite-check'` 角色时发 `unconfiguredRoleSelection` 并取消自动放行；
  - 目标含内联 `extraArgs` 时经脱敏写入 `sideEffects.targetExtraArgs`、发 `extraArgsDisclosed` 并取消自动放行；
  - 含 `aw-plugins` 变体时生效输出目录（含默认缓存根）落于 `workspaceRoot`、`AW_HOME`、用户配置目录或平台配置根内时，预演即报阻断 `unsafeOutputDirectory`；
  - `estimate?: EvalDryRunEstimate`（来自配置目录旁无锁可丢弃弱缓存 `usage-cache.json`，`schemaVersion: 'aw.eval-usage-cache.v1'`，`--no-config` 禁用，按 `(role, driver, acpPreset?, model, effort, channel)` 维护单桶 ≤32 条、总桶 ≤256 条 LRU 滑窗，满 3 条样本输出并发折算后的 p25/p75 区间）：含 `basis`（`'history' | 'partial-history' | 'insufficient-history'`）、`minBucketSamples`、`durationMsRange`、`estimatedApiCostUsdRange`、`billedCostUsdRange`、`pricedInvocationRatio`、`unpricedModels`；缺失或损坏时静默降级并在下次成功采样后原子重建，仅未知高版本或不安全路径跳过写回。
- **结构化字段与安全放行边界**：
  - `targets[]`、`judges[]` 和 `userSimulator` 中的生效代理披露 `effectiveEndpoint`（`provider`、`channel`、`baseUrlHost`）与 `configOrigin`。省略 `effort` 发非阻断告警 `effortUnset`。`run` 的 `willFetchPricingCache` 表示正式执行是否尝试联网取价；省略 `--out` 时返回 `defaultOutputRoot`。
  - 上下文与分档字段：`autoAuthorizeLimit`（`run: 10`，`regrade: 20`，`compare: 20`）、`suites[]`、`variants[]`、`outputDir?`、`defaultOutputRoot?`、`runDir?`、`completedFrozenTrials?`、`pairedCount?`、`userSimulator?`、`targetResolutionSource?`、`resolvedTargetTier?`、`capabilityChecks?`、`estimate?`、`humanSummary`；
  - `estimatedCalls.maxSubjectTurns` 仅计首轮与非压缩回复轮，受 `maxTurns` 限制。可选 `maxCompactionCalls` 按适用用例和单元的待执行 Trial 数乘压缩步数求和，续跑仅计剩余量，零次省略。引擎调用上限 `maxEngineInvocations` 为 `maxSubjectTurns`、`maxCompactionCalls`、`maxJudgeCalls` 和 `maxUserSimulatorCalls` 之和，省略项按零计。
  - 核算字段：`resolvedSuites`、`selectedCaseCount`、`applicableCellCount`、`trials`、`estimatedCalls`、`sideEffects`（含 `targetExtraArgs?`、`localGitFixtures?`、`setupCommands`、`pathPrepend`、`commandChecks`、`acpCommands`、`awMaterializeVariants`、`hasAnyExternalSideEffects`）、`targets` 与 `judges`；
  - 单纯本地建仓不计外部副作用。`sideEffects.setupCommands` 按 `caseKey` 每题列一条 `commands` 清单。仅新建 `run` 列出静态 `workspace.setupCommands`，续跑复用冻结结果。有待执行 Trial 或待评分项需要恢复 Git 工作区时，才列出 `workspace.git.setupCommands`（见 6.6）。两者同时列出时静态命令在前。只要列出准备命令，`hasAnyExternalSideEffects` 为 `true`，`canAutoAuthorizeForExplicitUserRequest` 为 `false`。`humanSummary` 提示需确认的本地命令，完整清单见 JSON。
  - `run` 和 `regrade` 预演按待评单元核算。每题每项检查的 `judges[].ref` 始终为 `caseKey + "/" + check.id`。所有活跃目标的评判器与授权结论均等价时合并为一条，省略 `targetId`。分配不一致（含单侧缺失）时每个目标一条，按 `(ref, targetId)` 区分，各自披露准入、隔离和 `credentialExposureRisk`。检查 ID 可含 `@`，不可拼接或拆解 `ref` 推断目标。来源 `source` 可为 `cli`、`check`、`target`、`plan`、`config` 或 `missing`。缺评判器触发阻断 `missingJudgeForRubric`。
  - 同题同检查跨目标使用不同评判器时，`judgesDifferAcrossTargets` 提醒评分尺度可能不同。仅当实际配对中评判器与所评目标短模型名相同、且还有其他不同模型的目标时，才发 `judgeMatchesSubsetOfTargets`。两者均不阻断，纯交叉互评只触发前者。
  - **重评与盲评评判器 `host-shared` 核验**：`dryRunRegrade`、`dryRunCompare` 与 `dryRunPlan` 均对每条生效评判器与模拟用户执行真实 `authIsolation` 核验；凡处于 `host-shared`，发射 `hostSharedIsolation` 告警并加入 `blockingReasons` 取消自动放行（严格隔离下硬阻断）；`compare` 绝不继承冻结计划的 `grader.allowUnrestrictedJudge`；
  - `run`、`regrade`、`compare` 预演遇到尚未获准的 `advisory` 评判器，若只需要默认 `zero-tool`、无 `extraArgs` 和严格隔离冲突，退出 `0`，在 `judges[]` 显示 `blocked: false`、`requiresExplicitOptIn: "allowUnrestrictedJudge"`、`credentialExposureRisk: true`。`blockingReasons` 保留 `judgeSafetyInsufficient`，`canAutoAuthorizeForExplicitUserRequest` 为 `false`。确认临时凭据风险后，显式加 `--allow-unrestricted-judge` 重新预演。缺评判器、强制隔离不达标、评判器附加参数或严格隔离冲突仍阻断。`readonly-agent` 与 `userSimulator` 始终要求各自的强制安全能力，豁免无效。
  - `warnings: EvalWarning[]`（封闭告警码：`effortUnset`、`pricingFetchFailed`、`incompleteFrozenRun`、`targetTierMismatch`、`targetJudgeOverridesCleared`、`stopPolicyMayCauseUnscored`、`broadCommandBanMayBlockReadOnlyShell`、`explicitSkillUnsupported`、`instructionsUnsupported`、`compactionUnsupported`、`unsafeOutputDirectory`、`unconfiguredRoleSelection`、`extraArgsDisclosed`、`compareMultiTurnFinalOnly`、`judgeMatchesSubsetOfTargets`、`judgesDifferAcrossTargets`、`ablatedRequiredTriggerPositive`、`applicableVariantsEmptyMatch`、`missingJudgeForRubric`、`hostSharedIsolation`、`unrestrictedJudgeCredentialRisk`、`readonlyAgentEnforcementRequired`、`caseExecutionModified`、`missingFrozenTrial`、`missingUserSimulator`、`simulatorSafetyInsufficient`、`hostIsolationConflict`、`invalidArguments`、`compareUnmatchedCases`、`compareSimulatorMismatch`、`compareTrajectoryLeakRisk`、`emptyMatrix`、`multiTurnCostUnboundedByTurnCount`）；
  - `canAutoAuthorizeForExplicitUserRequest` 与 `blockingReasons[]`：`mode === 'run'` 要求 `maxEngineInvocations <= 10` 且 `!hasMultiTurn`（含 `simulated-user` 动态多轮恒为 `false`）；`mode === 'regrade'` 放宽为 `maxJudgeCalls <= 20`；`mode === 'compare'` 沿用 `maxJudgeCalls <= 20`（即 ≤10 对）且额外要求无 `--include-trajectory`；三者均要求 `!hasAnyExternalSideEffects`、无 `host-shared`/冲突目标或模拟用户、无 `targetJudgeOverridesCleared`/`unconfiguredRoleSelection`/`extraArgsDisclosed`/`instructionsUnsupported`、全部评判器满足强制安全且非 `host-shared`、未启用 `--allow-unrestricted-judge`/`--allow-partial`、无 `blocking` 告警且矩阵非空（非阻断 `targetTierMismatch`/`judgeMatchesSubsetOfTargets`/`judgesDifferAcrossTargets`/`ablatedRequiredTriggerPositive`/`broadCommandBanMayBlockReadOnlyShell` 不计入 `blockingReasons`）。
  - `ablatedRequiredTriggerPositive` 按 `caseKey` 定位，只有实际依赖的正触发目标技能被移除或缺失时才提醒。

### 6.4 宿主机隔离分级、凭据安全与冻结证据包（`<runDir>`）

- **隔离分级（`strict` | `project-only` | `host-shared`）**：
  - `codex`（`CODEX_HOME` + `HOME` 双隔离，复制 `auth.json` 并按下述白名单重建提供商配置）、`pi`（`--agent-dir` + `--no-extensions --no-mcp --no-context-files --no-prompt-templates --no-skills --skill`）、`acp/agy`（`agy acp --include-default-customizations=false --disable-telemetry`，独立 `HOME` 仅复制 `.gemini/antigravity-cli/antigravity-oauth-token`，屏蔽宿主机用户插件 Skill 且保留项目 `.agents/skills/*`、支持 `trialHome/.gemini/AGENTS.md` 指令注入；隔离注释区分“用户插件全隔离”与 AGY 应用内建 builtin skills）、`acp/opencode`（启动 `opencode acp`，完整隔离 `HOME` 与全部 `XDG_*`，**严禁复制 `opencode.db` 或调用 `opencode auth export`**，仅白名单透传 10 项厂商 API Key 环境变量并纳入脱敏 secrets），以及通过环境变量令牌（`COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN` 按此优先级取首个非空值透传为 `COPILOT_GITHUB_TOKEN`）鉴权的 `acp/copilot`（启动 `copilot --acp --no-auto-update --disable-builtin-mcps --no-custom-instructions`，严禁传 `--trust-folder`）默认达 `strict`；
  - Codex 会话及 `--models` 探测从宿主 `CODEX_HOME`（默认 `~/.codex`）读取 `config.toml`。`--no-config` 只关闭 Eval 用户预设。宿主文件缺失或白名单为空时不生成配置。链接、非普通文件、损坏或超出解析子集的 TOML 会阻止认证准备，诊断不回显内容。
    - 顶层仅保留 `model_provider`、`forced_login_method` 和 `openai_base_url`。仅当前 `model_providers.<id>` 可保留 `name`、`base_url`、`model_catalog_url`、`wire_api`、`env_key`、`env_key_instructions`、`bearer_token_env_var`、`experimental_bearer_token`、`requires_openai_auth`、`supports_websockets`、`http_headers`、`env_http_headers`、`query_params`、`request_max_retries`、`stream_max_retries` 和 `stream_idle_timeout_ms`。宿主模型、权限、项目、插件、Skill、Hook、规则和 MCP 设置均不复制。
    - 仅额外转发 `env_key`、`bearer_token_env_var` 和 `env_http_headers` 指定的非空凭据变量，拒绝覆盖隔离目录和进程控制变量。转发值、令牌、请求头与查询参数值全部纳入脱敏。无 `auth.json` 时，当前提供商的非空令牌、请求头或转发凭据也可使 `credentialState` 返回 `present`。
  - Pi 会话和 `--models` 探测从宿主 `PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）复制 `auth.json`，并独立重建 `models.json`。`--no-config` 不影响这两项。文件缺失或 `providers` 为空时不生成 `models.json`。
    - 仅保留 `providers` 下的 `name`、`baseUrl`、`api`、`apiKey`、`authHeader`、`headers`、`compat`、`models` 及聊天、图像和分类模型的覆盖项。模型元数据、价格、限额和兼容选项按字段筛选，未列入白名单的字段及宿主设置、扩展、Skill 和会话均不复制。
    - `apiKey` 和各级请求头支持字面量及环境变量引用（如 `$KEY`、`${KEY}`），仅转发引用的非空变量，并沿用 Codex 的进程控制变量禁用规则。原值、解析值及其 JSON 转义形式均纳入脱敏。有效密钥或非空请求头可单独使 `credentialState` 返回 `present`。链接、非普通文件、损坏的 JSON、白名单字段类型错误、危险变量和 `!` 凭据命令都会阻止认证准备，仅报告 `Invalid Pi models.json.`。
  - `claude` 在独立环境变量/凭证或精确白名单 `--settings` 环境变量透传（仅既有认证/端点键 `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`/`ANTHROPIC_BASE_URL` 与精确列举的非脚本模型映射键 `ANTHROPIC_MODEL`/`ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL{,_NAME}`/`ANTHROPIC_SMALL_FAST_MODEL`，**严禁按开放前缀 `CLAUDE_CODE_*` 全量透传**）可用时走 `--setting-sources project --strict-mcp-config` 达 `project-only`（被测主体态禁加 `--bare` 并用 `--append-system-prompt-file` 注入 `.aw-instructions.md`）；仅存在 `apiKeyHelper`、非法 `settings.json` 或未知认证/代理键时诚实降级为 `host-shared` 并记录告警（绝不向宿主用户插件目录写入状态）；
  - **仅靠 OS 钥匙串鉴权的 `acp/copilot` 诚实报 `host-shared`**：未设置令牌环境变量但 `~/.copilot/config.json`（JSONC）存在有效 `loggedInUsers`/`lastLoggedInUser` 时，仅复制最小非敏感登录记录至隔离 `COPILOT_HOME/config.json` 并保留宿主 `HOME` 供 OS 钥匙串鉴权，运行时 `actualIsolation` 同步回报 `host-shared` 并扫描 `~/.copilot/{skills,plugins}`、`~/.agents/{skills,plugins}`、`~/.claude/{skills,plugins}`，绝不自动提取系统钥匙串凭据；
  - **隐式/显式 `acp/custom` 统一报 `host-shared`**：凡提供 `acpCommand` 或声明 `acpPreset: 'custom'`，在 `drivers inspect`、`doctor`、`--dry-run`、运行期预检与 Trial 执行全链路一律归一化为 `custom` 并如实报告 `host-shared`（绝不虚报 `strict`）。
  - **硬阻断（`hostIsolationConflict`）**：任一目标或模拟用户处于 `host-shared` 且（开启 `--strict-isolation` / `target.isolation === 'strict'` **或** 检出与目标/排除 Skill 同名的用户 Skill）时，在物化与任何子进程启动前直接拒绝并以退出码 `1` 退出。
- **每 Trial 独立可写沙箱与凭据边界**：
  - 每次 Trial 在 `<runDir>` 之外的系统临时目录实例化独立可写 `trialHome`、`trialAwHome`（`executable-aw-home` 时从模板复制）、`trialAuth` 与 `trialWork`，完整覆写全量宿主覆盖环境变量，注入 `GIT_TERMINAL_PROMPT=0` 与最小 Git 配置（不继承宿主 credential helper）；凡存在 `AW_BIN`（经 `aw dev eval` 自动注入），统一为全部被测对象（含纯静态插件）在沙箱 `bin` 写入同版 `aw` shim（优先级低于用例 `workspace.pathPrepend` 替身）；
  - 临时认证目录与 OAuth token 在活命令检查与产物冻结前删除，严禁落盘于 `<runDir>`；轨迹、输出、Diff 与诊断落盘前均执行凭据脱敏；严禁向 `acp/custom` 透传其他驱动凭据。
- **完全自包含冻结证据包（`<runDir>`，弱状态可删除重建）**：
  - 准备期原子发布只读文件：`plan.snapshot.json`（含全部已展开预设终值、`targetResolutionSource`、`resolvedTargetTier?` 与生效 `userSimulator?`）、`suites.snapshot.json`、`run.fingerprint.json`、`trials.json`、`expected-files/<caseDir>/`、`case-workspaces/<caseDir>/`、`case-path-fixtures/<caseDir>/` 与 `subjects/<variantId>/<platform>-<scope>/`；
  - 每次 `(caseKey, cellId, attempt)` 独占写入并冻结 `trials/<caseDir>/<cellId>/attempt-<n>/`：`trial-meta.json`（含 `caseKey`、`caseExecutionDigest`、`subjectMaterializationDigest`、`driverId`/`driverVersion`、`requestedModel`/`requestedEffort?`/`observedEffort`/`observedModel`——协议未显式回传实测模型 ID 时 `observedModel` 诚实置 `null`，绝不以请求值冒充、`userSimulator?` 脱敏身份与 `usage?: { userSimulator }`、`isolation`、`effectiveObservability`、`streamComplete`、`stopPolicy`/`stopReason`/`truncatedByStopPolicy`、`timing`、`executionUsage`、`endpointChannel`、`usageNormalized`、`toolCallCount`、`fileReads`、`loadedSkills?`、`status`、`cleanupConfirmed`、`diagnostics`）、`live-checks.json`、`trajectory.jsonl`（每轮用户输入记为 `user_turn`，模拟用户主动结束记为 `user_simulator_stop`）、`final-output.md`、声明 `workspace.git` 时的 `git-state.json`（`before` 与 `after`）、`workspace-diff.json`、`workspace-diff.patch` 与 `artifacts/`；
  - ACP 切换 `thought_level` 后从 `session/set_config_option` 的 `configOptions` 读取确认的 `currentValue`。无法确认时 `observedEffort` 为 `null`，不能用 `requestedEffort` 补齐。
  - `Usage` 按驱动可观测字段分别记录未缓存输入 `uncachedInputTokens`、缓存读取 `cacheReadTokens`、输出 `outputTokens` 和思考 `thinkingTokens`。Codex 从总输入中扣除已缓存输入，下限为零。仅兼容读取历史 `inputTokens`，历史数据缺少归一依据时标记 `usageNormalized: false`。`toolCallCount` 统计去重后的工具调用，Codex 同一命令的空参 `exec` 和 `command_execution` 只计一次。`fileReads[]` 尽力记录 `path` 和 `confidence`（`exact` 或 `shell-heuristic`）。
  - `loadedSkills` 按首次出现顺序记录经核验的 `skill_load` 事件中的技能名，重复名称只记一次。新运行始终写入数组，无加载事件时为 `[]`。历史存档缺少该字段表示未采集，读取时不回填。`report --json` 通过 `trials[].meta.loadedSkills` 返回该字段。
  - 评判产物独占写入 `grades/<gradeId>/`（`summary.json`、`grade.json`；若 `--suite` 传入新套件则同步冻结新 `suites.snapshot.json` 与 `expected-files/`），单运行盲评产物独占写入 `comparisons/<compareId>/`，均永不改写已冻结 Trial。

- **仓外默认输出与 `runs clean` 安全清理**：
  - 正式 `run` 与跨运行 `compare` 允许省略 `--out`：省略时自动在仓外默认缓存根（POSIX `$XDG_CACHE_HOME/aw-skill-eval/runs` 或 `$HOME/.cache/aw-skill-eval/runs`，Windows `%LOCALAPPDATA%\aw-skill-eval\runs`，`AW_SKILL_EVAL_CACHE_DIR` 可覆写且受仓外/配置根/Git 根/无 symlink 保护）分配唯一子目录 `<YYYYMMDD-HHmmss>-<slug>-<rand6>`，并写入独立版本化归属标记 `.aw-eval-cache-owner.json`（`schemaVersion: 'aw.eval-cache-owner.v1'`，`kind: 'run' | 'compare'`，`createdAt`，**不改动 `run.fingerprint.json` / `compare.snapshot.json` 摘要**）。显式 `--out` 永不写此标记；省略 `--out` 启动运行或中途报错/中断时，错误 JSON 仍附带已分配的 `outputDir`（若目录已建）以便接续。
  - `aw dev eval runs clean [--older-than <duration>] [--root <abs-dir>] [--dry-run] [--json]`（默认 `14d`）：仅清理同时满足 6 项不变量的直接子目录——① 合法 `.aw-eval-cache-owner.json`；② 非 symlink 且无 `.stage-*`；③ 父目录及全部嵌套 `grades/*`、`comparisons/*` 均达终态且最后活动早于 `now() - olderThanMs`；④ 未被扫描根内任意活跃或未到期 `compare` 的 `compare.snapshot.json` 引用（跳过计入 `skippedReferencedCount`）；⑤ 树内无未知文件、symlink、多硬链（`nlink > 1`）或特殊节点；⑥ 删除前二次复核活跃态与引用集。显式 `--out` 或含未知文件的目录计入 `skippedForeignCount` 保留不动；**勿在显式 `--out` 位于缓存根外的跨运行盲评活跃期间并发运行 `runs clean`**。返回 `RunsCleanResult`（`schemaVersion: 'aw.eval-runs-clean.v1'`、`root`、`olderThanMs`、`dryRun`、`plannedDelete?`、`deleted`、`keptRecentCount`、`skippedReferencedCount`、`skippedForeignCount`、`failedCount`、`failed[]`；部分失败退出码 `1` 并输出完整 JSON）。

- **严格同配置续跑**。同一输出目录只允许一个活跃写者。中断后先用 `status` 查看进度并确认原进程已退出。下列入口均可先加 `--dry-run --json` 核算待执行工作。
  - `run --resume <run-dir>` 默认按 `run.fingerprint.json` 重读原计划。`regrade <run-dir> --resume <grade-id>` 恢复既有评分。`compare --resume <cmp-dir>` 从快照定位来源，单运行也可用 `compare <run-dir> --resume <compare-id>`。`--resume` 与新目的地 `--out`、`--compare-id` 或重评的 `--grade-id` 互斥。
  - 保持原计划、套件、物化内容、模型与档位、端点、评判器、准则、过滤和并发等条件一致。恢复时重复传入原有覆盖参数。快照校验不符报 `resumeConfigMismatch`（退出 `2`），应恢复原条件或另开批次。通过校验后复用合法冻结结果，补齐缺项。只有联用 `--retry-errors` 才重试已有错误项（`status: "error"` 或盲评 `winner: "error"`），不重跑正常未通过项。
  - 运行、评分、对比各自在输出目录串行追加 `progress.jsonl`。每次启动先记录 `status: "started"`，续跑时附本轮待执行的 `pendingKeys`。`status` 从启动记录起显示 `running`，待执行项计入 `remaining`，收到新结果后按键替换旧计数。任务行含 `seq`、`t`、`phase`（`trial | grade | compare`）、`key`、`status`、`code?`、`durationMs`，评分可附 `outcome`。收尾记录 `settled` 或 `aborted`。续跑以冻结产物和快照为准，不能靠改日志重置任务。评分用 `grade.snapshot.json` 校验，逐项暂存于 `.items/`。
  - 仅显式指定 `regrade --case` 时，评分快照增加按套件顺序去重的 `caseKeys`。续跑可调整传参顺序或重复次数，须保留同一组键。增删有效键、从显式选择改为省略或反向更改，均报 `resumeConfigMismatch`（退出 `2`），即使显式选择恰好覆盖全部题目。未传 `--case` 的快照保持原结构，已有评分可按原条件续跑。

### 6.5 机械短路、发送前安全准入评判与唯一 Trial 终态规则

1. **8 类确定性机械检查**（对 `status: 'completed'` 的 Trial 优先执行）：
   - `file-exact`（`expectedContent` 或冻结 `expectedFile` 字节精确比对）；
   - `file-diff-scope`（`unchanged: true` 验证可写环境主动零写入，或 `allowedPaths` 限定变更范围）；
   - `git-state` 仅用于声明 `workspace.git` 的用例，至少指定一项约束。布尔值 `headUnchanged` 比较提交 SHA 是否相同，`clean` 比较终态 `git status --porcelain=v1 -z` 是否为空，`branch` 匹配终态分支，正整数 `maxWorktrees` 限定工作树总数。`preservePaths` 为非空安全相对文件路径数组，逐项比较前后 `exists`、`worktreeSha`、`indexSha`、`indexMode` 与两位 `porcelainCode`。未合并路径还比较 `conflictStages`，按索引阶段 `1`（共同祖先）、`2`（我方）、`3`（对方）记录实际存在的 `{ mode, hash }`，任一值变化即判失败。普通 stage 0 路径省略此字段。离线重评直接读取冻结的 `git-state.json`，证据文件缺失、快照字段不完整或类型错误、指定路径未采集、任一侧冲突状态（`UU`、`AA`、`DD`、`AU`、`UA`、`DU`、`UD`）缺少对应索引阶段证据、比较提交时任一侧 SHA 为空，均将该项记为 `unscored`（`missingGitStateEvidence`）；
   - `file-match`（`exists`、`contains`、`notContains`、`regex`）；
   - `json-assert`（JSON Pointer 存在性与深度相等断言）；
   - `command` 检查退出码（`expectedExitCode` 默认 `0`）与 `stdoutContains`。默认在活工作区执行（`runOnFrozenSnapshot: false`）。设为 `true` 时在恢复后的冻结工作区重放并前置冻结 `case-path-fixtures/` 到 `PATH`。Git 夹具只重建初始仓并叠加终态文件差异，不重放被测会话的提交、分支或暂存区变更。核验终态 Git 应使用 `git-state` 或活命令检查。
     - 活命令与冻结重放使用同一判定规则。`pass` 省略 `diagnostic`。`fail` 时引擎仅在该字段列出不符的预期与实际退出码、缺失的 `stdoutContains` 零基索引（最多列前 16 个，更多时附总数），两项可并列。
     - 命令执行出错时，`error` 的 `diagnostic` 只标明固定类别。`commandFailed` 区分超时、取消、输出超限、信号终止（附有效信号名）、启动失败、无退出码和其他执行失败。`processCleanupUnconfirmed` 表示清理未确认，即使是可选活命令也会将整个 Trial 标为 `error`。
     - 引擎不持久化或回显检查命令的 `stdout`、`stderr`，诊断不含目标子串或原始异常。发送给评判器的 `mechanical-results` 剔除所有 `command` 的 `diagnostic`。
   - `trigger-loaded`（单 `skill` + `expectedLoaded`，或 `expectedLoadedSkills` 精确集合）。
     - 引擎按 Bash/Zsh 语义处理默认 POSIX shell 工具。仅在启用花括号展开时，静态展开读命令文件参数中未引用、未转义的逗号列表，如 `cat .agents/skills/{a,b}/SKILL.md`。最多嵌套 16 层，每个参数最多 64 个结果，每次调用最多 256 个结果、262144 个字符。超限时整体放弃该参数。展开路径计入 `fileReads`。即使命令成功，也须用试前 `SKILL.md` 快照核验输出正文，能独立归因才记 `skill_load`。
     - 展开不增加命令段数。单段命令失败时丢弃加载事件。复合 shell 命令尾部非零退出时，仅保留无前置 `&&`/`||` 门控与无前置 `exit`/`return`/`exec` 的顺序读段中，正文能归因且无缺文件或权限错的加载事件。
     - 涉及 `SKILL.md` 的参数无法可靠解析、超限、展开后正文归属不明或单段展开读取失败时，仅将 `observedSkillLoadObservability` 降为 `partial`，不影响 `streamComplete` 和 `tool-trace`。普通文件通配不触发该降级。
   - `tool-trace`（`mustCall`、`forbidCall`、`maxCalls`）。

   Pi 从用户 `message_end` 的原生展开块核验去掉 frontmatter 的正文，Codex 从隔离会话 rollout 的独立用户消息核验完整正文。路径须位于工作区，内容须匹配试前物化的 `SKILL.md`。核验通过才记 `skill_load(source: "native-event")`，仅在输入中点名或粘贴标签不能证明加载。Codex 内置工具和协作调用纳入轨迹，看图路径与结果以同轮 rollout 补全，缺少结果时不推定成功。

2. **机械失败短路**：任一 `required: true`（默认）机械检查判 `fail` 且未关闭 `shortCircuitOnRequiredMechanicalFailure` 时，其余 `judge-rubric` 立即标 `skipped-short-circuit`，零次调用评判模型。
3. **发送前安全准入（`judge-rubric`）、脱敏故障诊断与评判器身份**：
   - `trajectory-summary` 按转义后的 UTF-8 JSON 计量，上限 32 KiB，多份证据分摊预算。省略思考片段，完整轮只保留终答，残缺轮的连续文字合为 `text_partial`。工具字段最多 2048 个 UTF-16 码元，对话轮（`user_turn`、`turn_end`、`text_partial`）最多 8192 个，`maxFieldChars` 可进一步收紧。截断不拆代理对，首尾轮文本额度至少与中间轮相同。重复观测可压缩成计数和样本，`summary_omitted` 标明省略事件数与字节数。对话轮截断或省略事件时，`trials[].checks[]` 返回 `evidenceTruncated: true` 和 `evidenceTruncation.{truncatedTurns, omittedEvents}`，终端报告列出受影响尝试和计数。冻结轨迹保持完整。
   - `readonly-agent` 的工作树副本排除顶层 `.git/` 和 `.aw/`。冻结命令仍在单独恢复的工作树中运行。
   - 评判驱动必须在 `openSession()` 阶段返回经核验的 `runtimeCapabilities.actualJudgeSafety` 与 `readonlyFsEnforced` 后，才允许调用 `sendTurn()` 发送 `<untrusted_candidate>` 证据；未达标即刻关闭会话且零字节发送候选数据，将该判据记 `error`（`judgeSafetyInsufficient`）。
   - **默认放行等级仅限两档**：`zero-tool-enforced`（Claude 零工具态附加 `--bare --tools "" --disable-slash-commands --strict-mcp-config --json-schema`，并在发送任何候选/不可信字节前经 `--input-format stream-json` 核验 `system/init` `tools` 仅含 `StructuredOutput` 或为空，缺失或越界立即 fail-closed 报 `judgeSafetyInsufficient`；Pi `--no-tools --no-mcp --no-extensions --no-skills`）与 `os-readonly-enforced`（Codex `-s read-only --output-schema`）。
   - **非受限评判与凭据外泄风险**：全部 ACP 预设（`agy` / `opencode` / `copilot` / `custom`）均报告 `advisory`、`readonlyFsEnforced: 'none'`，默认拒评。仅显式提供 `--allow-unrestricted-judge`（评分也可在计划中设 `grader.allowUnrestrictedJudge: true`）时放行，并在 `--dry-run` 产出 `unrestrictedJudgeCredentialRisk` 告警、在 `grade.json` 标记 `unrestricted: true` 且附带诊断明确披露**沙箱内复制的临时凭据可能被未受权限拦截的工具读取**。`acp-deny-all` 和 `zero-tool` 对所有 `session/request_permission`（含读取）返回 `cancelled`。在这两种策略下，`acp/agy` 还在隔离 `trialHome` 写入 `.gemini/antigravity-cli/settings.json` 拒止工具权限，并通过 `--agent aw-eval-judge` 加载工具列表为空的极简代理。这些措施仅作纵深防御。即使已显式放行，`zero-tool` 评判和盲评一旦观测到工具调用（含 ACP 的 `tool_call` 或 `tool_call_update`），或回合结束时工具轨迹不完整，仍拒绝该次结果，分别报 `judgeSafetyInsufficient` 和 `compareSafetyInsufficient`。若在握手或切模时发现工具调用，则在读取和发送候选证据前关闭会话。
   - 正式评分仅在至少一条检查记录 `unrestricted: true` 时，向 `grade.json` 和 `summary.json` 顶层 `warnings` 写入 `unrestrictedJudgeCredentialRisk`（`scope: "judge"`、`severity: "warn"`）。通过、失败、出错和续跑复用的检查都计入，即使缺少 `resolvedJudge`。仅配置放行、选用 ACP、机械短路或准入拒绝均不触发该告警。
   - 未获授权的 `advisory` 评判器不得收到候选字节。正式 `run` 与 `regrade` 将该检查记为 `error/judgeSafetyInsufficient`，正式 `compare` 报 `judgeSafetyInsufficient` 并退出 `1`。
   - **`readonly-agent` 与受控模拟用户永不豁免**：`mode: 'readonly-agent'` 额外强制要求 `readonlyFsEnforced === 'enforced'`，未满足时预演报 `readonlyAgentEnforcementRequired` 并阻断、运行期直接拒评；含 `simulated-user` 用例时，模拟用户实行**准备期静态硬门禁 + 发送前复核双闸门**——在任何物化或被测调用之前即核验 `actualJudgeSafety ∈ {'zero-tool-enforced', 'os-readonly-enforced'}`、拒收 `extraArgs` 并核验宿主隔离冲突（未通过立即以退出码 `1` 中止整次 `run`，零被测调用），运行期于独立空工作目录在 `openSession()` 启动期绑定 `schemas/simulated-user-output.schema.json`，对话历史仅保留经被测脱敏器与沙箱路径清洗的用户/助手正文（不含工具事件或系统诊断），**两者均绝不受 `--allow-unrestricted-judge` 或 `plan.grader.allowUnrestrictedJudge` 豁免**；模拟用户运行期异常或输出非法结构化 JSON 时不重试，将该 Trial 记 `status: 'error'` 并冻结已有轨迹。
   - **结构化会话超时**。评判、模拟用户和盲评超时分别记 `judgeTimedOut`、`simulatorTimedOut`、`compareTimedOut`。启动握手超时和模拟用户耗尽 Trial 总时限均按超时处理，外部取消不计超时。错误优先级为 `processCleanupUnconfirmed` > 已观测的安全违规或非超时准入失败（`*SafetyInsufficient`）> `*TimedOut` > `*Failed`。
   - **脱敏评判诊断（先脱敏后截断、溢出宁丢不漏）**：`codex`/`pi`/`claude`/`acp`（含 `openSession()` RPC 失败与进程早退）的一般驱动故障记为 `judgeFailed`，附脱敏诊断，可在 `grade.json`、终端与 `report --json` 中查看。原始 stderr 缓冲上限 16 KiB：未超上限先全量脱敏再截留尾部 2048 字符，超出上限立即舍弃原始缓冲仅输出安全摘要；合并评判诊断同样先全量脱敏再归一化截断至 512 字符。
   - **评判器脱敏身份（`EvalJudgeIdentity`）**：定义 `{ driver, acpPreset?, model?, effort?, customCommand? }`（不含 `extraArgs` 与敏感原值）；`grade.json` 与 `summary.json` 顶层记录 `judgeOverride?: EvalJudgeIdentity` 与去重 `resolvedJudges: ReadonlyArray<{ source: 'cli' | 'check' | 'target' | 'plan' | 'config'; agent: EvalJudgeIdentity }>`，每条未短路 `judge-rubric` 检查记录 `resolvedJudge?: EvalJudgeIdentity`。
   - 评判模型返回非合法 JSON 或未通过输出 Schema（`{ verdict: 'pass'|'fail', score: 0..5, evidence: string }`）校验时，不静默猜测，记 `error`（`judgeInvalidStructuredOutput`，保存脱敏截断诊断）。
4. **逐轮观测保守聚合与缺席/尾部断言规则（首次评分与 `regrade` 一致）**：
   - `effectiveObservability` 取会话初始能力与全部 `turn_end` 观测中的最低档（`complete > partial > none`）；`streamComplete` 为全部轮次逻辑与；`truncatedByStopPolicy` 唯一由 `stopReason === 'stop-policy'` 派生。
   - 已被已观测事件单调证明的结论直接判 `pass` / `fail`（如已见目标 Skill 加载、已命中 `forbidCall`、已超出 `maxCalls`）；凡依赖“零命中”或“全程完整尾部”的断言（如 `expectedLoaded: false`、`expectedLoadedSkills` 精确集合、`forbidCall` 零命中、`maxCalls` 未超限），**必须同时满足对应观测轴 `complete`、`streamComplete === true` 且 `!truncatedByStopPolicy`**，否则一律记 `unscored`（`observabilityGap` 或 `truncatedByStopPolicy`）。
5. **Trial 终态判定优先级（仅考察 `required: true` 检查）**：
   - 每题校验阶段强制要求至少包含 1 条 `required: true` 检查；若运行时必选检查集为空，纵深兜底记为 `unscored`，绝不空真判 `passed`；
   - 执行崩溃/超时/清理未确认或任一必选检查为 `error` → `error`；
   - 否则任一必选检查为 `fail` → `failed`（即使同题存在其他必选 `unscored`）；
   - 否则任一必选检查为 `unscored` → `unscored`；
   - 否则全部必选检查为 `pass` → `passed`。
   - 可选检查（`required: false`）的 `error` / `unscored` 仅落判据诊断，不影响 Trial 终态与统计分母。

### 6.6 离线重评（`regrade`）、无偏统计与结构化报告

- **自包含离线重评（`aw dev eval regrade`）与零隐式读取不变量**：
  - 初评与重评每次恢复 Git 工作区都会重新执行 `workspace.git.setupCommands`，再叠加冻结的文件差异。`file-exact`、`file-match`、`json-assert` 和 `judge-rubric` 共用一次恢复，每条 `runOnFrozenSnapshot: true` 的 `command` 另行独立恢复一次。仅使用 `git-state`、文件差异、轨迹或已冻结的活命令结果时无需重建 Git 仓库。请使用可重复执行的确定性命令，避免依赖外部状态或写入沙箱外路径。
  - 恢复时建仓失败或准备命令超时记 `gitFixtureInitFailed`，进程清理未确认记 `processCleanupUnconfirmed`。依赖该次恢复的检查（含未被短路的评判）直接记 `error` 并保存脱敏诊断，不读取失败工作区或调用评判模型。冻结证据检查、独立恢复和其他题继续执行。按必选检查汇总 Trial 终态并发布 `grade.json`。外部取消仍中止整批评分。
  - 零次重跑被测 Agent，支持 `--dry-run` 预演核算（安全无副作用纯离线重评免确认上限为 20 次，且核验生效评判器 `authIsolation`）与 `--config <file>` / `--no-config`；省略 `--suite` 时直接基于 `<runDir>` 内冻结的 `suites.snapshot.json`、`expected-files/` 与 `case-path-fixtures/` 重评，即使外部原始套件目录已移动或删除仍可独立执行。
  - **严禁隐式读取本机用户级 `config.defaultJudge`**：评判模型解析优先级固定为：显式 `--judge`（含 `:` 走 `parseAgent`；不含 `:` 时按 `--config` / `--no-config` 显式查 `config.judges[name]`）> `check.judge` > 冻结的 `targets[].judge` > 冻结的 `grader.defaultJudge`。全部缺失时，未短路的检查记 `judgeMissing`，确保同一 `<runDir>` 永不因本机用户配置变化而漂移。
  - `regrade` 的预演、执行与恢复按 `caseKey`、检查 ID 和目标分别核对授权，再合并可共用的展示行。仅当 `plan.snapshot.json` 的 `grader.allowUnrestrictedJudge` 和 `run.fingerprint.json` 的 `allowUnrestrictedJudge` 均为 `true`，原冻结套件与计划可定位同一项可豁免检查，且当前实际评判器与原指纹 `judges[]` 中的 `identity` 和 `endpointDigest` 完全相同时，才沿用授权。API 显式 `false` 优先。通过 `--judge` 或 `--suite` 改换评判器、新增检查、原运行拒绝、旧绑定缺失或冲突时须重新显式授权。`compare` 不继承。
  - **定向重评**。例如 `aw dev eval regrade ./run --case demo::one --case demo::two,demo::three --dry-run --json`。先校验完整套件，按冻结的 `plan.filter` 筛选，再按 `--case` 精确选题。参数可重复或用逗号分隔，去除首尾空白后每一项都必须是命中的完整 `suiteId::caseId`。空项、短 ID、任一侧为空、未知键、被计划排除的键或编程接口传入空数组，均使整批请求报 `invalidArguments`（退出 `2`）。重复键按套件顺序去重。仅对选中题核对执行摘要并生成评分项，其他题的执行输入变化不阻断本次重评。
  - 预演的 `regradeJobCount` 为当前评分全部工作项数。若为零，预演在 `blockingReasons` 标记 `emptyMatrix` 并禁止自动放行，正式执行退出 `2`。全部未评分、没有 rubric 或续跑已全部完成时，只要有工作项就不算空矩阵。`completedFrozenTrials` 只计本轮待评且已完成的冻结试验，`maxJudgeCalls` 按各试验的 rubric 数累加。
  - 原互评计划省略 `--judge` 即按冻结分配重评。显式指定时覆盖本次所选范围，另存评分 ID。若 A 已评两个目标，用 B 覆盖重评一次即可补齐 2×2。若原矩阵为 A 评 B、B 评 A，须分别以 A、B 各全量重评一次，才能补齐两个自评结果。也可只做一次覆写来检验争议目标对另一位裁判的敏感性，预算按本次所选范围核算。仅一位裁判满足安全要求时应披露无法完成 2×2。`flips` 仅列 Trial 总状态变化，逐检查结论还须核对评分明细。
  - `trials.json` 已登记但缺失 `trial-meta.json` 时，预演标记阻断，正式重评报 `incompleteFrozenRun`（退出 `1`）。可先 `run --resume <run-dir>` 补齐，或显式 `regrade <run-dir> --allow-partial`。后者把缺项标为 `status: "unscored"`、`code: "missingFrozenTrial"`，保留在 ITT 分母中。
  - 传入 `--suite` 时按 `suiteId::caseId` 严格对齐：
    1. `caseExecutionDigest` 变化 → 默认报错拒评（`caseExecutionModified`）；传 `--allow-partial` 时跳过该题记 `unscored`（`caseExecutionModified`）；
    2. 新增用例（无冻结 Trial）→ 不伪造运行，记 `unscored`（`missingFrozenTrial`）；
    3. 删除用例 → 从新评分集剔除；
    4. `applicableVariants` 变化 → 仅重评冻结 Trial 与新适用组合的交集；
    5. `command` 检查若 `runOnFrozenSnapshot: false`，仅在规范化 `checkDigest` 未变时复用原 `live-checks.json` 结果，变动则记 `unscored`（`liveCheckModifiedCannotReplay`）；`runOnFrozenSnapshot: true` 则在恢复后的冻结工作区重新执行。读取旧版 `grade.json` 或复用旧版 `live-checks.json` 时，缺省的命令 `diagnostic` 不回填。
- **统计口径（`grades/<gradeId>/summary.json`）**：
  - 显式选题或更新套件改变覆盖范围时，预演的 `regradeScope` 与 `grade.json`、`summary.json` 顶层的 `scope` 给出 `selectedCaseKeys`、`selectedCaseCount` 和覆盖题数。`humanSummary` 与终端表展示 `coveredRunCaseCount/totalRunCaseCount`，即有对齐试验的原题数与冻结 `trials.json` 登记的不同题数。没有适用试验的选中题不计入覆盖题数。`kind` 为 `subset`（仅覆盖部分原题）或 `full`（覆盖全部原题），含新增评分题时为 `updated`，新增题数另记 `addedCaseCount`。ITT、有效通过率与 pass@k 均只使用当前评分行，未选题不补失败或未评分。子集 ITT 不能代表整次运行。
  - `run`、`regrade` 和 `report` 的评分结果在 `summary`、`cells[cellId]` 及其 `cases[]` 同时给出两种口径。`primaryMetric` 沿用计划的 `itt`（默认）或 `valid`，终端表先列主口径并标明名称。`plannedCount` 为当前评分集的全部计划项，含 `error` 与 `unscored`。`completedCount = n = passed + failed`，`c = passed`。
  - `completionRate = completedCount / plannedCount`，`ittPassRate = passed / plannedCount`，`validPassRate = passed / completedCount`。各自分母为零时返回 `null`。例如 3 次计划中 1 次通过、1 次失败、1 次超时，完成率为 2/3，ITT 通过率为 1/3，有效通过率为 1/2。
  - 至少两个变体时，每条用例按相同目标和 `caseKey` 配对，`baselineIttDelta` 为当前 ITT 通过率减基线 ITT 通过率，缺可比基线或比率时为 `null`。仅当两侧各计划至少 3 次且下降至少 2/3 时 `dropGeTwoThirds` 为 `true`。
  - `discrimination` 逐用例比较**有效通过率**，与 ITT 差值分开。没有唯一同目标基线（含单变体、仅候选适用或显式矩阵重复基线格）记 `no_baseline`，`baselineIttDelta` 为 `null`。任一侧无有效完成样本记 `inconclusive_error_or_unscored`。两侧都有有效样本时，按下表归类。另看 `completionRate`、`errorCount` 与 `unscoredCount` 核对缺证。

    | 条件 | `discrimination` |
    | --- | --- |
    | 两侧均为 1 | `ceiling_both_passed` |
    | 两侧均为 0 | `floor_both_failed` |
    | 两侧相等且在 0 与 1 之间 | `tie_partial_failure` |
    | 候选较高 | `net_gain` |
    | 候选较低 | `regression` |

  - `Grade.cases[]` 保留 `auditNotes`（含 `errorCost`、`rationale`、`minimalCounterexample`）。旧评分缺失时优先按 `caseKey` 从评分目录的 `suites.snapshot.json` 补齐。仅能确认沿用原套件且无评分级快照时，才取运行根快照。无法证明则留空，读取过程不写回。
  - `errorCost: "high"` 时，非基线候选的 `baselineIttDelta < 0` 即触发 `highImpactRegression`，无需满 3 次。无可比基线时，有失败、出错或未评分也触发。若候选有唯一可比基线且差值非负，仍有任一上述异常则触发 `persistentHighImpactFailure`，例如从 1/3 改善至 2/3。`persistsInBaseline` 仅表示基线也有异常，不能据此认定根因相同。任一告警均附 `highImpactFailureKind`，区分 `behavioral_fail`、`error_or_unscored`、`mixed`。
  - `targetSkillLoadRate` 是同一单元和用例中观测到目标技能加载的尝试占比，`unloadedPassCount` 统计未加载却通过的次数。目标按显式技能、用例目标、变体目标依次解析。仅在实际物化集合包含该技能、未消融、用例未禁止加载且全部尝试观测完整时计算。两项均为 `null` 时，`summary.cases[]`、`cells[cellId].cases[]` 和 `variants[variantId].cases[]` 用 `skillLoadNullReason` 区分以下原因，有数值时省略该字段。
    - `not_applicable` 表示无被测对象、无目标技能、物化清单明确不含目标、目标已消融，或 `trigger-loaded` 禁止加载目标或将其排除在精确期望集合之外。
    - `observability_gap` 表示目标适用，但至少一次尝试的技能加载观测未达到 `complete`、事件流不完整、被停止策略截断或缺少 `loadedSkills` 数组。
    - `unknown` 表示现有证据不足以判定原因，例如缺少用例检查或物化清单，无法确认目标是否适用。
  - 计划至少有两个变体时，`Grade.variants[variantId]` 汇总该变体的全部单元，`Grade.summary.mixesMultipleVariants` 为 `true`。单变体省略 `variants`。终端主表按单元列示，异常汇总分列高影响退化、持续高影响失败及其基线同存情况、`unloadedPassCount`、`medianDurationDeltaPct`、`medianToolCalls` 和 `medianToolCallsDeltaPct`。
  - **现金与等价估算分列**。`costUsd` 为被测驱动实报现金成本，OAuth 或本地代理只记零或未知（`null`）。`estimatedCostUsd` 为按四项 Token 和单价计算的等价 API 成本，不能与现金相加。`pricingChannel` 为 `billed`（有正额现金且可估算）、`quota-equivalent`（可估算但无正额现金）或 `unpriced`（无法估算）。`pricingFetchedAt` 为采用的缓存时间，仅用覆写或无法定价时为 `null`。汇总仅累加已知金额，全部未知时为 `null`，混合渠道优先显示 `billed`，其次为 `quota-equivalent`。
  - 终端异常汇总按单元内的题数披露观测覆盖，单题多次尝试只计一题。只要有缺观测或原因未知的题，即使单变体、无回归且已观测部分为零，也列出该单元。`unloadedPassCount` 列保留已观测部分的次数之和，括号内按需列出题数，例如 `0（已观测19题，缺观测1题）`、`—（缺观测1题，原因未知1题）`。不适用的题不计入覆盖，也不单独触发异常。没有缺口或未知原因时只显示合计次数，无适用观测时显示 `—`。
  - 每题无偏指标（仅 `n >= k` 时计算，否则返回 `null`）：
    - `passAtK = 1 - C(n - c, k) / C(n, k)`
    - `passPowerK = C(c, k) / C(n, k)`
  - 初评和重评在 `grade.json` 与评分 `summary.json` 顶层保留非阻断 `warnings`。同题同一检查跨目标实际使用不同评判器时报告 `judgesDifferAcrossTargets`。此告警可与 `unrestrictedJudgeCredentialRisk` 并存，汇总已保存行和新增行后每个告警码只报一次。无告警时省略该字段。
  - 汇总附 `judgeOverride?`、`resolvedJudges`、`userSimulator?`、`eligibleCases`、`totalCases`（`eligibleCases === 0` 时跨题均值输出 `null`）、`shortCircuitedCount`、`unscoredCount`、`errorCount`、`medianDurationMs`、`hostShared` 与三账分离用量（`usage.subject` / `usage.grader` / `usage.userSimulator`；`regrade` 复用冻结 `usage.userSimulator` 且新增模拟调用恒为 `0`）。
- **读取冻结评分**。运行 `aw dev eval report <run-dir> --json` 读取 `grade.json`，无需重跑模型。默认选择 `v1`，没有 `v1` 时选 `createdAt` 最新的版本，或传 `--grade <id>` 指定版本。旧记录缺少 `resolvedJudges` 时返回空数组。
  - `report` 只读加载旧评分时，只要 `trials[].checks[]` 有 `unrestricted: true`，就在内存中补齐缺失的 `unrestrictedJudgeCredentialRisk`，无需计划快照。`--compare-grade` 两侧各自检查，JSON 保留各版告警，终端按版显示提示。
  - 对两项加载指标均为 `null` 且未记录原因的旧评分行，`report` 结合 `plan.snapshot.json`、按上述规则选取的评分套件、`trials.json` 物化清单及评分内的尝试记录补齐 `skillLoadNullReason`。证据不足时填 `unknown`。仅缺原因不会触发整批重算，已有数值、用量账本、定价及其他字段保持原值。告警和原因均不写回冻结档。
  - `run`、`regrade` 和 `report` 的 `Grade` 顶层可附 `cellLabels`（按 `cellId` 索引）。优先用组合的 `label`，其次用“变体标签 / 目标标签”。仅一侧有标签时，另一侧有多个选项才补其 ID。三者均未配置标签时省略该项，映射为空时省略整个字段。`loadGrade` 从 `plan.snapshot.json` 为旧评分补全名称，仅归档 `grades/` 或快照损坏时跳过，不改写归档。
  - `report` 和正式 `regrade` 指定 `--compare-grade <base-id>` 时，JSON 在当前评分上附加基线评分 `compareGrade` 及 Trial 级翻判明细 `flips: GradeComparisonFlip[]`（每项含 `caseKey`、`cellId`、`attempt`、`trialPath?`、`fromStatus`、`toStatus`、`changedCheckIds`）。不传 `--json` 时以终端表展示评分、脱敏评判诊断与 `warnings`。
  - `--compare-grade` 保留两版完整评分及各自分母，按 `(caseKey, cellId, attempt)` 身份集合返回 `comparisonScope`，含共有数 `sharedTrials`、仅基线数 `onlyInBaseTrials`、仅当前数 `onlyInCurrentTrials`。即使总行数相同，任一侧有独有身份时 `scopeMismatch` 也为 `true`，JSON 顶层 `warnings` 追加 `gradeScopeMismatch`，终端列出三项计数，提醒不要直接用两版总体通过率判断升降。新增题的 `attempt: null` 参与范围核对。`flips` 只列共有且具有实际尝试序号的试验状态变化，空列表不能证明范围一致。
  - 对进入评分的 Trial（`meta.status === 'completed'`），`grade.json` 和 `report --json` 在 `trials[].checks` 保留命令安全摘要；终端表对其中有 `diagnostic` 或 `code` 的 `command` 失败和出错项，逐行显示单元、用例、检查 ID、`fail` 或 `error`、`required` 或 `optional`、可用的错误码与摘要（命令与评判错误诊断均按单行显示，去除终端控制字符和转义序列）。若活命令触发 `processCleanupUnconfirmed` 致整条 Trial 记为 `error`，`grade.json` 与 `report --json` 的 `checks` 为空且终端不输出检查行，原始活命令判定与安全摘要可从 `<trialPath>/live-checks.json` 读取。
  - `flips` 仅在有真实标签或用例标题时分别附加 `cellLabel`、`caseTitle`，优先采用当前评分，其次采用基线。终端表和诊断行按 `白话名 (内部ID)` 显示，缺少名称时只显示 ID。与 `caseId` 或 `caseKey` 相同的标题视为无标题。
  - Agent 结合结构化结果与冻结证据说明结论、关键异常和依据。盲评按下节的匿名边界取证。

#### 按当前计划只读对账（`reconcile`）

```bash
aw dev eval reconcile --plan plan.json --run ./first --run ./retry --json
aw dev eval reconcile --plan - --plan-base-dir ./plans --run ./first --grade v2 --json < ./plans/plan.json
```

`reconcile` 按当前计划、套件筛选和 `applicableVariants` 确定适用的 `(caseKey, cellId)` 矩阵，每行要求 `plan.trials` 次。至少传一个 `--run`。目标与角色覆盖规则同新运行。`--plan -` 从标准输入读取至多 1 MiB 的 UTF-8 JSON，只有此时可用 `--plan-base-dir` 指定相对路径基准，默认当前目录。缺 `subject` 等非法计划退出 `2`。命令不调用模型、不执行工作区准备命令或活检查，不改写运行与评分，也不保存跨批状态。`aw-plugins` 仍需可用的 AW 物化入口。

**核对尝试与评分**

1. 对运行目录取真实路径去重。`indexedAttempts` 汇总纳入的运行中 `trials.json` 的真实尝试数，按规范目录、`caseKey`、`cellId`、正整数 `attempt` 唯一识别。不同目录可贡献独立尝试。更新套件新增题的 `attempt: null` 占位行不计数。非法路径、越界链接、损坏的核心快照或所读评分会使对账失败。
2. 重新计算 `caseExecutionDigest`、`gradingDigest`（含检查文件）和 `subjectMaterializationDigest`。`none` 对应空目录，`skill-dirs` 核对目录内容，`aw-plugins` 临时物化后清理。核对目标代理、平台、模型、强度、隔离、端点和适用的模拟用户。只有 `trial-meta.json` 记录 `completed` 且确认清理的同一执行才可用。必选和可选的 `runOnFrozenSnapshot: false` 命令均须在原 `live-checks.json` 有相同 ID 与 `checkDigest`，缺失或变化均须重跑。
3. 传 `--grade` 时各运行只取该 ID，缺该版本的运行整个跳过。省略时扫描各运行已发布的 `grades/*/grade.json`，合并全量与子集评分，兼容缺 `scope` 的旧档。先排除无 `meta` 的占位行和续跑已替换的旧执行，再按当前 `gradingDigest` 过滤。每次尝试只保留 `createdAt` 最新的一条，同时间取字典序最小的 `gradeId`。最新结果即使是 `error` 或 `unscored` 也不回退到旧的通过结果。

**读取结果**

`--json` 返回 `{ indexedAttempts, rows }`。每行含 `caseKey`、`cellId`、可选的 `errorCost`、`status`、匹配当前评分的 `matchedAttempts`、有效执行中尚缺当前评分的 `regradableAttempts` 和 `requiredTrials`。对账成功退出 `0`，请按下表从上到下取首个成立的状态。`VERIFIED_CURRENT` 表示证据已齐，仍需检查结果是否通过。

| 条件 | `status` | 后续动作 |
| --- | --- | --- |
| `matchedAttempts >= requiredTrials` | `VERIFIED_CURRENT` | 查看当前评分 |
| 两类有效尝试之和达标 | `NEEDS_REGRADE_ONLY` | 对缺评分的冻结尝试执行 `regrade` |
| 有该行历史尝试，当前有效执行数不足 | `STALE_NEED_RERUN` | 补跑缺口 |
| 无该行历史尝试 | `UNRUN_GAP` | 首次执行该组合 |

`drifted?` 列出 `subject`、`caseExecution`、`grading`、`targetConfig`、`liveCheck`、`incompleteRun` 或 `insufficientTrials`。补足当前尝试后，旧记录的漂移只作诊断。

有匹配评分时，`gradeSources[]` 按 `runDir` 和 `gradeId` 分列 `scopeKind?`、`attempts`、`judges[]` 和 `result`。计数为 `passed`、`failed`、`errorCount`、`unscoredCount`。按实际检查的 `resolvedJudge` 和不透明 `resolvedJudgeBindingKey` 核对完整身份与端点。`kind: "bound"` 附 `identity` 和 `bindingKey`，纯机械或全部语义检查短路记 `shortCircuitedOnly`。旧档不能唯一还原绑定或检查缺评判器时记 `unknown`。一行出现多个不同绑定或含 `unknown` 时，`heterogeneousJudges: true` 且省略行级 `latestResult`，须分源查看。其余有匹配的行返回同口径的 `latestResult` 汇总。


### 6.7 单/跨运行匿名双盲对比（`compare`）与 `--no-reveal` 纯盲导出

- **两种互斥对比形态（非法混用返回 `invalidArguments` 退出码 `2`）**：
  - **单 `<runDir>` 模式**：`aw dev eval compare <run-dir> [--concurrency <n>] [--cells <cellA,cellB>] [--compare-id <id>] ...`——恰含 2 个 cell 时可省略 `--cells`，否则须显式指定；禁止传 `--cell-a` / `--cell-b` / `--out`；输出到 `<runDir>/comparisons/<compareId>/`（默认 `c1`，已有目录须显式续跑或换 ID）。
  - **跨两个 `<runDir>` 模式**：`aw dev eval compare <run-dir-a> <run-dir-b> [--concurrency <n>] [--cell-a <id>] [--cell-b <id>] [--out <new-dir> | --resume <cmp-dir> [--retry-errors]] ...`——单侧恰含 1 个 cell 时可省略对应选项，多 cell 时须显式指定；省略 `--out` 时自动落仓外默认缓存目录并附归属标记，显式传 `--out` 时须为全新且位于两源 `<runDir>` 之外的无 symlink 目录，严禁修改源目录；禁止传 `--cells` / `--compare-id`。
- **比较子集**。两种模式均支持 `--case <suiteId::caseId>`、`--tag <tag>`、`--split <split>`，对应 `CompareOptions.filter` 的 `caseKeys`、`tags`、`splits`。每项可重复传入或用逗号分隔，去除首尾空白后不得有空值。同一项内任一值命中即可，不同项须同时满足。两侧各自从原计划已选用例中过滤，再核对摘要并配对。预演与正式执行共用过滤结果，例如 `--tag compare-eligible` 只比较标记为可比的用例。
- **冻结对齐与可比性核查**：复用冻结 Trial 身份校验，按 `caseKey` 与同 `attempt` 的 `completed` 试验配对；同题 `caseExecutionDigest` 不一致默认拒评 `caseExecutionModified`（`--allow-partial` 跳过并记入 `skippedCases`）；单侧缺失用例取交集并发 `compareUnmatchedCases`；交集含 `simulated-user` 且两侧模拟用户身份不同并发 `compareSimulatorMismatch`；交集含多轮用例时发非阻断告警 `compareMultiTurnFinalOnly`（提醒裁判仅看到首轮 `prompt` 与末轮输出，严禁带 `ref` 防泄密，进入匿名 `summary.json` 白名单；`judgeMatchesSubsetOfTargets` 与 `judgesDifferAcrossTargets` 绝不落盘匿名盲评 `summary.json`）；最终有效可配对总数为 0 时在 `--dry-run` 标 `emptyMatrix` 阻断、执行期退出 `2`。
- **匿名取证、`AB`+`BA` 双序去偏与离线评判器边界**：
  - 默认仅发送原始 `prompt`、可选 `--criteria <text-or-file>`、匿名 `final-output.md` 与 `workspace-diff.patch`，严禁附带结构来源元数据。显式传 `--include-trajectory` 时附加从 `trajectory.jsonl` 提取的脱敏动作序列，并发出 `compareTrajectoryLeakRisk` 取消自动放行。
  - 每轮评判独立生成随机后缀，用 `<untrusted_candidate_a_{nonce}>` 和 `<untrusted_candidate_b_{nonce}>` 分别包裹两份不可信证据。仅转义候选正文中同名的起止标签（不区分大小写，含无后缀和带任意下划线后缀的形式），保留代码、HTML 和 diff 中的其他尖括号原文。
  - 每对独立随机映射至匿名 `sideA`/`sideB` 并强制执行正反双序评判（`openSession()` 启动期绑定 `schemas/compare-output.schema.json`）；两序一致采纳胜者（`positionBiasDetected: false`），两序矛盾自动折叠为 `winner: 'tie'` 且 `positionBiasDetected: true`，任一序失败记 `status: 'error'`；
  - 显式 `--judge` 优先。省略时，单运行与跨运行均按各侧单元查找冻结 `target.judge ?? grader.defaultJudge`。同目标跨变体可复用目标评判器，两侧缺失或不一致报 `judgeMissing`，请显式指定共同评判器；**绝不隐式读取 `config.defaultJudge`**，且**绝不自动继承冻结 `grader.allowUnrestrictedJudge`**。
- **物理分盘落盘与 `--no-reveal` 统一纯盲导出**：
  - 每对完成后先写 `.pairs/<pairId>.reveal.json` 来源映射，再原子发布经匿名检查的 `.pairs/<pairId>.json`。`compare.snapshot.json` 含来源定位和随机顺序，与映射一样须保密。中断时保留逐对检查点供续跑，全部收敛后清理已发布结果对应的临时文件。
  - 最终逐文件原子发布 `comparison.json`（`schemaVersion: 'aw.eval-compare.v1'`，发布前断言零结构来源键）、`reveal-map.json`（`schemaVersion: 'aw.eval-compare-reveal.v1'`，跨运行同名目录自动上溯差异父目录生成唯一 `runLabel`，避免同 `cellId` 揭盲撞名）与 `summary.json`（匿名汇总 `totalPairs`/`validPairs`/`decisivePairs`/`ties`/`positionBiasCount`/`errorPairs`/`skippedPairs`/`skippedCases`/`unmatchedCases`/`warnings`/`resolvedJudge`/`usage`，**不含误导性 `sideAWins`/`sideBWins`**）；
  - `compare --json` 返回 `outputDir`、匿名 `summary` 和 `comparison`，加 `--no-reveal` 同样不返回来源映射。单运行 `report <run-dir> --compare <id> --json` 在评分上附加可揭晓的 `comparisons`。跨运行 `report <cmp-dir> --json` 直接返回对比结果，拒绝 `--grade`、`--compare-grade` 和 `--compare`。这两种查询默认读取 `reveal-map.json`。
  - **揭盲切片**。明确获准揭盲后，用 `report <run-dir> [--compare <id>] --breakdown <dims> --json` 或 `report <cmp-dir> --breakdown <dims> --json`。`suite`、`tag`、`explicitSkill` 可逗号分隔或重复传入，按维度分别汇总。JSON 顶层的 `sources: [sourceA, sourceB]` 沿用 `reveal-map.json` 中的固定顺序，每项含 `runLabel`、`cellId`、`label`、`variant` 和 `target`。终端在表头上方显示 `A: <sourceA.label>  |  B: <sourceB.label>`。切片按该顺序还原每对胜负，单对的 `sideA` 与 `sideB` 可能互换，同一标签每对只计一次。`--no-reveal` 不输出 `sources`。`breakdown[]` 含 `dimension`、`key`、`totalPairs`、`validPairs`、`winsA`、`winsB`、`ties`、`errorPairs`、`netWinRate` 和 `signTestPValue`。净胜率为 `(winsB - winsA) / validPairs`，有效对含平局、排除错误，无有效对时为 `null`。精确双侧二项符号检验仅计决定性胜负，无决定性对局时为 `null`。`--breakdown` 与 `--no-reveal` 同传直接报 `invalidArguments`（退出 `2`）。
  - **未获用户明确要求揭晓前，禁止读取或披露来源映射，查询盲评必须加 `--no-reveal`**。单运行用 `report <run-dir> [--compare <id>] --no-reveal --json`，省略 ID 时按 ID 降序选首个有效对比。跨运行用 `report <cmp-dir> --no-reveal --json`。两者都只读取匿名对比与摘要，返回 `mode: 'compare-only'`、`blindOnly: true`、`compareTitle`、`summary`、`comparisons` 五个字段。每对 `revealable: false`，不含来源标签、评分或运行元数据。
