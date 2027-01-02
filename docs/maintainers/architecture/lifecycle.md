# 插件生命周期

本主题定义安装、同步、重建、移除、停用和清理的当前合同。修改这些动作或共享归属时读取本文件。状态和配置判定见[状态与配置](config-and-status.md)，平台投影见[平台边界](platforms.md)，来源获取与修复见[Catalog Sources](catalog-sources.md)。

## 需求、目标与输出

两份 Intent 使用 schema 3：`sources` 绑定 Catalog logical identity，`roots` 只保存 source-qualified plugin ID。用户声明位于 `<AW_HOME>/plugin-intents.json`，项目声明位于当前项目 `.agent-workflows/plugin-intents.json`。本机只有一个 `<AW_HOME>/deployment-preferences.json`：schema 2、`targets` 和 `exclusions: [{plugin, target}]`；没有项目偏好或依赖位置 override。初始 targets 为空；排除记录在关闭、重新启用本机 target 后保留。

普通 sync/status 在项目内读取用户与当前项目，在项目外只读用户；显式 `--context user` 不解析调用项目。每个 target 从选中根和已授权的联合需求计算候选位置，按真实部署观察后逐边冻结绑定。相同插件的用户和项目需求按固定平台布局解析。共享原生包合并物理产物，activation 保持各自 scope。项目直接声明的插件仍有项目部署。项目引用的依赖按下文规则选择提供位置。共享提供者缺失或损坏时修该提供者，失败不改用另一条路由。source-qualified 身份不同不按短名称合并。未知 Intent 或来源不当空需求，不能据此删除、去重或复用。

固定布局由 adapter resolve 按真实产品入口、物理 namespace、scope 和原生身份确定。冲突按真实物理位置判断，不从 target 名称组合推断。同次解析中，每个产品只计算一次部署布局。合并消费者时保留全部产品并核对物理键，恢复候选须按当前路径重新计算布局并比对物理键。权限归属键可以使用本次已解析的布局，写前路径和归属仍检查现场。共享单元固定 render scope，同一位置的 scope、来源、类别或集合不一致时阻断该组，不按执行顺序覆盖。结构合法的偏好可保存，Review 保留冲突原因和旧输出。

日常命令位于 `aw plugin`：`list`、`show`、`install`、`remove`、`sync`（可加 `--rebuild`）、`status`、`config`。平台偏好由 `aw target` 管理。`install` 必须显式提供非空插件列表和 `--scope`；`remove` 必须提供 `--scope`，仅在 `--only outputs --scope project` 时允许省略插件列表（且禁止 `--force`），其余模式与 `--scope user` 仍须提供非空插件列表；`--scope project --context user` 写前拒绝。`sync`/`status` 使用 context；显式指定宿主插件的 `remove --only outputs` 使用物理清理 scope 和显式 `--target`；省略插件列表的 `remove --only outputs --scope project` 未传 `--target` 时读取本机偏好中已启用的 `targets`（损坏报 `deploymentPreferencesInvalid`，为空报 `noTargetsEnabled`），显式传 `--target` 时仅清理所选平台并可绕过缺失或损坏偏好。独立命令插件（`kind: "command"`）仅允许 `--scope user`（`--scope project` 或写入 Project Intent 加锁前报 `commandPluginUserScopeOnly`），在 `BoundProviderGraph` 中表达为单一无平台 User 节点，不依赖 `aw target set`（零 targets 可安装、`remove --only outputs` 无需 `--target`），不触发任何宿主 CLI 探测或宿主文件写入，与 `<AW_HOME>/commands/packages/<pkg-id>/` 保持 1-to-1 生命周期；同一 `<source>/<plugin>` 跨版本切换 `kind` 时拒绝原地转换（`pluginKindConflict`）。`--target` 只过滤当前执行，不修改偏好。宿主插件普通 install 在保存需求前检查平台，空 targets 返回 `noTargetsEnabled`；仅保存需求使用 `--only requirements`。

公开命令、模式组合、确认和输出字段的完整合同见 [CLI 参考](../../reference/cli.md)。CLI 始终非交互，重要副作用通过冻结 Review 计划与 `--yes` 确认。公共结果通过 `status/data/diagnostics/nextActions` 输出，生命周期将内部 intent/agent 投影为 requirements/target，保留节点执行、根状态与实际变化；`target.{set,exclude,include}` 在 `--apply` 实际执行以及 `--dry-run` / 未确认 / 计划阻断的顶层回执中均统一复用共享诊断与恢复投影规则，保留 `target.reasons` 与 `hostConfigInvalid` 精确 `detail.path`，并在推导恢复建议前剔除已被定位目标 blocker 解释的汇总 `receipt.errors`。内部回执和业务存储格式保持独立。
所有强配置在现有 AW_HOME mutation lock 下原子提交。Review 冻结两份声明、偏好、来源、配置与输出证据，执行锁内重读；stale 不写。依赖提供者失败阻止相关消费者，独立目标继续。共享 Native 包体及 activation 分别观察和报告，不扫描历史项目，不把共享刷新说成更新了其它项目的独立包。

平台 adapter 在执行第一个写入动作前复核部署证据。如果在此处发现变化，部署回执的 `operationPlanStale.detail.reasonCode` 标出证据类别，包括客户端发现、部署观察、共享引用、路径、市场或其它安装输入。读取失败时记录 `deploymentEvidenceReadFailed`。子进程清理无法确认时优先记录 `processCleanupUnconfirmed`。

恢复回执分别报告执行节点、根状态，以及声明、偏好、配置、来源与输出的变化。部分完成、unknown、blocked 和 failed 不报全部成功。status 严格只读，不运行 renderer 或来源刷新；coverage 明确用户与当前项目范围，未选 targets 时有需求不等于已满足。cleanup、reinstall、source sync 或新版本始终保留至少一个可用恢复路径。

确定性宿主配置损坏按平台隔离。全平台盘点继续保留来源身份与共享引用，只有定位到其他平台的 `hostConfigInvalid` 才能在本目标检查中忽略。全局、未知或归属读取错误继续阻断。公开诊断按平台、范围与路径去重，受影响的节点和根仍保留阻断码。用户上下文不扫描调用项目，已登记的 OpenCode 关联项目权限复核仍然生效。

## Ownership 与删除权限

