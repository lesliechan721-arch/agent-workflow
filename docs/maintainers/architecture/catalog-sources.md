# Catalog 来源架构说明

本文件面向仓库维护者，是 Catalog 多来源管理、快照持久化存储、三层版本状态分层、来源变更政策、Preflight Inventory 影响评估、四种激活策略、Git 安全网络模型以及 Store Prune 垃圾回收算法的**唯一权威定义**。面向外部分发者和 Catalog 作者的公开格式、版本语法与发布计划合同参见 [外部 Catalog 参考合同](../../reference/catalog.md)。

---

## 1. 来源配置与持久化存储架构

AW 支持多个独立的 Catalog 来源并发存在。每个来源独立拉取、独立校验、独立报错，某个来源失败绝不要求其他来源回滚，系统不设计跨来源的强事务。

### 1.1 文件存储组织与弱状态属性

```text
<AW_HOME>/
  catalog-sources.json          [强配置，schema 2]
  catalog-state.json            [强状态，记录各来源 Active 快照指针与 lastSync]
  catalog-store/                [弱状态，内容寻址的快照缓存]
    <sha256(logicalIdentity)>/
      <snapshotDigest>/
        metadata.json           [记录原始 logicalIdentity]
        snapshot/**             [快照物化树]
```

- **逻辑身份唯一性**：
  Catalog snapshot 的 logical identity **唯一来自** `.aw-generated.json.workspaceIdentity`。source ID、Git URL、SSH/HTTPS 文本和本地 path 绝不是 logical identity。
- **默认官方来源（Official Source）规范**：
  默认 `official` 来源的常量定义位于 `packages/cli/src/constants.ts` 与 `packages/cli/src/utils/catalog-sources.ts`：
  - URL：`https://github.com/lesliechan721-arch/agent-workflow.git`（SSH 地址为 `git@github.com:lesliechan721-arch/agent-workflow.git`）。
  - 分支引用：release 渠道（稳定版 CLI）使用 `refs/heads/catalog/latest`；beta 渠道（预发布版 CLI）使用 `refs/heads/catalog/beta`。
- **`catalog-sources.json`（schema 2）**：强配置，记录已配置的来源列表。缺失时默认使用内置的 `official` 来源；文件修改必须通过原子文件替换提交。损坏时，底层提供显式恢复入口（`recoverInvalidCatalogSourcesConfig`）：备份原始字节后原子恢复唯一的 primary `official` 来源（不触动 `catalog-state.json` 与 `catalog-store/`）。检测到 stale 配置时重新加载。
- **`catalog-state.json`**：强状态，仅为每个已配置来源保存 `Active` 和 `lastSync`。`Active` 绑定 logical identity、snapshot digest 以及 Catalog store 目录。系统中无 Candidate、Previous、current、last-good 持久层，也不设后台自动 refresh policy。
- **`catalog-store/`**：内容寻址的快照存储，属于可删除、可随时重建的弱状态，**绝对不决定插件的 live ownership**。metadata 文件必须保存原始 logical identity。系统不读取或迁移旧 URI identity 布局，旧 cache 目录不自动读取也不自动静默删除。
- **来源兼容性（Compatibility）**：
  来源 compatibility 状态枚举固定为 `null`、`supported` 或带 required/missing capability 的 `unsupported`。unsupported 状态使来源处于 not ready 状态，且系统不公开 available capability 全集。

---

## 2. 三层版本状态分层（Candidate / Active / Installed）

维护来源相关逻辑时，必须严格区分以下三层状态边界，切勿混淆：

```mermaid
stateDiagram-v2
    [*] --> Candidate: 后台轻量探针 / resolve 拉取
    Candidate --> Active: 用户显式执行 sync / update 切换
    Active --> Installed: 用户显式执行 install / reinstall 物化
    Installed --> [*]
```

1. **Candidate（候选层）**：轻量探测或 resolve 拉取到的远端元数据，仅存储于当前内存或 session overlay 中，**绝不持久化到磁盘状态，绝不自动覆盖 Active，绝不修改强配置**。
2. **Active（已激活层）**：用户明确批准并写入 `catalog-state.json` 的来源快照指针，是当前本地解析依赖与插件安装的基线。普通 CLI 命令只读 Active store，完全离线运行；缺少 Active 时必须先执行 sync。
3. **Installed（已安装现场层）**：用户各客户端现场已物化的插件产物。来源刷新、检查或 Active 变更**绝不静默升级已安装插件**。

---

## 3. 来源变更操作政策（Add / Update / Remove / Primary）

