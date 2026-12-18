# Plugin 配置声明、引用、建议与运行读取

为插件声明 Config Definition v5、平台分层、复用引用、动态建议或读取已应用配置时使用。精确字段语法、约束上限与合法取值按需单查 `aw dev plugin capabilities --surface config --json` / `--surface scripts --json`。

## Config v5 分层模型与 `platformOnly` v1–v4

- 在 Manifest 顶层 `config` 中声明 `"schemaVersion": 5`（自动派生 `aw.plugin-config.v2`..`v5`）。
- **编译与生效顺序**：`config` 顶层与 `config.platforms.<platform>` 保存原始定义；按平台编译时先按名称整体替换 `definitions` / `fields`，再展开 `$ref`。用户生效值严格按 **`defaults < common < platforms[P]`** 解析；**不存在项目级配置值层**；对象类型按顶层字段整体覆盖，不做子属性深合并。
- **`kind: "command"` 限制**：仅允许 `common` 配置，禁止 `config.platforms` 与任何 `platformOnly: true`。
- **`platformOnly` 精细分层（公共视图递归隐藏平台专属属性）**：

| 声明位置 | 自动派生能力 | 典型用途 |
| --- | --- | --- |
| 顶层字段 `fields.<key>.platformOnly: true` | `aw.plugin-config-platform-only.v1` | 宿主原生模型策略对象（如 `native`） |
| 顶层固定对象标量属性（含变体分支） | `aw.plugin-config-platform-only.v2` | 共享对象内按平台填写的标量项 |
| 内层对象数组项的标量属性（含变体分支） | `aw.plugin-config-platform-only.v3` | 候选池 `candidates[]` 中 `native` 分支的 `model` |
| 叶级 `set` 或标量数组属性（含内层变体分支） | `aw.plugin-config-platform-only.v4` | 候选池 `candidates[]` 中 `native` 分支的 `efforts` |

## 结构类型、变体、`$ref` 与 `valueRef`

优先使用 Config v5 原生容器与校验，不要把结构化对象序列化进 JSON 字符串，也不要另造插件私有配置校验：

- **容器与唯一约束**：支持 `string`、`number`、`boolean`、`object`、`array`（标量或浅对象数组，派生 `aw.plugin-config-array.v1`）与 `set`（去重有限标量集合，派生 `aw.plugin-config-set.v1`）。固定对象属性允许包含标量、`set`、标量数组、标量 KV 及**至多一层嵌套固定对象数组**（叶级项，不可继续套对象数组）；对象数组用 `validation.uniqueBy`（`aw.plugin-config-unique-by.v1`）锁定唯一标量标识。
- **有限对象变体（`variants`）**：按 `discriminator`（自身公共字符串属性）切换 `cases` / `missing` / `otherwise` 分支（分支不可覆盖公共属性，合并后最多 32 属性）；内层对象数组项声明 `variants` 派生 `aw.plugin-config-nested-object-variants.v1`。修改某标量属性需连带清除的同级属性用 `clearsOnChange`（`aw.plugin-config-clears-on-change.v1`）。
- **本地与跨插件 `$ref`**：
  - 本地复用：`#/config/definitions/<Name>`（单图最多 8 条引用边）。
  - 跨插件复用：`<pluginName>#/config/definitions/<Name>` 或 `<pluginName>#/config/presentation/summaries/<Name>`，要求消费方在 `dependencies` 显式声明同源直接依赖；Catalog 构建期按拓扑序展开为自包含 bundle，派生 `aw.plugin-config-cross-plugin-ref.v1`。
  - 在 `$ref` 处覆写 `title`/`description`/`default`/`required`/`platformOnly` 或完整/部分补丁覆写 `suggestions`（`{ hint?, title?, description? }`）派生 `aw.plugin-config-ref-override.v1`。
- **本地与跨插件 `valueRef`**：非敏感标量字段或属性引用某固定对象数组的 `uniqueBy` 标量键（`{ plugin?, field, key, label?, include? }`，派生 `aw.plugin-config-value-ref.v1`；带 `plugin` 须同源直接依赖并派生 `aw.plugin-config-cross-plugin-value-ref.v1`）。消费方与提供方按**同一平台已保存配置**校验，绝不读取另一插件未保存草稿，也不要在 renderer 自建跨插件读取。

## 动态建议（Suggestions v2）与呈现摘要（v1–v4）