live ownership 和实际平台组件是输出清理和 status 的现场证据；Intent 表示需求，不是 installed ledger。原生安装、启用和加载状态采用原生命令/API，配置只补充声明与 scope 信息；完整状态规则见[状态与配置](config-and-status.md#22-平台产品面与组件事实)。补充证据可阻止危险写入或删除，不能将原生已安装改为未安装。普通恢复和清理不改声明、偏好或插件配置。不得新增安装合同存储、第二套安装状态或持久依赖图。

generic writer 的可重建 owner marker 绑定 source/plugin、target、scope、Skill 与内容清单。原生目录包及补足复用 owner-aware writer，并绑定 sourceIdentity、physicalKey 与 scope；包内可重建物化证据保留冻结组件 ID 到原生输出的映射。包是否存在、现场完整性和目标匹配度分别记录。只替换和清理由精确证据证明归属的输出；foreign、共享和未知内容保留。离线 cleanup 不要求来源仍在线；force 不能认领第三方内容。失败保留成功部分和精确恢复入口，不承诺补偿。

cleanup 从本次精确部署的 owner/native observation 与恢复候选取得位置，不扫描旧 Agent Portable 残留或其他项目。客户端缺失不能阻止证据充分的独占补足清理；原生卸载确需客户端时保留来源与重试证据，不能猜注册已不存在。

管理记录、路径存在和共享引用不自动授予删除权限。对于仍在 Catalog 的插件，共享原生包本身、仅禁用 activation 和仅 `user` 继承不构成 project 的待清理输出（Claude Project 存在 AW 归属的本机 `local` 登记时，直接卸载该项目的 `local` 登记并保留受保护共享包，见[原生路由](platforms.md#2-原生包正文与-lifecycle-路由)）；确认下架后的例外见[停用已移除插件](#停用已从-catalog-移除的插件)。状态证据与范围判断见[状态与配置](config-and-status.md)。Codex private cache 和 installed manifest 不参与普通生命周期、repair、residue 或 cleanup 成败判断，AW 不直接删除它们。

## 写入流程与确认

需要 Catalog 的公开写命令和 `config ... --apply` 将各自授权的动作交给同一依赖有向图调度。

~~~text
解析合法请求、共同配置与依赖
  → 计算候选位置，并行观察独立平台，逐边冻结提供者图
  → 按真实 RenderUnit 取得完整静态/动态集合、跨插件片段绑定与命令闭包
  → project 到私有 staging，冻结动作、字节、位置、缺口和影响
  → Review 或直接 CLI 现有确认
  → 单一 AW_HOME 写锁内重查全部输入与现场证据
  → 按依赖顺序执行已就绪节点
  → adapter 执行冻结 route/effects，不重新渲染
  → 逐部署后置观测，保留 applied/failed/unknown 与恢复入口
  → 汇总保存事实、平台、产品面与组件结果
~~~

声明了 `fragments` 的纯静态插件通过 `hasConfigDrivenRendering` 进入配置准备、[输入摘要漂移检测](config-and-status.md)、便携导出及 Catalog 来源影响评估。来源影响、原生包与 Portable 共用 `computeFragmentScriptClosureDigest`。同一已验证 Catalog 读窗口按快照、插件根、脚本入口与包目录复用计算，`invalidateBundleReads()` 清空结果。所用片段的声明或渲染脚本闭包变化时，只读 `status` 标出消费方输入过期，普通 `sync` 刷新交付。

同一只读阶段按实际来源、平台、scope 和项目共享等价的 inventory 读取。Active snapshot、marketplace 选择和依赖计划可以使用这次结果。Review、锁内重查与写入现场分别取证；最终状态重新读取当前强输入，同锁成功执行且未触发全局失效或新不透明脚本时，未发生写变更的平台（`platformWriteEpoch` 未前进；Grok 在同批 `generic` 或 `claude` 发生变更时亦排除复用）在最终状态复用当期 `execution` 窗口原生清单，已写入平台新建清单会话重查并仅在无全局失效时共享已验真客户端入口发现。writer 在写入前检查目标的 live ownership、native registration、有效配置和冻结的输出。普通 inventory 只覆盖当前上下文，移除只检查本次请求释放的依赖。

通常联合准备把宿主读取分为普通观察（`ordinary`）、构建基线（`baseline`）与收口复查（`seal`）。同一窗口内，各目标可以共享相同平台的入口发现和同一作用域的原生清单。锁外 Review 批次保持各窗口独立取得入口发现、中立工作目录与清单，便于发现外部客户端版本或启用状态漂移；锁内执行批次（`locked-execution`）在批次内独占跨窗口共享的客户端发现缓存（`sharedDiscoveryCaches`），仅准入 `availability === 'available'` 且无非 `appDiscoveryUnverified` 降级诊断的正结果，任何非 `available`、缺失、含降级诊断或抛错探测在 settle 后立即剔除防止负缓存，同时各窗口原生清单会话与 Codex 会话仍严格保持独立。`invalidateAll()`（含不透明脚本退出后）立即清空全部共享发现与清单，`invalidatePlatform(platform, 'all')` 清空对应平台发现与清单，已知插件写操作触发的 `invalidatePlatform(platform, 'inspect')` 仅刷新清单并保留已验真发现。锁外 Review 和锁内执行各自创建批次，独立 status 也创建自己的批次。配置确认在同一写锁内为目标选择与正式准备共用普通观察，锁释放时销毁批次。动态命令脚本退出后立即使全部平台观测与 Catalog bundle 读取失效，后续选择与准备重新取证。

普通 `sync`（非 `--rebuild`、非配置覆盖或退役模式）中，经统一纯谓词 `isVerifiedHealthyNoopTarget` 判定为已验真健康（无 `deploymentExclusions`、无降级发现诊断、无组件缺口且 `world-observer.ts` 已实盘核验 `packageInputDigest`、`packageContentDigest`、`nativePackageContentDigest`、目标自身的静态托管命令包及路由已核验且无变更、权限规则与已记录补足文件均完整匹配）的原生目标（含符合隔离契约的确定性动态 `artifacts` 与跨插件 `fragments` 目标），且同平台（隔离作用域平台为同 scope+平台）全部待准备项均满足条件时，跳过动态渲染、暂存打包与 `target.build`；其规范化物理路径（含权限配置与补足文件路径）仍纳入 `checkFootprints` 参与跨插件/跨平台与子树碰撞检测，且子计划仍使用独立的 `createScopeContext`（User 作用域保持中立 `executionCwd`）；执行阶段（含常规锁内安装与经 `executeScopedRecovery` 派发的特殊迁移批次）在锁内 `execution` 窗口实时复核全局 Catalog 引用清单、实时客户端发现（`clientProducts`）、`adapter.inspect`、归属标记、包内容与输入摘要、版本、启用状态、宿主权限与补足文件（静态命令包同时经 `publishLifecycleCommandPackage` 不变复核并输出 `commandResults`），任一漂移或异常立即以 `operationPlanStale` fail-closed，不跳过任何实盘核验。

宿主依赖的伴生命令由该宿主自身核验，不会单独使消费方失去跳过构建的资格。目标自身有动态命令、当前平台静态命令未核验或有变更，或依赖边未绑定、指向独立命令提供者时，仍须完整准备。同平台组有其他目标升级时全组统一预检和封口。输入与内容均未变的健康目标以 `no-write-settle` 收口，不重写已安装包或重新注册宿主。

安装、同步或重建涉及不透明脚本时，先隔离采集各原生组的普通宿主证据，再分两步准备。第一步按平台构建目标，记录文件与暂存产物证据，完成所有原生、Portable 及其保护范围内的渲染。相同请求共享本轮已校验的结果。每次脚本退出和进程树清理后，无论成败都使全部平台的观察失效。第二步在所有脚本结束后重新观察宿主，核对普通观察以来的漂移。每组进入下一步前交还读并发名额，单个读名额也能完成整批。共享平台会话在两步中都按 User、Project 顺序处理。单目标渲染错误留给该目标与相关消费者，独立目标仍可执行。取消或调度失败时停止派发，收拢已启动工作并释放暂存资源。锁外准备或跨范围共享平台会话时，基线与收口分别取证。同锁两阶段准备中，平台会话由单一组使用且所有渲染均已结束时，可将相邻的基线与收口读取合并到新的收口窗口。直接确认的同锁单根同步在无共享平台会话时也可对单目标组这样处理。收口同时比对渲染前的普通宿主证据与构建时的完整可变证据，执行期仍独立复核。

锁内移除/清理不运行任何 renderer 脚本（非确认下架路径），复用同一锁内已采集的普通宿主观测作为构建基线，随后立即在独立的 `seal` 窗口完成封口复查，并在实际写前通过独立的 `execution` 窗口再次核验现场。

锁内实际写驱动使用独立的执行观察窗口（`execution`）；Codex 与其它宿主一样由批次拥有各窗口的会话；当前执行窗口绑定本次选定的管理入口及 exact/neutral 清单，写后快照与延迟复查都取得当前窗口。各使用到的准备窗口和执行窗口独立，不存在另一个操作级 Codex 缓存。确认后的锁内准备只接收本次 Review 已经完成且通过通用校验的相同请求 renderer 结果；不接管尚未退出的子进程或旧取消信号，锁内仍重新验证资源、现场及最终计划。提供者交付后、允许消费者继续前仍额外独立核验清单，不能用写后回执代替。每个目标写前都核验当期原生清单。同一平台刚刷新的执行清单在无写入、无失效且未被写前检查消耗时，可用于个人安装预提交后的首次写前核验、保留的 Codex 提供者检查或提供者复核后紧接的消费者核验。写前检查消耗这次复用机会，实际写点立即使对应平台的清单失效，再核对同批共享消费者，接受同一 physicalKey 下已审核的预期变化。已知插件登记、启用与文件写入不改变客户端入口的发现证据，因此保留相同窗口的 discovery。作者 renderer 一旦执行，无论成功还是失败，全部平台的入口与清单均失效，下一次宿主读取重新取证。权限写入继续按实际文件的前后摘要核对，多组共享权限宿主在收口后投影最终 Review。宿主输出无需改动时，仍须补齐当前输入对应的有意空集合、能力缺口和交付记录，供后续 status 读取。只需更新托管命令包的目标也必须在包发布前独立核对执行期宿主与归属；随后可使用完整无宿主写入证据结算，不得跳过包动作或依赖检查。共享命令包若记录、资源及运行快照完全相同，重查其输入和安装证据后保留现有 revision；任何变化不准将已确认的无写动作升级成发布。只有无宿主写入的 User 命令包动作可用同一有效执行窗口结算；Project 启用必须独立确认，写入、脚本或会话失效后也必须重查。

同次同步涉及 Codex、Claude 或 Copilot 的共享包时，后续 Project 计划可以接纳已确认 User 动作造成的提供者状态变化。执行器按已审核的共享物理位置和实际写入回执匹配变化，并重新读取包归属和完整内容摘要。除该提供者的状态与相应同步动作标签外，计划仍须匹配原指纹。Project 激活继续按自己的冻结动作执行和复核。

历史 Portable 物化的两种摘要使用同一次真实目录读取，分别保留全树内容与生产文件范围、执行权限的原有规则；两者及 Portable 导出/归属校验统一忽略非符号链接的跨 OS 元数据普通文件（对曾将 OS 元数据字节纳入历史 `filesDigest` 的旧回执按需懒复核未篡改字节），同名符号链接与内容篡改仍严格拒绝；紧接的 Skill 内容检查使用这次捕获的文件和目录信息。运行时引用闭包、当前目标的 ownership 和独立写前检查仍分别核验实际现场，不把历史结果当成后续窗口的证明。

只有发起本轮 Portable 物化的准备调用可省去一次源目录的重复闭包扫描。物化器完成实盘闭包校验后提供私有凭据，准备调用核对本轮发布任务的身份、读回的摘要、文件名、逐文件字节和目录结构。新增空目录也会改变本地引用判定，因此同样阻断。只等待其他调用发布、读取已有目录或缺少凭据时，仍独立扫描源目录。在单次命令的 `CatalogPreparationReadScope` 生命周期内（随 `invalidateBundleReads()` 清空），同一不变 `generation` 目录、逻辑 Skill 摘要与目录形态亦去重重复的 `validateRuntimeSkillClosure(source)` 源闭包扫描。写入器始终重新检查源目录、暂存副本、目标归属与符号链接。

`OperationPlan` 用于 Review、stale fingerprint 比较和回执。在同一把 `AW_HOME` 写锁内按依赖顺序调度各动作节点，包括原生目标、Portable 输出、共享市场封口、脚本屏障与托管命令包。读取并发上限为 4；在单一资源冲突准入表内，本地文件写入（Portable、托管命令包、`package-staging` 等）上限为 2，跨独立原生宿主的外部写入上限解耦至 4（总活跃写槽位不超过 4，全部按进程可用核心数下调且各至少为 1；同平台跨 scope、共享目录与命令包目录仍由统一 `nativeInstallResources` 路径/key 互斥保护，实际子进程数由 `limitInstallNativeRunner` 独立限流）。每项工作沿用对应的 rebuild、adapter 或 writer。命中声明平台的部署共用一个命令包候选及其冻结路由。最终回执按计划顺序归并，各目标保留实际执行和读回结果。命令包撤销和显式维护见[包维护与配置应用](../../reference/managed-commands.md#包维护与配置应用)。

独立宿主的登记、独占的包目录和位于不同目的地的 Portable Skill 可以同时写入。每个写入步骤一起领取实际涉及的目录、文件和宿主登记库（统一 `nativeInstallResources` 锁资源覆盖全部 `trust-project` 信任文件与 `grok-directory` `activate`/`deactivate` 写入的 `<project>/.grok/config.toml`）。路径别名、父目录替换及同一设置文件的读改写共用相应资源。单目标的冻结效应按 `trust-project` → `publish-package` → `register`/`refresh` → `activate` → `write-supplement` 顺序执行（授信未就绪阻断后续依赖效应），确认影响涵盖跨平台项目授信 `trustHostProject`（Pi / Codex / Copilot / Grok）与 Grok 全局插件授信 `trustHostPlugin`（两者同步纳入 `config-apply` 确认过滤）。同批多插件执行中，`PlatformRebuildSession` 通过 `hostProjectTrustWrites` 与有序配置写盘序列精确核销 Pi / Codex / Copilot / Grok 项目授信、Codex 规范市场登记与激活恢复，以及 Grok 三类合法迁移（`grok-cli` 首次 `register --trust`、`grok-cli` 刷新、`grok-directory` 首次 `projectTrusted` 翻转与 `.grok/config.toml` 激活/权限指纹推进，含离线移除去激活与权限侧车 `hostDigest` 同步推进），同批兄弟目标不触发 `operationPlanStale`，外来并发改动仍严格阻断。需要扫描多个宿主的现有登记时，读取会等这些位置的写入结束，以免把正在更新的清单当作损坏。一个位置被占用时，可以先执行已经就绪的其它位置。调度状态随命令结束而释放。

收到中断时停止派发，收拢已经开始的操作，再释放本次持有的资源。回执保留已保存的声明、已验证的目标和待恢复的精确位置。已经发出但无法确认结果的写入保留未知影响，未开始的目标记为 `not-run`。进程退出取决于子进程清理结果，见 [CLI 退出码](../../reference/cli.md#3-状态与进程退出码)。

Review 冻结 Active snapshot、两份声明、部署偏好、配置、目标和输出证据。联合准备阶段复用本轮已读取的需求；仅刷新现有输出时，安装现场观察也在本轮复用。配置 apply 可以为选中的既有输出临时补足需求，用于规划与提供者复核。执行仍比较声明文件的实际字节证据，并重新观察 Active 和提供位置。直接确认的单根同步只为选中插件、实际依赖和相关项目 Skill 提供者计算详细内容状态；仍检查全局宿主登记、归属、激活和冲突证据。公开及最终状态仍进行完整观察。这些内存数据不跨执行检查边界复用。

直接 CLI 普通 `install/sync --yes` 及无下架项、无提供位置切换的单一活跃 `remove --yes` 在同一写锁内准备。无声明和偏好提交时可消费新鲜的私有句柄。有声明变更时，仅以下两种情况可在同一执行环境中复用，均要求需求完整可读、无偏好修改、无提供者检查或退役。预提交复核在独立命令包发布和声明写入前完成，宿主或 Portable 漂移时以 `operationReviewStale` 阻断并保留原声明与输出。

- 个人安装必须写入 User，且解析出的工作上下文仅包含 User。Git 仓库内仅有 `--scope user` 仍会包含 Project，须显式给出 `--context user` 才满足条件。本轮已激活来源、待同步独立命令包、原生执行器或取消信号变化、缺少新鲜重建组时均重新核对完整计划。提交前用执行期上下文重新检查每个已准备的宿主部署和 Portable 输出。
- 纯移除必须全部为原生准备完全覆盖的清理子动作，且无未清理的便携残留。提交前独立核验保留的清理目标及便携组。漂移时也保留 `--delete-config` 目标。

其他新增需求或偏好在提交前重新核对完整计划。新来源激活后重新绑定 Active 并准备。未直接确认的命令与 `remove --only outputs` 保留各自 Review 和执行复核。CLI 生命周期与配置应用从同一份冻结计划推导确认。共享替换或重建须说明其他项目的潜在影响。跨范围写入须说明动作等级、影响范围、适用的版本变化和已知本地消费者。确认范围扩大时要求重新 Review。Execute 在同一 `AW_HOME` mutation lock 内重读 Active metadata 与 Review digest；source config 或 Active digest 改变时，在 plugin、config 或 native 写入前返回 typed `operationReviewStale` 或要求新 Review。这项检查不访问远端 branch。

同源共享 marketplace 在联合准备结束前汇总各 scope 中准备成功的候选，再统一冻结各子计划的 descriptor 与 Review 证据。每个共享市场批次按冻结集合原子更新市场清单。准备期间也必须保持现场指纹不变；冻结后或发布开始后，不能加入新候选或扩大已确认的集合。

联合安装、同步与移除在锁内复查（或同锁准备）成功后，可将已准备的目标、staging 或原生清理准备交给同一计划的执行者消费一次。整个私有计划句柄绑定当前写锁、计划描述与写入序号。替换原生预览时淘汰旧计划，绑定时仅保留当前计划及联合子计划引用的原生组。缺组或写入序号不匹配时不得跨提交沿用。配置应用必须证明只有本次配置原子提交使总写入与强输入序号各前进一次，并核对读回内容、引用和命令包证据。声明提交必须核对读回摘要与单步强输入变化，纯移除只推进清理组，符合条件的个人安装同时推进重建组。

执行期间，每个子组另绑定强输入与相应平台的变更序号。强输入变化、不透明脚本或本平台写入使该组重新准备，已知无关宿主（含 Portable 输出）的写入与经过单独核验的命令包发布不废弃其它子组的暂存产物。每组仍在执行入口复检本次所需来源绑定、实时磁盘清单与实际依赖闭包（移除还复核权限文件与计划指纹，并用当前执行上下文与取消信号刷新对应平台独立的 `PlatformRebuildSession`），逐目标在执行窗口写前独立检查一次宿主现场（含单作用域 Project 目标将写回的个人激活项，且 `verifyBeforeExecution` 避免外层与写驱动重复校验）；句柄不授权跳过这些检查。直接确认的单根同步成功消费子组后，仍独立枚举全局 owner、来源、共享及 foreign 路径并检查安全性；只对实际触及的原生包重做完整字节摘要。释放计划或写锁时一并清理资源。公开 Review 和回执只携带描述与指纹。

用户确认后才开始写执行。配置保存和 apply 是两个结果；配置已经提交时，后续准备、执行或 status 失败仍保留已保存值，精确回执见[配置提交与应用](config-and-status.md)。配置写入、生命周期和平台写入各自保留最小本地恢复，不组成跨第三方系统的事务。

**损坏宿主配置的隔离与重建**。普通同步和清理不改写坏文件。只有 [`target recover-config`](../../reference/cli.md#11-本机-target-选择) 可以显式移出它。`platforms/host-config-slots.ts` 负责七个平台的 13 个可写槽位和严格字节校验。内部登记库、信任库和团队只读文件不参与重置。Grok 项目必须同时获得 `trusted_folders.toml` 与实时宿主的明确授权，才允许读取项目配置。

`commands/host-config-recovery.ts` 独占隔离写入。预览不取锁。执行在单次 `AW_HOME` 写锁内重新解析路径、核对预期路径、拒绝链接和项目与用户别名，并复验损坏。移出前记录 SHA-256。同卷先原子移入私有备份目录，设为 `0600` 并同步文件，按实际字节摘要独占发布。遇 `EXDEV` 时先在原父目录原子改名，再独占写入备份并同步。读回摘要相符后才删除暂存，失败保留副本并报告路径。若移出的内容已经变化或原路径已被重新创建，停止同步并保留两个版本，不向原路径回写。

隔离提交后推进写入序号，持同一令牌准备并执行 `sync`。按当前范围的宿主插件声明根和目标筛选贡献，项目为空时不向联合计划传入代表全部需求的空选择器。免确认的计划可执行。需确认时仅允许权限宿主在同平台、同范围内已披露的 `changeHostPermissions`、`retainInactiveCommandRestriction` 和 `invocationPolicyNotApplied`。其余影响在同步前停止并返回预览。无论同步结果或中断如何，已核验的隔离结果始终保留。

## 依赖与部分成功

插件依赖来自 manifest `dependencies`，在同一来源内解析。依赖图拒绝缺失节点、环和超出既定上限的图。每个证据阶段冻结一份逻辑提供者图。宿主提供者逻辑键由平台、实际提供范围和插件 ID 组成，可挂载多个物理部署和补足；独立命令插件（`kind: "command"`）在图中表达为单一无平台 User 提供者节点。`kind: "host"`（含 User 与 Project 级）同源依赖 `kind: "command"` 时共享绑定到该无平台 User 节点（多宿主不重复发布），且 `remove` 受 `dependencyStillRequired` 保护；`kind: "command"` 仅允许依赖同源 `kind: "command"`，依赖 `host` 在校验期拒绝。`aw plugin sync --context project` 会一并同步 Project 宿主插件所依赖的 User 命令插件。绑定在提供范围内继续展开。例如 Project 根绑定 `C@user` 后，C 的依赖从 User 解析。同名的直接项目根仍有自己的部署。执行闭包只涵盖从所选根可达的提供者。不可绑定的依赖保留诊断，包括平台不支持、本机排除、合同无效、来源身份不符、Intent 不可读或必要现场未观察。

项目依赖按[平台布局](platforms.md#12-身份与物理实例)解析。Antigravity、Grok、OpenCode 和 Pi 可继承同源个人静态 Skill。User Intent 直接声明且可继承的依赖，已安装或已证实包和归属均安全缺席时均绑定 User。首次个人安装须确认。只有传递需求时，已有个人安装可继承，安全缺席的个人位置使用项目副本。实际存在但属于他人或归属未确认的个人位置保留为阻断证据。需要按范围渲染或生成独占配置的包保留各自的部署。generic 保持跨范围 Skill 复用规则，显式项目根保留项目输出。

项目的 `install`、`sync`、`sync --rebuild` 与 `config apply` 可能绑定个人提供者。AW 所有、完整、当前且启用时，复用现有输出。过期、停用、归属可证实且可重建的损坏，以及前述直接声明的安全缺席，纳入同批恢复。任何跨范围写入或共享依赖包更新均需显式 `--yes` 确认。Review 报告已知本地消费者，其他项目保持未观察。没有确认时不写强配置或受管输出。仅重建所选项目根时，健康的跨范围依赖继续复用。

提供者写入后先在相应范围复核，再从消费者视角核验，相关消费者才能执行。共享包若需要修复已有的项目激活，项目消费者也须等待这一步成功。项目仅继承个人激活时，在个人范围恢复即可。Codex 依赖绑定到 User 时，双范围或未指定范围的 renderer 在 User 运行，项目继承其角色。若 renderer 仅声明 Project，则单独准备和修复项目角色。显式 Project 根始终按项目范围准备角色。只交付补足文件的提供者按已确认的物理位置、归属与文件完整性复核。已绑定的个人依赖交付了宿主支持的组件，或已确认本次为空交付时，平台能力缺口允许该依赖就绪。静态 Skill 的隐式继承仍要求已安装的个人包。

清理旧项目副本前，先验证个人提供者就绪，并逐项核对旧包、generic Skill 目录及独立补足的归属。项目包已缺席时，仍可确认并清理完整的 AW-owned Grok 规则。混有外来、共享或归属未知的输出时，保留该副本并阻断依赖它的消费者。Grok 项目包会遮蔽个人包。清理后使 `inspect` 失效，再从项目视角核验项目信任、显现的个人来源、组件、内容摘要及规则。其他平台同样在清理后从消费者视角复核。没有待清理的项目副本时，个人提供者失败按依赖阻断报告。

Codex 项目安装或同步需要接替无声明的 AW User 激活时，先核验共享包和项目输出，再执行已审核的 User 停用。停用后从项目视角确认独立激活。复核失败时恢复 User 激活并保留原输出，修复后可用同一个项目同步命令重试。

归属为 foreign、共享冲突、专属 owner 证据不可验证、宿主缺少授信、配置缺失或无效、不可绑定依赖、写后复核失败都会阻断相关消费者。独立节点继续执行，结果可以部分成功。作者脚本完成后重验实际依赖闭包，包括经多条边复用的个人提供者。专属 owner 证据损坏时，满足受限清理条件才可提示先清理，再重新 Review 重建。条件不足时保留现场并给出人工核验入口。

精确插件同步（`aw plugin sync <dep-selector>`）可直接选择完整需求闭包中的依赖项执行原地升级或修复，不要求把依赖提升为 Intent root；选择仍绑定原有 root、target 与 provider scope，闭包之外的插件不能借此成为同步目标。普通 `aw plugin sync` 对归属可验证的 `damaged` 或 AW-owned `unconfirmed` 目标直接原地修复或核验恢复（不强制 `--rebuild`），外来、共享冲突与归属不可确认的目标继续 fail-closed 阻断。当预检（`--dry-run`）同时存在局部受阻目标与至少 1 个可执行目标时，返回 `status: "partial"`（退出码 `4`）、`proceedable: true` 与 `skippedBlockedTargets[]`；正式执行跳过受阻目标并实时发射 `skipped` 进度帧，对其余独立目标继续执行并在延迟后检前发射 `verifying`、后检完成后发射 `done`/`failed`。

普通 remove 默认清理本次取消需求后失去全部引用的依赖输出，包括传递依赖。候选限于本次请求原依赖闭包、所选物理 scope 和本机执行 targets，且必须没有独立 Intent、没有剩余需求或已观察到的现存消费者，并有充分 live ownership 证据。精确请求按 root×Agent 保留对应关系，不能展开为插件和 Agent 的全部组合；依赖候选只来自同一 Agent 上被选根的贡献，未选位置的现存消费者仍保护其依赖。未知需求、来源或消费者依赖关系不能当作无引用。`--keep-dependencies` 保留这些依赖；它不改变所选根的移除或提供位置切换。清理按依赖者优先执行；依赖者移除失败时，保留它需要的依赖，报告未完成项。Review 冻结依赖清理的精确位置，锁内按同一证据重验。

所选 scope/target 的移除会破坏其他声明或现存插件输出的依赖时，普通 remove 在需求和输出写入前以 `dependencyStillRequired` 阻断。检查按实际 provider 判断。当前项目中归属明确的原生包在取消声明或从 Active 下架后，仍可保护同源个人 Skill 依赖。无法读取依赖闭包时，保护限于该来源和目标下可能被继承的个人包。用 `remove --only outputs` 清理项目包，或核验已存在的健康项目副本后，可以继续卸载。取消另一 scope 的重复声明不影响仍有效的 provider，提供位置切换继续先验证替代目标。普通 remove 的 `--force` 允许取消所选需求并清理该 scope 的所选输出，保留其他依赖者的声明和输出；结果可能不再满足完整需求，后续 sync 可以重新安装缺失依赖。此 flag 只绕过依赖保护，不扩大 ownership、共享内容或路径删除权限，也不启用受限损坏输出恢复。

项目已声明、尚未安装的插件也会保护它需要的 User 提供者。读取某个依赖的插件清单失败时，已绑定 Active 的 Catalog 依赖条目可以确认哪些根可能共用提供者。分目录部署的 Native 目标分别观察个人与当前项目的实际提供位置。允许共用的目标上，Project 显式根有自己的部署需求，其余可能借用 User 的依赖保留为未知。普通 remove 保留仍可能被引用的提供者及其声明。对于 generic，若 Project 也显式声明同一提供者，Review 和写锁内均核实项目副本属于 AW、内容完整且依赖满足后，可以移除 User 副本。索引也无法确认闭包时，保留同来源、同目标、对应提供范围的保护。执行安装或重新放置仍需取得完整的插件清单。

## 安装、重建、卸载与清理

公开重建命令是 `aw plugin sync --rebuild`，移除命令是 `aw plugin remove`；内部 action 分别为 `reinstall` 和 `uninstall`。公开 remove 取消所选需求并安全清理，底层 uninstall 只描述输出删除。普通 remove 在任何需求或输出写入前完整校验 Active；Active 不可验证时返回 blocked，两个独立 `--only` 模式提供恢复。移除需求不自动等于可以清理共享或外部输出。

- `install`：按当前 Catalog 安装请求插件和缺失依赖；已核验健康的依赖使用 `keep`。
- `reinstall`：先准备并冻结完整新包，再按平台固定路由重建 AW-owned 组件。公开重建只强制重建所选根，依赖沿用同步动作。原生同源、同平台、同作用域的根和依赖由同一批执行，依赖完成交付和核验后才执行消费者写入。依赖失败只阻断其下游消费者。专属路径上缺失或损坏的 owner marker/header 会阻断覆盖。保留了 AW 标记且符合浅层清理条件时，先在同一 target 上执行 `cleanup --force`，再重新准备 reinstall。文件或目录完全没有 AW 标记时，先人工核验并移出冲突内容。
- `uninstall`：删除可由 live owner marker/token 证明属于 AW 的组件。
- `cleanup`：不运行 renderer，也不读取依赖图、安装门槛或 Active。两种 scope 均只清理可由 live owner marker/token 或已绑定 offline evidence 证明属于 AW 的所选输出；保留 Intent、偏好、plugin config、foreign 内容和 shared/native payload。
- `cleanup --force`：用于恢复专属且已损坏的 AW-owned 输出，仍保留两份 Intent、偏好和配置。只接受 shallow plan 中精确的 `skill-directory` 与 exclusive `owned-text-file`，不运行 renderer 或读取其源码来推测动态名称；候选必须位于合法 Agent/scope root，路径链和目标不能是 symlink，节点类型、basename 和 artifactKey 必须一致，不能是 shared config、native plugin store 或 marketplace root。有效的其它 owner，以及完全没有 AW owner header/marker 的文件或目录，在普通清理和 force 清理中均保留。

用户直接请求的 `remove --only outputs` 与 `remove --only outputs --force` 分别使用内部 `cleanup` 与 `cleanup --force` 的专用流程，不进入恢复写入 pipeline。省略插件列表执行 `remove --only outputs --scope project` 时，由[`project-output-discovery.ts`](../../../packages/cli/src/lifecycle/project-output-discovery.ts)先基于 `inventoryCatalogSourceReferences({ scope: 'project', includeProjectAgentSkills: selected.has('generic'), platforms: selectedNativePlatforms, strictPermissionOwnership: true })`（选中 `generic` 时另经 `scanPortableSkills` 扫描项目 `.agents/skills`）执行纯磁盘项目级归属盘点——绝不触发无关 `user` 作用域原生 CLI 探测，排除配置/生命周期命名空间、仅禁用激活、managed 登记与 `kind: "command"` 插件，再合并合法 Project Intent 根及（本地 Active 可读且同 `logicalIdentity` 绑定时的）传递项目级宿主依赖，推导待清理宿主选择器后沿既有 `cleanup` 管线核验归属并执行；无待清输出且无盘点错误时幂等返回 `success`（`changes.outputs: "none"`），存在盘点错误时保留受保护内容、继续清理其余独立目标并按实际变化返回 `blocked` 或 `partial`。OpenCode 与 Grok 最后一个项目级权限 owner 撤净后随之删除对应权限归属侧车文件。普通联合 remove 也可拆成保持声明与依赖顺序的 scoped cleanup 子步骤；仅当该子步骤属于本次所选根或自动孤儿依赖、完整验证并绑定当前 Active source、精确目标及 live ownership 时，才按普通 native remove 语义计划无剩余引用的 AW-owned 原生包移除。此授权不传给 outputs-only、离线、提供位置迁移或未知来源的清理，原共享及外部归属保护不变。对于 `claude-marketplace` 的项目级普通移除、`cleanup` 或同步期有意空集/纯补足撤回既有原生包，只要当前项目存在 AW 归属的 `local` 登记（非仅继承 `user`），均直接发出 `unregister`（`nativeScope: "local"`，`claude plugin uninstall <id> --scope local`）以移除该项目 `local` 登记并删除 `.claude/settings.local.json` 中对应 `enabledPlugins[id]` 键、恢复 `user` 继承，同时在 `cleanup` 或存在其它引用时完整保留共享原生包、`user` 登记与它项目 `local` 登记；仅继承 `user` 时保持零写入。两种 scope 都只清理所选 Agent 中可证明归属的现场，不改 Intent、部署偏好或插件配置。无 Active 时仍可凭 live 或已绑定离线证据恢复，未知路径、foreign 与 shared 内容保持不动。`--force` 仅处理现有合同允许的专属损坏输出。两者都不运行 renderer。

selected source/plugin 的 namespaced config inventory 损坏不阻止该目标的 cleanup 或 uninstall；命令保留坏 config，并提示之后使用 `config reset`。ownership、foreign/shared/global 或安全输出 inventory 错误仍 fail closed；强配置损坏由 `remove --only requirements` 或普通 remove 的停用分支报告，不被普通 cleanup 覆盖。

普通 cleanup 使用离线清理，不因 Active 缺少 entry 扩大到停用。`catalogSourceUnavailable`、`bundleUnavailable` 和 `codexIntentSourceUnavailable` 只说明当前恢复路由不可用。Review 绑定目标位置与 live ownership evidence；Execute 在同一 `AW_HOME` mutation lock 内重验，漂移时在删除前返回 stale。实际删除竞态保留输出并返回 partial。

普通 cleanup 不读取 Active；force 可把当前 Active 中所选 plugin bundle 的 shallow evidence 作为可选补充。source、Active 或 store 缺失或损坏不能永久阻止 Intent 取消，或阻止有充分 live evidence 的清理。两者保留 foreign、shared、unknown 内容和无法安全撤销的原生包，不猜测输出路径。旧产物不符合当前路径或来源证据时，扫描错误仍保留精确恢复位置；不能把它加入合法 owner reference。普通和 force 均不能处理时，说明备份、核对精确配置引用、人工移出扫描目录和重新查询的步骤。坏头部不能独自证明归属或无关性；未改变前置条件前，不循环推荐同一失败清理命令。

### 受限 force cleanup

force cleanup 是专属损坏输出的恢复动作，不是删除权限升级。它要求显式插件列表并限定单一明确 target，要求前述 shallow 类型、合法 root、非 symlink 路径链、节点类型、basename 和 artifactKey 校验全部通过。省略插件列表的 `remove --only outputs --scope project` 禁止 `--force`（没有批量 force cleanup）；不能绕过依赖、非插件内容或共享内容保护。完成后重新安装是新的操作和 Review。

### 停用已从 Catalog 移除的插件

已确认从健康 Active Catalog 移除的插件通过普通 `aw plugin remove` 的退役（retire）分支处理。普通 `cleanup` 不读取 Active、不自动升级为退役，也不删除强配置。退役在公共授权点完整校验 Active（不只校验传输完整性），在本次操作内冻结 source identity、snapshot digest、插件缺席事实和部署计划；写锁内在首次写入前重新核验这些依据，Active 变化或插件恢复上架时返回 `operationReviewStale`。退役模式参与部署及 OperationPlan 指纹，不能用普通卸载或离线清理的计划执行退役。

退役只取消显式 scope 的需求，不扫描或修改其他项目目录。配置删除默认关闭，明确选择时删除该插件全部本机 common／平台设置，并在 Review 说明全局影响。对于下架的独立命令插件（`kind: "command"`），退役在 User scope 取消 User Intent 并按“先删 revision 内容、最后删 `owner.json`”的可重试安全顺序 1-to-1 回收 `<AW_HOME>/commands/packages/<pkg-id>/`。对于 Codex、Claude、Copilot，只有证实同源 AW 归属、原生登记观测可确认且没有归属冲突，退役才可忽略其他 scope 或项目的共享引用，撤销共享原生登记并清除共享包及精确市场条目。这里绕过的是 `sharedReferences` 对 AW-owned 共享包的保留规则，不是 `foreign`、`shared` 或 `unknown` ownership 的删除保护。Claude managed 登记仍阻断。多插件退役的部署证据绑定实际目标的原生登记、激活及市场条目，其他已确认插件的变更不使该目标失效；共享文件的实际原子写入仍以当时完整现场复核、保留无关字段。

共享包已缺席时，只有当前平台的 canonical marketplace 配置证明了 Active source identity，且宿主市场登记指向同一 canonical 根，才允许清理当前 scope 的失效激活或原生登记；缺少、损坏或冲突的证据不能授权解绑。现场只有可证明归属的独占补足、没有共享原生包、登记或激活线索时，仍按独占 owner 证据清理，不要求本来就没有生成的市场。逐平台动作与后置观测顺序见[原生路由](platforms.md#2-原生包正文与-lifecycle-路由)。Review 说明共享包退役导致其他项目使用失效，但其声明保留，进入对应项目后再收尾；不隐藏任何实际残留。共享原生目标只有真实观察到包和登记均缺席（无登记路由可为不适用）且清理动作完成时才算完成。

原生退役仍有可重试的操作时，重新审阅并运行 `aw plugin remove <selector> --scope <scope>`；不能用保留共享包的 outputs-only 清理代替退役。仅在需要离线清理所选独占输出时，使用 `--only outputs` 和明确的 target。未完成的配置删除保留显式 `--delete-config` 的重新 Review 指引，已完成时不再请求。独立目录残留按路径提供人工检查指引。恢复动作通过同一建议入口投影到 [CLI 回执](../../reference/cli.md#5-机器可用的下一步与可扩展性)，建议命令不自动携带 `--yes`。

## 平台执行入口与结果

各命令共用同一 adapter 注册表和发现结果。实际入口、配置根、版本/profile、Pi 消费者条件、物理与激活位置进入 preparation evidence。锁内再次观察发生变化时返回 stale，不切换入口后消费旧计划。执行只用已审核 staging 字节，进程重启或 staging 丢失须重新准备。

discover、prepare、materialize、原生 mutation 与 postcheck 的错误只阻断真实依赖分组，其他平台继续。参数错误、共同强配置损坏、无法取得唯一锁、共同授权缺失和用户中断仍可整体停止。共享发布失败只阻断其消费者，不回滚其他平台成功。

包、登记、有效启用、组件和加载事实各自保留。单插件与分组后置检查都要求对应路由的交付事实，包括 Grok 所需的信任状态。Pi 的执行扩展及 OpenCode 的可选运行观测按各自证据报告。组件缺口保留 `requiredFeatures` 的具体 feature/values、缺口 ID 和可用的 `componentId`，例如缺少 Hook 阻断或一个 Instructions audience。无能力要求的真正未满足项使用空数组。

原生动作回执与后续只读状态分开：Pi Project remove 的精确成功确认可完成本次撤销及专属包清理，即使有效 list 未显示 Project 段；registration 仍保留 unknown。命令、清单与归属边界见[状态证据](config-and-status.md#31-只读观察)。Grok 全局（`grok-cli`）经 `trustHostPlugin` 确认后由 AW 通过 `grok plugin install --trust` 自动完成首次安装或刷新；Grok 项目（`grok-directory`）经 `trustHostProject` 确认后先写入 `trusted_folders.toml` 并立即运行非缓存 `grok inspect --json` 核实双重授权成立，再激活 `.grok/config.toml` 的 `[plugins].enabled` 与写入权限规则；各平台的显式拒信与损坏信任文件均严格 fail-closed，绝不覆盖。

完整声明只缺平台能力时，适用组件照常交付，缺口随同结果报告。所有项都跳过时保留需求，完成零项交付。已完成或无适用项的目标在输入、能力和现场证据相同时无需重新写入。配置、版本、能力变化或实际产物漂移会重新求值。真正缺少依赖或资源、renderer 失败、权限拒绝及原生写入失败仍保留未完成与恢复路径。

成功有意空集合在 Review 中明确撤销旧输出，新目标可为成功 no-op。完整的新声明如果明确请求了一个旧入口无法保留的限制，Review 只撤回已证实归 AW 独占、当前作用域的旧入口，例如新版要求无工具但当前适配器不能表达该限制的角色。旧 renderer 只返回 `unmet` 而未提供完整声明时，保留缺少撤回依据的旧项。共享、外来、归属未知以及撤销失败的内容继续受保护，已观察到仍可能生效的旧输出随结果单列，并保留适用的恢复方法。取消需求时保留仍被引用的共享原生包。插件的 AW_HOME 共享命令包在平台卸载或清理后保留。Grok 同 scope 的 Instructions 渲染失败时停止相关 Agent 包的发布。

结果按本次真实范围汇总：全部完成 success/0；有完成部分、有效部分结果或 confirmed/possible 变更为 partial/4；全部执行前受阻且无业务变更为 blocked/3；执行失败且无有效部分或已知/可能变更为 failed/1。成功保存需求、配置或偏好也是已提交变更。超时或异常后先有限 observe，重试重新 prepare，不盲目重放。

## 恢复与性能证据

状态查询与写入回执使用同一因果恢复建议。按绑定边定位需要先处理的来源、配置、提供者或命令包，再列消费者的精确重试。依赖输出碰撞的诊断指向发生冲突的提供者位置。同一插件、平台和物理范围的归属冲突只给一条人工核验建议。命令按规范键去重，使用入口接受的范围和选择器，并通过 v2 `nextActions` 公开。同一位置、同一原因的盘点失败只给一条人工核验建议。宿主权限归属降级时，建议明确指出待核验的权限证据。同一失败动作需要先改变前置条件才可重试。每条失败链保留清理、重建、来源刷新、人工核验或新版本发布入口。归属不可证明时保留内容。

### 宿主权限恢复

卸载和 `aw plugin remove --only outputs` 撤回本次移除的 owner 中已核验的权限贡献。OpenCode User、Project 和 Antigravity CLI Global 可按各自配置路径与归属记录离线清理。缺失或损坏的归属证据不妨碍其他专属输出清理。遗留规则仍可能生效，`--force` 也只处理可证实归属的内容。先在宿主配置中核对遗留规则，再用相同目标和范围同步以重建后续归属证据。同步会保留无法区分出处的规则。

移除某个 owner 后若会恢复其他插件的权限，Review 先列出受影响的插件和恢复规则。写入成功后回执标明恢复的插件和位置。OpenCode User 限制的变更也可能恢复 AW 已知 Project 的规则，按[平台权限投影](platforms.md#opencode-v2)中的项目 Review 一并确认。

OpenCode User 批次按已提交的 owner 推进经确认的 Project 改动。批次结束时，回执逐项目列出已写入的改动以及仍需复核的配置。若只有部分 User owner 完成，超出原 Review 的 Project 改动保留待复核。`permissionRelatedProjectUpdateIncomplete` 或项目写入中断时，先重试回执列出的失败 User 目标，再到每个未完成的项目根运行 `aw plugin sync --context project --target opencode`，审阅本项目当前规则后重试。如果需要保持 User 输出已移除，先在对应项目运行 `aw plugin status --context project` 核对项目位置状态，再决定是否执行联合同步（`--only outputs` 保留 User 需求，联合 CLI 同步可能重新部署该位置）。失败项目仍保存用于同步的 owner 声明。

宿主文件不可解析或检查后被修改时，权限写入以 `permissionConfigurationConflict` 停止。确认或修复文件后重新准备 Review。若回执为 `permissionOwnershipWriteFailed`，宿主规则可能已经交付，先检查当前文件再同步，避免假定写入已回滚。相对 `OPENCODE_CONFIG_DIR` 导致路径无法确认时，设置客户端实际使用的绝对路径后重试。诊断含义见[CLI 回执](../../reference/cli.md#4-业务-payload-的边界)。

### 性能取证

性能观察复用现有 debug event。`review.prepare.*` 记录 Review 准备阶段耗时；`performance:stage` 记录 `catalog.load`、`catalog.validation`、`inventory`、`dependency.plan`、`target.build` 及 `recovery.*` 的阶段名与耗时。恢复阶段覆盖规划、整批渲染与收口（`recovery.native.render`、`recovery.native.seal`）、锁等待、锁内重查、子计划准备与执行及最终状态读取，记录开始、成功或失败。`recovery:preparation` 仅记录淘汰的预览数量或准备失效原因。调试事件 `native.seal.combined`、`native.execution.skipCleanRefresh`、`native.discovery.reuseShared`、`native.discovery.evictNonAvailable`、`native.status.reuseUnchangedPlatform`、`recovery.sync.skipStaticHealthyBuild` 与 `dag.admission.writeWait` 分别记录合并收口、复用执行清单、共享/剔除客户端发现、未变平台末态复用、静态健康目标跳过构建及写并发准入等待，仅含平台/插件标识、固定原因码或等待毫秒数，严禁原始参数、密钥或私密路径。诊断失败不覆盖操作结果。命令阶段另记录结果，Catalog load 另记录聚合 source/Active/validation 计数，不记录 digest、路径或错误文本。`native:start|success|error` 只记录白名单 `agent`、稳定 operation、`exitCode`、固定 reason 和 `durationMs`，不记录 args、cwd、stdout、stderr 或未知 error/cause 文本；`rebuild:action` 分别记录 `inspect`、`native.write`、`artifacts.write` 和 `postcheck.inspect` 等真实写阶段耗时。没有 native 或 artifact 动作时不伪造对应阶段。测试用 provider 调用次数、检查范围和阶段事件验证 write 性能边界。Warm install 的总时长只对受控 fake native runner 使用宽松门槛；本地 Catalog 阶段 p95 目标为 500ms，不能据此承诺第三方 CLI 时长。

首版不增加 authoritative installed-state DB、GC/read lease、新锁层级、全局事务或补偿状态机。Active snapshot 已是不可变内容寻址目录，操作直接引用它；当前可观察的重复 inventory 可以用操作内 snapshot 消除。这些事实不足以证明新增持久状态和协调协议的成本合理。

## 实现与验证入口

写入口是 [`write-commands.ts`](../../../packages/cli/src/commands/write-commands.ts)，提供者绑定、观察、确认、动作编排及恢复建议位于 [`lifecycle/`](../../../packages/cli/src/lifecycle/)，Intent 读取在 [`intent/`](../../../packages/cli/src/intent/)。[`rebuild-command.ts`](../../../packages/cli/src/commands/rebuild-command.ts) 准备目标，[`rebuild-operations.ts`](../../../packages/cli/src/commands/rebuild-operations.ts) 执行清理、平台写入与复核。[`operation-plan.ts`](../../../packages/cli/src/commands/operation-plan.ts) 只管理 Review fingerprint 与回执描述。

归属规则在 [`ownership.ts`](../../../packages/cli/src/utils/ownership.ts)，离线计划与精确证据在 [`offline-cleanup-evidence.ts`](../../../packages/cli/src/commands/offline-cleanup-evidence.ts)。

修改测试或选择验证命令前读取[测试指南与 Test Value Gate](../testing.md)。现有验证入口包括 [`ownership.test.ts`](../../../packages/cli/tests/unit/ownership.test.ts)、[`rebuild-operations.test.ts`](../../../packages/cli/tests/unit/rebuild-operations.test.ts) 和 [`rebuild-task-command.test.ts`](../../../packages/cli/tests/unit/rebuild-task-command.test.ts)。它们的覆盖不能扩大为真实 Codex/Claude 客户端资格；客户端验证边界见[测试指南](../testing.md#1-test-layers测试层级)。