所有来源变更遵循配置优先与最小影响原则：

- **配置独立性（Config-only）**：`source add` 与 `source update` 仅修改 `catalog-sources.json` 配置，不自动启用新来源的 Active 快照。
- **原子更新主来源**：`source update <id> --primary` 可与 provider/autoCheck 更新合用。预检和锁内重验基于同一 proposed config 与 impact，确认通过后一次提交，不分成先更新地址、再切换 primary 的两次写入。仅切换 primary 不修改受 Workspace 管理的来源定义；组合修改仍保持 managed-source 保护。
- **同 ID 添加与孤儿清理时点**：
  同 ID 的 add 操作仅对新来源 ID（当前不在 `snapshot.config.sources` 中）执行孤立生成状态清理（orphan state cleanup）：
  1. 没有 preview/proposed config 证据的新来源，在构建 config 前先执行清理；
  2. 提供 preview 或 proposed config 证据的新来源，在 proposed config digest 与 impact 校验通过后、config commit 提交前同样执行清理。
  严禁对仍存在于配置中的来源执行孤儿清理；清理失败时放弃提交。普通无 Review 的非 primary add 保持简单直接提交。
- **同锁重新核验与 Stale/Conflict 严格停止边界**：
  Review 阶段核对 current 与 proposed config digest；进入 `AW_HOME` 写锁后，重新读取当前配置并对比。若 current config digest 发生漂移，抛出 `CatalogSourcesConfigConflictError`（add 命令根据调用分支核对）；若 proposed config digest 或 impact digest 发生漂移，抛出 Review stale 错误（`CatalogSourceReviewStaleError`）。系统返回相应 conflict/stale 回执并在写前停止，绝对不得在旧授权下继续提交，亦不得擅自重新构建计划继续执行。
- **Primary、Remove 与 Identity 变更确认边界**：
  - `source add --primary` 与 `source update --primary` 在主来源切换有受影响引用，或 inventory 检查不完整时，必须显式附加 `--yes` 确认；完整且无引用的切换不要求确认。
  - **公开 Remove 边界**：公开的 `source remove` 严禁直接删除 primary 来源或最后一个已配置来源。`replacementPrimarySourceId` 严格属于内部开发调用者（如 `aw dev source deactivate`）的专用通道，不是普通公开 remove 命令的允许参数。
  - **普通 Remove 确认**：普通 remove 在进入写锁后重新采集最新 impact，根据受影响引用或 unknown 影响决定确认；若存在受影响引用或 inventory 不完整且未传 `--yes`，抛出 `CatalogSourceImpactConfirmationRequiredError` 阻断。
  - **Identity 变更独立确认与 Stale 门禁**：来源 identity 变更（URL、path 或 subdir 变更）进入写锁后同样重采 impact 并绑定 `expectedImpactDigest`；若 impact digest 发生漂移则抛出 `CatalogSourceReviewStaleError` 停止；若未漂移，**identity 变更无条件要求显式传入 `--yes`（`CatalogSourceIdentityChangeConfirmationRequiredError`），即使本地 inventory 完整且为零引用也必须确认**。
- **尽力状态清理**：配置提交成功后，对 `catalog-state.json` 中遗留指针的清理为尽力（best-effort）执行；清理失败仅产生警告，绝不回滚已持久化的配置，且绝不删除 store 物理目录、已安装插件或 ownership 记录。

---

## 4. 来源影响评估与 Preflight Inventory

在执行可能影响已安装插件或配置引用的来源变更前，系统执行严格的影响评估：

### 4.1 Inventory 检查范围与未知保护

