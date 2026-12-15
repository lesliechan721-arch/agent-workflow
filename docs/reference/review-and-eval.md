# Review 取证与 Eval 评估合同

本文件是面向代码审阅者、外部评测工具与自动化审计者的公开精确合同，定义 AW 只读 Review 取证接口、Review 准备与来源绑定凭据合同、人读报告边界、AW Eval 多平台物化合同（`aw dev eval materialize` / `aw.skill-eval.v4`），以及独立评测工具 `@lesliechan721/agent-skill-eval`（`aw-skill-eval`）的套件、实验计划、冻结证据包、混合评判、离线重评与统计报告合同。内部包拓扑、进程生命周期监控与弱状态恢复架构参见 [Review 与 Eval 架构说明](../maintainers/architecture/review-eval.md)。各插件专属评测资产归各插件维护。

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

## 5. AW Eval 物化合同（`aw dev eval materialize`）

`@lesliechan721/aw` 与 `@lesliechan721/agent-skill-eval` 零运行时相互依赖。AW CLI 仅提供单一公开 Eval 物化命令 `aw dev eval materialize`（能力 ID：`aw.skill-eval.v4`，可通过 `aw self describe --json` 核验），负责按 Workspace 插件闭包含 8 平台物化、单 Skill 全投影消融与可执行隔离托管命令模板生成，**绝不启动大模型或第三方 Agent 客户端**。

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
- **单 Skill 全投影消融（`--ablate-skill <name>`，可重复）**：保留全部参与插件、工具、资料、配置与托管命令，仅将目标 Skill 从所有物化投影中排除。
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
| `invalidArguments` | `failed` | 2 | 缺少必填选项、插件/Skill 名称非法、插件不支持目标平台或 `--out` 路径不安全/已存在 |
| `invalidConfig` | `blocked` | 3 | Workspace 不可用、`--config` 非普通文件/JSON 无效、或覆盖了不在闭包内的插件 |
| `sensitiveConfigRejected` | `blocked` | 3 | 覆盖中包含声明为 `sensitive: true` 的配置字段或嵌套敏感属性 |
| `ablationTargetMissing` | `blocked` | 3 | 请求消融的 Skill 不在所选插件闭包实际产出的 Skill 集合中 |
| `ablationVerificationFailed` | `failed` | 1 | 后置全投影物理扫描发现任一消融目标残留或模板存在异常节点 |
| `executableRuntimeUnavailable` | `failed` | 1 | `executable-aw-home` 模式下无可用托管命令或命令路由/选择器解析失败 |
| `materializationFailed` | `failed` | 1 | 隔离构建、渲染或原子发布阶段失败 |

---

## 6. Agent Skill Eval 机器合同（`@lesliechan721/agent-skill-eval`）

Eval 评测系统的机器合同与执行引擎归属独立 npm 包 `@lesliechan721/agent-skill-eval`，公开 CLI 为 `aw-skill-eval`。

### 6.1 公开 CLI 入口与驱动语法

```mermaid
flowchart LR
    Suite["aw.eval-suite.v1"] --> Validate["aw-skill-eval cases validate"]
    Plan["aw.eval-plan.v1"] --> Run["aw-skill-eval run"]
    Run -- "仅 aw-plugins 变体" --> Mat["aw dev eval materialize"]
    Run --> Bundle["冻结证据包 &lt;runDir&gt;"]
    Bundle --> Grade["机械短路 + 发送前安全准入评判"]
    Grade --> Report["aw-skill-eval report (终端/JSON/HTML)"]
    Bundle --> Regrade["aw-skill-eval regrade (零重跑被测 Agent)"]
    Regrade --> Report
```

公开子命令（全部支持 `--json`）：

```bash
aw-skill-eval cases validate <suite.json...> [--suite <file>...] [--json]
aw-skill-eval drivers inspect [driver[/preset]:model] [--agent <spec>] [--json]
aw-skill-eval doctor [--agent <spec>] [--json]
aw-skill-eval run --plan <plan.json> --out <new-run-dir> [--strict-isolation] [--grade-id <id>] [--judge <driver[/preset]:model>] [--allow-unrestricted-judge] [--html <file>] [--compare-grade <id>] [--json]
aw-skill-eval regrade <run-dir> [--suite <updated.json>...] [--grade-id <id>] [--judge <driver[/preset]:model>] [--allow-partial] [--allow-unrestricted-judge] [--html <file>] [--compare-grade <id>] [--json]
aw-skill-eval report <run-dir> [--grade <id>] [--compare-grade <id>] [--html <file>] [--json]
```

