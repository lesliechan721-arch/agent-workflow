# 状态与配置架构说明

本文件面向仓库维护者，定义用户意图（Intent）、状态判定（Live Status）的分层模型与数据流、配置持久化（Config Store v6）的内部架构设计与恢复语义。面向插件作者的 Manifest、配置声明及 Schema 格式定义参见公开合同 [Plugin Manifest 与配置声明合同](../../reference/manifest-and-config.md)；安装、重建与清理的物理动作参见[插件生命周期](lifecycle.md)。

---

## 1. 意图（Intent v3）与本机偏好

系统通过分离的意图模型区分用户与项目的部署诉求，避免全局污染：

- **用户级意图（User Intent）**：保存在用户个人配置目录（`<AW_HOME>/plugin-intents.json`），记录用户全局期望启用的插件集合。
- **项目级意图（Project Intent）**：保存在当前项目根目录的声明文件中（`<projectRoot>/.agent-workflows/plugin-intents.json`），记录当前仓库共享的插件需求。
- **本机部署偏好（DeploymentPreferences schema 2）**：记录用户在本机上选择的目标客户端平台（`codex`、`claude` 等），由 `aw target set` 维护。
- **可配置平台**：宿主插件按规范平台顺序取插件支持与本机 `targets` 的交集，再减去该插件的 `exclusions`；独立命令插件（`kind: "command"`）支持平台集为空，配置层仅暴露 `common`（CLI `--platform` 读写或应用直接报错拒绝）。偏好缺失或目标为空时，宿主平台列表为空，但 `kind: "command"` 的 `common` 配置与 User 命令包生命周期不受影响。偏好损坏或不可读时返回对应的强配置诊断，先修复偏好再继续写入。
- **选择与可用性分离**：八个 target 的选择仅由用户保存；发现结果不自动删除已选项。可用性为 available/missing/unsupported/unknown/notApplicable，generic 为 notApplicable。CLI 新增不可用目标需要显式 `--force`，详见 [CLI 合同：本机 target 选择](../../reference/cli.md#11-本机-target-选择)。
- **意图与清理边界**：
  取消项目需求（Intent）仅代表逻辑诉求的移除，**绝对不授予删除共享产物或未证实归属输出的权限**。具体清理门禁参见[插件生命周期](lifecycle.md#ownership-与删除权限)。

---

## 2. 联合恢复状态（Live Status）分层架构

命令 `aw plugin status [--context user|project]` 组合授权上下文中的两份 Intent、单一本机策略、Active Catalog、各原生平台与 generic 现场，输出统一的联合恢复状态。只读操作不创建持久状态、不运行 renderer、不取得工具或修改信任。未知需求保持 `unknown`；基础现场观察复用，不能递归调用 status。

一次独立证据阶段先从声明、偏好与 Active 计算候选位置，再按真实部署绑定观察现场，最后冻结该阶段使用的提供者图。状态判定消费冻结图和现场事实；上游阻断仍保留根自身、提供者、候选与已知残留的独立观察。窗口时效见[写入流程](lifecycle.md#写入流程与确认)。

```mermaid
flowchart LR
    C["声明、偏好、Active → 候选位置"] --> O["只读宿主与目录观察"]
    C --> G["冻结绑定边及真实物理单元"]
    O --> G
    G --> S["按物理事实、目标匹配和根摘要判定"]
    O --> S
    S --> P["CLI 文本与 JSON 消费同一状态"]
```

### 2.1 公开恢复状态合同（Public Recovery Status Contract）

物理事实、目标匹配和根状态各有自己的证据。完整字段、互斥计数优先级、退出状态和空值见[CLI 恢复业务数据](../../reference/cli.md#插件恢复业务数据-v3)。

- **物理现场**按真实 `DeploymentBinding` 与补足单元保存。包、归属、完整性、版本、组件、宿主登记及启用有各自的观察结果。缺 manifest、能力不支持、依赖被排除或被阻断时，仍保留已取得的物理证据。
- **目标匹配**分别判断输入代际、输出完整性、启用和权限。完好旧包同时是 `integrity: intact`、`inputMatch: outdated`，仍有旧版本和组件证据。旧包也可以同时停用或损坏。规则输入变更、已交付规则丢失与归属不可验证有各自的原因。
- **根状态**汇总自身和真实绑定的依赖，区分根待更新、依赖待更新、需启用或清理、未安装、损坏、阻断和未确认。根被排除或目标不支持时保留相应需求状态。已证实的空产物和仅能力缺口的零交付属于就绪。
- **计数与覆盖**由同一领域判定提供。一套按根×平台计数，另一套按声明根计数，额外现场独立记录。独立命令插件（`kind: "command"`）通过无宿主 User 命令包观测在同一只读状态管线中报告 `installed` / `outdated` / `configDrifted` / `damaged` / `uninstalled` / `retired`，无 Intent 的遗留命令包（如 `--only requirements` 移除声明后）归入额外现场供精确清理。额外现场还保留已下架或来源不可用的共享包、市场投影、原生消费记录与专属输出。Claude 单独的 `enabledPlugins[id] = false` 是停用偏好；有登记、包、市场投影、其他输出或取证失败时仍保留相应事实。
- **选择与诊断**涵盖所选根或依赖、必要提供位置、共享位置及碰撞。其他项目保持未观察；未知需求、来源与安全位置使用稳定原因和适用范围表达。已证明相互独立的错误分别报告；有关联的共享位置和依赖保留真实影响范围。坏 header 可用于定位问题，删除需按独立归属证据授权。
- **已有现场**支持按短名称和完整 ID 查看无 Intent 的匹配原生残留。显式仅选 Native 目标时不读取独立 generic 目录。按插件选择时，无关 Portable 输出只检查安全路径和身份，内容保持未知；所选输出完整检查，无法确认范围的损坏保留覆盖缺口。

对有 Intent 需求或已观察到安装现场的插件，在对应活跃平台和范围校验有效配置。缺失必填字段报告 `requiredConfigMissing` 及该平台的 `detail.fieldKeys`；无效值或 Store 损坏保留配置诊断。额外现场和 generic 准备保留这些诊断。只在 Catalog 列出的插件未初始化时无需配置诊断。

### 2.2 平台、产品面与组件事实

观察器复用固定 adapter 的 discover/resolve/inspect；generic 复用受管 Skills writer 的现场证据。既有浅检查 helper 可以提供归属和配置事实，但不代替八个平台的部署观测。

每个部署的 `platformObservation` 保留 adapter 的公开部署证据，包括 `bindingId`、`products` 与 `after`。包、登记、归属、组件和各产品面的有效启用及加载分别记录。目录路由的登记为 `not-applicable`。Copilot 的包可缺席而宿主登记仍存在；可证实未登记的 `source: live` 候选与真实登记残留分别报告。需要核对消费副本的路由另报告 `nativePackage`。启用事实来自对应范围的原生清单或 API。加载需要独立运行证据。已观察到的包、登记和启用事实在待同步、部分失败及安全拒绝时仍可见。

可选 `configuration` 包含所读范围、显式 activation、可选 marketplace 和 reasonCodes。配置声明补充原生结果。归属、实际字节和共享引用分别控制更新与删除。原生已登记与 AW 无法安全维护可以同时成立。

原生清单明确提供安装范围时，`scopeRegistration` 保存当前范围的独立登记。Claude 的 User 记录属于 User，精确 projectPath 的 local 记录属于当前 Project。继承的 User 或 managed 记录可确认 Project 有效登记和启用。独立范围要求核对自己的登记。

Codex 的 neutral 清单提供 User 状态，精确工作目录的清单提供 Project 有效启用状态。Project 可以独立于禁用的 User 启用。显式 Project 启用在精确和 neutral 清单均为启用时，`scopeActivation` 保留未知，该范围的有效启用仍如实显示。无独立需求的继承只检查有效状态。精确清单明确禁用时，保留禁用事实。共享包使用一个物理位置，每个需求根据对应范围的启用、补足与共用包内容判断。当 Project 依赖复用 Codex User 包且 renderer 适用于 Project 时，按项目目录的交付记录核对 Agent 补足。项目角色缺失或被改写时，共用包仍可显示完整，项目依赖显示损坏。

安装就绪只要求该路由需要的包、登记、启用和组件产物。已确认的输入或内容漂移作为 warning 且目标待同步，附精确插件、目标和范围的同步操作。明确禁用或缺少必要输出也待处理。必要事实无法观察时保持未知，实际归属冲突和安全门禁继续阻断。加载诊断可见，OpenCode 的可选加载及其诊断对目录交付和汇总无影响。

包内 nativeProjection 绑定 sourceIdentity、physicalKey、冻结 PhysicalIdentity 及包单元内组件到原生输出的映射；包外补足不能作为包内相对路径检查。共享包的输入摘要只绑定固定包渲染单元，不包含各 activation scope 的补足。只读状态核对输入、实际字节及物理位置，不运行 renderer。Antigravity 与 Grok 的 `nativePackageContentDigest` 只来自实际安装副本读取，不从 AW 源包反推；旧副本显示 drifted，确认副本缺失显示 absent，无法核验副本时保留 unknown 或实际归属冲突。Antigravity 的精确副本 owner、完整旧字节及可写条件见[原生路由](platforms.md#2-原生包正文与-lifecycle-路由)。Grok 来源清单不参与 renderer 或能力计算，故不纳入包输入摘要；完整来源、原始配置现场摘要与副本事实仍保留在锁内 stale 校验及状态展示中。原生包输入摘要考虑组件 renderer 的配置键、跨插件片段与适用的托管命令调用选择器。

原生包与 `generic` 的片段输入均绑定槽位、同源提供方及其名称、对应的 `fragmentProviders` 声明（排序后的 `providerConfigKeys`）、渲染入口与静态导入闭包摘要、消费方和提供方所选配置值及参数。`generic` 还记录提供方配置来源。单独升级提供方版本或修改闭包外文件不会使消费方过期。提供方、声明或脚本闭包无法核验时保留未知状态。已有安装若采用不同的摘要口径，首次普通 `sync` 会刷新可重建的输入证据。

共享命令包独立核对已应用的路由输入及按平台快照。静态补足按当前 manifest、固定布局及 owner 核对实际内容。动态补足没有可核验的完整集合时保持 unknown，即使包内投影完整，也不能据此推断补足齐全；不能从已移除的 artifacts.targets 推断结果。

静态组件的输入摘要采用该类别的写入方式与所需特性（含跨类别要求）；动态 renderer 绑定完整 V3 能力输入。含 Skill 的单元纳入 Agent 命名与对应 Agent 交付输入，Codex 共享包固定 user 视图见[固定 render scope](platforms.md#13-固定-render-scope)。静态 Agent 缺口导致引用它的 Skill 整项 unmet；只读状态、空集证据与准备使用同一静态判定，混合插件的动态引用在不执行 renderer 时留给已有交付证据核对。Pi 角色已就绪时，状态根据现场扩展更新执行提示，单纯的扩展变动不要求同步角色文件。

OpenCode、Grok 和 Antigravity CLI Global 的 `status` 对照当前 scope 下该插件的权限声明、AW 归属记录，以及上次交付实际采用的原生规则。已交付规则被删时显示待修复；归属受损、配置不可读或 Grok 项目信任无法核验时显示未确认。保留其他插件和用户的独立规则；有意跳过的动作不计为丢失。检查只反映已配置的规则，宿主的会话批准另行决定。

Codex 与 Grok 完整动态准备成功且后置复核通过时，记录该绑定完整的角色或规则补足集合，包括有意为空的集合。Codex 成功交付静态 Agent 角色后也记录其补足文件。当插件声明无法解析时，状态仍按原范围核对已安装的补足。旧安装若只有文件头归属证据，可报告存在，完整性保留为 `unverifiable`。补足记录的摘要覆盖绑定、输入和每个产物的组件 ID、文件名及内容摘要。有包和仅有补足文件的交付都用这份记录。只生成补足文件时，交付记录另外绑定本次完整输入、已核实的包缺席、实际交付的补足组件 ID 和权限提示。Grok 的个人规则与项目规则均适用。独立 `status` 复查包与登记，并对完整的补足集合逐个查归属和文件字节。缺失显示待修复，外来文件显示冲突。清单漏项或受损时保留未确认。旧版补足清单须与同一绑定的完整空包交付记录中的全部补足 ID 一致才可复用。旧包缺席证据仍可与完整补足记录一起使用。普通 `sync` 可重新准备、核验并写入完整补足记录。输入摘要过期且已确认旧产物时显示待同步。

成功有意为空的原生集合，以及经确认只包含能力缺口的零产物结果，使用既有 platforms 命名空间内可重建的证据。零产物 receipt 绑定精确 binding/scope、全部 render units 和可只读复算的来源、资源、配置、派生能力。交付证据保留本次能力缺口及实际交付组件。缺失、损坏或过期时仍需重新准备。匹配证据后继续检查实际包、登记、激活与补足，按实际情况报告撤销失败或 foreign 残留。删除权限由独立的现场归属证据决定。

原生交付证据可记录未施加的命令权限动作与安全规则标识，供当前输入相符时的只读状态查询使用。只含这些提示的证据不改变目标就绪判定。若无法保留提示，已核验的交付依旧完成。[CLI 诊断合同](../../reference/cli.md#4-业务-payload-的边界)

空结果的写入与状态读取都接受已确认的原生登记缺失、目录包缺失且登记不适用，或当前 scope 独立引用已撤销。接口未报告 activation 时不伪造 disabled，也不因该字段 unknown 拒绝这些缺席事实；Project 继承的 enabled 不代表独立项目引用。User 原生 enabled 不能因本地条目缺项而被认作空结果，foreign/unknown 归属与残留补足继续阻止确认。

generic 的受管 Skill 从安装证据读取组件和版本。仍在场的归属标记保存同一提供者上次实际交付的组件清单。新版本增减组件或缺少必填配置时，仍按旧清单逐项核对已安装目录。缺少部分组件时，保留完好组件并报告损坏。无法核实清单中的组件时，完整性保留为 `unverifiable`。跨版本的旧标记缺少交付清单时，可保留已确认的版本与组件，完整性同样为 `unverifiable`。旧版归属标记若未记录版本，只有整个目录仍匹配原摘要时，安装回执才能证明版本。上游下架或取消需求后，仍可查看能核验归属的输出。

`generic` 的物化来源绑定保留完整 `snapshotDigest`。切换快照后尚未物化时，声明了静态 Skill、没有动态产物或产物渲染脚本、且当前平台没有自身托管命令的插件可以只读确认输入。归属标记中的 `staticInputDigest` 核对插件内容和平台能力，`configDigest` 同时核对配置与片段。必须实盘确认同一提供方的交付清单与完好 Skill 集合一致。对另有扩展、MCP 或原生工具声明的插件，按当前能力重新判定静态缺口。仅有非阻塞能力缺口时保留 `componentGaps`，存在阻塞缺口或缺失 Skill 时不能确认就绪。这项核验不放宽跨作用域继承条件。

同版本来源内容改变（例如 Skill 重命名）时，可用已记录的静态输入摘要识别输入过期。旧安装完整时，确认动作显示升级。generic 的准备 generation 保留来源绑定中的完整 `unmet`。匹配当前证据、现场没有未处理的输出且缺口仅来自平台能力时，可以确认零产物就绪。混合集合按已确认的 Skill 成品和能力缺口显示交付结果。受影响的旧 Skill 按声明和归属保护处理，仍有旧残留或其他未满足项时按实际结果待处理。候选列表为空本身不授予删除权限。

## 3. 现场证据、共享引用与 scope

### 3.1 只读观察

两阶段写操作在准备 Review 和取得写锁后各自校验当前 Active Catalog。同一阶段内，来源绑定、store 实际根和快照身份均匹配的消费者可共用整树摘要校验。每个根仍由 Core 校验自己的条目和依赖闭包。锁内执行 generic 子计划时，如果安装组和保护组在同一段只读检查中引用同一来源与同一代，先重新绑定当前 Active，再逐组核对目标文件与归属。若此时发现变化，回执保留联合操作已经保存的声明和已完成的目标。首次发布 Portable 准备产物，在提交 staging 前独立校验来源。联合安装写完后，最终状态重新读取当前 Active，User 和 Project 的各根共享同一来源、同一代的整树验证。写入前提供的旧 Store 即使仍然完整，也要与当前来源重新核对。成功执行且没有原生写入和宿主窗口失效时，可在同一锁内复用当期原生执行窗口；需求、部署偏好、配置和 Portable 等状态仍重新投影。若无法确认本次目标的最终状态，回执保留已完成的写入，并给出当前上下文的只读 status 命令。

安装准备和状态查询可以并行读取多个平台。项目上下文中的 User 和 Project 共用中立工作目录中的客户端发现，分别在 User 中立目录和精确项目目录查询原生清单。通用原生查询会话中的同平台清单保留 User 先发起、Project 不等待其返回的顺序；各根的配置与现场可在有界并发下读取（双 scope 同平台读者总数至多 4），结果按原根顺序归并。写入、作者脚本和后续独立校验结束前一窗口的复用，最终状态重新取证。

同一 Catalog 快照与插件目录的静态声明只读取一次。空集合状态使用未按平台分区的声明计算输入摘要；状态投影结合已安装角色的指令接收者，再判断能力缺口和依赖。两处共用磁盘读取，各自保留所需的分区语义。

状态只运行固定有界 probe，不启动模型或 renderer，不安装工具、不更新来源、不修改信任。User 查询使用隔离 neutral cwd，Project 查询绑定精确项目。跨 scope 的入口发现仅在配置根相同时共享；Pi 的相对 `PI_CODING_AGENT_DIR` 在 Project 下指向不同配置根时，发现也绑定实际 Project cwd。Codex 使用 scoped plugin list；Claude 使用 plugin list 和 marketplace list；Copilot 使用对应原生清单的 enabled；Grok 以 `grok inspect --json` 为观测真值并结合同范围 `config.toml` 判定启用与冲突。Pi list 仅提供可见包与 scope，activation 保持 unknown。缺少 Project 段时，该范围的登记保持未确认。所有清单均不提升为模型采用证据。Codex private cache 不进入删除授权。

Pi、Codex、Copilot 与 Grok 的项目部署在观察阶段统一通过 `hostProjectTrust`（`trusted`、`required`、`denied`、`unknown`）记录宿主项目信任状态（原始信任文件文本保持内部，不暴露至公开状态投影）。其中 Pi 按规范项目路径检查所选配置根的 `trust.json` 与用户 `defaultProjectTrust`：`denied` 直接阻断 `piProjectTrustDenied`，`unknown` 阻断 `nativeObservationUnknown`，`required` 且有效清单缺席或隐藏项目段时经统一确认（`trustHostProject`）先原子写入 `trust.json` 再执行后续动作。除源位置、归属与物理 slot 均为 absent 的新独占源外，当有效清单仅隐藏项目段且既有目录确认为 AW 独占完整/部分包、本地 `.pi/settings.json` 无对应登记（或处于待授信且已有本地条目）时，也允许补注册；`remove`/`cleanup` 对有效清单隐藏项目段且无本地登记的 AW 独占包允许直接清理。其余 unknown 仍不允许替换或删除既有内容。成功后按原生 list 可报告的精确登记核验。普通包用登记及内容确认即可就绪。Agents 组件另核对实际消费者配置、访问、授权和能力。AW 在固定包位置核对归属、扩展声明和发布时记录的 `index.mjs` 摘要后，角色消费者检查跳过已证实由 AW 生成的 Hook、MCP 和 Instruction 扩展。缺少入口摘要或入口内容漂移时，按实际扩展继续观察。入口摘要仅供角色消费者检查。

Pi 的 Project 移除可按本次原生命令确认撤销：正式 runner 正常完成、退出 0、无 stderr，且明确回报移除精确来源。后续有效 list 仅缺少 Project 段时，这份动作回执允许继续既有 AW 专属、无共享引用的包清理，以及本次停用和有意空集合汇总；查询失败、无效输出或仍有登记均不接受。通用观察的 registration 仍为 unknown，不从 settings 或动作回执改写，也不把本次确认保存为后续状态真值。

Grok 全局（`grok-directory`）直接发布至 `<GROK_HOME>/plugins/<resourceKey>` 并在 `<GROK_HOME>/config.toml` 的 `[plugins].enabled` 启用，不产生项目授信确认；只读 `grok inspect --json` 沿用安全中性工作目录，不受中性目录 `projectTrusted: false` 阻断。Grok 项目（`grok-directory`）联合核对 `~/.grok/trusted_folders.toml` 与 `grok inspect --json` 的 `projectTrusted` 报告 `hostProjectTrust` 四态：仅在 `required` 且同计划包含 `trust-project` 时，允许预检静态 fail-closed 读取既存 `.grok/config.toml` 并以确定性 `planned-grant` 信任占位完成命令权限预检（不影响 `status`、配置恢复或直接权限写接口的既有授权底线）；执行期提交 `trusted_folders.toml`（写入 `decided_at`）并即时复查 `grok inspect --json` 确认 `projectTrusted === true` 双重授权成立后，仅接受本批刚提交的 `decidedAtSeconds` 精确推进权限 `reviewDigest`，其余规则或上层配置漂移仍报 `permissionConfigurationConflict`。显式拒绝与损坏文件一律 fail-closed，绝不覆盖。

显式 `--observe-native` 在符合 V2 接口最低条件的 OpenCode CLI 探测路径启动私有本地服务。该服务可能创建日志、状态和 cache，读取既有认证，加载已安装插件代码并按宿主现有配置连接外部服务。OpenCode 使用单次 --standalone API 绑定精确 location，不复用远程或版本不明的服务；active 确认当前 CLI 的启用与加载，failed 单独报告加载失败，异步激活尚未出现的条目保持 unknown，不将 CLI 结果提升为 Desktop 结果。进入启动路径时，公开结果通过 `nativeObservationSideEffects` 披露相关范围和副作用。该观察无需登录或模型会话。普通 status 和复用观察 session 的其他消费者默认不启用此模式。

同一次只读 status 可复用相同 Active snapshot 校验、manifest 与入口发现。已绑定的 snapshot 内可共享同一物理静态声明文件及解析结果（包括跨平台共用布局），并复用 bundle 字节摘要；平台布局和 override 仍独立选择，输入证据保持未分区声明摘要，最终能力分区按各渲染单元及实际角色接收者分别判断。复用部分 `CatalogOperationContext` 时显式区分 `pinned`（保留显式传入的历史/待激活候选视角）与 `current`（必须仍与当前 `catalog-sources.json`、含 `requestedRef` 与 `resolvedCommit` 的 `catalog-state.json` 完整 Active 绑定及当前 `AW_HOME` Store 实际根一致，否则丢弃整份旧基座重读）；必须补读现场残留候选所需的缺失来源，不能因该插件已无 Intent 而漏掉已安装目标。安装选择器与 Project `command` 范围校验默认按 `current` 核对基座（实际写盘恒强制 `current`），仅在首次安装等受控拉取尚无 Active 的待激活候选时允许在 `dryRun` 预览阶段显式以 `pinned` 预检，来源激活后须丢弃候选预览并按实盘 Active 重新准备与复核；严禁用局部来源子集覆盖完整候选集合（配置或 Active 漂移须触发 `operationReviewStale`）。`CatalogPreparationReadScope` 在构造时冻结 `env` 快照并绑定对应 `AW_HOME`，显式传入不同 `AW_HOME` 环境（含原对象被原地改写）时立即 fail-closed 拒绝跨环境复用。补读只限缺失的已配置来源，结果及失败仅在本次读取内共享；原生清单按真实入口、配置根、scope、cwd 和来源区分，neutral 与 Project 不能混为一次。下一命令使用新会话。Review、锁内执行及写后观察不能共用过期 snapshot。

Copilot 与 Pi 在同一次证据检查内可并行读取独立的不可变输入与可变现场，两项都结束后再比较，常规检查逐次重新读取，并保留不可变输入失败与 stale 的优先级。新建单个 Pi ensure 目标时，若同 session 仅有该目标、单 binding/plan 且无阻断或缺项，紧邻返回前的检查可复用同 build 渲染后取得的 discovery；原生事实与完整本地副本、配置、owner 等 observation 仍重新读取。此复用只交给首次创建者，缓存命中、执行和写后检查保持 fresh；并入其他可写目标时回退完整检查。首次返回检查失败不污染已构建目标的缓存，恢复输入后同 key 再准备仍执行完整检查。

已按平台核对的非 Codex 联合安装组，以及单独的 Copilot、Pi 原生路由，可以在紧邻执行时完成一次完整入口核验。它适用于一个已冻结的非空 ensure 部署，组件齐全、现有包和归属可确定，动作只涉及项目授信、发布、登记、刷新或启用。带托管命令写入、阻断或补足删除的目标分别检查。Codex 使用自己的登记和启用复核。Pi 有效清单仅缺 Project 段时，适用于包及归属均为 absent、无共享引用且全部 owner 槽位为空的新目标，或上述可恢复的 AW 独占未注册/待授信项目包；动作限于 `trust-project`、发布与登记，原生客户端仍可执行自定义扩展信任门禁。入口核验失败沿用 preflight 错误路径。成功结果仅供这次调用的首个生命周期检查使用，写后观察和最终状态都重新取证。

Pi 同批前序目标写入 `trust.json` 或完成登记后，原生清单可能显示此前不可见的 Project 段。对原先为空或可恢复的 AW 独占项目包，后续 `ensure` 或 `reinstall` 要求清单中的 Project 来源精确匹配本批在同一项目配置和客户端中确认的登记。若本批已确认授信，还须并入准备时 `.pi/settings.json` 中已配置的全部本地包根路径。此时准备期已启用的目标必须显示为已登记，其他目标仍须确认缺席。配置来源无法解析为本地路径、清单多出、缺少或重复来源都会使计划失效。授信变化须逐字节匹配本批写入前后的 `trust.json`，且 `hostProjectTrust` 从 `required` 转为 `trusted`。用户设置原文、非信任配置与扩展证据摘要、路径和引用等其余冻结证据仍须保持不变。

联合安装按平台判断是否需要在返回 Review 前刷新预览。同一平台只有一个完整的 ensure 组、该组的目标均通过准备时，首轮预览已经封存全部候选。其它平台或独立的 Portable 组可以在同一批次中存在。一个平台有多个 scope 或共享来源候选时，在各组准备完成后再刷新并冻结。来源激活后的重准备、锁内复核与写后的真实读取继续各自执行。产品面与 scope 必须明确，unknown 保留覆盖缺口。适用的进程、路径和身份检查见[平台边界](platforms.md)。

### 3.2 scope 与共享物理包

逻辑提供者以 target、提供范围和 pluginId 定位，并可挂载多个物理部署。Codex、Claude、Copilot 共享包按 canonical user scope 渲染，需求 scope 与原生查询上下文分别保留；项目继承同源个人依赖时，`providerScope` 指向 `user`。各平台如何绑定见[依赖与部分成功](lifecycle.md#依赖与部分成功)。同一 `physicalKey` 代表一个物理实例，其实际产品面和需求引用都保留。

继承的共享包以 User 观察报告包缺失、输入漂移、归属及该位置的产品排除。当前项目的生效状态来自项目观察。项目独有的激活和取证问题保留 Project 作用域，继承的 User 停用保留 User 作用域。

个人 Skill 依赖已经可用、当前项目还留有经核实的旧副本时，需求可以满足，同时全量状态显示 `inSync: false`。项目根的 `projectSkillDuplicatePending` 提示标出具体依赖，按根查询也能取得清理副本的同步命令。只同步项目却遇到损坏的个人依赖时，回执先给出提供依赖的个人根，再给出项目根的恢复动作。

移除个人需求时，如果项目的替代副本写入或核验失败，原个人输出继续可用。同步项目根可恢复项目依赖。原移除回执给出核对项目状态和按目标清理个人残留的指引。需求已撤销后，是否保留这份个人输出由用户决定。

原生命令在项目中报告 enabled 时，即使没有显式项目条目，也保留 enabled。neutral 与项目查询的差异说明上下文结果，不还原安装由哪个 scope 发起。显式条目和 AW Intent 用于共享引用与精确写入保护，继承启用本身不是独立项目引用。

User neutral 查询已排除调用项目覆盖，其原生 enabled 必须保留为实际共享使用者，不能因本地条目 absent/disabled 而排除删除保护。只有 Project 的独立引用需要区分继承与显式条目。Claude Project 无 local 登记时，撤销本 scope 保持零写入、不新建停用覆盖；已有 AW 归属的 local 登记直接经 `claude plugin uninstall <id> --scope local` 卸载当前项目的 `local` 登记并删除 `.claude/settings.local.json` 中对应 `enabledPlugins[id]` 键以恢复 `user` 继承（不写入 `false` 禁用覆盖；共享包受保护时保留共享原生包，详见[原生路由](platforms.md#2-原生包正文与-lifecycle-路由)），最终有效状态如实保留。

Codex 显式 project false 覆盖 user true。撤销项目需求时移除 AW 自身项目 activation entry，让有效用户激活继续继承；不能写 false 代替删除。用户操作不读取或修改未授权项目，也不能把共享 payload 当作项目已启用。

共享引用在本次内存中按 JointDemandSnapshot、实际 owner 和路由可证明的原生注册/activation 记录确定（Claude `local` 登记的路径别名规范化与已删死路径跳过规则见[原生路由](platforms.md#2-原生包正文与-lifecycle-路由)）：明确仍有引用为 present，完整覆盖且无引用才为 none，其余为 unknown。两份 Intent 可读不证明全部历史项目无引用。普通卸载和离线清理中，unknown 时可撤本次精确 activation（或 Claude Project 的当前 `local` 登记），但保留共享包与恢复说明。只有[确认下架退役](lifecycle.md#停用已从-catalog-移除的插件)可以在严格归属证明下撤销共享包；共享引用未知不等于 ownership 或原生登记观测未知。已下架的同源包、失效激活或市场投影残留继续按可见 scope 保留状态与清理入口。无 Intent 不自动新增依赖需求。

依赖按完整身份和实际布局选择；提供者失败只阻断其真实消费者，独立平台和无依赖命令包继续。共享包损坏不改用另一条安装路由。foreign、不可读现场、配置损坏与能力缺口保持可见，不能由无需求豁免吞掉。

### 3.3 弱证据与恢复

owner、来源绑定、角色补足和空结果 receipt 均可重建。损坏弱证据不能永久阻断有充分 live ownership 的精确清理，也不能授予 foreign/shared 内容的删除权。历史文件不自动迁移或遍历删除；强配置的显式恢复仍遵循各自 schema 门禁。

Core compile/select layer（`selectPluginConfigLayer`）借用对象修改前复制，不跨命令缓存；正则 binding 在 finally 中释放。生命周期与离线清理的具体授权见[生命周期](lifecycle.md)。

---

## 4. Config Store v6 持久化与写管线

<a id="store-v6"></a><a id="31-命名空间与-envelope-存储"></a>
### 4.1 Store v6 物理持久化 Envelope 规范

用户配置按命名空间独立持久化：

```text
<AW_HOME>/plugin-config/<sourceId>/<pluginName>/config.json
```

- **路径解析与展示分离**：由 `packages/cli/src/utils/plugin-config.ts` 的 `resolvePluginConfigStorePath` 函数确定，由 `sourceId` 和 `pluginName` 构成目录层级，配置文件统一命名为 `config.json`。展示用的 `pluginId`（如 `<sourceId>/<pluginName>`）仅用于运行时解析与界面投影，**绝对不作为文件路径或持久字段保存在 Envelope 中**。`plugin-config/` 与 `plugin-config/<sourceId>/` 目录枚举忽略非符号链接的跨 OS 元数据普通文件，同名符号链接与非预期目录/文件仍触发严格校验失败。
- **顶层键严格白名单化**：遵循 Store v6 Envelope 规范，顶层键严格限定为以下六个，出现任何未知多余字段直接拒绝解析（返回 `null` / `invalidJson`）：
  - `schemaVersion: 6`（固定整数 6）
  - `sourceId: string`
  - `pluginName: string`
  - `binding: { kind: 'source', sourceIdentity: string }`
  - `common: Record<string, PluginConfigValue>`
  - `platforms: Partial<Record<PlatformTarget, Record<string, PluginConfigValue>>>`
- **强制 Source Binding**：`binding` 必须且仅包含 `kind: 'source'` 与 `sourceIdentity`，且 `sourceIdentity` 必须严格匹配 `^sha256:[0-9a-f]{64}$` 哈希格式。
- **受支持平台目标白名单**：`platforms` 的键必须严格属于受支持的平台目标（`PLATFORM_TARGETS`：`codex`、`claude`、`antigravity`、`opencode`、`pi`、`copilot`、`grok`、`generic`），未知平台键直接拒绝。
- **配置内容纯粹性**：`common` 与 `platforms[P]` 仅保存用户值，**绝不包含 UI 装饰、摘要或状态字段**。
- **覆盖解析顺序**：
  ```text
  defaults(compileSchema(P)) < common < platforms[P]
  ```
  该顺序适用于公共可配置字段。仅平台分支声明的字段以及 `platformOnly: true` 的字段只读取该平台默认值和覆盖；公共层历史值不会满足该平台的必填要求。固定对象及其内层对象数组项中标记为平台专属的标量、`set` 或标量数组属性按当前分支从公共视图递归移除，不改变平台 schema。公共层写入被移除的属性时保留准确的 `platformOnlyProperty` 错误路径。平台读取继承的公共字段值时，先用公共视图校验，再用平台视图校验，任一失败都记录为无效覆盖。按顶层键存在性覆盖。`false`、`0`、空字符串和空数组都是合法实际值。`type: "set"` 值在比较、dirty 检测与持久化前经 `canonicalizePluginConfigValueForSchema` 确定性去重排序（输入含重复元素时校验直接拒绝）。对象与数组按顶层字段整体覆盖替换，**不做深合并（deep merge）**。
- **校验与容错规则**：
  - common 最终值不符合平台 schema 时明确失败，合法平台覆盖可遮蔽 common。
  - 平台覆盖无效时不得回退运行；删除平台覆盖后若 common 无效，则明确报告无效。
  - 读取严格保留 JSON 原始类型，不做隐式类型转换（coercion，例如不把 `"123"` 自动转为 `123`）。
  - 内存规范化不改变磁盘；同义写入不重写文档，Review 仍绑定原始 bytes。
- **历史残留层**：停用或排除平台时保留该层值，设置页仅展示脱敏摘要并允许重置。无公共可配置字段的插件同样可清理残留公共层。仍有公共字段时，公共层中的旧键按单键脱敏显示并支持 `unset`，其他公共值继续生效。重新启用平台后重检保存值。
- **旧版格式拒绝**：旧版 `plugin-config.local`、Store v5 及更早文档拒绝读取，保留原文件并提供显式重置入口；所有新写入均为 Store v6。
- **并发与原子提交**：写入时必须获取唯一的 `AW_HOME` 进程写锁，使用同目录独占临时文件，并在完成写入后通过原子 `rename` 提交。

<a id="32-保存提交save与应用生效apply的解耦架构"></a>
### 4.2 保存提交（Save）与应用生效（Apply）的解耦架构

系统在架构上将强配置持久化与现场产物刷新完全解耦：

```mermaid
sequenceDiagram
    participant User as 用户 / CLI
    participant Store as Config Store v6
    participant Pipeline as 写入管线 (Apply)
    participant Platform as 平台现场物化

    User->>Store: 提交配置变更 (aw plugin config set)
    Store->>Store: Schema 预检 & 原子 rename 提交
    Store-->>User: 1. configWrite: succeeded (强配置已固化)

    User->>Pipeline: 触发产物刷新 (Apply)
    Pipeline->>Platform: 重新物化受影响的 各平台产物
    alt 物化成功
        Platform-->>User: status: success
    else 物化失败 (如依赖缺失/现场冲突)
        Platform-->>User: status: partial (保留已保存配置，提供恢复指引)
    end
```

- **配置写入结果**：领域内部 Config Mutation Receipt v7 经 CLI 显式投影到统一结果的 data，存储版本不变。
  - 普通保存先通过 schema 和引用预检，再提交用户文档；按请求另行准备既有输出刷新。
  - `configWrite` 精确报告 `notStarted`、`failed`、`succeeded`，独立 apply 不重复保存。
  - 应用配置时，已交付 Skill 的调用限制沿用安装和同步的警告，保留插件、目标、作用域和 Skill 身份。保存并应用及单独 `config apply` 若在中途停止，回执保留已经确认的目标、对应警告和失败目标；独立 `config apply` 只应用已保存配置，`configWrite` 保持 `notStarted`。同一位置只有部分内容确认交付时，结果标明仍需检查的输出。项目失败按实际项目位置记录，即使配置保存在个人层。
  - **已保存配置绝不回滚**：一旦原子提交完成，无论后续的平台发现、依赖解析或 renderer 抛出何种异常，**已提交的配置文档绝不被撤销**。回执以 `partial` 或 `unavailable` 报告，并附带安全恢复指引（如 `aw plugin sync`）。
  - JSON stdout 仅输出一个安全回执，敏感值不进入 argv、诊断或 Review。
- **Config Review 证据绑定**：
  - Config Review 与锁内 writer 使用同一用户文档、配置层（layer）、context 和有效输入证据。
  - `common` 变化检查公共及该插件当前活跃平台，平台变化只检查该平台；same-platform `valueRef` 的 provider 使用相同编译配置。
  - 普通保存保护授权来源中原先有效的引用，包括尚未安装的消费者。
  - apply 通过同一动作图刷新已有的受影响原生、generic 与共享命令包输出。只有刷新确需的提供者才进入恢复闭包；若绑定个人提供者需要跨范围写入，使用[生命周期规定的确认和归属门禁](lifecycle.md#依赖与部分成功)。其他缺失输出提示同步。命令包发布前复核 Active 版本、现有归属、安装证据、资源与可见权限影响。证据变动时重新准备 Review。失败阻断相关消费者，独立目标继续。apply 沿用现有 Intent 与目标。
  - 平台共享影响以实际渲染单元和组件为依据。命令包单独记录路由变化和配置快照差异（`scope: "common"` 与 `scope: "platform"`）。带 `--platform` 的应用仅更新该平台快照（对 `kind: "command"` 报错拒绝）。公共配置改变时刷新动态路由、`scope: "common"` 快照及已受影响的平台快照，并发布新 `revision`。完整条件见[命令包维护与配置应用](../../reference/managed-commands.md#包维护与配置应用)。

配置变化先定位受影响的消费者，再为实际执行的目标展开依赖。影响分析同时纳入 `artifacts.configKeys`、消费方 `fragments.*.configKeys` 与提供方 `fragmentProviders.*.providerConfigKeys`：仅修改消费方自身 `fragments` 引用的键时只刷新该消费方；修改提供方未列在 `providerConfigKeys` 的键（如 `providerConfigKeys: []` 时）不会级联刷新下游片段消费方。已知没有任何受影响消费者时，即使现场清单不完整也只保存配置；清单不完整不能证明未安装，但不能扩大到无关产物的刷新。只有变更键全部用于已安装命令包的运行时配置、平台与 Portable 输出均无影响、路由与权限证据也相符时，才能直接刷新命令快照。发布仍检查经过 Review 的候选与现场权限。 旧 Store 损坏或影响无法确定时，保守把当前上下文的可见且有效策略下的原生和 generic 消费位置纳入影响范围；只有已知影响为空才可缩小到不刷新。配置保存及重置 Review 共用该影响结果。

单独运行 CLI `plugin config apply` 时，若锁内状态已核实全部候选 Native 位置，且只有部分产物与已保存配置或现场内容不符，就为这些位置及其提供者准备刷新。需要复核的权限仍进入 Review。当前输入对应的空交付已经核实时，重复应用直接完成。命令包变更、Portable 输出或现场证据不足时沿用完整准备。

CLI 的动态建议只读当前来源、配置层（layer）及非敏感配置（由调用方通过 `--dep` 显式覆盖依赖值；通过 `--profile <id>` 或 `--profile-draft-stdin` 查询配置方案时基于内存合成目标视图求值）。查询无需写锁，候选与失败诊断均不进入 Store、有效值计算、Review 或 stale 证据。[配置建议脚本](../../reference/plugin-runtime.md#配置建议脚本)

### 4.3 配置变更命令行为与显式恢复（Set / Unset / Reset）

- **`aw plugin config set`**：使用编译后的字段定义校验输入，通过 schema 与引用预检后原子提交。
- **`aw plugin config unset` 与 `patch` 清除旧键**：`unset` 与多层/单层 `patch --value-stdin` 的 `unset` 均可删除用户文档当前配置层中确实存在的 stale key（`set` 仍严格限于现行编译 schema 字段），仅清除旧键时不触发刷新，指定 `--apply` 时回执返回 `apply.state: skipped`、`apply.reason: noEffectiveConfigChange`；保存成功后同步更新当前激活方案并剔除已删旧键。
- **`aw plugin config reset`（显式恢复语义）**：
  - 清除当前 common 或指定平台覆盖，并报告可能失效的引用。CLI 带 `--apply` 时由同一份确认计划披露配置删除和刷新影响。配置删除前，在当前写锁内核验候选配置与命令包证据。
  - 损坏用户文档仍可通过 schema-independent 恢复处理：
    - 普通文件或最终 symlink 只 unlink 自身；
    - 目录隔离为同父 quarantine 目录（仅显示 basename）；
    - 特殊节点（FIFO、socket、设备节点等）直接拒绝。
  - **四种重置处置结果（Reset Disposition）**：回执中通过 `absent | clearedLayer | deletedFile | unlinkedSymlink | quarantinedDirectory` 明确处理结果。
  - 保存成功后 apply 失败不回滚；独立 apply 回执的 `configWrite` 为 `notStarted`。其它项目在下次 status/sync 时识别自己的过期输出。

### 4.4 有状态跨插件配置方案（Config Profiles v2）与批量切换

有状态全量工作区配置方案由 AW Core、CLI 与 `aw ui` 提供，插件零感知、仍以 Store v6 为唯一生效配置模型，并自动与当前激活方案保持同步：

- **存储边界与所有权**：方案文档持久化在 `<AW_HOME>/config-profiles/<id>.json`（`schemaVersion: 2`，每层仅保存 `set` 非敏感字段，无 `unset`，POSIX `0600` 同目录独占临时文件原子 `rename`），当前激活方案指针持久化在 `<AW_HOME>/config-profiles/_state.json`（`schemaVersion: 1`，`{ schemaVersion: 1, activeProfileId }`）。两者唯一写者均为 `packages/cli/src/utils/plugin-config-profiles.ts`（须持 `AwHomeMutationToken`，共用单一 `AW_HOME` 写锁，绝不新增第二把锁；`$AW_HOME/ui-state.json` 严禁保存 `activeProfileId`）。因合法方案 ID 禁止前导 `_`，`_state.json` 物理上永不与 `<id>.json` 碰撞。
- **虚拟 `default` 与原子物化**：全新环境或磁盘尚无 `_state.json` 与 `default.json` 时，只读查询（`list`/`show default`/`diff`）零写盘、零写锁派生激活的虚拟 `default` 方案（`active: true`、`isDefault: true`、`isImplicitDefault: true`，快照与当前本机有效非敏感 Store v6 一致）；首次执行配置写或方案写时，在单一 `AW_HOME` 写锁内原子物化 `default.json` 与 `_state.json`（`activeProfileId: "default"`）。
- **边界解析、结构化分析、删除保护与损坏恢复**：
  - 方案 ID 匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`，拒绝 Windows 保留设备名，并在扫描目录时阻断仅 ASCII 大小写不同的碰撞。读取磁盘文件在边界统一解析为 `LoadedProfileState`（`valid | absent | corrupted | unsupported-version`），经 `assertSafeFileMutationPath` 拒绝符号链接、非普通文件、文件名与 `doc.id` 不一致及原型污染键；只读查询、`apply` 与普通 `save` 对损坏或版本不受支持文件保持 fail-closed 且绝不静默覆写。
  - 每个插件条目记录与 Store v6 同构的强来源身份绑定 `binding: { kind: 'source', sourceIdentity }`，由单一分析器（`plugin-config-profile-analysis.ts` + `plugin-config-profiles.ts`）产出 11 类结构化 `issues[]`：
    - 非阻断 `obsolete`（`prunable: true`：`unknownField`、`pluginNotConfigurable`、`platformOnlyInCommon`、`unknownLayer`）与 `inactive`（`prunable: false`：`layerDisabled`，当插件 manifest 可解析时仍检查敏感键）：仅含这两类问题时方案按有效字段报 `matched` 或 `drifted`（不报 `invalid`），`apply` 跳过过时项与停用层并正常对齐其余有效设置，**绝不静默改写 `<id>.json`**；`copy` 自动滤除 `obsolete` 并保留 `layerDisabled`。
    - 阻断 `blocking`（可清理：`invalidValue`、`invalidReference`、`pluginUnavailable`、`sensitiveField`；需恢复来源不可自动清理：`sourceMissing`、`sourceIdentityMismatch`）：阻断直接 `apply` 与 `copy`，`show` 与摘要返回精确 `issues[]`、`obsoleteCount`、`blockingIssueCount`、`inactiveLayerCount`、`prunableIssueCount`、`canEdit` 与 `canRebuildFromCurrent`。
  - **脱敏红线**：所有未通过当前非敏感 schema 校验的字段、失效值、失效引用、敏感键、下架/源缺失插件及停用层值在公开文档、差异、问题项与诊断中统一脱敏为 `[redacted]`，`reasonCode` 限定闭集校验码，绝不回显原始值或私有对象子键路径。捕获当前配置时，针对含跨插件引用的插件按本机 Store 复核引用，失效字段仅保留差异坐标。`common` 和不再支持的平台层按公共及所有平台分支检查敏感键。
  - **自助清理、编辑与损坏恢复**：
    - `aw config profile prune <id>` 通过 `buildPrunedProfileDocument` 仅移除 `prunable: true` 项，保留全部有效设置与 `layerDisabled` 层，清理 `sensitiveField` 绝不触动 Store v6 密钥；清理后复核现存必填项与跨插件 `valueRef`，复用 `applyPluginConfigBatch` 区分仅写方案文件（`fileOnly`）与激活方案 Store 变更刷新闭环。
    - `withConfigProfileView` 容忍跨插件/同插件过时、阻断与 `[redacted]` 占位项仅投影已验证子集；`edit` 写盘严格拒绝残留 `obsolete`/`blocking` 与活跃层 `[redacted]`，但允许按原磁盘记录无损保留既有 `layerDisabled` 层（支持仅移除其中敏感键）。
    - `update <id> --from <current|validProfile>` 允许覆盖结构完好但含过时或失效项的目标方案。文件损坏或版本不受支持时，`safeRegularFile` 仅表示路径与文件类型安全。只有安全的 `default.json` 支持显式确认的 `update default --from current --yes`，在写锁内经路径安全复核后原子重建有效 v2 文件。非默认损坏文件拒绝覆盖，符号链接、非普通文件或名称碰撞始终拒写。
    - `default` 方案（`profileDefaultProtected`）与当前激活方案（`profileActiveProtected`）永久禁止删除；非默认且非激活的失效、含敏感字段或损坏普通文件经路径安全校验与 `--yes` 确认后允许原子删除 `<id>.json`。
  - 差异投影精确区分 `add` / `change` / `unset` / `unchanged`，覆盖方案对比当前 Store 以及 `--from <current|sourceId|profile:id>` 跨方案更新预检（HTTP `from: { profileId }` 经 `--from profile:<id>` 与实时 `current` 严格消歧）；对 `unset` 项复用有效配置解析投影真实回退状态（`validity`、`sourceLayer`、`value?`、`issues?`）。
- **写配置自动同步与恢复隔离**：
  - 常规插件配置写入（`plugin config set/unset/patch`）在写前先核对 `_state.json` 与当前激活方案可读有效（损坏/版本不兼容则 fail-closed 拒绝且不覆写坏文件），成功原子提交本机 Store v6 后在同一 `AW_HOME` 写锁内将受影响插件最新非敏感配置同步写回 `<activeProfileId>.json`（保留已有停用层，无剩余非敏感键时移除该插件条目）。
  - `plugin config reset` 与 `plugin config purge` 恢复命令绝不被损坏或版本不兼容的方案/状态文件阻断：方案健康时同步更新，单层重置保留其他已停用层，整文件重置或清除移出该插件。方案损坏时完成本机 Store 恢复/清除并附非阻塞 warning 诊断（`profileAutoSyncSkipped`），保留磁盘原坏文件不动。外部手改 Store 导致与当前激活方案偏离时，列表诚实标示 `drifted` 供显式对账。
- **写前双阶段门禁与批量提交（`plugin-config-batch-write.ts`）**：
  1. **Phase 1（无 ALS 基线校验）**：严格在无 ALS 覆盖状态下读取真实磁盘 `beforeStores`，按完整工作区并集语义合成跨插件多层联合终态 `afterStores`（写入目标方案全部非敏感键、清空当前 Store 中目标未设的非敏感键、完整保留全部 `sensitive: true` 密钥不变），执行全量 Schema、`platformOnly`、敏感字段及同源全量 `valueRef` 闭包校验。
  2. **Phase 2（多 Store ALS 恢复准备）**：经 `withProposedPluginConfigStores(afterStores)` 注入内存目标视图，对 Native、Generic、共享片段与共享命令包执行完整恢复准备，保留既有诊断优先级（`nativeToolSyncRequired` 优先于 `configApplyVersionMismatch` 与来源摘要漂移），冻结批量计划并经 `receipt-projection.ts` 投影公开 `previewTargets`、`previewCommandPackages`、`apply`（恢复 v3）与必填 `confirmation: Confirmation | null`。
  3. **锁内单次提交与合并刷新**：在单一 `AW_HOME` 写锁内，对非激活目标（`save`/`copy`/非激活 `edit`/`update` 或以 `current` 对账当前方案）仅原子写目标方案文件；对 `apply` 或修改当前激活方案的 `update`/`edit`，先按插件各做一次 `PluginConfigEnvelopeV6` 原子 `rename` 写回（所有层均清空时安全 `unlink` 删除空配置文件），再原子更新 `<id>.json` / `_state.json`，随后合并刷新受影响宿主与共享命令包（保留未触及平台快照及最近 1 代 `previousRevision`）并经 `stderr` 输出含初始 `pending` 清单与 `total` 的 `aw.progress.v1` 增量进度帧。
- **故障边界与幂等恢复**：写盘全部成功后若刷新部分失败，已保存 Store v6 与同步后的方案绝不回滚，返回 `status: 'partial'` 并允许经 `--apply-only` 在 Store 仍匹配目标态时独立重试刷新；若写盘途中受控失败（`configWrite: 'partial'`）或发生无回执强杀/断流，重跑同一命令按真实产物对账补写并全量刷新。
