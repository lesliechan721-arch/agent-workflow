# AW CLI 命令与输出合同

本文件供脚本和 Agent 调用 AW，定义非交互边界、统一输出、退出码与生命周期数据。命令参数和示例从实际注册生成：`aw --help`、`aw plugin install --help --json`。日常操作见[快速入门](../guide/getting-started.md)。

## 1. 入口、请求与确认

日常管理按对象分组：`plugin`、`config`、`source`、`target`、`proxy`、`cache`、`command`、`self` 与本地控制台入口 `ui`。作者操作统一在 `dev plugin/catalog/skill/source/review/eval` 下。裸 `aw` 无论是否处于交互终端均输出命令帮助并退出 0；`aw --json` 输出 Schema v2 JSON 帮助载荷并退出 0；`--help` 与 `--version` 优先返回明确请求的结果。

`aw ui [--port <1024..65535>] [--cwd <dir>] [--no-open]` 启动仅监听 `127.0.0.1` 的本机 Web 控制台（省略 `--port` 时自动分配随机空闲端口；与 `command run` 同属非单次 `CommandResult v2` 透传/长会话入口）。在交互式 TTY 且非 CI 环境下自动通过按 OS 无 shell 启动器打开系统浏览器（打开成功时不回显临时 token，支持在终端按 `o`/`O` 重开浏览器与 `Ctrl-C` 优雅停服，浏览器唤起失败时自动降级打印带 `#token=` 的本机访问地址），并在最后一个已鉴权浏览器标签页断开约 20 秒后自动优雅停服（仍等待在途写子进程自然完成并释放 `AW_HOME` 写锁）。`--no-open` 直接打印带 `#token=` 的临时地址供无头或 SSH 场景手动打开，同时关闭关页自动退出与终端快捷键监听。默认随机端口的全局安装在控制台内升级 CLI 后，可经私有 IPC（`aw.ui.handoff.v1`）平滑拉起新版服务并原地刷新当前标签页，保持前台终端会话与按键接管；显式 `--port` 保持停止后手动重启提示。非 TTY 或 CI 环境下未传 `--no-open` 返回退出码 `3`；传入 `--json`、非法 `--port` 或无效 `--cwd` 返回退出码 `2`；端口被占用返回退出码 `1`。控制台安全边界、会话密钥、保活与 3 步优雅停服见[本地 Web 控制台架构](../maintainers/architecture/web-ui.md)。

除 `self update apply` 可在交互终端确认升级外，普通 CLI 不弹出确认或询问密码。参数不完整时返回错误。其余 stdin 使用限于显式 `--url-stdin`、`--value-stdin`、`--profile-draft-stdin` 或子程序透传。插件敏感配置只通过 `--value-stdin` 输入（单键 `config set` 读取 UTF-8 到 EOF 不 trim；批量 `config patch` 读取 UTF-8 JSON 补丁对象）。原始配置、路径和插件内容不翻译。

**只读预检（`--dry-run`，能力 `aw.cli-dry-run.v1`）**：`self update apply`、`plugin install`、`plugin remove`、`plugin sync`、`source add`、`source update`、`source remove`、`source sync`、`command package sync`、`target set|exclude|include --apply`、`target recover-config`、`plugin config patch --value-stdin [--apply]`、`plugin config purge` 及 `config profile edit`/`update`/`apply`/`prune` 支持 `--dry-run`（与 `--yes` 互斥，同时传入返回退出码 `2`；生命周期与来源命令支持透传 `--script-timeout`）。`--dry-run` 零持久业务写入、零 `AW_HOME` 写锁获取、零 Active 来源激活（允许在 `$AW_HOME/tmp` 准备临时候选并在结束前清理），按命令返回确认影响和规划结果。方案应用/更新/清理预检包含 `previewTargets`/`previewCommandPackages` 与差异明细。生命周期预检包含 `dryRun: true`、全为 `none` 的 `changes`、`nodeResults`/`commandResults`/`nativeToolChanges`、`proceedable` 与 `skippedBlockedTargets`；来源预检包含 `impact`。全部目标无阻断时退出 `0`（`status: "success"`）；存在局部目标硬受阻但至少有 1 个可执行目标时退出 `4`（`status: "partial"`，`proceedable: true` 且列出 `skippedBlockedTargets`）；全局阻断或可执行目标数为 `0` 时返回 `status: "blocked"`（退出码 `3`，`proceedable: false`）。

**原子批量配置改写（`aw plugin config patch <plugin> --value-stdin`）** 从 stdin 读取单个 UTF-8 JSON 对象。加 `--dry-run` 校验单层或多层候选，返回 `configWrite: "notStarted"`，与 `--apply` 合用时还会预览刷新影响。单层补丁（`aw.plugin-config-patch.v1`）使用 `{ set?: Record<string, unknown>, unset?: string[] }`，默认写通用层，可用 `--platform <target>` 选定平台。多层补丁（`aw.plugin-config-multilayer-patch.v1`）以 `layers` 为唯一顶层键，可包含 `common` 和按目标名索引的 `platforms`，每层均使用单层补丁格式。例如一次保存通用值和 Codex 覆盖值可传入以下内容。

```json
{"layers":{"common":{"set":{"mode":"standard"}},"platforms":{"codex":{"set":{"mode":"fast"}}}}}
```

至少修改一层，每层至少一个键，同层的键只能出现一次。混用 `layers` 与 `--platform` 或顶层 `set/unset`、使用未知层或补丁键均返回退出码 `2`。`set` 严格限于现行编译 Schema 字段；`unset` 额外允许删除当前本机 Store v6 对应层中确实存在的已删旧字段，并在保存成功后同步更新当前激活方案。仅清除旧键时，`--apply` 跳过刷新，返回 `apply.state: "skipped"` 和 `apply.reason: "noEffectiveConfigChange"`。两种格式均支持 `--context user|project`、`--apply`、`--yes`、`--script-timeout <ms>`、`--json` 和 `--progress-jsonl`。单次 `AW_HOME` 写锁内联合校验所有层、字段与跨插件 `valueRef`，一次原子提交，至多合并刷新一次。多层结果的 `affectedFields[].layer` 标明通用层或平台名。敏感值仅从 stdin 输入，读取后清零字节缓冲区，回执与诊断不回显原值。若 `--apply` 需要额外确认且未传 `--yes`，在保存前返回 `blocked`（退出码 `3`）及 `confirmation.effects`，重试时须重新通过 stdin 提供补丁。

**清理全部本机配置** 使用 `aw plugin config purge <source/plugin> [--dry-run | --yes] [--json] [--progress-jsonl]`。不依赖 Active Catalog，可清理已下架插件和损坏文档。`--dry-run` 只读预览，未预览且未确认时返回 `blocked` 和 `configPurge` 影响。传 `--yes` 后在写锁内仅删除 `<AW_HOME>/plugin-config/<source>/<plugin>/config.json`，包括所有层与本机凭据。拒绝符号链接及非普通文件，保留同目录其他内容、安装声明与已交付输出。结果 `existed/deleted` 分别表示文件原先是否存在、是否已删除。不存在时重复执行成功。

**有状态全量工作区配置方案（`aw config profile`）与离线方案视图**：面向用户与 CLI/UI 的配置层统一称 `layer`（`common` 或平台目标），`profile` 归属有状态跨插件全量工作区配置方案（方案文件存储于 `<AW_HOME>/config-profiles/<id>.json` `schemaVersion: 2`，激活指针存储于 `<AW_HOME>/config-profiles/_state.json` `schemaVersion: 1`，共用单一 `AW_HOME` 写锁；敏感字段 `sensitive: true` 永不写入方案文件且切换时完整保留在本机 Store v6）。全新环境只读查询零落盘派生激活默认方案 `default`（`isImplicitDefault: true`），首次配置或方案写入时在写锁内原子物化 `default.json` 与 `_state.json`；后续 `plugin config set/unset/patch` 写入成功后在同一写锁内自动同步该插件最新非敏感配置至当前激活方案（`plugin config reset/purge` 恢复命令绝不被损坏方案文件阻断，完成本机恢复后附非阻塞 warning 诊断）。
- `aw config profile list [--json]`：返回 `activeProfileId` 与全部方案摘要（含 `active`、`isDefault`、`isImplicitDefault?`、`status: 'matched' | 'drifted' | 'invalid'`、`pluginCount`、`changedFieldCount`、`obsoleteCount`、`blockingIssueCount`、`inactiveLayerCount`、`prunableIssueCount`、`canEdit`、`canRebuildFromCurrent?`、`safeRegularFile?`、`invalidCode?`、`invalidReason?`）。仅含已删字段/无配置插件/仅平台字段留在 `common`/已不支持平台（`obsolete`）或本机停用 Agent 层（`inactive`）时按有效字段报 `matched` 或 `drifted`（不报 `invalid`）；单文件损坏或版本不受支持（`schemaVersion !== 2`）只读报 `invalid`（`canEdit: false`）且绝不静默覆写原盘文件。`safeRegularFile` 表示损坏文件是否为路径安全的普通文件，仅安全的损坏或旧版 `default.json` 返回 `canRebuildFromCurrent: true`。
- `aw config profile show <id> [--json]`：返回摘要、结构化 `issues[]`（含 `kind`、`severity`、`prunable`、`pluginId`、`sourceId?`、`layer?`、`fieldKey?`、`reasonCode?`）、逐 `(pluginId, layer, field)` 对当前 Store 的实时差异明细（`add` / `change` / `unset` / `unchanged` 及 `effectiveAfterUnset` 回退投影）、`redactedFields` 与脱敏 `document`（所有未通过校验、过时、失效、敏感、下架/源缺失与停用层字段统一脱敏为 `[redacted]`；文件损坏或版本不受支持时省略 `document`）。
- `aw config profile diff <targetId> --from <current|sourceId|profile:id> [--json]`：返回以当前生效配置（`current`）或任意有效方案（`sourceId`；名为 `current` 的方案用 `profile:current` 消歧）覆盖目标方案 `targetId` 的结构化差异明细与 `isActiveTarget`。
- `aw config profile save <id> --name <name> [--description <text>] [--json]`：从当前本机全部有效非敏感配置创建完整工作区新方案，跳过失效引用等无效值，并在 `excludedSensitiveFields` 列示自动排除的 `sensitive: true` 字段，不改变当前激活方案。
- `aw config profile copy <sourceId> <newId> --name <name> [--description <text>] [--json]`：将任意无阻断项的方案（含隐式 `default` 与仅含 `obsolete`/`inactive` 项的方案，复制时自动剔除 `obsolete` 项并保留有效设置与 `layerDisabled` 层）完整复制为独立新方案，不改变当前激活方案或本机 Store v6；存在 `blocking` 项时阻断复制。
- `aw config profile prune <id> [--context user|project] [--dry-run] [--no-apply | --apply-only | --sync] [--progress-jsonl] [-y|--yes] [--json]`：移除方案中全部可自动清理项（`prunable: true`，含已删字段、无配置插件、`platformOnlyInCommon`、`unknownLayer`、非法值、失效引用、下架插件与变密钥字段），默认保留全部有效设置与本机已停用 Agent 层（`layerDisabled`），且清理敏感键绝不触动 Store v6 密钥；插件源缺失/身份变化不自动清理。`--dry-run` 零写盘零写锁，返回 `removedIssues`、`preservedInactiveLayers`、`remainingBlockingIssues`、`diffs`、`document` 与 `confirmation`（`pruneConfigProfile`）；清理后若导致现存必填项缺失或引用失效则返回 `blocked`（退出码 `3`）引导 `edit`；无可清理项且无剩余阻断时幂等返回 `success` no-op；目标为当前激活方案且改变了有效 Store 字段时复用批量写与刷新闭环，否则原子仅写方案文件。激活方案清理已写盘但刷新失败时，可用 `--apply-only --yes` 重试刷新，保留的来源问题不会阻断重试。
- `aw config profile update <targetId> --from <current|sourceId|profile:id> [--context user|project] [--dry-run] [--no-apply | --apply-only | --sync] [--progress-jsonl] [-y|--yes] [--json]`：以当前生效配置或另一有效方案覆盖目标方案（来源 `invalid` 时返回 `blocked` 拒绝覆盖；结构完好的目标方案允许含过时或失效项）。文件损坏或版本不受支持时，仅允许对路径安全的普通文件 `default.json` 执行 `aw config profile update default --from current --yes` 原子重建 v2 方案。非默认损坏或旧版方案拒绝更新并保留原文件（退出码 `3`，`profileInvalid` 或 `profileVersionUnsupported`）。更新非激活方案或用 `current` 对账当前激活方案仅写目标方案文件；以另一方案更新当前激活方案时走与 `apply` 相同的写前联合校验、Store v6 原子提交、同步写回目标方案与受影响 Agent/命令包刷新闭环（支持 `--progress-jsonl` 与 `--apply-only` 失败重试）。
- `aw config profile edit <id> [--create] --value-stdin [--context user|project] [--dry-run] [--no-apply] [--progress-jsonl] [-y|--yes] [--json]`：基于「当前真实 Store v6 + 目标方案」执行全量 Schema 与同源跨插件 `valueRef` 闭包校验，提交严格拒绝残留 `obsolete`/`blocking` 项与活跃层 `[redacted]`，允许按磁盘既有记录完整保留无敏感冲突的 `layerDisabled` 停用 Agent 层；`--create` 或编辑非激活方案仅原子写入 `<id>.json`，编辑当前激活方案同步更新本机 Store v6 与 `<id>.json` 并按需刷新受影响产物；`--dry-run` 仅校验不写盘。
- `aw config profile apply <id> [--context user|project] [--dry-run] [--no-apply | --apply-only | --sync] [--progress-jsonl] [-y|--yes] [--json]`：按完整工作区语义对齐「当前 Store v6 ∪ 目标方案」并集插件——跳过 `obsolete` 项与 `layerDisabled` 停用层（不静默改写 `<id>.json`，不改动本机停用层 Store 值），写入目标方案其余有效非敏感键、清空目标未设的旧非敏感键、完整保留全部敏感密钥不变，在同一写锁内原子提交 Store v6 与 `_state.json`（更新 `activeProfileId`）并刷新受影响 Agent 与共享命令包。返回 `operationId`、`profileId`、`mode`、标量 `configWrite`（`notStarted | succeeded | partial | failed`）、`configWriteDetails`、`previewTargets`、`previewCommandPackages`、恢复 v3 投影 `apply`、`upgradeBlockers?` 与必填 `confirmation: Confirmation | null`；写盘成功后刷新部分失败保留已保存配置并返回 `partial`（退出码 `4`）支持 `--apply-only` 重试。
- `aw config profile delete <id> [-y|--yes] [--json]`：需 `--yes` 确认（`deleteConfigProfile`），永久拒绝删除 `default`（`profileDefaultProtected`）与当前激活方案（`profileActiveProtected`）并拒绝符号链接/非普通文件/大小写碰撞，返回 `blocked`（退出码 `3`）并保持文件完好；允许在显式确认后原子删除其他非默认非激活方案（含失效、含敏感字段或损坏普通文件），仅删除 `<id>.json` 且不改动 Store v6。
- `aw plugin config get <plugin>` 与 `aw plugin config suggestions <plugin> <field-path>` 额外支持互斥只读选项 `--profile <id>` 与 `--profile-draft-stdin`，基于「当前 Store v6 + 目标 v2 方案或未保存跨插件草稿」内存合成已验证子集视图读取字段与计算动态建议（容忍草稿中其他插件/字段的过时、失效或 `[redacted]` 占位项），零持久业务写入且保持敏感值脱敏。