- **统一驱动语法**：`<driver>[/<preset>]:<model>`，当前支持 4 类驱动：`codex`、`pi`、`claude` 与 `acp`（内置 `acp/agy` 预设，支持 `acp/custom` 配合计划中的 `acpCommand` 接入外部 ACP 服务端）。
- **职责分层**：CLI 默认直接运行，不内置强卡 `--audit` 门禁；正式 Oracle 审核、成本/外部脚本副作用披露与异常归因由上层工作流（如 `aw-skill-eval-runner` 插件）在干净隔离上下文编排。
- **退出码**：`0` 成功、`1` 执行或评判/清理失败、`2` 参数或结构解析错误、`3` 预检阻断（如 `sensitiveConfigRejected`）、`130` / `143` 对应 `SIGINT` / `SIGTERM`。匿名对比命令（`compare`）与动态模拟用户预留于后续波次，当前版本不提供。

### 6.2 套件合同（`aw.eval-suite.v1`）与用例寻址

- **最小合法用例**：仅需 `id`、`prompt` 与至少 1 项 `required: true` 检查（`checks` 默认 `required: true`）。
- **完整顶层与用例字段**：
  - `schemaVersion: "aw.eval-suite.v1"`
  - `suite`: `{ id, title?, targetSkill?, defaults?: { timeoutMs?, maxTurns?, shortCircuitOnRequiredMechanicalFailure? } }`（`suite.id` 禁止含 `:`）
  - `cases[]`:
    - `id`（禁止含 `:`）、`title?`、`split?`（`train | validation | regression | capability | sanity`）、`tags?`、`applicableVariants?`（显式声明适用变体，避免跨配置误套 Oracle）；
    - `prompt`；
    - `workspace?`: `{ files?, fixtureDir?, setupCommands?, pathPrepend? }`；
    - `interaction?`: `{ mode: 'single-turn' }`（默认）或 `{ mode: 'scripted', replies: Array<string | { matchPattern?: string; reply: string }>, maxTurns?: number }`（轮次级多轮，默认 `maxTurns = 6`；动态模拟用户预留于后续波次）；
    - `stopPolicy?`: `{ kind: 'turn-complete' }`（默认）或 `{ kind: 'after-first-skill-load', maxSeconds?: number }`，与 `checks` 严格正交；
    - `checks`: 确定性检查（7 类）与语义评判检查（`judge-rubric`）的非空数组，每项含唯一 `id` 与默认 `required: true`，且每题至少包含 1 条 `required: true` 检查；
    - `gradingPolicy?`: `{ shortCircuitOnRequiredMechanicalFailure?: boolean }`（默认 `true`）；
    - `auditNotes?`: `{ rationale?, minimalCounterexample?, errorCost?: 'high' | 'medium' | 'low' }`。
- **全局寻址与防碰撞**：
  - 全局唯一键 `caseKey = "<suiteId>::<caseId>"`（因 `suite.id` 与 `case.id` 均禁止含 `:`，`(suiteId, caseId) -> caseKey` 严格单射）；
  - 落盘目录名 `caseDir = "<sanitized-suite>__<sanitized-case>__<sha256-8hex(suiteId + '\0' + caseId)>"`；
  - 校验阶段强制核对全部 `caseKey` 唯一且 `caseDir`（忽略大小写）零碰撞，碰撞直接报错拒绝。
- **安全相对路径**：所有工作区文件路径、`fixtureDir`、`pathPrepend`、`expectedFile` 与检查路径禁止符号链接、绝对路径、逃逸段、Windows 保留设备名，且工作区路径禁止落入 `.git`、`.agents`、`.codex`、`.aw`、`.claude`、`.gemini`、`.pi`、`.copilot`、`.grok`、`.opencode` 及 `.github/skills`。
- **双摘要机制**（由 `aw-skill-eval cases validate` 输出）：
  - `caseExecutionDigest`：绑定 `prompt`、规范化 `workspace`（含 `fixtureDir` 与 `pathPrepend` 的规范目录内容摘要）、生效 `interaction`、`stopPolicy`、`timeoutMs` 与 `maxTurns`；
  - `gradingDigest`：绑定 `checks`、`gradingPolicy` 与全部 `expectedFile` 的原始字节 SHA-256。