- **枚举范围**：检查范围覆盖 installation、config、intent、marketplace 以及 user、current project 和平台自身可枚举的历史 project 记录，不扫描未知 project 路径。
- **市场身份**：按[固定平台与 namespace](platforms.md#12-身份与物理实例)识别新旧 canonical 市场，并通过对应平台的市场配置、宿主登记与可见激活证据关联消费者；不能把未绑定的同名插件认作本来源。
- **用户配置文档上下文**：配置引用仅从唯一的用户配置文档根（`catalog-source-references.ts`）枚举；项目目录仅提供授权来源与安装上下文，不单独作为第二配置源。
- **Unknown 非零原则**：当清单或旧 manifest 因文件损坏或权限问题不可读时，标记 `inventoryComplete: false`，影响判定为 `unknown`。**严禁将 unknown 假定为零影响**，必须要求用户显式传入 `--yes` 确认。

### 4.2 Impact 计算规则与现有引用门禁

- 当 current 和 candidate manifest 均可用时，系统计算 added、removed、changed、newly incompatible 以及 dependency changed 插件。
- **现有引用过滤（Affected References）**：generation 模式仅将 removed、newly incompatible、dependency changed 插件及其传递 consumer 在现场的**现有引用**列为 affected 影响集合（`affectedReferences = references.filter(...)`）。若来源移除了某个插件，但本地 inventory 完整且没有任何现有安装或配置引用指向该插件，不触发影响确认；但若 inventory 不完整（unknown），仍须确认。
- 来源移除（remove）或来源 identity 变更使用该来源的全部引用作为影响集合。来源 identity 变化后，旧共享命令包只能凭 `pkg-id` 精确清理。随后安装新来源的同名插件时，同文字审批仍可能匹配。来源变更和同名安装的 Review 说明已检查范围及这种匹配关系。[命令权限](../../reference/managed-commands.md#skill-引用与宿主权限)

### 4.3 主来源切换机制（`primaryChange`）

- 来源配置变换从 current 与 proposed config 推导出 `primaryChange { fromSourceId, toSourceId }`。
- `primaryChange` 与 add、remove、identity change 或 generation mode 完全正交，使用统一的 inventory 与 impact digest。
- **影响范围限制**：primary change 仅影响无命名空间（legacy）的 owner/config/marketplace、canonical `aw` 注册及其 Codex/Claude consumer 和 installed evidence；namespaced lifecycle 产物不重新绑定。
- **不完整性传递**：若发生与 `fromSourceId` 或 `toSourceId` 相关的 inventory 读取错误，影响分析立即判定为不完整（`inventoryComplete: false`），视同 unknown 必须确认。
- **Schema 结构**：Catalog source impact 使用 schema v3，preflight inventory 使用 schema v2，source mutation 的领域回执保留 schema v6，CLI 将业务字段投影到统一结果 data。三者保留 `primaryChange`（无切换时为 `null`），严格脱敏，不公开绝对路径。

---

## 5. 同步机制与四种激活策略（Activation Policies）

来源同步是将 Candidate 转化为 Active 并持久化快照的核心通道。

### 5.1 探针与锁机制

- **Probe 阶段**：执行完整的 Transport Validation（核验快照目录结构、路径合法性、快照摘要、插件项 artifact/content 摘要、Marketplace 投影与 release metadata；**绝不解析未选插件的 bundle 内容，亦不是 Complete Validation**）。Probe 返回绑定 `sourceConfigFingerprint`、`sourceIdentity`、`logicalIdentity`、`ref`、`commit`、`version`、`channel`、`manifestDigest` 与 `snapshotDigest` 的 candidate evidence，清理临时 staging 目录，不取得写锁，不持久化 candidate，不写 store、Active 或 state。
- **Active 读窗口的校验复用**：一次只读查询、准备或锁内重检通过单一 `CatalogPreparationReadScope` 绑定来源读窗口，按消费面执行分级校验。安装/同步/状态查询以及 CLI `--apply` / `config apply` 执行完整 Transport 校验（`resolve`），按来源绑定复用同一次 Transport 校验及已核对的条目摘要，并在同一窗口内按需完整校验每个插件一次。纯配置读写（CLI `plugin config get` / `schema` / `set` / `unset` / `reset` 及引用上下文与纯保存/重置预检）和动态配置建议（`plugin config suggestions`）执行清单级 Active 校验（`resolveManifestOnly`，每次返回独立 manifest 副本且在途请求遇 `invalidateBundleReads()` 时不复用失效前条目）：仅核验来源控制态、store 目录、`metadata.json`、生成完成标记、`catalog-manifest.json` 摘要与能力兼容性，不扫描无关插件目录或核验无关插件 payload；配置相关的单个 `plugin.json` 按需校验安全路径（拒绝 symlink）、拒绝 UTF-8 BOM 与重复 JSON 键、核验 `entry.manifestDigest`（基于 schema v7 标准化 JSON 摘要；仅空白或键序变化由完整 Transport 检出）与 bundle schema，并在窗口内缓存标准化副本（每次返回独立副本）及其原始文件字节摘要。前向依赖沿权威 `plugin.manifest.dependencies` 做 BFS 仅读取依赖闭包（`schema`/`get`/`set`/`unset` 均核验完整传递闭包）；当目标插件具备被其他插件引用的能力（顶层对象数组字段或 `fragmentProviders`）时，反向消费者扫描按 `entry.manifestDigest` 逐个核验同源全部 `plugin.json`（窗口内至多一次，零目录遍历，任一同源 `plugin.json` 损坏即 fail-closed 报 `catalogGenerationMetadataInvalid`）。动态配置建议在准备与 `prepared.run()` 启动提供方脚本前均对提供方单包执行当期磁盘完整 bundle 校验（`artifactDigest`、`contentDigest`、`manifestDigest`、输入树与脚本常规文件，`run()` 强制绕过准备期缓存复核）。配置引用解析使用该次 Catalog 证据，不依赖宿主发现或清单的读窗口；完整条目/闭包校验可向配置读取供给 manifest 证据，清单级读取不替代完整条目校验。未绑定来源仍读取实际文件；不透明脚本（含配置建议脚本）执行后保留已绑定的来源元数据，但清空其文件摘要、条目、manifest、声明与 bundle 读取证据（失效关联的 store entry 在后续 `resolveManifestOnly` 时重新核验 `catalog-manifest.json`），后续受影响条目重新校验实际磁盘字节；独立写前、写后 mutation epoch 推进（含锁内 `belongsToLease` 失配重绑）及终态仍按各自边界重新绑定和核对。配置文档及所需引用 manifest 仍按当期证据读取。Transport 内部可有界并行读取互相独立的目录和文件，仍检查全部节点、当期文件内容和条目状态；快照摘要及摘要遍历发现的首个错误保持原确定性顺序，返回前等待本次已启动的读取结束。同一窗口内完整条目验证也可有界并行，重叠请求共用条目校验，保留当期文件清单和 runtime receipt 的检查。每次请求条目集合仍须校验该集合的完整依赖图与配置引用（已校验插件不代表新请求的依赖闭包成立）。不同来源别名、改变的 Active 绑定及未绑定的来源对象不沿用旧证据；跨命令、跨锁、候选激活后及独立写前检查重新读盘，不持久化校验缓存。
- **提交前与写间闭包复检**：`aw source sync` 等来源激活路径、生命周期命令以及 `--apply` / `config apply` 的入口与终态校验对整库执行完整 Transport 校验（检查快照布局、清单投影与全部插件完整性；与纯配置读写或 `suggestions` 无关的插件 payload 损坏由这些整库 Transport 路径检出）。在 Portable 输出暂存后提交前、锁内联合原生安装子组的执行入口，以及锁内写间复检及恢复执行路径（`recheckCatalogClosureForCommit` / `recheckPortableRecovery`）中，不使用准备期缓存，重新读取所需来源的配置、Active 指针、Store metadata 与生成标记，核验 Catalog manifest 摘要和能力兼容性，并仅对当前操作触及的目标插件及其传递依赖闭包执行当期磁盘文件、bundle/platform 投影、依赖图和配置引用复检（以及重新计算当前有效配置的 profile input digest；缺少 `CatalogOperationContext` 时 fail-closed 回退至完整校验）。来源绑定、插件或配置漂移拒绝提交（`reviewStale`），损坏同样拒绝提交；两者均清理本次 staging。与该操作无关的插件文件不在本次闭包复检范围内，但命令末尾 `status` 或下一次独立 Transport 校验仍会立即检出其损坏。
- **`source status --remote` 模式**：返回本次远端候选与影响，成功和失败都只读。移动 Git ref 与 Active 的提交、来源身份及配置绑定一致时，直接校验磁盘上的 Active 快照。若快照缺失、损坏或提交变化，则解包并完整校验远端候选。两条路径都在返回前清理临时材料，保留原有 Active 和最后一次同步记录。
- **复用 Active**：`aw source sync <id>` 自行获取短锁时，来源身份、配置指纹和请求 ref 均未变更的普通同步可在锁外核对 Store 元数据、生成标记和清单，供版本判断与影响预检使用。候选命中原 Active 时，在锁内完整扫描一次 Store，重新检查能力、影响和激活策略。清单证据不能代替这次实盘校验。候选变化时，提交前也要完整检查旧 Active。
- **Path 快照**：先扫描来源树。逻辑身份、清单摘要与快照摘要均匹配 Active 时，跳过暂存目录创建和复制。需要物化时，依次比对复制前的来源、暂存副本和复制后的来源，发现撕裂即清理暂存并拒绝激活。Git 与 Path 只对本次解析持有的私有暂存对象复用 Transport 校验。调试日志用 `catalog.transport.sourceScan`、`catalog.transport.stagingScan`、`catalog.transport.storeScan` 区分扫描位置，`catalog.closure.scan` 只计量提交前实际执行的闭包扫描。
- **普通 `sync` 提交流程**：
  所有涉及远端网络解析或大树源拷贝的来源制备与激活入口均在**未持有 `AW_HOME` 写锁**的状态下完成（类型层移除 `ActivateCatalogSourceOptions.token`，并在网络提供方调用前 fail-fast 断言当前进程未持锁）。当公开生命周期命令经 `withPreparedSources` 锁外制备并预审了新候选后，激活直接复用该内存持有的 `PreparedCatalogSourceCandidate` 进入发布与短锁提交，不再二次拉取远端或重拷源目录；若预审期间执行过任意不透明动态插件/命令脚本，短锁提交前必须在锁外对已暂存候选目录重跑一次 `validateCatalogSnapshotTransport` 核验完整性，校验失败立即中止并清理。普通内容寻址发布在锁外将快照写入 store；随后进入单一 `AW_HOME` mutation lock。在锁内先执行 source config 重新核验：重新读取 `catalog-sources.json` 确认来源仍存在（若缺失抛出 `catalogGenerationSourceMissing`），且 `sourceConfigFingerprint` 与 `sourceIdentity` 严格匹配候选证据（若不匹配抛出 `catalogGenerationIdentityMismatch`）；若调用方提供了 `expectedConfigDigest`，核对当前配置 digest（若漂移抛出 `catalogGenerationReviewStale`）。随后重新读取 expected Active 与必要 store evidence、重采 impact、执行共享 activation policy。在状态替换前（`beforeReplace`）再次核对 source config 拒绝漂移，确认无误后原子提交 `catalog-state.json` 中的 `Active` **和 `lastSync`**。同步失败时保持原 Active 不变。
- **损坏 Active 的处理**：入口检查已发现损坏时先精确修复，再同步当前候选。自持短锁内才发现同键复用的 Active 损坏时，先释放锁，在锁外物化观测到的精确候选并准备修复，再取得短锁复核来源、预期 Active、候选和影响。若其他写者已修复则直接复用。异键升级在锁内发现旧 Active 损坏时，保留现场并返回 `catalogReplaceDamagedRequired`，下次同步先修复再升级。无法重现旧内容时遵循下方显式替换策略。
- **损坏非 Active 条目的自动替换资格**：
  若候选 key 对应的旧非 Active store entry 已损坏，普通 sync 与生命周期激活会在短 `AW_HOME` mutation lock 内确认合法 state 没有任何 Active 引用后，安全 quarantine 并替换该条目，无需手动传入 repair flag；并发修复直接复用。若该 key 已成为 Active 或 state 损坏，系统立即 fail closed。此在锁内替换损坏条目属于明确例外，不是普通发布的通用步骤。

### 5.2 四种激活策略定义

系统严格实现四种互斥的激活策略，`source sync`、`plugin sync --refresh` 与 `dev source activate` 均共用该策略引擎：

| 策略标识 | 触发场景 | 核心校验与前置条件 | 失败恢复语义 |
| --- | --- | --- | --- |
| **`normal`（普通同步）** | 日常执行 `aw source sync <id>` | Git 来源严格要求更高 Catalog version（SemVer 递增）。**若 logical identity 与 snapshot digest 与当前 Active 完全一致，判定为正常 no-op，不切换现有 Active 快照；仅可刷新该提交已核实的 Git ref 绑定**。**严格拒绝相同 version 不同 digest 或较低 version**，且**严格拒绝 logical identity 发生任何变化**。Path 来源允许内容发生变化。若存在删除插件、新能力不兼容或依赖传递破坏的现有引用，需 `--yes`。 | 失败保持旧 Active 不变。 |
| **`explicitSourceChange`（显式来源切换）** | 来源配置发生变更（如切换 URL、分支或类型）后的首次同步 | 必须由 service 证明来源配置相对于 Active 所记录的 fingerprint / identity 发生了已核验的变化。允许合法的版本重置或内容调整。 | 失败保持旧 Active，提示重新同步。 |
| **`exactRepair`（精确修复）** | Active state 有效但物理 store 缺失或损坏 | Git 来源使用当前 transport 配置与 `Active.resolvedCommit` 拉取旧快照。必须在 `logicalIdentity`、`snapshotDigest`、`manifestDigest` 与 `resolvedCommit` 四项全部严格匹配时原地修复旧 key；来源配置不变。CLI 修复后继续执行当前候选的 normal sync。 | 旧 commit 不可取得或 Path 内容不是旧 key 时，返回 typed `replace-required`。只替换精确 key，失败还原目标，清理失败仅产生 warning。 |
| **`replaceDamaged`（替换损坏条目）** | 旧 commit 不可取得，或开发 Path 内容变更导致无法原地修复 | 必须显式传入 `--replace-damaged --yes` 授权。在短锁内重新绑定 expected Active、candidate 和 source config digest，确认旧 entry 确已损坏。仅跳过无法完成的旧版本比较；未经核验证明的 source config 变更严禁改变 logical identity。 | 失败保持原样，拒绝未经授权的身份迁移。 |

---

## 6. 本地开发源（Development Source）深度架构

面向插件开发者本地 Workspace 的直连机制：

- **`aw dev source activate`**：
  执行本地构建、complete 校验、注册 managed Path source 并执行同步。若影响现有引用或影响未知，必须显式传入 `--yes`。改变 managed Path source 的身份也必须确认，即使引用为空；确认后的公开结果仍保留 `confirmation.required=true` 和实际影响。
- **`aw dev source status`**：
  只读检查 snapshot、source/path 和 Active digest。Receipt v4 中的 `active.compatibility` 直接投影 generation status v2；无 Active 或无法判定时为 `null`；unsupported Active 使 dev status 处于 not ready 状态，结构损坏单独报告 typed `repair-required` 错误。
- **`aw dev source sync`**
  先确认唯一的受管 Path source 绑定当前 Workspace 的 `.aw/catalog`。缺失或过期快照需要构建和 complete 校验，当前快照可以复用。无效或外部快照由归属门禁拦截。候选快照摘要与受管配置绑定交给 generation service，后者在既有写锁下核验影响并原子提交 Active。健康 Active 已匹配摘要时跳过写入。刷新后只读观察 User 和当前 Project 的 intent，输出可单独执行的插件同步建议。intent 读取失败仅产生警告。
- **`aw dev source deactivate`**：
  停用受控来源，**绝对不删除 `.aw/catalog` 构建目录**。
  - 先对仍处于原 primary 状态的精确 managed Path source 执行 remove impact preflight，并核实 Workspace ownership。
  - 存在引用或 inventory 不完整时需要 `--yes`；通过 `--source-id` 进行恢复时无条件需要 `--yes`。
  - 进入 `AW_HOME` mutation lock 后重新核对 source、managed owner、replacement 与 impact，若发生漂移则在写入前返回 typed `stale`。
  - primary development source 的删除与 replacement primary 的切换通过单次 `catalog-sources.json` 原子替换提交；generation state 的清理在提交后尽力执行。
  - Receipt v4 必含脱敏 inventory v2 `impact`，若 preflight 无法完成则为 `null`，严禁公开绝对路径。系统不建立补偿事务，失败后可重新 sync 或重新执行 deactivate。

---

Catalog CI 复用 [Publication Journal v2 与原子推送](../../reference/catalog.md#publication-recovery)。干跑进入同一准备流程，隔离构建、生成并验证提交，或以临时验证工作树核对已有 Journal。正式模式把经验证的计划保存到版本目录后交给 apply。生成 GitHub 工作流由 `init-ci` 管理，验证工作流在 Git 根目录，插件命令在 Workspace 根目录执行。

## 7. Git 来源连接与安全模型

Git 来源连接保持非交互与确定性，杜绝悬挂阻塞与凭据泄漏：

### 7.1 探针与超时策略

完整解析显式 `refs/*` 时，直接浅拉取指定 ref 并在本地解析到 commit，一次成功的远端往返可处理 branch、annotated tag 和自定义 ref。短名先用定向 `ls-remote` 同时匹配 branch、tag 与 peeled tag，发现歧义即停止。显式同步与远端状态查询执行固定 SHA 时总是访问远端。服务端明确不支持 shallow 时，完整 ref 或固定 SHA 可回退一次普通 fetch；其他失败（包括认证、超时及进程清理未确认）不因此重试。新鲜度探针先探测移动 ref，不在这一步下载对象；固定 SHA 返回 fixed 状态。需要完整验证时仍走远端解析。

对经 Git URL 重写后仍指向本机仓库或 Git bundle 文件路径的完整 ref，读取其对象格式，以便首次拉取即可接收 SHA-256 对象。未知格式的完整 ref 先按 SHA-1 拉取。Git 普通退出失败且已确认完成进程清理时（例如静态 HTTPS 读取打包的 SHA-256 对象时报 `SHA1 mismatch`），最多额外进行一次精确 ref 的定向 `ls-remote`。只有确认 SHA-256 才按该格式重试一次；认证失败、明确缺少 ref、超时或进程清理未确认不触发探测。已知的 shallow 能力限制继续生效。成功的 SHA-1 直连路径不增加远端探测。

Git bundle 的带注释标签可能只公布 tag 对象，不能把它当成 commit。完整拉取证明该对象可解引用为 commit 后，Active 对该来源和请求 ref 另外记录对象 ID。再次观测到相同对象可复用已验证的 commit；未记录的旧 Active 或对象变化时重新解析。健康 Active 的同一已证实绑定允许远端状态和 freshness 探针只读取 ref，不下载对象。

自持短锁的 `aw source sync <id>` 在锁外完成网络操作。已有匹配 Active 的字面全限定 ref 可先做一次定向远端 `ls-remote`，与后续 fetch 使用同一隔离 Git 目录和 URL 重写、协议校验上下文。本地 `ls-remote --get-url` 仅用于核对重写结果。命中同一提交且 Store 完好时省去裸仓初始化、抓取、解包和发布。需要物化时按观测的对象 ID 抓取，避免移动 ref 改变已审阅的候选。同 commit 切换 channel 会更新实际请求的 ref。

首次同步、固定 SHA、已知 SHA-256 仓库、已验证的带注释标签和本地 bundle 沿用直接抓取或 bundle 头解析流程。全仓所有公开与内部来源拉取/激活入口均在锁外执行网络操作，`aw plugin sync --refresh` 对已有健康 Active 的字面全限定 ref 与 Path 来源同样走延迟观测短路（命中无变更时零 fetch / 零源拷贝）。

- **超时配置值域**：`AW_CATALOG_REMOTE_TIMEOUT_MS` 只接受 `0` 或 `100..300000`（毫秒）。
  - full resolve 默认超时为 180000 ms。
  - ref probe 默认超时为该值与 30000 ms 的较小值。
  - 设置为 `0` 表示无 deadline。
- **Deadline 共享机制**：
  单次 ref probe 内的各子命令共享 probe deadline；单次 full resolve 内的命令共享 full resolve deadline。probe 之后继续执行 full resolve 时，系统重新建立独立的 full deadline。

### 7.2 环境隔离与凭据脱敏

- **环境变量清理**：
  消费端在执行 Git 命令前，显式清理危险的环境变量：`GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_OBJECT_DIRECTORY`、`GIT_ALTERNATE_OBJECT_DIRECTORIES` 等，防止仓库逃逸与污染。
- **凭据保留与拒绝**：
  消费端保留用户的 SSH agent、credential helper、自定义 SSH 配置、proxy 和 `insteadOf`。
  **严禁在 Git URL 中包含明文凭据**，遇到含凭据的 URL 立即阻断。AW 自身不持久化存储任何 Git 凭据。
- **诊断脱敏**：所有诊断日志、错误消息与 receipt 对 Git URL 敏感信息、query 参数与 private hash 进行强制脱敏与截断。

---

## 8. 快照缓存清理（Store Prune）完整算法与回执合同

`cache prune` 是显式的人工运维与故障恢复命令，**绝不引入后台无条件自动 GC**：

### 8.1 命令接口与授权互斥

```bash
aw cache status [--json]
aw cache prune [--dry-run] [--yes] [--json]
```

- `status` 与默认的 `prune`（或显式 `--dry-run`）为**严格只读检查**，不获取写锁。
- `--dry-run` 与 `--yes` 严格互斥，只有显式传入 `--yes` 时才执行真实删除。
- 实际 prune 运行在现有单一 `AW_HOME` mutation lock 保护下。

### 8.2 首次全量检查 Fail Closed 规则与单项错误隔离

在首次删除前，必须在锁内完成合法 `catalog-sources.json`、合法 `catalog-state.json` 以及 store 根目录的完整读取与核验：
- **首次全量读取失败**：若 source config、generation state 或 store 根读取损坏，系统立即 **fail closed**，绝对不删除任何内容。
- **单项检验错误隔离**：初始 inspection 的单项错误不等于全量读取失败。实际 prune 仍可处理其它独立且已安全确认的可回收项；inspection error 与 delete error 都投影到顶层 `diagnostics`，有效部分结果保留在 data，返回 `status: 'partial'`。
- **Status 与 Dry-Run 结果回执规范**：
  - `aw cache status` 遇到单项 inspection error 时返回 partial 并保留已查出的 `entries`、`totals`（包括 `reclaimableEntries` 与 `reclaimableBytes`）以及脱敏的 `errors`；完整取得且无阻断的检查返回 success，诊断按稳定 code 提供。
  - `aw cache prune --dry-run`（及实际 prune）遇到 inspection 不完整时，返回 `status: 'partial'`，保留已完成检查的结果：包含 `entries`、`deleted`、`retained`、`errors` 以及 data 内的 `reclaimableBytes` 与 `deletedBytes`（prune 不包含 `totals` 汇总对象）。

### 8.3 保护与保留规则体系

```text
Store Item 状态与保留期限：
  ├── Active 快照（有效配置来源引用）      ──> 永久保护，严禁删除
  ├── Orphan Active（已删除来源引用）       ──> 保留 30 天
  ├── 非 Active 正式条目                   ──> 整安全树最新 mtime > 30 天可回收
  ├── .staging-* 与 .replacement-* 临时目录 ──> 最新 mtime > 24 小时可回收
  ├── .quarantine-* 隔离目录              ──> 最新 mtime > 24 小时 + 对应正式条目健康完整
  └── .delete-<uuid>.tmp 删除声明         ──> 弱状态，普通目录且最新 mtime > 24 小时可重试
```

1. **Active 绝对保护**：
   只有当前有效 `catalog-sources.json` 中配置的来源所对应的 Active snapshot 受到保护，绝对不可删除。
2. **Orphan Active 降级**：
   已从配置中删除但 `catalog-state.json` 中仍有指针的来源，其快照标记为 `orphan`，按普通 inactive 条目保留 30 天。若同一个 store key 同时被有效来源与 orphan 来源引用，`active` 优先级更高，继续受永久保护。
   schema v2 的每个 inspection entry 必含 `generationReference: active | orphan | none`。
3. **正式非 Active 条目**：
   通过完整 store 校验的非 Active 正式 entry，只有在**整棵安全目录树的最新 mtime 超过 30 天**时方可回收。
4. **临时暂存与隔离条目**：
   - 严格命名的 `.staging-*` 与 `.replacement-*` 在超过 24 小时后可回收。
   - 严格命名的 `.quarantine-*` 目录：除超过 24 小时外，必须能够从自身 metadata 确定其 canonical key，且对应正式 entry 必须存在并通过完整验证，方准许删除。
5. **残留与未知节点绝对保留**：
   任何符号链接（symlink）、unsafe 节点、未识别节点、严格布局规范之外的文件、读取失败或校验失败项，一律 fail closed 保留。外层 `catalog-store/` 与 `<logicalIdentity>/` 目录扫描忽略非符号链接的跨 OS 元数据普通文件（既不误报为 foreign，也不在 prune 中删除），而同名符号链接、目录以及删除前物理树安全核验（`inspectTree`）仍按 fail closed 规则处理。
6. **可回收字节核算**：
   可回收 bytes 仅累计安全的普通文件；inspection 不完整时计算为 `unknown`，严禁当零处理。

### 8.4 两阶段安全 Claim 与逐项删除算法

对初次判定为可回收的每个条目，执行严格的两阶段删除协议：

1. **逐项重验（Recheck）**：
   在实际删除前，重新核验当前节点身份、类型、store key/metadata identity、Active 引用以及 retention evidence。若证据漂移或重命名失败，保留该项并报告 `staleBeforeDelete`。
2. **原子 Rename 为 Claim**：
   重新确认通过后，将该精确节点原子重命名（rename）为同一安全 identity 父目录下的唯一 `.delete-<uuid>.tmp` claim 目录，并将 claim 根 mtime 设置为本次 claim 时间。若 mtime 更新失败，安全恢复原路径并报告 `staleBeforeDelete`。
3. **核实并递归删除 Claim**：
   只有当 claim 目录与已确认的节点和父目录身份完全匹配时，才递归删除该 claim。
4. **部分失败与收敛保证**：
   - 单项 claim 删除失败后，继续处理其他已安全分类项。
   - 重新检查后，让 `entries`、`retained` 与 `errors` 使用实际 claim 的相对 store key、`deleteClaim` category 以及当前 retention 状态；若 claim 已不存在，按删除成功处理。
   - 失败的 claim 保留为严格命名的弱 residue，其安全普通目录树在超过 24 小时后可由后续的 prune 命令再次重试清理。
5. **状态与 Receipt 规范**：
   - prune **绝对不修改** `catalog-state.json`。
   - 公开 schema v2 使用统一的应用级错误分类：明确的应用 code 保留，底层操作系统 errno 不作为公开 code，store 根读取失败统一为 `catalogStoreInspectionFailed`。
   - Receipt 仅包含相对 store key 和脱敏原因，严禁包含 `AW_HOME` 绝对路径。
   - 被删除的非 Active 弱快照可随时通过 `aw source sync` 重新拉取重建。
