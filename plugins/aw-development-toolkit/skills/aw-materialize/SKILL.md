---
name: aw-materialize
description: >-
  读取、评审、重构或修改经过构建组装、跨插件片段注入或动态渲染生成的 AW host 插件 Skill（常见信号：.agents-plugin/plugin.json 声明 skillIncludes、fragments、skillRuntimeFiles、artifacts 等机制，或正文含双花括号 aw.* 占位符），或需要按目标平台/配置核对最终交付包而本地缺少匹配产物时使用。负责物化并校验真实运行包、将修改映射回权威源码及验证闭环。不用于 kind: "command" 无 Skill 命令插件、非插件 Skill 的常规应用/CLI/Core 源码与测试夹具、普通纯静态标准 Skill、终端用户插件管理，也不处理新建插件、配置设计或 Catalog 发布。
compatibility: 需要 Node.js 22+ 及 PATH 中提供公开 aw dev review/plugin 命令的兼容 aw CLI。
metadata:
  short-description: 物化非标准 AW host 插件 Skill 运行包、映射权威源码并闭环验证
---

# AW Materialize

为含待展开、注入或动态生成源的 AW host 插件 Skill 提供极窄物化护航闭环：定位权威源与当前运行包（final）→ 按授权物化固定平台/配置产物 → 读取完整运行包并将修改映射回权威源码 → 闭环验证。

## 适用边界与前置检查

仅当本次要读取、评审、简化或修改的 Skill 属于含待展开/注入/动态生成源的 AW host 插件，或缺少与目标平台/配置匹配的最终产物时运行本流程：

- **明确排除**：`kind: "command"` 无 Skill 独立命令插件、非插件 Skill 的常规应用/CLI/Core 源码与测试夹具（如仓库内 CLI/Core 代码目录）、无展开/注入/动态渲染的普通纯静态标准 Skill，以及终端用户插件安装、配置与排错（用户帮助提示改用 `aw-help`）。
- **职责边界**：不承担新建插件、Config/组件架构设计或 Catalog 发布（需要此类任务时提示用户显式启动手动入口 `develop-aw`）；Skill 写作、重构与只读评审质量判断仍由 `agent-skill` 与 `agent-content` 负责。

首次调用 AW CLI 前，从本 Skill 实际目录运行能力检查（若当前运行上下文未暴露 Skill 目录路径，退化执行 `aw self describe --json` 核对 `status === "success"` 且 `data.capabilities` 至少包含 `aw.review-inspection.v3`、`aw.review-preparation.v2`、`aw.plugin-authoring.v2` 与 `aw.cli-output.v2`，并按目标命令 `--help --json` 核对）：

```bash
aw self check --from <skill-root> --json
```

命令缺失、退出非零或 `status !== "success"` 时停止依赖缺失能力的步骤，说明缺口并仅继续可完成的纯源码观察，严禁伪造回执或绕过公开 CLI。所有 AW JSON 结果先核对 `status`，从 `data` 读取字段并保留 `diagnostics`。

## 1. 定位权威源与静态取证

先从目标路径、`plugins/<name>/.agents-plugin/plugin.json` 与共享提供方确认对象与权威源归属：

- **仅需源码设计分析**或用户禁止执行构建时，直接读取源码与 manifest 并明示未核验最终运行包；不得把源码中声明为待注入或待展开的文件/占位符误报为 final 断链。
- **需要核对已有最终运行包**时，执行纯静态取证（不运行插件代码、build 或 renderer）：

```bash
aw dev review inspect <target> --view review --skill <name> --platform <platform> --scope <scope> --json
```

审查单个 Skill 或固定 profile 时，优先传该 Skill 目录为 `<target>` 或显式附带 `--skill`、`--platform`、`--scope`（仅全插件盘点时省略过滤，避免多 Skill 插件展开全部 `skills × 8 平台 × 2 作用域` 产生大量无关诊断）；按需追加 `--config <file>`（JSON 顶层按插件名嵌套，见第 2 节）与 `--materialization <aw-source-binding.json 路径>`。注意 `aw dev review inspect` 在缺产物或动态组件尚未枚举时顶层仍返回 `status === "success"`（如 `requiredFinalMissing`，或 `data.skills: []` 伴随 `dynamicComponentsUnprepared`），因此**必须确认 `data.skills` 非空、目标项 `state === "ready"` 且 profile/config 与当前请求完全匹配**，才代表当前产物；空列表、非 `ready` 状态、未绑定文件或其它平台结果均不得当作当前 profile 通过。