### 6.3 实验计划合同（`aw.eval-plan.v1`）与二维分离

- `schemaVersion: "aw.eval-plan.v1"`
- `suite`: 单个或多个 `aw.eval-suite.v1` 路径（相对计划文件解析）
- `filter?`: `{ caseKeys?, splits?, tags? }`
- `variants[]`: `{ id, label?, subject: SubjectVariantSpec }`，其中 `SubjectVariantSpec` 为判别联合：
  - `{ kind: 'none' }`（纯无 Skill 基线，零依赖 `aw` CLI）；
  - `{ kind: 'skill-dirs', dirs: string[], targetSkill? }`（直接加载指定 Skill 目录，零依赖 `aw` CLI）；
  - `{ kind: 'aw-plugins', plugins: Record<string, Record<string, unknown>>, scope?, targetSkill?, ablateSkills?, runtimeMode?, workspaceRoot? }`（经子进程调用公开 `aw dev eval materialize` 生成只读模板）。
- `targets[]`: 严格分离 **`materializationPlatform: PlatformTarget`** 与 **`agent: EvalAgentRef`**（`driver`、`acpPreset?`、`acpCommand?`、`model?`、`effort?`、`extraArgs?`），另支持 `isolation?: 'default' | 'strict'`。
- `cells?`: 可选显式 `(variant, target)` 矩阵单元列表，省略时自动取 `variants × targets` 笛卡尔积（ID 为 `<variant>__<target>`）。
- `trials`（正整数）、`concurrency?`（默认 `1`）、`timeoutMs?`（默认 `300000`）、`grader?`（`defaultJudge?`、`allowUnrestrictedJudge?`）。
- **计划级敏感配置拒绝**：`loadPlan` 在任何落盘前按敏感键名规则及目标插件 manifest 的 `sensitive: true` 声明检查 `aw-plugins` 配置，命中即抛出 `sensitiveConfigRejected`（退出码 3）。

### 6.4 宿主机隔离分级、凭据安全与冻结证据包（`<runDir>`）

- **隔离分级（`strict` | `project-only` | `host-shared`）**：
  - `codex`（`CODEX_HOME` + `HOME` 双隔离，仅白名单复制 `auth.json` 至临时认证目录）、`pi`（`--agent-dir` + `--no-extensions --no-mcp --no-context-files --no-prompt-templates --no-skills --skill`）与 `acp(agy)`（独立 `HOME` 仅复制 `.gemini/antigravity-cli/antigravity-oauth-token`）默认达 `strict`；
  - `claude` 在独立环境变量/凭证或白名单 `--settings` 透传可用时走 `--setting-sources project --strict-mcp-config` 达 `project-only`；当本机认证/代理位于 `~/.claude/settings.json` 且无法仅白名单透传时诚实降级为 `host-shared` 并记录告警（绝不向宿主用户插件目录写入状态）。
  - **硬阻断（`hostIsolationConflict`）**：任一目标处于 `host-shared` 且（开启 `--strict-isolation` / `target.isolation === 'strict'` **或** 检出与目标/排除 Skill 同名的用户 Skill）时，运行前直接拒绝并退出非零。
- **每 Trial 独立可写沙箱与凭据边界**：
  - 每次 Trial 在 `<runDir>` 之外的系统临时目录实例化独立可写 `trialHome`、`trialAwHome`（`executable-aw-home` 时从模板复制）、`trialAuth` 与 `trialWork`，完整覆写全量宿主覆盖环境变量，注入 `GIT_TERMINAL_PROMPT=0` 与最小 Git 配置（不继承宿主 credential helper）；
  - 临时认证目录与 OAuth token 在活命令检查与产物冻结前删除，严禁落盘于 `<runDir>`；轨迹、输出、Diff 与诊断落盘前均执行凭据脱敏。