- **Suggestions v2**：在 `scripts.config.suggestions` 声明只读 Node 入口（派生 `aw.plugin-config-suggestions.v2`）。
  - 标量与 `set` 声明 `{ plugin?, provider, hint?, dependsOn? }`；固定对象及内层对象数组项声明带 `targets` 的复合建议（含 `set` 目标另派生 `aw.plugin-config-set-suggestions.v1`，内层对象数组项另派生 `aw.plugin-config-nested-object-suggestions.v1`）。跨插件时 `plugin` 填同源直接依赖的裸插件名。
  - **stdin 请求 JSON**：`{ schemaVersion: 2, provider, kind: "scalar" | "set" | "object", consumer: { pluginId, name, version }, providerPlugin: { pluginId, name, version, rootDir }, fieldPath, profile, platform?, targets?, hint?, dependencyValues, providerConfigValues, cwd, commandHost?, deadlineAt? }`（AW 仅在 `kind === "object"` 时传入 `targets: string[]`；其中 `request.profile` 为 `aw.plugin-config-suggestions.v2` 线协议兼容保留字段，表示当前配置层，CLI/UI 公开面与 `plugin config suggestions` 输出已统一改称 `layer`）。
  - **stdout 响应 JSON（`<= 1 MiB`，最多 128 项）**：`{ "schemaVersion": 2, "status": "ok" | "not-applicable" | "no-probe" | "unavailable", "items": [...], "message"?, "diagnostics"?: [{ code, message }] }`：`scalar`/`set` 项为 `{ value, title, description?, recommended?, source? }`，`object` 项为 `{ title, description?, set?, unset?, recommended?, recommendedHints?, children?: { title?, items } }`（`set` 目标补丁传规范化数组）。
  - **进程与跳过边界**：POSIX 探针子进程必须留在 AW 进程组内以便超时回收；公共视图若当前分支无可编辑目标，AW 不调用提供方。
  - 验证建议提供方使用真实公开命令：`aw plugin config suggestions <source/plugin> <field-path> --platform <platform> --json`。
- **摘要只影响展示与公开投影**：
  - `summaries` / `fieldViews` → `aw.plugin-config-summary.v1`；
  - `summaries.<name>.omitMissing: true`（`kind: "join"` 摘要跳过缺失或隐藏属性）→ `aw.plugin-config-summary.v2`；
  - `parts[].format: "count"` 或 `fieldViews.<key>.propertyViews.<prop>.itemSummary` → `aw.plugin-config-summary.v3`；
  - `parts[].format: "list"`（按规范序以 `, ` 拼接 `set` / 标量数组）→ `aw.plugin-config-summary.v4`。
  - `aw plugin config schema <source/plugin> [--locale <tag>] --json` 公开投影当前配置层（`layer`）的 `presentation`（`groups`、构建期已展开的 `summaries` 与 `fieldViews`），无需直读插件 bundle；若插件声明了 `i18n`，可同步在 `./.agents-plugin/i18n/<locale>.json` 的 `config` 块中翻译 `groups`、`fields`、`summaries`、`definitions` 与 `platforms`（仅译展示文案，严禁翻译 `suggestions.hint`、`value`、`id`；逻辑 `hint` 与推荐结果不受界面语言影响）。

## 敏感字段、批量写入与运行时读取边界

- **敏感字段硬约束**：`sensitive: true` 仅允许声明在**顶层 `string` 字段**，且禁止配置 `default` 或 `choices`。用户仅可通过 `--value-stdin`（单键 `aw plugin config set` 或批量 `aw plugin config patch`）从标准输入管道写入，严禁出现在 `--value-json`、`--preset`、Skill 产物、日志或运行配置快照中。
- **原子批量配置改写（`aw.plugin-config-patch.v1`）**：需要一次提交多个字段更新/取消或同时含敏感字段时，使用 `aw plugin config patch <source/plugin> --value-stdin [--platform <target>] [--context user|project] [--apply] [--yes] --json`，从 stdin 传入单个 UTF-8 JSON 对象 `{ "set": { ... }, "unset": [...] }`（`set` 与 `unset` 键集合严格互斥，拒绝未知顶层键）；命令在单次 `AW_HOME` 写锁内原子保存并执行至多一次 `--apply`，若触发删输出或共享影响且未传 `--yes` 则在保存前返回 `blocked`（退出码 `3`）。
- **运行时读取已应用快照（绝不直读全局 Config Store）**：
  - 仅保存配置（`set`/`patch`/`unset`/`reset`）不改变已安装产物，必须 `apply` 后生效。
  - **动态 Skill** 读取非敏感配置：前提是目标平台支持 `skill.runtime-config`（renderer 须核对 `context.platformCapabilities.features["skill.runtime-config"]?.status === "supported"` 且 `values` 含 `aw.installed-runtime-config.v2`，不能只做对象真值判断；完整定义见 `aw dev plugin capabilities --surface platform-capabilities --json`）。满足前提时，在 Renderer 输出组件上声明 `runtimeConfig.keys`（非空、无重复、属于 `artifacts.configKeys` 非敏感闭包）并显式声明 `aw.installed-runtime-config.v2`；AW 向该 Skill 目录注入 `.aw-runtime-config.json` 与 `scripts/aw-runtime-config.mjs`，脚本相对自身导入并 `await readRuntimeConfig({ from: import.meta.url, keys })`，返回 `{ installedIdentity, effectiveValues, resourceRoot }`（静态 Skill 不支持 `runtimeConfig`）。
  - **托管命令**读取非敏感配置：使用 `command.runtimeConfig`（`common` 或 `platform` 快照，见 `aw dev guide managed-commands --json`）。
- 修改配置声明后运行 `aw dev plugin requirements plugins/demo --json` 与 `aw dev plugin validate plugins/demo --json`，确认自动派生能力与 schema 完整一致。
