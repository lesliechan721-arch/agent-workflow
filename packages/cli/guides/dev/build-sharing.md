# 构建配置、静态组装与跨插件资源共享

配置 Node 构建、向静态 Skill 内联片段或注入目录、声明构建生成物，或在同源插件间共享导出资源时使用。完整 `buildConfig` 字段定义由本机 CLI 提供——若本次读取未附带 `capabilities`，补跑 `aw dev guide build-sharing --with-capabilities --json`（或单查 `aw dev plugin capabilities --surface build-config --json`）。

## 按消费方式选机制

| 实际需求 | 使用的声明 | 消费阶段与方式 |
| --- | --- | --- |
| 编译本插件 Node 工具与生产依赖 | `scripts.node.packageRoot` + `scripts.node.build` | 构建期在 staging 打包，禁止 Skill 首次运行时隐式安装依赖 |
| 静态 Skill 内联同插件共享 Markdown 片段 | `buildConfig.skillIncludes` | 构建期与作者验证期替换 `aw.include:<id>`（无配置依赖，零运行时渲染开销） |
| 给静态 Skill 注入已有文件、目录或共享导出 | `buildConfig.skillRuntimeFiles[]` | 从本插件 `source`、`sourceDir`（递归展开）或 `import` 投影至非保留路径 |
| 声明 Node 构建必产出的 Skill 文件 | `buildConfig.generatedSkillRuntimeFiles[]` | 仅做源码放行与终态校验，不执行复制 |
| 构建脚本读取另一插件的导出文件 | 提供方 `runtimeExports[]` + 消费方 `buildImports[]` | 构建脚本读取 CLI 注入的 `AW_PLUGIN_IMPORT_<NAME>` 绝对路径 |
| 动态 Renderer 读取另一插件的导出文件 | 提供方 `runtimeExports[]` + 消费方 `artifacts.runtimeImports[]` | 从 `context.resources` 选取 bundle-local 只读文件 |
| 跨插件复用配置定义/摘要或按配置生成的文本片段 | 跨插件 `$ref` / `fragments` | 分别见 `aw dev guide config --json` 与 `aw dev guide projection --json` |

## 静态 Skill 组装（`aw.skill-static-assembly.v1`）

无配置依赖的共享文档与目录优先在构建期完成静态组装，保持单 Skill 导出自包含且零运行时漂移：

- **`buildConfig.skillIncludes`**：声明具名同插件 Markdown 源（单文件 `<= 256 KiB` 有效 UTF-8，可选 `stripLeadingHeading: true` 去掉首行 H1）。构建期将非 author-only `*.md` 正文中的双花括号 `aw.include:<id>` 展开（裁尾随换行），并在展开后自动补扫 Agent、Fragment 与 CLI 命令能力。严禁写在 `SKILL.md` frontmatter 中、严禁嵌套 include 或留存未解析占位符。
- **`buildConfig.skillRuntimeFiles[]`**：每项指定 `skill`、`target`（可选 `platforms`），并在 `source`、`sourceDir`、`import` 中三选一。
  - `target` 允许任意非保留规范相对路径（如 `references/...`、`assets/...`、`scripts/...`、`playbooks/...`、`principles/...`），但严格拒绝覆盖保留入口（`SKILL.md`、`README.md`、`LICENSE*`、`aw-plugin-requirements.json`、`agents`、`evals`、`reports` 与隐藏段）。
  - 多个 `sourceDir` 可共享同一 `(platform, skill, target)` 前缀，按展开后的逐文件级做碰撞校验；输入源不得落入 `sourceIdentity` 排除集（`.git`/`.aw`/`node_modules`/`evals`/`reports`/`AGENTS.md`/`CLAUDE.md`）。
- **`buildConfig.generatedSkillRuntimeFiles[]`**：仅用于声明 Node build 会产出的精确文件，使源码校验放行尚未生成的目标并在 final 校验强制要求真实普通文件与完整引用闭包；绝不用声明替代真实生成。
- 凡使用 `skillIncludes`、`sourceDir` 或 `references`/`assets`/`scripts` 以外目标，自动派生 `aw.skill-static-assembly.v1`。

## Node 构建、`cacheable` 与跨插件导出导入

- **Node 构建与缓存**：`scripts.node.build` 仅写其 staging 目录，不读用户真实配置、不改 provider 源目录。仅当已声明 build 且输出完全由已注册输入决定时，才声明 `"cacheable": true`（关闭时省略该字段，不可写 `false`）。
- **Provider `runtimeExports[]`**：提供稳定 `name`、位于 provider 根内的 canonical 普通非符号链接 `source`（禁从 Skill、`evals`、`reports`、`node_modules` 或临时目录绕过边界），以及必填 `requires.aw.capabilities`（无额外能力显式写 `[]`，Core 不通过扫描文件猜测能力）。修改导出前必核对所有下游消费者。
- **Consumer `buildImports[]`**：声明 `{ plugin, export, env }`（环境变量遵循 `AW_PLUGIN_IMPORT_<NAME>`），构建脚本只读实际注入的绝对路径，严禁拼接 sibling 源目录或扫描其它插件 bundle。

## 安装依赖与能力传播硬规则

- **构建复用 ≠ 安装依赖**：`buildImports`、`skillRuntimeFiles.import` 与 `generatedSkillRuntimeFiles` 均**不会**自动建立 manifest `dependencies`；只有消费者安装运行期需要提供方同时安装时才显式写入 `dependencies`。
- **能力传播边界**：
  - **会传播** provider 声明能力至 consumer bundle：`skillRuntimeFiles[].import`、`artifacts.runtimeImports[]`（同时派生 `aw.runtime-imports.v1`）以及跨插件配置 `$ref` 展开。
  - **不传播**：纯 `buildImports`、本插件本地 `skillRuntimeFiles.source`/`sourceDir` 与 `generatedSkillRuntimeFiles`。
  - 运行时 `fragments` 由消费方与提供方各自声明 `aw.artifact-fragments.v1`。

## 验证闭环

```sh
aw dev plugin validate plugins/demo --json
aw dev plugin build plugins/demo --json
aw dev plugin test plugins/demo --json
aw dev plugin requirements plugins/demo --json
```

共享提供方变更后，按依赖顺序同时验证受影响消费者与目标平台 final，确认资源闭包与能力要求无遗漏。