- **完全自包含冻结证据包（`<runDir>`，弱状态可删除重建）**：
  - 准备期原子发布只读文件：`plan.snapshot.json`、`suites.snapshot.json`、`trials.json`、`expected-files/<caseDir>/`、`case-workspaces/<caseDir>/`、`case-path-fixtures/<caseDir>/` 与 `subjects/<variantId>/<platform>-<scope>/`；
  - 每次 `(caseKey, cellId, attempt)` 独占写入并冻结 `trials/<caseDir>/<cellId>/attempt-<n>/`：`trial-meta.json`（含 `caseKey`、`caseExecutionDigest`、`subjectMaterializationDigest`、`driverId`/`driverVersion`、`requestedModel`/`observedModel`、`isolation`、`effectiveObservability`、`streamComplete`、`stopPolicy`/`stopReason`/`truncatedByStopPolicy`、`timing`、`executionUsage`、`status`、`cleanupConfirmed`、`diagnostics`）、`live-checks.json`、`trajectory.jsonl`（每轮用户输入记为 `user_turn`）、`final-output.md`、`workspace-diff.json`、`workspace-diff.patch` 与 `artifacts/`；
  - 评判产物独占写入 `grades/<gradeId>/`（`summary.json`、`grade.json`；若 `--suite` 传入新套件则同步冻结新 `suites.snapshot.json` 与 `expected-files/`），永不改写已冻结 Trial。

### 6.5 机械短路、发送前安全准入评判与唯一 Trial 终态规则

1. **7 类确定性机械检查**（对 `status: 'completed'` 的 Trial 优先执行）：
   - `file-exact`（`expectedContent` 或冻结 `expectedFile` 字节精确比对）；
   - `file-diff-scope`（`unchanged: true` 验证可写环境主动零写入，或 `allowedPaths` 限定变更范围）；
   - `file-match`（`exists`、`contains`、`notContains`、`regex`）；
   - `json-assert`（JSON Pointer 存在性与深度相等断言）；
   - `command`（`expectedExitCode` 默认 `0`、`stdoutContains`、`runOnFrozenSnapshot` 默认 `false`；`runOnFrozenSnapshot: true` 时在恢复后的冻结工作区重放并前置冻结 `case-path-fixtures/` 到 `PATH`）；
   - `trigger-loaded`（单 `skill` + `expectedLoaded`，或 `expectedLoadedSkills` 精确集合）；
   - `tool-trace`（`mustCall`、`forbidCall`、`maxCalls`）。
2. **机械失败短路**：任一 `required: true`（默认）机械检查判 `fail` 且未关闭 `shortCircuitOnRequiredMechanicalFailure` 时，其余 `judge-rubric` 立即标 `skipped-short-circuit`，零次调用评判模型。
3. **发送前安全准入（`judge-rubric`）**：
   - 评判驱动必须在 `openSession()` 阶段返回经核验的 `runtimeCapabilities.actualJudgeSafety` 与 `readonlyFsEnforced` 后，才允许调用 `sendTurn()` 发送 `<untrusted_candidate>` 证据；未达标即刻关闭会话且零字节发送候选数据，将该判据记 `error`（`judgeSafetyInsufficient`）。
   - 默认放行等级：`zero-tool-enforced`（Claude `--tools "" --strict-mcp-config --json-schema`、Pi `--no-tools --no-mcp --no-extensions --no-skills`）、`os-readonly-enforced`（Codex `-s read-only --output-schema`）及后续实证后的 `acp-deny-all-verified`。当前 ACP 驱动报告 `advisory`，默认拒评；仅显式提供 `--allow-unrestricted-judge`（或计划 `grader.allowUnrestrictedJudge: true`）时放行并在 `grade.json` 标记 `unrestricted: true`、在 HTML 报告检查明细显示「非受限」标牌。`mode: 'readonly-agent'` 额外强制要求 `readonlyFsEnforced === 'enforced'`。
   - 评判模型返回非合法 JSON 或未通过输出 Schema（`{ verdict: 'pass'|'fail', score: 0..5, evidence: string }`）校验时，不静默猜测，记 `error`（`judgeInvalidStructuredOutput`，保存截断诊断）。