**配置展示元数据投影与多语言查询（`--locale <tag>`）**：`aw plugin config schema <plugin> --json` 公开投影当前配置层（`layer`）的 `presentation`（`groups`、构建期已展开的 `summaries` 与 `fieldViews`）。`plugin list`、`plugin show <plugin>` 与 `plugin config schema <plugin>` 支持可选 `--locale <tag>`（合法 BCP-47 短标签，非法返回退出码 `2`）：省略时保持默认行为；传入时从已校验本地 Active 插件 bundle 的 `./.agents-plugin/i18n/<locale>.json` 按 `requestedLocale → 语言主标签 → manifest 原文` 逐项回退投影展示文本并附 `i18n: { requestedLocale, resolvedLocale, defaultLocale, fallbackUsed }`；词典缺失或损坏时 fail-open 回退原文并发出非阻塞 `pluginLocaleUnavailable` 警告。对于 `plugin list` 中声明了当前 AW 不支持能力的未来条目，列表会跳过其 bundle 清单解析，保留原始 Catalog 元数据并同时省略 `configurable` 与 `i18n`。

`plugin install <plugins...>` 要求非空插件列表及 `--scope user|project`；`plugin remove [plugins...]` 同样要求 `--scope user|project`，仅在 `--only outputs --scope project` 时允许省略插件列表以一键清理当前项目根（含 linked worktree）下可证实归属 AW 的项目级宿主输出（其他模式或 `--scope user` 省略插件列表报 `missingArgument`，退出码 `2`）。两者均没有 `--all` 或 `--offline`。`--context` 控制读取 User 或 User/当前 Project 联合需求，不能将 `--scope project` 与 `--context user` 组合。`--target` 只过滤本次执行，不修改本机偏好。未指定 context 时保留项目发现规则，结果报告实际 coverage。

| 模式 | 需求 | 输出 | 配置 |
| --- | --- | --- | --- |
| install | 加入直接根 | 尝试部署 | 保留 |
| install --only requirements | 加入直接根 | 不部署 | 保留 |
| remove | 取消直接根 | 安全移除 | 保留 |
| remove --only requirements | 取消直接根 | 保留 | 保留 |
| remove --only outputs | 保留 | 清理所选物理 scope/target（`--scope project` 可省略插件列表） | 保留 |
| remove --delete-config | 取消直接根 | 安全移除 | 删除全部本机 common/平台覆盖 |

`--only` 只接受一个值。install 不支持 outputs-only。requirements-only 不接受 `--target` 或 `--script-timeout`。普通 remove 不接受 `--target`；显式指定宿主插件的 outputs-only 必须提供至少一个 `--target`，可清理已从本机策略关闭的平台。省略插件列表执行 `aw plugin remove --only outputs --scope project` 时，自动发现并清理当前项目根下可证实归属 AW 的项目级宿主输出（含传递项目依赖，不修改声明与配置，不纳入 `kind: "command"` 插件）：未传 `--target` 时读取本机部署偏好已启用的 `targets`（偏好损坏返回 `blocked`/`3` `deploymentPreferencesInvalid`，未启用任何目标返回 `blocked`/`3` `noTargetsEnabled` 并提示传 `--target` 或先运行 `aw target set`）；显式传入 `--target` 时仅清理所选平台，即使部署偏好缺失或损坏仍可执行。该省略形态带 `--dry-run`（无 `--yes`）执行零写入预演，返回 `dryRun: true`、`changes` 全为 `none`，无阻断时 `status: "success"`（退出码 `0`），有阻断时 `status: "blocked"`（退出码 `3`）；无 `--dry-run` 且无 `--yes` 且存在待撤销输出时返回 `status: "blocked"`（退出码 `3`、`confirmationRequired`），其 `nextActions` 遵循统一确认重试协议（`requiresConfirmation: true`，不自动携带 `--yes`，保留省略插件形态、显式 `--target` 与 `--json`，如 `["aw","plugin","remove","--scope","project","--only","outputs"]`）；当所选有效目标上无待撤销输出且无盘点错误时，无论 `.agent-workflows/plugin-intents.json` 是否存在均幂等返回 `status: "success"`（退出码 `0`、`changes.outputs: "none"`，带 `--dry-run` 保留 `dryRun: true`），不要求确认。

```sh
aw plugin remove --only outputs --scope project --dry-run
aw plugin remove official/agent-subagent --scope user --only requirements
```

独立命令插件（`kind: "command"`）仅限 `--scope user`（传 `--scope project` 加锁前报 `commandPluginUserScopeOnly`），不依赖本机 `targets`（空 targets 仍可安装，`remove --only outputs` 无需 `--target`；混合批次含宿主插件时仍按原规则校验宿主部分）。`--delete-config` 与 `--keep-dependencies` 均不能与 `--only` 组合。普通 remove 默认清理本次请求释放、没有独立声明或其他消费者且归属可确认的依赖；`--keep-dependencies` 保留它们。`--force` 要求显式提供插件列表且不能与 `--only requirements` 组合（省略插件列表传入 `--force` 返回 `invalidOptionValue`，退出码 `2`）：普通 remove 的 `--force` 绕过仍被其他插件依赖的阻断，保留消费者并继续执行所有删除安全检查；outputs-only 的 `--force` 仅用于受限损坏输出恢复。保留需求时，后续 sync 可重新部署。普通 install 对宿主插件在保存需求前检查有效平台集合，空集合返回 `noTargetsEnabled`。

普通 install 若所有实际候选目标（不含已排除、不受支持或预检已确认不适用的目标）均因缺少或无效配置受阻，则在保存需求、启用首次安装的来源候选和部署前返回 `blocked`（退出码 3）。修复配置后重新执行原 install；若来源尚无 Active，先用 `aw source sync` 显式启用来源。`install --only requirements` 不受此部署配置门禁限制。部分目标已就绪时仍保存全局需求并处理独立就绪目标；有已完成部分或业务变更时返回 `partial`（退出码 4）。