## 2. 按授权物化固定 Profile 运行包

当任务需要完整最终运行包、且缺少当前 `ready` final 时：

1. **先查执行限制**：若用户明确要求仅静态只读、或禁止执行 build/renderer/写入产物，立即停止准备并保留源码观察与证据缺口。**严禁用 `aw dev plugin validate`（可能运行 renderer fixture）或 `aw dev plugin status`（可能准备 bundle）绕过只读限制。**
2. **先说明再隔离物化**：在已有完整审查或开发授权内，先说明本次会执行必要依赖闭包构建与所选 renderer 且仅写入新隔离目录；固定 canonical `platform`（完整枚举与选项查 `aw dev review prepare --help --json`）、`scope` 与非敏感 `--config` 后执行。用户未指定 `--scope` 时默认 `user`（涉及项目级差异时确认或显式传 `project`）；未指定 `--out` 时优先写入系统临时目录如 `$TMPDIR` 下新目录，避免在仓库内遗留未跟踪产物：

```bash
aw dev review prepare <target> --platform <platform> --scope <scope> --out <new-dir> --json
```

   按需追加 `--skill`、`--config <file>`（JSON 顶层须按插件名嵌套：`{ "<plugin>": { "<key>": <value> } }`）、`--workspace-root`。需核验完整插件构建产物时，另按第 4 节运行 `aw dev plugin build <plugin-dir> --json`。
   - 从成功结果读取 `data.sourceBindingPath`，并从各 `data.skills[]` 项读取 `skill`、`finalPath`、`profile` 与 `digest`；不以先创建 Eval 为物化前提。
   - 准备失败时如实报告诊断与源码观察，绝不为让准备通过而私自修改源码。
3. **基线 vs 候选对照前提**：需要比较两版本时，每份输入须保留完整 Workspace（marker、metadata、manifest、依赖、共享 provider 及未提交/未跟踪输入，不用 `HEAD` 或孤立 Skill 子目录替代），在相同 `platform`/`scope`/解析后配置下分别 `prepare` 生成独立 binding；任一源码或 provider 变更即令旧 binding 失效，必须重新 `prepare`。

## 3. 读取完整运行包并将修改映射回权威源码

- 在当前 `ready` final（`finalPath`）上核对展开后的正文、注入文件、调用元数据与引用闭包；同一源码在不同 platform/scope/config 下可能产出不同内容或权限，一平台通过不替代另一平台核验。比较源码精简收益时以实际 `final` 变化为准（源码变短但 `final` 逐字相同不代表运行上下文下降）。
- 发现缺陷或执行改动时，沿 manifest（`skillIncludes`、`skillRuntimeFiles`、`generatedSkillRuntimeFiles`、`templates`、`fileRules`、`fragments`、`artifacts`）与提供方关系追溯到唯一权威源：
  - **修改必须落在权威源码**（源 Skill、共享 include/runtime provider、上游 `fragmentProviders` 或动态 renderer/manifest）。
  - **严禁直接编辑 `final` 或把 `final` 复制回源码目录**；仅有 `final` 而缺少可追踪源码映射时，保留 owner 未确认并停止生产修改。
  - 修改共享 provider 或跨插件导出前，核对受影响消费者与当前写入授权范围。

## 4. 闭环验证与诚实交付

修改权威源后，按当前授权与影响范围执行闭环校验（涉及共享 provider 时按依赖顺序一并验证受影响消费者）：

```bash
aw dev plugin validate <plugin-dir> --json
aw dev plugin test <plugin-dir> --json
aw dev plugin build <plugin-dir> --json
```

若默认构建输出目录已存在，传 `--out <new-dir>` 输出到 **Catalog Workspace 内**的新目录（不可指向仓外 `$TMPDIR`，临时输出目录用后清理以免残留未跟踪产物），或经确认后再加 `--force --yes` 覆盖；需要核对修改后的最终运行包时，按第 2 节向 `$TMPDIR` 等仓外新隔离目录重新 `prepare` 并读取新 `finalPath` 与 binding。

交付时明确列出：权威源与修改 owner、实际核对的 `finalPath`/profile/digest/binding、已执行的验证结果，以及未物化或未验证的平台、配置与模型行为范围。