4. **逐轮观测保守聚合与缺席/尾部断言规则（首次评分与 `regrade` 一致）**：
   - `effectiveObservability` 取会话初始能力与全部 `turn_end` 观测中的最低档（`complete > partial > none`）；`streamComplete` 为全部轮次逻辑与；`truncatedByStopPolicy` 唯一由 `stopReason === 'stop-policy'` 派生。
   - 已被已观测事件单调证明的结论直接判 `pass` / `fail`（如已见目标 Skill 加载、已命中 `forbidCall`、已超出 `maxCalls`）；凡依赖“零命中”或“全程完整尾部”的断言（如 `expectedLoaded: false`、`expectedLoadedSkills` 精确集合、`forbidCall` 零命中、`maxCalls` 未超限），**必须同时满足对应观测轴 `complete`、`streamComplete === true` 且 `!truncatedByStopPolicy`**，否则一律记 `unscored`（`observabilityGap` 或 `truncatedByStopPolicy`）。
5. **唯一 Trial 终态与分母优先级（仅考察 `required: true` 检查）**：
   - 每题校验阶段强制要求至少包含 1 条 `required: true` 检查；若运行时必选检查集为空，纵深兜底记为 `unscored`，绝不空真判 `passed`；
   - 执行崩溃/超时/清理未确认或任一必选检查为 `error` → `error`；
   - 否则任一必选检查为 `fail` → `failed`（即使同题存在其他必选 `unscored`）；
   - 否则任一必选检查为 `unscored` → `unscored`；
   - 否则全部必选检查为 `pass` → `passed`。
   - 可选检查（`required: false`）的 `error` / `unscored` 仅落判据诊断，不影响 Trial 终态与统计分母。

### 6.6 离线重评（`regrade`）、无偏统计与静态 HTML 报告

- **自包含离线重评（`aw-skill-eval regrade`）**：
  - 零次重跑被测 Agent；省略 `--suite` 时直接基于 `<runDir>` 内冻结的 `suites.snapshot.json`、`expected-files/` 与 `case-path-fixtures/` 重评，即使外部原始套件目录已移动或删除仍可独立执行。
  - 传入 `--suite` 时按 `suiteId::caseId` 严格对齐：
    1. `caseExecutionDigest` 变化 → 默认报错拒评（`caseExecutionModified`）；传 `--allow-partial` 时跳过该题记 `unscored`（`caseExecutionModified`）；
    2. 新增用例（无冻结 Trial）→ 不伪造运行，记 `unscored`（`missingFrozenTrial`）；
    3. 删除用例 → 从新评分集剔除；
    4. `applicableVariants` 变化 → 仅重评冻结 Trial 与新适用组合的交集；
    5. `command` 检查若 `runOnFrozenSnapshot: false`，仅在规范化 `checkDigest` 未变时复用原 `live-checks.json` 结果，变动则记 `unscored`（`liveCheckModifiedCannotReplay`）；`runOnFrozenSnapshot: true` 则在恢复后的冻结工作区重新执行。
- **统计口径（`grades/<gradeId>/summary.json`）**：
  - 唯一分母为有效终态数 `n = passed + failed`（`error` 与 `unscored` 均单列计数，不混入分母）；
  - 有效单次通过率：`validPassRate = n > 0 ? c / n : null`；
  - 每题无偏指标（仅 `n >= k` 时计算，否则返回 `null`）：
    - `passAtK = 1 - C(n - c, k) / C(n, k)`
    - `passPowerK = C(c, k) / C(n, k)`
  - 汇总附 `eligibleCases`、`totalCases`（`eligibleCases === 0` 时跨题均值输出 `null`）、`shortCircuitedCount`、`unscoredCount`、`errorCount`、`medianDurationMs`、`hostShared` 与分账用量（`usage.subject` / `usage.grader`）。
- **静态 HTML 报告（`aw-skill-eval report <runDir> --html <file>`）**：
  - 输出单文件离线静态 HTML（目标路径禁止符号链接，经原子临时文件重命名写入以支持重评刷新），内嵌 JSON 执行脚本安全转义（防 `</script>` 注入），DOM 渲染一律 `textContent` 防 XSS，单条 Diff/轨迹内联受长度上限保护并附相对路径；支持 `--grade` 与 `--compare-grade` 切换查看重评改判变化。