普通 remove 完整校验 Active 和联合依赖；插件已下架时，须由健康 Active 证明缺席，进入退役分支。确认下架且同源 AW 归属和原生观测充分时，退役可撤销 Codex、Claude、Copilot 的共享原生登记并删除共享包，其他项目的需求声明保持不动；包已缺席的后续收尾仍须严格 canonical 市场证据。Active 不可验证时保留需求和输出。两个 only 模式分别支持离线取消合法声明中的完整 ID，以及依据现场 ownership 清理输出，不升级为退役。foreign、shared 和未知归属内容保持不动，force 不扩大删除权限。退役遇到阻断时，按回执的 [nextActions](#5-机器可用的下一步与可扩展性) 处理剩余项目。完整领域门禁见[生命周期](../maintainers/architecture/lifecycle.md)。

首次 install 只获取所选来源确实缺少的 Active，以及同来源必要依赖；已有 Active 不隐式升级，损坏 Active 不当作首次安装。`sync --refresh` 先准备来源刷新，须激活新来源时确认 `changeSource`，激活后按新 Active 重做部署准备。单个来源刷新失败时，其它健康来源仍可继续。查询不取源、不运行 renderer、不创建工作区或配置。`source status --remote` 只允许临时获取并清理材料，不写 store、Active、lastSync。作者缺少工作区时使用 `dev catalog create` 显式建立。

`aw plugin status [plugins...] --observe-native` 显式允许对所选的 OpenCode 目标启动一次满足 V2 接口最低条件的私有本地服务，观察插件加载。OpenCode 使用 `--standalone`，缺少加载证据时保留未知。启动可加载插件代码，创建日志、状态和缓存，读取既有认证并按现有配置访问外部服务。进入 OpenCode 原生观察路径时，文本与 JSON 诊断均包含 `nativeObservationSideEffects`。普通 status 保持只读，使用已有证据判断安装状态。精确证据边界见[状态与配置](../maintainers/architecture/config-and-status.md#22-平台产品面与组件事实)。

普通需求、平台策略和配置保存由命令表达写入意图。删除输出、配置重置、共享替换、重要来源变化、作者源码删除、远端发布，以及跨范围恢复或更新共享依赖包，均要求 `--yes`。显式 run/build/test 与准备/导出所必需的构建渲染不重复要求执行确认。缺少确认不先提交需求或配置；必要来源候选可临时准备，确认前不启用。待确认的 install 或 sync 保留原插件、位置、目标与行为选项。回执的 `data.confirmation.required: true` 提示用户审阅影响后显式加 `--yes`。

`--yes` 不绕过 ownership、依赖、scope、stale、发布 digest 或宿主审批。执行开始后出现新影响不得扩大原授权；按真实变化报告 blocked 或 partial。cache prune preview 和 publication plan 分别保持 preview/prepared，不表示已经删除或发布。

`aw dev plugin validate` 默认保留当前共同来源的合法 frontmatter，由能力准备报告目标缺口。显式 `--claude-skill-profile minimum` 仅对声明的 Claude 目标要求 2.1.88 字段，`--strict-agent-skills` 优先使用严格 Portable 字段集，模板与普通源码适用同一规则。同时声明 Node 构建和动态 renderer 时，源码校验提示组件仍需构建验证，`aw dev catalog publish plan` 按发布合同校验构建后的组件。 [Catalog 发布计划](catalog.md#41-发布命令接口与两阶段授权)

组件校验使用各平台的有效配置 Schema 构造隔离测试输入：保留声明的默认值；没有默认值的必填对象或数组，仅在空对象或空数组通过完整配置值及引用校验时作为已配置的测试值。可选字段及其他无法确定合法值的字段保持未配置。测试值不成为 manifest 默认值，也不读写用户配置；renderer 与组件闭包的校验失败仍阻止发布。

### 1.1 本机 target 选择

`aw target list` 列出 codex、claude、antigravity、opencode、pi、copilot、grok、generic。每项保留显示名、已选状态、发现的产品面、安装入口、版本、可用性、原因码和恢复指引。`availability[].minimumVersion` 与 CLI 的版本门槛同源，grok 和 generic 为 `null`。`installations[].entry` 按 `kind` 提供 CLI 的 `executable/configRoot`、目录型产品的 `configRoot` 或通用输出的 `root`，不可确认时为 `null`。可用性为 `available | missing | unsupported | unknown | notApplicable`；generic 为“通用输出，无需客户端”，可直接手动选择。

目标变更命令 `target set|exclude|include` 的 `--dry-run` 必须与 `--apply` 合用，按候选策略预览交付与确认影响，保留当前偏好和输出。无论带 `--apply` 实际执行还是 `--dry-run` / 未确认 / 计划阻断（无 `apply` 子回执的顶层回执），三者均统一投影目标诊断与恢复建议——保留 `target.reasons`、`hostConfigInvalid` 的精确 `detail.path`、`warnings`、`forceRetry`、`confirmationRetryAllowed`、`dryRun` 零写入 `changes` 与 `preferencesChanged`，并在推导 `nextActions` 前剔除已被定位目标 blocker 解释的汇总 `receipt.errors`，避免重复生成无作用域兜底动作。

`aw target set ...` 在保存前检查新增选择。新增 missing、unsupported 或 unknown 且没有 `--force` 时，整体不保存，返回 blocked/3，并列出需强制选择的项及重试命令。非法 ID 始终为参数错误/2。保留已有选择、取消选择及 `--none` 不因可用性受阻；先取消再选择属于新增。本机部署偏好文件损坏（`invalid`，如包含未知目标 ID 或非法 JSON）时，非空选择保持 fail-closed 拒绝写入，显式运行 `aw target set --none`（可配合 `--apply`）在写锁内原子重建空偏好（`targets: []`, `exclusions: []`）；文件不可读或路径不安全（如符号链接）仍严格拒绝；有效偏好执行 `--none` 继续保留既有 `exclusions`。

`--force` 只确认仍将不可用平台保存为 target，不安装客户端、不伪造可用性、不绕过写入接口、trust、ownership 或删除检查，也不代替 `--yes`。`--apply` 先准备候选偏好的维护影响，完成确认和输入重查后再保存；缺少确认或输入已变化时不保存候选。维护结果与偏好保存分开；保存成功后应用失败保留已保存值及其他平台结果。

探测只读、有时限、限制输出，不检查登录或调用模型。一项失败不丢其他结果；unknown 不能当 missing。Claude/Copilot 仅识别 CLI，其余纳入 App 的平台按真实身份和入口判断。版本、OS 与具体路径条件见[平台边界](../maintainers/architecture/platforms.md)。

**恢复损坏的宿主配置**。运行 `aw target recover-config <target> --scope <user|project> [--context <user|project>] [--expected-path <path>] [--apply] [--dry-run | --yes] [--script-timeout <ms>] [--json] [--progress-jsonl]`。目标限上述七个原生平台，Antigravity 只支持 user。`generic`、非法枚举、项目范围配用户上下文、预览与确认并用均退出 2。

- `scope` 指定要恢复的那一份文件。项目范围必须有当前仓库根，否则返回 `projectRootUnavailable` 并退出 3。用户范围默认按中立工作目录解析，显式 `--context project` 时从项目根解析相对配置路径（例如 Pi 的 `PI_CODING_AGENT_DIR`），同步仍限用户范围。`--expected-path` 只核对推导出的绝对路径，失配返回 `hostConfigPathMismatch` 并退出 3，无权指定其他读写目标。
- 多硬链接文件、与用户配置同址的项目文件，以及与其他仓库的项目配置或团队只读文件同址的用户文件，均以 `unsafePath` 阻断。用户主目录本身是仓库时，仍允许恢复该目录的正常用户配置。
- `--dry-run` 只读检查损坏与隔离影响。确定损坏时返回成功及 `confirmation.effects` 中的 `recoverHostConfig`，用户范围为 `user-wide`，项目范围为 `selected-scope`。未预览且未确认时返回 `confirmationRequired` 并退出 3。健康文件报 `hostConfigNotCorrupted`。路径不安全、文件不可读、超出大小或条目数限制、Grok 项目授权不确定时也会阻断。
- `--yes` 将原文件完整移入 `$AW_HOME/quarantine/host-config/`，备份不自动清理。自定义设置、手工权限及 Pi 的 `defaultProjectTrust` 留在备份中。默认只移走文件。`--apply` 继续按平台同步所选范围的声明根与必要依赖，只重建 AW 条目。OpenCode、Antigravity 与 Grok 可能重施该范围的 AW 命令权限。新增项目信任、共享包替换等额外影响须单独审阅 `apply.data.confirmation` 并通过普通同步确认。
- 文件原本缺失时，`--apply --yes` 仍会在需要确认权限变更等影响时返回同步预览。所选范围没有宿主插件声明，或本机已启用其他目标但未启用当前目标时，同步直接成功，不写入交付内容。有宿主插件声明但本机偏好缺失或目标列表为空时，同步分别以 `targetsNotConfigured` 或 `noTargetsEnabled` 阻断，先用 `aw target set` 选择目标。
- `data.schemaVersion` 为 1。`operationId` 关联进度，隔离阶段为 `config-write`，`detailKey` 为 `host-config-quarantine`。`target/scope/slotPath/format` 标识文件，`slotStatus` 记录检查时的 `corrupted | valid | absent | unreadable`，`parseError` 为 `null` 或 `{ format, reasonCode, line?, column? }`，行列从 1 开始。`dryRun/applyRequested/confirmation` 表示请求与确认，`apply` 为完整的 `plugin.sync` 结果或 `null`。

| `quarantineStatus` / `action` | 结果与后续操作 |
| --- | --- |
| `notStarted / none` | 预览或前置检查停止，未移出文件。 |
| `absent / absent` | 文件或父目录缺失，无备份。未要求同步时成功，执行同步时状态和退出码随 `apply`。 |
| `failed / none` | 移出前失败，退出 1 或 3。 |
| `failed / moved-unverified` | 移出后验证未完成，退出 4。先保全 `retainedStagingPath` 指向的副本，禁止自动同步。 |
| `succeeded / quarantined` | `backupPath` 为已核验的备份。移出时文件变化报 `operationReviewStale`，停止同步。同步受阻、部分完成或失败均保留备份并返回 `partial`，通常退出 4。受控信号与清理失败按[退出码合同](#3-状态与进程退出码)优先处理。 |

未生成的 `backupPath` 和 `retainedStagingPath` 均为 `null`。手工恢复步骤见[排障指南](../guide/troubleshooting.md#3-现场状态异常blocked-pending-unconfirmed-或底层-needssync-orphaned)。

### 1.2 网络代理

`aw proxy show|set|unset` 均支持 `--json`。成功时 `data` 返回完整策略，含 `schemaVersion: 1`、`kind: "aw-network-proxy"`、`global` 和按平台 ID 索引的 `agents`。每项有 `mode`，仅 `custom` 带 `proxy`。其中 `hasCredentials` 表示该端点组是否含凭据，账号密码统一显示为 `scheme://***@host:port`。显示值不能用于还原密码。

- `aw proxy show` 只读当前配置。未配置时全局沿用终端环境（`inherit`），分 Agent 覆盖为空。
- `aw proxy set [--mode inherit|custom]` 替换全局策略。指定 `--agent <target>` 则只替换该 Agent 的策略，模式可选 `inherit-global`、`direct` 或 `custom`。目标支持 `codex`、`claude`、`antigravity`、`opencode`、`pi`、`copilot`、`grok`。
- 省略模式默认 `custom`，至少提供一个代理地址。`--url` 同时用于 HTTP、HTTPS 和 ALL，`--http-proxy`、`--https-proxy`、`--all-proxy` 分别覆盖对应值，`--no-proxy` 指定逗号分隔的绕过列表。自定义策略完整替换代理环境，未指定且无默认值的变量会清除。地址支持 `http`、`https`、`socks4`、`socks4a`、`socks5`、`socks5h`，须包含主机，不接受路径、查询、片段或控制字符。
- 含凭据时使用 `aw proxy set --url-stdin`，避免凭据进入进程参数和 shell 历史。stdin 接受单行 URL 或单个 UTF-8 JSON 对象（可选键 `url`、`httpProxy`、`httpsProxy`、`allProxy`、`noProxy`），与命令行端点字段互斥。所有输入方式都拒绝回写含 `://***@` 的脱敏地址。输入无效时退出码为 2，原设置不变。
- `aw proxy unset` 仅将全局恢复为 `inherit`。`--agent <target>` 仅删除该覆盖，`--all` 重置全部策略，两者互斥。

配置保存在 `<AW_HOME>/network-proxy.json`，含本机使用的明文凭据，POSIX 写入权限为 `0600`。格式损坏、版本不支持或路径不安全时拒绝覆盖，请检查文件或使用兼容版本。后续 Git 插件源访问、托管命令和配置推荐脚本使用全局策略。原生 Agent 和子代理按目标优先应用独立策略，`direct` 清除所有大小写形式的 HTTP、HTTPS、ALL 和 NO 代理变量，`inherit-global` 或省略覆盖则沿用全局。仅向可信程序提供带凭据的代理，子程序可以读取其代理环境变量。

### 1.3 CLI 更新

`aw self update` 下的三个命令都支持 `--json`。结果外壳为 v2，更新数据使用 `schemaVersion: 1`。

- `aw self update check [--channel auto|latest|beta] [--cached]` 检查当前版本。默认 `auto` 对正式版只看 `latest`，对预发布版取 `beta` 和 `latest` 中 SemVer 较高者。显式通道只看对应标签。结果含 `currentVersion`、`requestedChannel`、`effectiveChannel`、`availableTags`、`latestVersion`、`updateAvailable`、`installMethod`、`preferences.autoUpdate`、`checkedAt` 和 `fromCache`。
- 默认联网查询成功后刷新 `<AW_HOME>/cli-update-cache.json`。仅 `--cached` 离线读取同版本、同请求通道且未满 12 小时的记录。未命中、过期或损坏时退出 0，返回 `cacheMiss: true`、`fromCache: false`、`latestVersion: null` 和 `updateAvailable: false`。缓存可以删除。
- `aw self update config [--auto-update on|off]` 读写 `<AW_HOME>/cli-update-config.json` 中的 `autoUpdate`，默认关闭。切换仅保存偏好。格式损坏、版本未知或路径含符号链接时拒绝覆盖。修复文件或使用兼容版本后重试。
- `aw self update apply [--channel auto|latest|beta] [--dry-run | --yes] [--auto] [--progress-jsonl]` 升级全局 CLI。`--dry-run` 预览 `confirmation`，与 `--yes` 同用退出 2。需要安装时，省略 `--yes` 仅在非 CI 的三流交互终端提示确认，JSON、进度流与非交互调用返回 `blocked`、`confirmationRequired` 及确认后重试的 `nextActions`。已为最新时退出 0，`upgraded: false`。

查询使用 HTTP(S) registry，优先采用用户 `.npmrc` 中 `@lesliechan721:registry` 的镜像及路径前缀，再看 `npm_config_registry`、用户 `registry` 和默认 npm 公共源。检查和安装共用有效 registry 及全局代理策略，遵循 `NO_PROXY`。查询超时为 5 秒，响应上限 64 KiB，非 HTTP(S) 代理使用 `npm view`。检查失败退出 1，按 `cliUpdateRegistryInvalid`、`cliUpdateRegistryUnavailable` 或 `cliUpdateRegistryTimeout` 核对配置或网络后重试。偏好可独立读写。

执行时在 `AW_HOME` 写锁内重查磁盘版本、发布目标和可写全局目录。`--auto` 另要求锁内偏好仍开启，否则以 `autoUpdateDisabled` 退出 3。仅 `npm-global`、`pnpm-global`、`yarn-global`、`bun-global` 且全局包目录真实路径与当前 CLI 精确匹配时执行精确版本安装。源码工作区以 `devWorkspaceNotUpgradable` 退出 3，`installMethod.displayCommand` 为 null，请拉取源码并重新构建。临时安装与无法确认归属、前缀失配、缺少包管理器或不可写的安装退出 3，核对 `installMethod.reason` 后可参考 `displayCommand` 手动处理。

结果包含 `previousVersion`、`targetVersion`、`installedVersion`、`effectiveChannel`、`upgraded`、`dryRun`、`installMethod`、`restartRequired` 与 `confirmation`。成功核对新版本后请重启已打开的控制台。若安装结果无法确认，返回 `partial` 并退出 4。请先停止控制台，核对 `aw --version`，必要时按提示手动重装。

普通命令结束时仅在 stdin、stdout 和 stderr 均为 TTY、非 CI 且未设 `AW_NO_UPDATE_CHECK=1` 时检查本地记录。发现更新时仅向 stderr 写一行提示。缺失或过期时，脱离式后台 `aw self update check --json` 最多运行 8 秒，供下次使用。提醒失败不改变退出码，也不会自动安装。源码工作区、帮助、版本、`self update`、`ui`、`command run`、`dev eval`、`--json`、`-j` 和 `--progress-jsonl` 均跳过提醒。

## 2. 统一结果结构

所有 AW 自管、非子程序透传命令使用同一个结果外壳。脚本以 `schemaVersion: 2` 读取 JSON，可通过 `aw self describe --json` 核对 `aw.cli-output.v2` 能力。文本是同一结果的英文呈现。成功、部分完成、业务阻断和受控错误均走同一序列化出口。

```typescript
type CommandResult<T extends object> = {
  schemaVersion: 2;
  command: string | null;
  status: 'success' | 'partial' | 'blocked' | 'failed';
  data: T | Record<string, never>;
  diagnostics: Diagnostic[];
  nextActions: NextAction[];
};

type Diagnostic = {
  code: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  detail?: {
    reasonCode: string;
    path?: string;
    format?: 'toml' | 'json' | 'jsonc';
    line?: number;
    column?: number;
    configKey?: string;
    fieldKeys?: string[];
    skippedPermissionActions?: Array<'allow' | 'ask' | 'deny' | 'sandbox'>;
    skillInvocationControls?: Array<{
      feature: 'skill.invocation.manual' | 'skill.invocation.model' | 'skill.visibility';
      values?: Array<'true' | 'false' | 'visible' | 'hidden'>;
      reasonCode: 'noBoundExecutor' | 'invocationControlUnsupported' | 'invocationControlDegraded';
      product?: 'cli' | 'app';
    }>;
  };
  subject?: {
    pluginId?: string;
    sourceId?: string;
    target?: string;
    scope?: 'user' | 'project';
    field?: string;
  };
};

type NextAction =
  | { kind: 'command'; argv: string[]; reason: string; requiresConfirmation: boolean }
  | { kind: 'manual'; message: string };

type Confirmation = {
  required: boolean;
  provided: boolean;
  effects: Array<{
    code: string;
    message: string;
    subject?: Diagnostic['subject'];
    impact: 'selected-scope' | 'user-wide' | 'shared' | 'unknown';
    actionLevel?: 'upgrade-outdated' | 'reenable-disabled' | 'repair-damaged'
      | 'install-declared-user' | 'update-shared-package';
    versionChange?: { from?: string; to?: string };
    affectedLocalConsumers?: string[];
  }>;
};
```

- `command` 是已解析的稳定命令 ID，例如 `plugin.install`、`source.sync`、`dev.catalog.publish.apply`；无法识别命令时为 null，不把任意输入回显成命令 ID。
- `data` 始终是对象。不同业务有明确的类型；列表通常使用 `items`。请求尚未完成归一化、且未执行业务变更时，允许使用严格的空对象 `{}`，即使命令 ID 已经识别。已完成的空列表才输出 `[]`，不能用它替代尚未取得的事实。
- `status` 描述这次调用是否完成；`data` 描述插件、来源、配置等业务事实。插件尚未就绪不等于 status 查询执行失败。
- `diagnostics` 与 `nextActions` 始终存在，可为空。诊断使用稳定 code 和英文 message；自动化按 code/status/typed data 判断，不解析英文句子。可选 detail 包含可信细分 reasonCode 以及适用的安全文件位置 path、配置键 configKey、该平台缺失或无效的字段列表 fieldKeys、Skill 调用控制或跳过的命令权限动作。调用控制来自固定 feature 和取值，其中两个 invocation feature 使用 `true` 或 `false`，visibility 使用 `visible` 或 `hidden`。诊断不回显配置值、凭据、原生 stderr 或异常栈。subject 承载相关插件、来源、target、scope 与字段。
- `hostConfigInvalid` 表示宿主配置存在确定的编码、语法或结构错误。顶层诊断按 `subject.target`、`subject.scope` 和 `detail.path` 去重。`detail.format` 标明文件格式，`detail.reasonCode` 给出原因。仅在解析器能可靠定位时提供从 1 开始的正整数 `detail.line` 和可选的 `detail.column`，不返回原文片段。需要保留自定义设置时可按路径手工修正。使用 `nextActions` 建议的恢复命令时，若用户文件依赖项目相对路径，须在原项目执行并保留 `--context project --expected-path <path>`。
- 业务对象自身的 schemaVersion、Manifest schema 和配置定义版本位于相应 data 内，与顶层输出协议版本分别管理。
- data 使用显式投影，不直接 JSON.stringify 内部 backend、Error、renderer context 或整个服务对象。单次请求内部的锁、进程句柄和授权对象不属于输出协议。

**请求成立前后的边界：**先识别命令，再校验参数和互斥关系，并解析该命令所需的 scope/context/target 选择。这个阶段失败时保留已知的 `command`，`data` 为 `{}`，诊断说明具体缺口；不填入未经解析的 scope、默认 context 或空 targets。语法、取值和互斥错误退出 2；合法参数因环境前提无法解析时按 blocked/failed 的规则分类。任何业务写入都须等待请求归一化。请求已成立后，业务结果使用该命令的 typed data；partial 必须保留已完成、未完成及未知事实，不得退回 `{}`。下方业务字段适用于归一化请求，另有只报告变更的锁等待中断回执。

**待确认影响的公共投影：**所有自管写命令在形成业务 data 后使用 `data.confirmation: Confirmation | null`。生命周期 data 明确包含该字段，其它写命令族复用同一类型；只读命令无须提供它。尚未完成影响准备时为 null，null 不表示无需确认，也不能据此进入写入。准备完成且无重要影响时为 `{ required: false, provided: <本次是否带 --yes>, effects: [] }`。需要确认时 required 为 true；provided 只记录本次是否显式提供 `--yes`，提供后 required 仍为 true，不抹掉动作本身的确认要求。

effects 只描述本次请求拟执行的重要影响，不表示已经发生。每项有稳定 code、英文 message、适用的 source/plugin/target/scope/field 身份和影响范围。`selected-scope` 表示所选范围内的影响，`user-wide` 表示整台机器的用户设置，`shared` 表示可能影响其它项目的共享内容，`unknown` 明确保留无法完整确定的影响；不能把 unknown 写成“没有影响”。适用的对象和 scope 必须给出，不能只依靠英文 message 定位。

退役的共享影响从冻结的部署动作投影，撤销共享原生登记、删除共享包或市场条目的对应 effects 使用 `impact: 'shared'`，英文 message 说明其他项目可能失去使用能力，而其需求声明继续保留。

重要影响使用稳定 code，例如 `removeOwnedOutput`、`deletePluginConfig`、`replaceSharedOutput`、`changeSource`、`deletePluginSource`、`publishRemote`、`trustHostProject`（Pi / Codex / Copilot / Grok 项目授信，同一项目与信任文件只提示一次）与 `trustHostPlugin`（Grok 全局自动授信安装/刷新，同纳入 `config-apply` 确认过滤）。新增 code 与诊断 code 一样可兼容扩展，既有 code 和 impact 的含义不得静默改变。插件生命周期和配置应用从同一份冻结计划推导确认。如果新配置使 renderer 撤回已有的受管输出，带 `--apply` 的配置写命令会在保存配置前列出 `removeOwnedOutput` 并要求确认。`config reset --apply` 在同一份确认中列出配置删除和候选刷新影响。准备候选可运行隔离的 renderer，带 `--yes` 的调用在写锁内重新准备和核验。跨范围恢复或共享依赖包更新的 effect 用 `actionLevel` 说明升级、启用、修复或首次安装的动作，适用时给出 `versionChange` 与已知的 `affectedLocalConsumers`。其他项目未观察。无法取得必要证据时仍遵守相应领域阻断规则，`--yes` 不补造证据。

缺少确认时返回 `status: blocked`、`confirmationRequired`，并给出非空 effects；生命周期 `changes` 各项均为 none。传入 `--yes` 后重新按当前证据计算和校验，不能把上次 JSON 当作执行许可。成功或 partial 的 `changes` 继续报告实际结果，不能从 effects 推断已完成的变化。

## 3. 状态与进程退出码

| status / 情况 | 退出码 | 精确含义 |
| --- | --- | --- |
| success | 0 | 请求已完成，包括无须改变的 no-op，以及完整确认目标已禁用、缺失或待同步的状态查询 |
| failed，参数或选项错误 | 2 | 请求无法合法解释；没有执行副作用 |
| blocked | 3 | 请求合法，但确认、环境、来源、所有权或 stale 条件阻止开始；没有提交所请求的业务变更 |
| failed，执行错误 | 1 | 执行失败，且没有已知或可能已提交的业务变更/有效部分结果需要作为 partial 保留 |
| partial | 4 | 只有部分请求完成，或开始执行后有已提交变更、有效部分结果或无法确认的副作用；未完成项必须保留 |
| 受控 SIGINT / SIGTERM | 130 / 143 | 尽力完成清理并返回真实结果；进程树清理无法确认时沿用现有失败退出 1 |

macOS 和 Linux 上，默认处理 `SIGINT` 或 `SIGTERM` 时，CLI 先清理当前命令仍在运行的独立原生进程组，再按原信号退出。无法重现默认信号退出时使用等效退出码 130 或 143。原生进程清理无法确认时报告 `processCleanupUnconfirmed` 并退出 1。

先判断输入错误，再判断执行是否开始及实际/可能的变更，不以 errors 数量机械决定结果。有结果不确定时明确标记 unknown，不把 partial 解释成所有修改都已确定成功。

多来源查询中，部分来源失败但其它来源有有效数据时返回 partial，保留有效数据。配置不足、来源缺失或未确认的写操作在没有已完成部分或业务变更时返回 blocked。仅有 warning 不自动使命令失败。不可捕获的进程终止、宿主强杀或 stdout 故障不能保证输出完整 JSON；文档不得承诺这种保证。

## 4. 业务 payload 的边界

各命令共用结果外壳。每个命令的 data 类型、业务事实及其精确值由对应领域定义。

| 命令族 | data 必须保留的业务事实 |
| --- | --- |
| plugin install/remove/sync | 请求根、需求提交事实、实际变化、执行节点及根状态、未完成目标与 coverage |
| plugin status | 需求、目标策略、inventory、额外残留、coverage、两套互斥计数及满足情况 |
| plugin list/show | 来源限定身份、可用版本、插件公开元数据（传 `--locale` 时对当前 AW 支持能力的条目附 `i18n` 解析元数据）；`plugin list` 对当前 AW 支持能力的条目返回布尔字段 `configurable`（表示清单是否声明 `config`，与是否传入 `--locale` 无关），对含当前 AW 不支持能力而跳过清单解析的未来条目保留原始 Catalog 元数据并同时省略 `configurable` 与 `i18n`；`--requested` 仅列直接需求，不含该字段；`plugin show` 通过 `config.available` 提供此信息 |
| plugin config | 读取层（`layer`，本机部署偏好可读时 `plugin.config.get` 和 `plugin.config.schema` 附带可选字段 `configurableLayers`）、字段定义与 `presentation`（`groups`/`summaries`/`fieldViews`，传 `--locale` 时附 `i18n` 元数据）、有效值来源、脱敏后的值状态（`get`/`suggestions` 支持 `--profile`/`--profile-draft-stdin` 离线视图）；写入结果（`set`/`patch`/`unset`/`reset`）与输出 apply 结果分开，`purge` 返回文件存在及删除结果 |
| config profile | `activeProfileId`、方案摘要列表（`active`/`isDefault`/`isImplicitDefault?`/`status`/`pluginCount`/`changedFieldCount`/`obsoleteCount`/`blockingIssueCount`/`inactiveLayerCount`/`prunableIssueCount`/`canEdit`/`canRebuildFromCurrent?`/`safeRegularFile?`）、结构化 `issues[]`、逐字段实时与跨方案差异（含 `unset` 真实回退投影）、捕获跳过敏感字段清单、清理结果（`removedIssues`/`preservedInactiveLayers`/`remainingBlockingIssues`）、复制与更新/编辑回执，以及批量切换/清理/激活更新的 `operationId`、`configWrite`/`configWriteDetails`、`previewTargets`/`previewCommandPackages`、恢复 v3 `apply`、`upgradeBlockers` 与 `confirmation` |
| source/cache | 配置与 Active 的区别、版本/健康/影响、检查是否完整、逐项保留/删除结果；缓存大小未知不写成 0 |
| dev | source/final/profile 身份、验证结果、必要产物与 source-binding 路径；`dev eval materialize`（`aw.skill-eval.v4`）返回 `EvalMaterializeDataV1`（见 [Eval 物化与转发合同](review-and-eval.md#5-aw-eval-物化与同版转发合同aw-dev-eval)），`dev eval <cases\|config\|drivers\|doctor\|run\|regrade\|report\|version>` / `dev eval --version`（`aw.skill-eval.v5`）、`dev eval compare`（`aw.skill-eval.v6`）、`dev eval status` 和 `dev eval pricing`（`aw.skill-eval.v7`）、`dev eval runs`（`aw.skill-eval.v8`）及 `dev eval reconcile`（`aw.skill-eval.v11`）共 13 条子程序透传入口，不包入 AW `data`。目标级评判另需 `aw.skill-eval.v9`，长上下文评测另需 `aw.skill-eval.v10`，命名 `profiles` 与分变体报告另需 `aw.skill-eval.v11`；发布计划和发布事实分开 |
| command 管理 | 命令与 package 身份、可用性、实际变化、诊断；不把 run 子程序输出包入 data |
| self/help | 当前 executable 能力、实际参数与结果 schema 信息；使用当前注册事实，不维护另一份手写命令真值 |

要在命令行查询配置字段的动态候选，可运行下例。命令使用本机 Active Catalog 和已保存的配置，无需先安装插件。

```sh
aw plugin config suggestions official/agent-subagent defaultPool.candidates --platform codex --dep executor=native --json
```

字段路径按点分段，支持两层固定对象数组，数组路径可省略数字索引。直接查询对象数组（如 `defaultPool.candidates`）时，为新元素提供组合建议。指定行号（如 `defaultPool.candidates.0`）可使用已有行的依赖；指定该行的属性（如 `defaultPool.candidates.0.model`）返回单值候选。省略任一数组索引时，建议只使用 `--dep` 提供的依赖值。`--platform` 缺省为 common，`--context` 默认为 user。可选传 `--profile <id>` 或 `--profile-draft-stdin`（两者互斥）基于已保存方案或未保存跨插件草稿合成离线提供方与依赖视图，零持久业务写入。`--dep key=value` 可重复，按第一个等号分割并按声明类型解析。路径定位到已有配置对象时，未覆盖的依赖取该对象中的有效值。`--timeout-ms` 接受由 `0` 到 `9` 组成的十进制整数，取值范围为 1000 至 30000 毫秒。结果的 `data` 含 `kind`、`pluginId`、`fieldPath`、`layer`、`provider`、`providerPluginId`、`status` 与 `items`。直接查询固定对象或对象数组项返回复合候选，查询标量属性返回单值候选。当前配置层仍声明复合建议、但选中变体分支没有可编辑目标时（如 common 层查询原生模型组合），直接返回 `not-applicable`，不启动脚本；若整项建议声明已从该配置层移除，则按无动态建议的路径处理。`ok`、`not-applicable` 和 `no-probe` 退出 0，后两种带警告；`unavailable` 退出 1。无效参数或字段路径退出 2。

`set`、`patch`、`suggestions` 及显式选择平台的 `apply` 使用插件支持、本机已启用且未被该插件排除的目标。不可配置平台返回 `configPlatformNotEnabled`，缺少公共字段时写入或请求公共建议返回 `configCommonLayerUnavailable`，均为 `blocked`、退出 3。可用 `get`、`schema` 查看历史层，用 `unset` 清除指定旧键，或用 `reset --platform <target>` 清除停用平台保存的整层值。重新启用目标会重新检查保留的配置。安装或同步全部候选目标因缺少或无效配置受阻且没有业务变更时退出 3；有完成部分或业务变更（例如 `sync --refresh` 已启用新的 Active）时退出 4。

`plugin.status` 的物理事实位于 `inventory[].targetResults[].own.deployments[]`，依赖的同类证据位于绑定条目的 `assessment.deployments[]`。生命周期的 `nodeResults` 保留实际执行及各部署回执，`postAssessment` 表达写后状态。产品面的登记、启用、加载、归属和组件是独立证据。部署的 `platformObservation` 以 `bindingId`、`products` 和 `after` 保存宿主观察，其中 `after` 保留专有字段，例如跨平台项目授信四态 `hostProjectTrust`（`trusted | required | denied | unknown`，覆盖 Pi / Codex / Copilot / Grok）、Codex 的独立 `scopeActivation` 和 Grok 的 `grokScopeAuthorization`。各路由字段的含义见[平台状态证据](../maintainers/architecture/config-and-status.md#22-平台产品面与组件事实)。

七个原生目标的 User 和 Project 安装会交付当前入口可保真表达的组件，并报告其余能力缺口。`generic` 在宿主组件维度交付作者提供的通用 Skill 和资源，并在插件有效 `command.platforms` 含 `generic`（`aw.managed-commands-generic.v1`）时绑定本机共享托管命令包（支持 `common` 与 `platform` 级运行配置快照，跳过宿主审批权限投影）。适用组件全部交付后，仅有能力提示的目标仍正常完成。所有请求项都因能力缺口跳过时，目标仍可为 `summary: "ready"`，并在对齐状态中标记 `capabilityOnlyEmpty`。需求仍保留，安装或同步可以返回 `success`、退出码 0。真实依赖缺失、无效声明、写入失败或冲突继续按实际结果报告。

plugin.show 的 components 只报告五类静态声明事实；权限在 invocationPolicy.declarations 计数。dynamicComponents 保留 declared、state（unprepared/not-declared）、configKeys 与 scopes：未准备时 kinds/names/count 为 null；没有动态 renderer 时为 []/[]/0。普通查询不运行脚本，不把 null 当空集合。

### 开发源与 Catalog CI

| 命令 | `data` 关键字段 |
| --- | --- |
| `aw dev source sync` | `workspaceIdentity`、`sourceId`、`snapshot.action`（`reused\|built`）、`snapshot.digest`、`active.changed`、`active.snapshotDigest`、`affectedPlugins`、`confirmation`。 |
| `aw dev catalog publish ci --dry-run` | `mode: "dry-run"`、`readyToPublish`、`journalState`（`absent\|prepared\|uncertain\|published`）、`workspaceIdentity`、`catalogVersion`、`branch`、`tag`、`snapshotDigest`、`expectedCommit`、`planDigest`、`confirmation: null`。 |
| `aw dev catalog publish ci --yes` | `mode: "publish"`、`workspaceIdentity`、`catalogVersion`、`branch`、`tag`、`commit`、`snapshotDigest`、`planDigest`、`reconciliation`、`journalState`、`remoteWriteAttempted`、`remoteVerified`、`confirmation`。发布结果部分完成时还保留 `expectedCommit` 供远端对账。 |
| `aw dev catalog init-ci --provider github` | `provider`、`workflowPath`、`workspaceWorkingDirectory`（Git 子目录相对路径或 `null`）、`branch`、`tagPattern`、`action`（`created\|overwritten\|blocked`）、`confirmation`。 |

`dev source sync` 在 Active 就绪后读取当前 User 和 Project 的 intent。若无法读取，`affectedPlugins` 为 `null`，返回 warning 并保留成功状态。若开发源未激活、绑定不匹配或快照损坏，则分别返回 `devSourceNotActivated`、`sourcePathMismatch` 或 `devSourceSnapshotInvalid`，退出 3。并发变更使本次同步依据过期时，返回 `catalogGenerationReviewStale`，退出 3，可重新运行。

`dev catalog publish ci` 和 `dev source sync` 缺少确认时返回 `data.confirmation` 与可重放命令。`init-ci` 仅在已提交 `--force` 但缺少 `--yes` 时生成确认重试。未传 `--force` 且文件已存在时，返回 `ciWorkflowAlreadyExists` 且 `confirmation` 为 `null`。发布远端结果不确定时退出 4。恢复规则和发版前置条件见 [Catalog 发布和恢复合同](catalog.md#publication-recovery)。

### 离线指南

`aw dev guide [--list] [--json]` 列出随 CLI 分发的八个作者主题。业务 `data` 为 `schemaVersion: 1`，含 `mode: "list"`、`awVersion`、`coreVersion` 和带 ID、标题、摘要与 authoring surfaces 的 `items`。指定 `aw dev guide <topic> [--with-capabilities] [--json]` 返回 `mode: "show"` 和含 Markdown 正文的 `topic`。加 `--with-capabilities` 时，`data.capabilities` 按该主题涉及的 surface 返回作者能力定义。未知主题返回 `unknownGuideTopic` 并列出合法 ID。互斥参数和未知主题均为 `failed`，退出 2。

`aw plugin guide <source/plugin> [--json]` 读取本机 Active Catalog bundle，可在安装前使用。查询仅使用已物化的元数据及文件，配置摘要只含声明。它无需联网、写锁、插件脚本或 renderer。业务 `data` 为 `schemaVersion: 1`，含插件身份、目标、带来源前缀的依赖、片段消费与提供关系、静态 Skill、顶层配置字段和托管命令摘要。动态组件只报告声明情况。独立命令插件的 `targets` 和静态 Skill 列表为空。

`data.config.fields` 先按声明顺序列出通用字段，再按键名排序追加仅在平台配置层中出现的字段。标题优先使用通用声明，其次取首个提供标题的平台声明。任一声明标记必填（`required`）、带默认值（`hasDefault`）、敏感（`sensitive`）或含建议（`hasSuggestions`）时，相应标记为真。建议检查覆盖嵌套字段。仅在平台出现或在通用声明中标记 `platformOnly` 的字段会报告 `platformOnly: true`。

`data.guide` 包含相对路径、正文、来源及 `untrustedAuthorContent: true`。来源有 `agent-guide` 和 `readme-fallback` 两种，分别使用 Manifest 声明的指南和未声明时的根 `README.md`。回退正文超过 65536 字节时按 UTF-8 码点边界截断，返回 `truncated: true` 和 `pluginGuideTruncated` 警告。非法或未带来源的选择器为 `failed`，退出 2。来源不可用、插件不存在、指南或 bundle 无效分别返回 `sourceActiveUnavailable`、`pluginUnavailable`、`pluginGuideUnavailable`，均为 `blocked`，退出 3。

### 插件恢复业务数据 v3

通过 `aw self describe --json` 核对 `aw.plugin-recovery.v3`。此能力覆盖 `target {list,set,exclude,include}` 与 `plugin {list,show,install,remove,status,sync}`。状态与生命周期的业务版本位于 `data.schemaVersion: 3`，配置应用的刷新版本位于 `data.apply.schemaVersion: 3`。共同外壳和顶层 `nextActions` 使用第 2 节的 v2 合同。旧 Active 若要求已下线的 `aw.plugin-recovery.v2`，部署以 `awCapabilityUnsupported` 阻断，状态仍报告能独立核验的旧产物。使用 `aw source sync <sourceId>` 激活含当前能力声明的 Catalog，再同步插件。

| 命令 | 字段与事实 |
| --- | --- |
| `plugin status` | `context`、`requirements`（`state/declarations`）、`targetPolicy`（`state/targets/exclusions`）、`selection`（`plugins/targets/targetOrigin`）、`inventory`（各插件的 `pluginId/sourceId/sourceState/blockerCodes/targetResults`）、`extraObserved`、`dependencyInstallations`、`residualConfigs`、`coverage`、`targetCounts`、`rootCounts`、`allSatisfied`、`inSync` |
| `plugin install/sync/remove` | `request`（`plugins/scope/context/targets/targetOrigin/mode`）、`requirements`、`confirmation`、`changes`、`nodeResults`、`rootResults`、`remainingTargets`、`coverage`。按适用事实提供 `allSatisfied`、`inSync`、`commandResults` 和 `nativeToolChanges`。 |
| `plugin config set/patch/unset/reset --apply`、`plugin config apply`、`config profile apply` | `configWrite`、`confirmation`，以及应用已准备时的 `apply`（批量方案切换另附 `operationId`、`configWriteDetails`、`previewTargets`、`previewCommandPackages` 与 `upgradeBlockers?`）。刷新结果含 `state`、`nodeResults`、`rootResults`，以及适用的 `reason`、`skipReason`、`error`、`errors` 和 `commandResults`。跳过刷新时节点与根数组为空；仅刷新命令包快照时，平台节点为空，命令包结果反映实际刷新。 |

`changes` 的 `requirements`、`preferences`、`config`、`sources`、`outputs` 分别使用 `none`、`changed` 或 `unknown`。`nodeResults` 含 `providerKey`、`pluginId`、`target`、`scope`、`delivery`、`execution`、`postAssessment`（无证据时为 `null`）、`requiredBy` 和 `blockerCodes`，以及适用的 `relation`、`crossScopeLevel`、`deploymentPlans`、`deploymentReceipts`、`deploymentObservations`、`deploymentExclusions`、`componentGaps`。`execution` 可为 `not-run`、`no-op`、`applied`、`partial` 或 `failed`。安装和同步回执的 `rootResults[]` 按 `pluginId/requirementScope/target` 定位本次请求的声明根。显式指定 `install --scope` 时，根结果限于该声明范围。跨范围写入仍在 `nodeResults` 和确认项中披露。

每个根结果保留 `requirementState`（`required`、`excluded`、`unsupported`、`unresolved`）、`own`、`dependencies`、适用的 `surplusCopies`、`summary`、`satisfaction`（`satisfied`、`pending`、`not-applicable`、`unknown`）和 `blockerCodes`。绑定依赖为 `kind: "bound"`，有 `pluginId`、`providerScope`、`viaPath` 和 `assessment`。无法绑定的依赖为 `kind: "unbound"`，保留依赖身份、路径、`reasonCode` 和诊断。无法绑定的原因包括 `deliveryUnsupported`、`dependencyExcluded`、`dependencyContractInvalid`、`sourceIdentityMismatch`、`intentUnreadable` 与 `providerUnobserved`。根声明无法解析时仍保留可观察的 `own`，无法取得自身提供者评估时为 `null`。

`own`、绑定依赖的 `assessment` 和 `surplusCopies[]` 使用同一提供者形状，包含 `key`、`pluginId`、`target`、`physicalScope`、可取得的 `expectedVersion`、`deployments`、适用的 `exclusions` 和 `alignment`。每个物理部署保存 `bindingId`、`physicalKey`、`route`、`renderScope`、`observationStatus`、`package`、`ownership`、`integrity`、`registration`、`consumers` 与 `installedComponents`。有证据时报告 `installedVersion`、`installedSourceIdentity`、`scopeRegistration`、`scopeActivation`、`nativeCopy`、`supplements` 和 `observationDiagnostics`。`platformObservation.after` 保留细分宿主证据。

| 物理事实字段 | 取值 |
| --- | --- |
| `observationStatus` | `observed`、`partial`、`unobserved` |
| `package`、`registration` | `present`、`absent`、`not-applicable`、`unknown` |
| `ownership` | `aw`、`foreign`、`shared`、`absent`、`unknown` |
| `integrity` | `intact`、`corrupted`、`unverifiable`、`not-applicable` |

| `alignment` 字段 | 取值 |
| --- | --- |
| `inputMatch` | `current`、`outdated`、`not-applicable`、`unverifiable` |
| `outputHealth` | `intact`、`missing`、`damaged`、`conflict`、`unverifiable` |
| `activationHealth` | `active`、`disabled`、`blocked`、`not-applicable`、`unverifiable` |
| `permissionHealth` | `aligned`、`input-drift`、`output-missing`、`degraded`、`not-applicable` |
| `capabilityOnlyEmpty`、`intentionallyEmpty` | 布尔值，分别记录仅能力缺口的零交付与已证实的有意空集合 |
| `componentGaps`、`issues` | 组件能力缺口和诊断数组 |

`summary` 取 `ready`、`update-available`、`dependency-update-needed`、`not-installed`、`action-required`、`damaged`、`blocked`、`unconfirmed`、`excluded` 或 `unsupported`。完好的旧包仍报告 `package: "present"`、`integrity: "intact"`、`installedVersion` 和 `installedComponents`，用 `inputMatch: "outdated"` 表示当前目标要求升级。即使根被阻断，已经观察到的事实仍可读取。状态查询成功表示查询已完成，安装条件是否满足看业务数据。

安装、同步、重建或配置应用交付 Skill 后，`diagnostics` 按实际插件、Skill、平台和范围最多给出一次 `skillInvocationPolicyNotGuaranteed`。`subject.field` 形如 `skill.<name>`。`detail.skillInvocationControls` 列出受影响的显式调用、模型自动调用或可见性控制及声明值、原因和适用产品。只有三类明确情况生成提示：generic 目录无绑定执行器（`noBoundExecutor`）、平台能力不支持所请求的特性或取值（`invocationControlUnsupported`）、现场观测策略实际降级（`invocationControlDegraded`）。Antigravity User/Project、Codex、OpenCode 和 Pi 没有原生隐藏 Skill 开关，对 `user-invocable: false` 统一报告不支持。仅 Antigravity 按实际读者在相关控制项携带 `product: 'cli' | 'app'`；同一控制项既不支持又被观测降级时优先报告降级。未登录、未取证或查询失败本身不产生提示。CLI 文本、JSON 与导出表达同一结果。警告不影响成功退出码或重试范围。

命令规则部分或全部未施加时，`invocationPolicyNotApplied` 通过 `detail.skippedPermissionActions` 列出具体动作。`sandbox` 指沙箱排除。`subject.field` 形如 `permissions.<name>`，`detail.reasonCode` 标明跳过原因。不可达的命令路由使用 `command-route-unreachable`。CLI 文本、JSON 与导出均报告这些动作。`plugin.status` 在有适用证据时也保留提示。诊断使用安全标识和固定动作，省略作者命令及参数。OpenCode 已知 Project 的手工规则与本次 User 限制冲突时，`detail.path` 标明该 Project 权限配置。其他适用动作照常交付，提示不影响成功退出码或重试范围。

| `invocationPolicyNotApplied` 的 `detail.reasonCode` | 含义 |
| --- | --- |
| `permission-prefix-unrepresentable` | AW 未能验证当前宿主或运行环境对该命令前缀的精确匹配。 |
| `grok-project-trust-required` | 当前 Grok 项目没有可核验的授权。请在 Grok 中核对项目授权后重试。 |
| `grok-shell-prefix-normalized` | Grok 匹配 `allow` 时无法从该前置环境赋值或包装形式中确定内部命令。 |
| `grok-wrapper-target-not-covered` | Grok 保留未指定内部命令时的 `allow`。附加参数指定的内部命令由 Grok 单独审核。 |
| `grok-shell-pattern-unrepresentable` | 该声明包含 Grok Bash 文本规则无法按当前形式施加的词。 |
| `permission-rule-conflict` | 已有规则与请求重叠，或另一条无法施加的限制与请求的允许规则重叠，相关动作无法完整施加。 |
| `permission-config-path-unconfirmed` | OpenCode 不能核实相对 `OPENCODE_CONFIG_DIR` 对应的宿主配置位置。 |
| `config-disabled` | 例如当前 OpenCode 环境关闭了 Project 配置加载。 |
| `opencode-windows-command-syntax` | 前缀包含 Windows Shell 的扩展、转义或其他特殊语法，例如 `--%` 或 `%NAME%`。 |
| `antigravity-cli-global-only` | 目标超出可写的 Antigravity CLI Global 设置范围，例如 Project 或仅 Desktop。 |
| `antigravity-command-matching-unverified` | Antigravity 可能解开命令包装或按完整命令匹配，无法保持该字面前缀的语义。 |
| `antigravity-config-path-unconfirmed` | 无法从用户主目录确定 Antigravity CLI Global 设置位置。 |
| `antigravity-strict-mode` | 已识别 Antigravity Global 的 `strict` 模式时，为跳过的 `allow` 单独报告。 |

宿主权限归属和写入使用独立的诊断。位置已确认时，相关诊断通过 `detail.path` 标明宿主配置文件。配置交付的回执和真实客户端审批的证据范围见[宿主审批验证范围](managed-commands.md#宿主审批验证范围)。

| 诊断 code | 含义 |
| --- | --- |
| `permissionOwnershipDegraded` | 无法核验规则的归属或配置路径，保留相关现有规则。 |
| `permissionConfigurationConflict` | 宿主配置位置或内容无法安全更新，或 Review 后的规则证据发生变化。 |
| `permissionOwnershipWriteFailed` | 宿主配置已变化，归属记录未保存成功。 |
| `codexProjectTrustDenied` | Codex 配置中当前项目已显式标记为 `trust_level = "untrusted"`，AW 严格拦截且绝不覆盖。 |
| `configurationActivationConflict` | 宿主配置中同一插件存在冲突的启用与禁用条目（如 Grok `.grok/config.toml` 同时出现在 `[plugins].enabled` 与 `disabled`），需人工消歧后再同步。 |
| `grokConfigurationUnconfirmed` | 无法验证 Grok 项目配置（`.grok/config.toml`），同步中止并保留原文件。 |
| `permissionRelatedProjectUpdated` | OpenCode Project 配置中已写入的变更。`detail.path` 指向配置，`detail.permissionChanges` 记录实际增删的动作、规则效果和公开匹配范围。归属记录未保存时，同一路径也会报告待恢复。 |
| `permissionRelatedProjectUpdateIncomplete` | OpenCode 权限更新未完成。`detail.path` 指向一个未完成的项目配置。因中断暂停时，`detail.reasonCode` 为 `operationInterrupted`。 |
| `hostPermissionRestored` | 卸载后另一 owner 的有效规则得以恢复，回执保留受影响的插件和范围。 |

`hostPermissionAdditionalImpact` 表示宿主权限的匹配范围或配置来源可能影响审批。需要更改权限时，`data.confirmation.effects` 以该 code 展示相关配置和影响。User 规则的 `impact` 为 `user-wide`。执行结果的同名 warning 用 `subject` 标识插件、平台和作用域。规则级提示还附带 `permissions.<name>`，用 `detail.reasonCode`、`detail.path`、`detail.permissionResource` 和 `detail.permissionAction` 标明原因、宿主配置、原生匹配项和动作。Grok 的 `grok-additional-rules-unverified` 是文件级提示，`detail.path` 指向无法读取的附加配置。Grok 的 `grok-manual-restriction-preserved` 提示授权范围中可能仍受哪些已有规则限制。跳过的动作另见 `invocationPolicyNotApplied`。

若调整 OpenCode User 限制还会改动 AW 已知的 Project 权限，`data.confirmation.effects` 中的 `changeRelatedProjectPermissions` 列出每个受影响配置的路径、待增删规则及 Project 作用域。`plugin config apply` 和 `plugin config set/unset/reset --apply` 也使用此确认。配置写入已经提交而应用失败时，已保存设置仍保留。

核对宿主规则和恢复步骤见[宿主权限恢复](../maintainers/architecture/lifecycle.md#宿主权限恢复)。

独立运行 `plugin config apply` 时，`configWrite` 为 `notStarted`。中断回执保留当时已解析的请求、已完成的确认以及已有的应用结果。收到 SIGINT 或 SIGTERM 后等待清理并分别退出 130 或 143，清理无法确认时退出 1。如果所有目标已完成并通过核验，收尾时收到信号仍保留成功回执和已交付 Skill 的警告。

配置应用的文本回执按插件、平台和范围列出每个位置的状态和已有错误码，也列出共享命令包的选择器、动作和可用状态。命令包回执字段见[命令管理与 JSON](managed-commands.md#命令管理与-json)。同一目标若有部分输出已读回、其余输出仍失败，`data.apply.nodeResults[]` 保留失败原因和 `partialDelivery: true`。已交付 Skill 的提示保留在对应的 `diagnostics` 中。此时回执引导用户检查未完成的输出。仅需恢复项目位置、公开同步命令会重跑已完成的个人位置时，回执以 manual 动作提示先通过 `aw plugin status --context project` 核对项目位置，再决定是否执行项目上下文同步。

生命周期数据中，`target` 表示目标平台，`requirements` 表示需求；state、roots、合法性和空值含义由对应领域定义。`blockerCodes` 关联顶层含同 subject 的完整诊断；节点保留交付类别和依赖关系，根结果保留需求范围和提供范围。

平台准备回执 deploymentPlans 保留 bindingId、physicalKey、products、expected 的组件身份/omitted/unmet、审核 effects 和 sharedReferences。unmet.requiredFeatures 保留具体 values，不能只剩 feature 名。deploymentExclusions 单列已识别但不能执行的产品面、原因及恢复指引；其他可用产品面的执行不会使这些限制消失。执行回执 deploymentReceipts 保留对应 effect ID 的 status/mutation、各产品面及 after 中的 package、registration、ownership、activation、load、组件 presence、nativeIdentity，以及 unmet 和 reload。已取得的 nativeSources 只公开来源分类、版本、scope、生效组件、重叠和配置摘要，省略其内部路径。其余内部 prerequisite 证据及 renderer 正文不公开。物理组件存在不证明宿主已加载。

生命周期、配置应用和 `plugin.status` 在有相应证据时保留实际安装项数、组件身份及 `componentGaps`。`componentGaps` 带有提供插件 `providerPluginId`、平台 `agent`、`renderScope`、组件 kind、ID、原因及具体 feature/value。`renderScope` 对应组件实际准备的范围。例如 Codex 的 Project 目标中，共享包里的 Hook 缺口标为 `user`，独立角色的缺口标为 `project`。部分交付的组件仍可通过 `componentId` 关联已交付身份。Pi 已交付的角色可另有 `piAgentConsumerUnavailable` 提示，说明已证实的执行扩展缺口或实际配置读取失败（`detail.reasonCode: piConfigurationUnconfirmed`，执行可用性仍为未知）。仍可能生效的旧输出可见于 `previousDeploymentRetained` 诊断。状态与恢复依据见[生命周期](../maintainers/architecture/lifecycle.md#平台执行入口与结果)。

全量和单插件查询均提供 `dependencyInstallations[]` 和 `residualConfigs[]`，按位置参数过滤。`dependencyInstallations` 列出无直接声明、有实际依赖交付证据的插件，每项含 `pluginId`、去重的上游根 `requiredBy` 及 `targetResults[]`。逐目标摘要保留 `target/physicalScope/summary/installedVersion/expectedVersion/blockerCodes/deliveryPath`，无平台命令包的 `target` 及无法确定的版本或路径为 `null`。依赖投影不新增声明，也不改变根计数。

`residualConfigs` 列出当前上下文既无直接声明也无已观察依赖安装的本机配置，提供 `pluginId/sourceId/pluginName/layers/hasSensitive/configState`，只返回元数据。层名为 `common` 或平台名，`valid | invalid` 表示存储文档结构和路径身份是否有效。下架、字段无法识别或文档损坏时，对无法判断敏感性的已存内容按敏感处理。

`targetCounts` 按可见的根×平台计数，`rootCounts` 将每个可见的声明根及其声明范围作为一个计数单位，汇总其各平台结果。两套计数用 `unit` 标明 `target` 或 `root`，各自互斥，均使用 `ready/updateAvailable/notInstalled/actionRequired/damaged/blocked/unconfirmed/notApplicable`。更新根或依赖均计入 `updateAvailable`，排除或不支持计入 `notApplicable`。目标归桶先判排除或不支持，再按阻断、取证不足、损坏、未安装、需处理、待更新、就绪的顺序判定。根跨平台归桶时，阻断优先，损坏先于取证不足，不适用最后；确认没有启用目标的声明根计入 `blocked`（`localTargetsRequired`）。部署偏好损坏或不可读时，声明根报告偏好诊断，`coverage.requestComplete` 为 `false`。已证实的空集合和仅能力缺口的零交付计入 `ready`。直接选择依赖时可查看其提供位置、额外副本和冲突；两套计数仍只统计声明根。被排除的依赖若有可核验的磁盘残留，可在 `extraObserved` 查看。

`selection` 保留插件、目标及目标来源。直接选择依赖时，`inventory[].targetResults[]` 保留其真实提供位置和 `contributions[]`（`root`、`scope`、`path`）。同一 `pluginId/requirementScope/target` 下可能有不同的提供者，按 `own.key` 区分。同一需求范围下指向同一提供者的所有贡献路径都列在同一行。此查询保留原 Intent。`allSatisfied` 与 `inSync` 描述授权读取上下文。只要已观察到明确不满足的条件，即使同一根另有未知依赖，也返回 `false`。只有证据不足以判断时才返回 `null`，完整观察且满足时返回 `true`。核心声明或清单不可取得时 `inventory` 为 `null`，两个布尔值也为 `null`。状态的 `coverage` 包含 `scopes`、布尔值 `currentProject/native/portable/requestComplete`，以及固定为 `unobserved` 的 `otherProjects`。操作回执的 `coverage` 包含 `scopes/currentProject/otherProjects`。选择及必要依赖、共享与碰撞检查存在缺口时，状态按实际覆盖返回 `blocked` 或 `partial`。所选目标或依赖已核实需要更新时，查询仍可完整。未选的声明来源不可用或适用目标缺少观察时，本次精确查询仍可完成。不支持的目标已确定为不适用，全局需求判定无需观察其物理交付。精确查询只报告所选插件与必要依赖的诊断和恢复建议，并保留影响整个上下文的读取错误。

remainingTargets 只列本次请求选择中未完成的目标，不能把过滤掉的平台或未检查的其它项目加入自动重试。所有长期需求是否满足由已有 allSatisfied 与 coverage 事实表达，不能从本次 status=success 推断整个机器已同步。

安装或同步收到进程中断信号时，回执保留已保存的声明、偏好以及各目标的执行结果。已验证节点保留 `execution` 和可用的 `postAssessment`，尚未派发的目标显示 `not-run`，已启动但效果无法确认的目标保留不确定影响。等待写锁时也可以中断。若直接确认的安装或同步尚未取得写锁、尚未准备计划，回执只提供 `data.schemaVersion: 3` 与各项为 `none` 的 `changes`。已有计划时保留其未派发目标。`remainingTargets` 和重试命令仅列出本次尚未完成的已知位置。进程树清理无法确认时，诊断包含 `processCleanupUnconfirmed`，退出码为 1。

安装或同步在首次写入前发现整批确认依据已改变时，回执按原顺序列出目标和依赖，标记各个待执行位置为 `not-run`。恢复提示要求按原插件、范围、平台和选项重新准备。声明或偏好已保存但读回不符时，回执保留已提交的事实与待观察位置，先提示在原检查范围查看状态。部分执行后，已经核实无需修改的目标也算有效结果。恢复命令使用入口支持的范围、选择器和目标。依赖修复先于消费者重试。如果只有 Project 待恢复，且普通同步还会执行 User 声明，回执以 manual 动作提示先通过 `aw plugin status --context project` 核对项目位置，再决定是否执行项目上下文同步或重建。

联合安装已完成写入，但最终读取本次目标状态失败时，回执返回 `partial` 和 `statusUnavailable`，保留已确认的变更。若全部目标已写完，`remainingTargets` 为空。`nextActions` 提供 `aw plugin status --context <user|project> --json` 供调用方只读复查。

`changes.outputs` 无法证明具体结果时为 unknown，不能从“执行器返回了”推断已改变或未改变。来源准备已经启用、需求已保存但部署受阻时，必须分别列出这些变化。requirements-only 返回空的 `nodeResults` 与 `rootResults`。

## 5. 机器可用的下一步与可扩展性

下一步命令提供非空 `argv` 数组、英文 `reason` 和布尔值 `requiresConfirmation`。状态与操作回执按失败原因排序并去重，来源、配置或提供者等前置步骤排在消费者重试之前。独立 `plugin config apply` 仅缺少确认时，重试命令保留已解析的插件、上下文、平台、目标和脚本超时。它是建议数据，不是执行授权。由 AW 根据可信业务事实构造，不接受插件 stderr 中嵌入的任意命令。不得自动加入 `--yes`；需要确认时用 requiresConfirmation 表达。不能安全生成命令时返回 manual 说明，不能给假定可安全重试的命令。

状态诊断为 `sourceActiveUnavailable` 时，对已确定且缺少可用 Active 的已配置来源建议 `aw source sync <sourceId>`。`sourceMissing` 时先人工添加或恢复原来源。Pi、Codex 或 Grok 显式拒绝项目信任时（`piProjectTrustDenied`、`codexProjectTrustDenied`、`grokProjectAuthorizationDenied`），先在对应宿主中核对并恢复该项目的授信决定，再从同一上下文复查状态或重新同步。

清理失败的 manual 说明保留该插件、平台和 scope 的实际隔离文件及残留位置，供用户定位恢复；不得借用其他目标的位置，也不能把隔离或保留写成已恢复、已删除。无法安全认领的旧产物须指出具体原因、备份对象、需核对的精确配置引用、移到宿主扫描目录之外的方法及同范围 status 重查。配置引用不确定时要求人工核对，不断言可以删除；不删除整个宿主目录或共享 store，也不把已失败的同一 force 命令作为唯一下一步。

退役后保留的 Portable 输出按路径提供人工指引，先备份并核验共享读取和归属，再决定是否将该目录移出宿主扫描范围。还有待处理的原生退役步骤时，处理报告的阻断后重新 Review，使用 `aw plugin remove <selector> --scope <scope>`。

自动化应忽略未知可选字段。新增命令、新的非必填字段和新的诊断 code 可作为兼容扩展；删除/改义字段、收窄有效值或改变 status 含义须提升输出 schemaVersion。输出协议版本与 CLI 包版本、持久文件格式分别管理。

命令帮助和 JSON 帮助都来自实际命令注册。`aw plugin install --help --json` 返回同一外壳，command 为 help，data 指明所查询命令、参数、选项、互斥规则、重要副作用及示例；`aw --version --json` 返回结构化版本结果。裸 `aw`、`--help` 与 `--version` 均按实际注册事实返回帮助或版本信息。

## 6. stdout、stderr 与英文文本

含 `detail.path` 的诊断（如 `hostConfigInvalid`）在文本中显示 `Location: <path>[:<line>[:<column>]]`。仅有可靠行号时显示路径和行号，无可靠行号时只显示路径。

- 默认输出面向人的文本；`--json` / `-j` 固定 JSON 协议，不随终端、管道或 CI 改变 schema、业务字段与退出码。自动化应读取 JSON，而不是解析人工文本或以 stderr 是否为空判断成功。
- 非 JSON stdout 是一份完整的英文结果文档：状态徽章 → Context / Summary → 结构化逐项结果 → Confirmation 与 Errors / Warnings / Notes → Next。所有公开诊断（包括 info）在 Next 前分组展示：默认（非 verbose）按 `(code, severity, message)` 跨不同主体折叠合并（同主体重复诊断先合并元数据而不虚增计数，多主体展示去重后的主体计数与样本），保留去重后的安全定位、`Config key`、`Config fields` 与 `Reason`（error、warning 与 info 默认均展示 `detail.reasonCode`）；`--verbose` 按主体逐条展开。`Next` 区块中每条命令独占一行（需确认时标注 `(requires --yes)`），下行缩进展示 `reason`。stderr 不重复打印结果诊断。
- 默认文本收拢详细部署证据，健康目标单行；组件缺口及跳过的产品面仍显示（跳过产品面按产品面与原因码汇总受影响部署数，`--verbose` 展开具体部署）。`--verbose` / `-v` 展开组件 ID、逐产品部署观测、回执、安装路径和原因码等；不使用内部对象 dump 代替友好文本。stdout 非 TTY 时不做两行 `…` 截断，也不按 100 列强制劈断中文、URL 或标识符；交互 TTY 仅对明确可摘要的描述列在非 verbose 下截断。`cache status` 与 `cache prune` 的非 JSON 文本（含 TTY 与非 TTY）默认显示两段缩写 `storeKey`（`…/…`），`--verbose` 与 `--json` 保留完整 `storeKey`。
- `--progress-jsonl`（`aw.cli-progress.v1`）适用于 `self update apply`、`plugin install/sync/remove`、`source add/update/remove/sync`、`plugin config patch/apply/reset/purge`、`config profile apply/update/edit`、`target set/exclude/include/recover-config` 和 `command package sync`。该选项隐含 JSON 输出。stderr 实时逐行发送 `protocol: "aw.progress.v1"`、`event: "progress"`、`operationId`、`operationKind`、`stage`、`status`，按需附带 `pluginId/target/current/total/detailKey/reasonCode`。操作类别为 `lifecycle | source | config | profile | target | command-package | cli-update`，阶段为 `preflight | source-sync | config-write | deliver | cleanup | install | verify`，状态为 `pending | running | verifying | done | failed | blocked | skipped`。进入执行后以 `preflight/running` 开始。CLI 升级依次报告 `preflight → install → verify`。有目标清单的操作在锁内冻结计划后立即发射初始 `pending` 目标清单帧（含 `total`），执行过程中逐目标实时发射 `running` → `verifying`（进入延迟后检）/ `done`（无延迟后检或后检通过）/ `failed` / `skipped`（附稳定 `reasonCode`，绝不含敏感值或自由报错原文），共享命令包成对发射 `running` 与终态帧，最后以 `verify` 收尾，部分成功以 `failed` 和 `detailKey: "partial"` 提示核对结果。stdout 仅返回一份 Schema v2 回执，`data.operationId` 与进度对应。诊断保留在回执中，最终状态和退出码以回执为准。解析参数失败时可能没有进度帧。
- JSON 模式 stdout 在受控结束时只有一个完整 schemaVersion 2 JSON 文档和结尾换行。保留既有 stderr 的诊断（code: message）和 `dev plugin test` 脱敏测试日志回放。默认 JSON 无中间进度；`--json --verbose` 允许 stderr 英文里程碑。`--verbose` 不改变 JSON 业务字段，`--debug` / `--log-file` 沿用脱敏调试用途。
- 非 JSON 在交互 stderr TTY（非 CI、非 TERM=dumb）中显示延迟 200ms、节流的实时进度，最多两行，结束或受控中断前清行且不隐藏光标；非 TTY、CI 或 `TERM=dumb` 默认静默不输出中间进度，显式传入 `--verbose`（且未传 `--no-progress`）时使用无 ANSI、无回车的英文里程碑。只读查询在 200ms 内完成不输出进度，空扫描不刷屏。进度只使用安全公开标识与计数，不输出内部路径、凭据或异常原文。stderr 管道读端关闭（EPIPE）后停止写入 stderr，不改变命令退出码或 stdout 结果。非 JSON stderr 还保留 `dev plugin test` 的脱敏测试日志回放及 verbose 缓冲运行日志。
- 全局 `--no-color` 禁用结果和进度的 ANSI SGR 配色（不禁用 TTY 进度清行）；JSON 始终无配色。未显式关闭时，`FORCE_COLOR=0` 禁用颜色，非零且非空的 `FORCE_COLOR` 优先于非空 `NO_COLOR`，否则仅非 dumb TTY 启用配色。`--no-progress` 禁用所有中间进度（包括 JSON+verbose 与 `--progress-jsonl` 的 JSONL 进度帧），不抑制诊断或测试/verbose 日志。两项均为全局选项，适用于 `--help` 与所有统一结果命令（不适用于 `command run` 的 `--` 之前）。
- AW 生成的帮助、摘要、错误、进度、状态标签与枚举说明均为英文。配置原值、插件原始内容、路径和子程序字节保持原样；不为界面语言改写用户数据。
- 对公开字段使用领域既有路径和敏感信息边界。作者明确请求的产物路径可以返回；内部 AW_HOME、marketplace、临时执行上下文、credential、原始异常栈不得顺带暴露。

**子程序透传协议边界：**

- **托管命令透传（`aw command run`）**：有运行配置的插件使用 `来源/插件/平台`，其他插件使用 `来源/插件`。`aw command run <调用选择器> [--no-fallback] -- [args...]` 与 `aw command run <cmdu-id> -- [args...]` 透传 stdin/stdout/stderr、二进制或流式字节和子程序退出码。AW 根据 `--` 后的首词匹配插件子命令，剩余参数按原 argv 传入业务入口。启动前错误使用安全英文 stderr，语法和路由错误退出码为 2，其他启动错误退出码为 1。`command run` 不支持 `--` 前的 `--no-color` / `--no-progress`；这些参数在 `--` 后由子程序自行解释且原样透传。[调用与路由](managed-commands.md#调用与路由)
- **同版 Eval 引擎透传（`aw dev eval`，能力 `aw.skill-eval.v4`–`aw.skill-eval.v11`）**：`aw dev eval` 命令组包含自管命令 `materialize`（`aw.skill-eval.v4`，返回 Schema v2 `CommandResult`）与 13 条透传子命令（`cases`、`config`、`drivers`、`doctor`、`run`、`regrade`、`report`、`version` 归属 `aw.skill-eval.v5`，`compare` 归属 `aw.skill-eval.v6`，`status`、`pricing` 归属 `aw.skill-eval.v7`，`runs` 归属 `aw.skill-eval.v8`，`reconcile` 归属 `aw.skill-eval.v11`）以及 `aw dev eval --version` 绕行入口。使用单计划 `targets[].judge` 的插件须额外声明 `aw.skill-eval.v9`，对应 `aw dev eval version --json` 中的 `aw.eval-cli.v6`。依赖评判轨迹预算、用例超时或显式压缩时须声明 `aw.skill-eval.v10`，对应 `aw.eval-cli.v7`。使用 `reconcile` 或依赖命名 `profiles`、逐检查评判授权和分变体报告时须声明 `aw.skill-eval.v11`，对应 `aw.eval-cli.v8`。已有命令的最低能力不变。
  - `aw dev eval --help` / `aw dev eval --help --json` 由 AW CLI 返回 Schema v2 组帮助，其中 13 条透传子命令在 JSON `data.commands[]` 标记 `passthroughExitCode: true`（文本帮助附 `[passthrough]` 标记），`materialize` 保持为 AW 自管命令；
  - `aw dev eval <透传子命令> ...`（含其后 `--help`、`--json`、`--version`、`--` 等全部尾部参数）与 `aw dev eval --version [--json]` 在 Commander 之前直接透传给同版本 `@lesliechan721/agent-skill-eval/bin` 子进程（不被 AW 全局 `--version`、`--json` 或帮助层截胡），并自动注入 `AW_BIN` 指向当前运行 `aw` 的物理入口路径；
  - 透传原样继承 stdin/stdout/stderr、退出码与中断信号（POSIX 优先重发原信号，无法重发时回退 `128 + signalNumber`；Windows 转发 `SIGINT`/`SIGTERM` 返回 `130`/`143`）。完整 Eval 子命令与输出合同见 [Review 取证与 Eval 评估合同](review-and-eval.md#6-agent-skill-eval-机器合同lesliechan721agent-skill-eval)。
