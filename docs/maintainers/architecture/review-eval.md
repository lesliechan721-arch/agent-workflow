# Review 与 Eval 架构说明

本文件面向仓库维护者，阐明只读 Review 取证管线、快照隔离、以及 Eval 评测引擎的内部调用链、组件交互、进程观察机制与测试架构。面向外部开发者与自动化审计者的机器数据合同（`EvalSpec v1`、`EvalAudit v1`、`EvalResult v2`、`aw-source-binding.json` schema 2 等）参见公开精确合同 [Review 取证与 Eval 评估合同](../../reference/review-and-eval.md)。各插件专属评测用例由拥有该能力或 runner 的插件维护。

---

## 1. 架构定位与单一事实源分工

Review 与 Eval 子系统在架构设计上严格执行**外部公开合同**与**内部实现机制**的分层解耦：

- **公开机器与协议合同**：统一归属于公开合同 [Review 取证与 Eval 评估合同](../../reference/review-and-eval.md)。包括：
  - `aw dev review inspect` 的取证参数、回执结构与状态码；
  - `aw dev review prepare` 的安全目录约束与退出状态码；
  - `aw-source-binding.json` schema 2 的完整字段、版本门禁与弱证据定位；
  - `EvalSpec v1`、`EvalAudit v1` 与 `EvalResult v2` 的模式枚举与不承诺清理保证；
  - 外部 `custom-process` 与 `codex-workflow`（含 `instruction-v2`）的通信协议。
  **本架构文件不重复声明上述公开 schema 全表，统一引用公开合同**。
- **内部实现与控制流**：本文件专注于解释 CLI 与 Eval 引擎的内部组织、快照隔离机制、进程生命周期监控与弱状态恢复策略。

---

<a id="1-只读-review-取证管线架构"></a>
## 2. 只读 Review 取证管线内部实现

Review 取证管线负责在不产生副作用的前提下，为插件质量与安全提供确定性的现场证据。

<a id="11-静态检查与隔离设计"></a>
### 2.1 取证器内部架构（`commands/review-inspection.ts`）

`aw dev review inspect` 内部执行流程如下：

```mermaid
flowchart TD
    A["解析输入目标 (Target: Skill / Plugin / Catalog)"] --> B["探测 Catalog Snapshot (若存在)"]
    B --> C["筛选目标包含的 Skills 集合"]
    C --> D["读取已声明或显式传入的物化回执 (Materialization / Binding)"]
    D --> E["校验 Source Binding v2 匹配性 (核对 Workspace / Profile / Artifacts)"]
    E --> F["组装并返回 ReviewInspectionNavigationReceipt (Schema 2)"]
```

1. **纯只读实现保证**：实现位于 `packages/cli/src/commands/review-inspection.ts`。取证逻辑仅读取文件系统元数据、源码文本、Catalog 快照与指定的物化回执，**绝对不调用任何带有副作用的构建器或 renderer，不加载外部大模型，不发起网络请求**。
2. **事实与缺口模型（Fact & Gap）**：若依赖或物化现场缺失，内部取证器不进行猜测，而是直接输出已知源码事实并将缺失部分记录在 `issues` 数组中，标记为证据缺口（evidence gap）。取证操作仍正常退出 0，由上层审阅者或工具做出判断。
3. **歧义防护**：当发现多个候选物化产物具有相同输入选择但 digest 不一致时，抛出 `ReviewInspectionInputError` 并退出码 2，杜绝不一致证据混入审阅流程。

### 2.2 准备器内部架构（`commands/review-preparation.ts`）

当本地缺少物化产物时，`aw dev review prepare` 负责在完全隔离的环境中生成审核副本：

1. **物理路径安全校验**：通过 `resolvePhysicalPath` 解析物理真实路径，检查路径链上的每个祖先节点；若发现任何符号链接（symlink），立即抛出 `unsafeOutput` 错误并退出码 2。
2. **临时环境隔离**：通过 `createIsolatedSkillEnv` 为被测插件构建临时的、由 AW 托管的 `HOME` 与工作目录，确保配置仅由平台 manifest defaults 与传入的 `--config <file>`（注意 Review 使用 `--config`，而非 `--config-file`）决定，**绝不读取用户本地真实配置 Store**。
3. **构建与物化执行**：调用 `prepareSkillPluginBundle`，在 staging 生成 bundle，随后复用 `preparePlatformComponents`、命令 producer 收束与固定 adapter project。作者入口使用固定 profile 的确定性平台能力，无需本机客户端。标准映射及跨类别前提按该 profile 判定；实际会话执行证据另行取得。准备失败和合法空集合分别处理。[交付映射与能力要求](../../reference/plugin-runtime.md#33-平台能力与具体要求)
4. **生成 Source Binding v2**：调用 `writeAwSourceBinding`，在审核输出根目录下写入 `aw-source-binding.json`（schema 2），精确绑定 Workspace 身份、Profile 输入（Review profile 的 `id` 规范化为 `${platform}-${scope}` 如 `codex-user`）和生成的所有产物摘要。绑定同时保存完整组件集合、能力、资源与投影的准备摘要。inspect 只重算来源/profile/config 并校验产物，不重新运行脚本。
5. **原子提交通知**：全部产物和绑定校验通过后，原子移动至目标 `--out` 目录；若准备失败，仅清理内部 staging 目录，保留已产生的错误日志。后续 inspect 通过原源目标结合 `--materialization <new-dir>/aw-source-binding.json` 进行闭环核验。

<a id="12-快照复用与锁内执行隔离"></a>
### 2.3 快照复用与锁内执行隔离机制

在 CLI 与 TUI 的 Review 流程中，状态快照严格区分预览与执行两阶段：

- **预览阶段（Preview Session）**：按 Marketplace 复用 operation-local exact/neutral list snapshot，只创建并清理一个独立的 neutral 临时 cwd。
- **执行阶段（Locked Execution Session）**：
  - 预览快照**严禁跨入锁内执行阶段复用**。
  - 锁内执行启动时捕获 pre-snapshot。
  - 全部 native registration 与 activation 修改完成后，每个发生了实际变更的 marketplace 仅捕获一代 post-snapshot，供该市场下所有 target 的后置校验复用。无实际变更（no-op）时不捕获 post-snapshot。

---

<a id="2-eval-评测引擎内部数据流"></a>
## 3. Eval 评测引擎内部架构与组件调用链

评测子系统的权威归属为 npm 包 `@lesliechan721/agent-skill-eval`，执行入口为 `aw-skill-eval`。

<a id="21-阶段流转与不可变绑定"></a>
### 3.1 三阶段生命周期与不可变绑定

```mermaid
flowchart TD
    subgraph 阶段 1: 准备 (Prepare - CLI 调度)
        A["Skill evals/manifest.json"] --> B["aw dev eval prepare"]
        B --> C["EvalSpec v1 (物化工作区与用例集)"]
    end
    subgraph 阶段 2: 审计 (Audit - 独立审核)
        C --> D["独立 Auditor 审核"]
        D --> E["EvalAudit v1 (状态必须为 pass)"]
    end
    subgraph 阶段 3: 执行 (Run - Eval Engine 拥有)
        C & E --> F["aw-skill-eval run"]
        F --> G["EvalResult v2 (记录耗时、得分与进程证据)"]
    end
```

- **阶段 1：准备（Prepare）**：
  CLI 通过 Catalog Workspace 解析规范插件，按所选 plugin、Skill、suite 和 profile 生成 `EvalSpec v1`。内置 suite backend 仅支持 `codex` 平台（其他平台需显式 `custom-process`）；若 profile 包含任何声明为敏感（`sensitive: true`）的配置字段，`assertNoSensitiveProfileConfig` 立即抛错拒绝，绝不进行静默自动剥离。随后计算被测工作区（移除被测 Skill 后）的完整指纹，并在临时 staging 校验后原子发布。
- **阶段 2：审计（Audit）**：
  由独立的 Auditor 模块或安全工具执行。核对 Spec 的工作区摘要、提供者摘要（`calculated.providerDigest`）与测试用例，校验通过后签发 `EvalAudit v1` 授权文档（状态必须为 `pass` 且无 `blocked` case）。
- **阶段 3：执行（Run）**：
  `aw-skill-eval run` 接收 Spec 与 Audit，通过机器校验门禁核对 Spec 与 Audit 在 workspace、provider、target 及 case 集合上的精确摘要绑定一致性，执行环境预检后启动 Provider，并在运行结束时持久化 `EvalResult v2`。**注意：EvalAudit 是基于机器校验的输入与准入门禁，产品绝不提供公钥数字签名或防篡改存储保证**。

### 3.2 内部 Provider 架构与调度

Eval 引擎通过内部 Provider 注册表调度不同的执行后端：
- **`codex-trigger`**：负责单次单轮的动作触发与轻量级响应评测。
- **`codex-conversation`**：负责交互式会话评测。内部维护根线程 ID，仅以根线程事件推进生命周期，子线程仅记录于 trace 中；fixture 使用 `environment.pathPrepend`；通过 `workspace_valid: true` 执行公开 preflight；异常结果由 Auditor 在全新上下文中安排独立 result-triage。
- **`custom-process`**：外部协作式进程适配器。引擎通过轮询或信号监控其进程组，要求其完整保留 `AW_AGENT_SKILL_EVAL_PROCESS_MARKER`，绝不脱离初始进程组。
- **`codex-workflow`**：对象级工作流执行器。仅接受 `prepare` 与 `grade` 两个固定 phase；默认 transport 为 `app-server`，`instruction-v2` transport 绝对不支持隐藏交互与 `setupPrompt`；独立 grader 产生额外真实模型费用与调用；`hostRoleAdoption` 恒保持为 `'unknown'`；缺失 trace 证据时 checks 强制为 `'unknown'`，且必需 check 缺失或 unknown 时 Engine 坚决拒绝通过。完整公开合同参见[Review 取证与 Eval 评估合同](../../reference/review-and-eval.md#7-外部-providerworkflow-与-conversation-公开协议)。

---

<a id="3-评测进程树监控与收容边界"></a>
## 4. 进程生命周期监控与收尾实现

真实 Agent 评测涉及大模型与外部工具调用，必须具备可靠的进程生命周期控制：

<a id="31-macos--linux-标记采样与收尾"></a><a id="33-失败证据保留"></a>
### 4.1 POSIX 进程监控实现（`eval-process-management.ts`）

在 macOS 与 Linux 环境下，评测进程监控逻辑由 `packages/agent-skill-eval/src/eval-process-management.ts` 与 `process-tree.ts` 实现：

- **实现职责分工**：
  - `eval-process-management.ts`：负责执行运行前置预检（Codex permission profile、macOS keychain、进程树检查可用性与 Windows Job helper 准备），并返回受管元数据（`processManagement`）；
  - `process-tree.ts` 作为薄公共门面，由 5 个严格无环内部模块组成：`process-tree-types.ts`（公开/内部类型、超时常量与 Windows 表纯辅助）← `process-tree-posix-query.ts`（POSIX `ps` 统一附 `LC_ALL=C` 查询解析、Darwin marker 确认与 Linux `/proc` 桥接）← `process-tree-posix-reconcile.ts`（单观测器快照调和、不可读 PID 复查、Linux `ps` 退出占位独立二次确认与诊断生成）← `process-tree-posix-sampler.ts`（共享采样器注册表、独立解耦的 250ms `identityTimer` 与 1,000ms `markerTimer` 双定时调度、订阅者交付队列与 lease 管理）← `process-tree-termination.ts`（即时快照、Windows `taskkill` 与 POSIX 信号/进程组终态确认）；
  - 进程生命周期、信号分发与直接子进程收尾的实际执行入口由各 Provider 运行时组件（`process.ts`、`custom-process.ts`、`codex-eval-process-tree.ts`）负责。
- Linux 原生 CLI 和插件脚本的默认按需观察从 `/proc` 直接取得进程表。每一轮枚举可见 PID，通过同一进程目录的文件描述符读 `stat → environ → stat`，核对启动 ticks、环境区间和完整字节数，再匹配 NUL 分隔的精确环境项。扫描覆盖已脱离原组但持有本次标记的进程。进程正被回收时，内核的 `stat` 可能同时返回父 PID 为 0、进程组和会话 ID 为 -1、线程数为 0。读到这组值时，在原截止内对同一已打开的 PID 目录最多再读一次。若内核确认该进程已消失，沿用当前阶段的消失处理。若进程仍可见，须取得相同启动时间及完整身份才能继续。该记录持续缺少身份、启动时间变化、全表超过字节上限或缺少观察器自身身份时，扫描保留失败并报告固定错误码。读数不完整或区间发生变化时记录不可读，按当轮截止复核。收尾阶段每次重新采样，复查时以最新完整表重新核对全部 PID 和组成员。相关进程的标记持续不可读时保留首个失败和最近清理阶段的查询记录，该读数不能授权逐 PID 或整组信号。同轮独立核实的其他标记成员仍按 PID 清理并复查。
- 在 Linux 上，资格工具为每条公开 AW 命令单独取得 procfs 检查租约，预检哨兵的启动身份和标记，再分别轮询身份与标记。每张完整标记表均检查同一张表能确认的后代，包括自建进程组的子进程。相关活进程的可读负标记立即记为失败。复查时已退出或成为僵尸的原候选可以从本次不可读判定中排除。复查表也可能首次读到另一个短命子进程，或读到首表中标记正常、此时已不可读的子进程。若复查表里的相关进程仍不可读，观察器按下文核对 PID 和启动身份。复查中遇到同一 PID 的新启动身份，须由后续独立扫描确认其标记后才能按 PID 清理。已证实原组长被替换后，原组号不再提供清理权限。
- 清理开始时先查新表。如果要求后代在命令正常结束前退出，就记录该表已证实的活后代。若运行期查询和收尾重叠，在同一阶段的剩余时间内取得较晚的标记表，按表中当前仍能核实的进程发送信号。查询、归属或标记失败时保留诊断。外部合作式 Provider 和显式命令后端继续各自的观察方式。
- **内部显式收尾条件**：`requireDescendantsExitedBeforeCompletion` 独立于共享进程组要求。显式请求该条件时，即使后代最后已被清理，正常完成时仍存活的已归属后代也使请求失败；root 和 zombie 不算活后代。此内部选项不改变 custom-process 必须共享初始组的公开协议。公开 AW 兼容性探针使用独立组观察的边界见 [CI 无认证资格](../ci.md#6-无认证-native-客户端资格)。
  终止开始、升级信号及最终核验均立即发起本阶段的新查询，不复用边界前启动的共享查询作为完成或清理事实。marker 模式的身份表、匹配和不可读集合来自同一次查询，但不构成内核原子快照。在 marker 不可读的补证路径，Linux 仅在运行期 `observation` 的一次 marker 复查后，共用一次新身份查询。外部 Provider 核对原表与复查表中同一启动身份的不可读候选。身份表须完整可解析，且观察器或哨兵的启动身份须有效。原 PID 已消失时可排除该次不可读。外部 Provider 遇到同一身份仍在时，沿用标记检查的失败结果。

  对采用共享 `ps` 采样器的租约，预检成功前已启动且仍在途的 marker 查询不作为新租约的观察证据：新哨兵可能尚未创建。仅该新观察器在原始首次查询预算内启动独立 marker 读取并验证自己的哨兵；旧查询仍正常投递给原订阅者。预检成功后启动的共享查询继续复用；若本观察器的独立首张标记表尚未处理，随后启动的共享 identity 或 marker delivery 在该观察器自己的投递队列中先等待首表，按原查询顺序及原绝对截止处理，以保留同一启动身份随后的真实离组与 marker 违规；其他订阅者可立即处理并继续采样，不被晚到观察器的独立首读阻塞。常规采样间隔从物理查询返回时计算，不把慢查询后的剩余间隔降为零；查询原始起点及确认截止保持。共享查询保存本轮各订阅者的 delivery 完成结果；首次观察及终止只等待本观察器适用的 delivery（包括终止前排队的自身投递），不等待被排除的旧查询或其他订阅者的独立首读/复查。共享 marker 查询已返回并确定投递对象后，新加入的观察器执行自己的首次 marker 读取；已返回的共享 identity 表和查询失败则显式投递给新订阅者，不能把缺少该订阅者的 delivery 当成核验成功。新读取失败仍锁存，不能由后续清理成功覆盖。

  Linux `ps` 的周期 identity delivery 和 marker delivery（原表及复查表）另处理[公开协议中的退出占位身份](../../reference/review-and-eval.md#provider-process-contract)。同次 delivery 的相关候选共用一次限定的新完整身份查询；marker 复查后的身份补证已取得该查询时复用，原始查询的绝对截止不变。先锁存已证实的有效离组；marker 复查包括原表及复查表实际正标记的启动身份，不把无标记的替换身份或复查行加入清理授权。首次 root 占位行也须补证，不能据此建立组归属。补证仍计入对应的 identityInFlight 或 markerInFlight。终止开始时冻结该观察器已在途的 delivery 集合，在本阶段预算内等待其结论；共享采样器可继续为其他观察器服务，但不会向该观察器投递随后启动的查询。不会将旧表改写为完成证据或改变 marker/信号合同。

  通过独立 procfs 租约运行的公开 AW 资格命令还会处理一种情况。第二张完整标记表发现相关进程不可读，随后独立的身份查询确认相同 PID 和启动时间仍在。若在本轮的 2 秒预算内还能等待并查询，观察器等待 50 毫秒，再读取这些候选、观察器和哨兵，并核对 procfs 可见性及哨兵归属。若该 PID 已消失，或局部标记扫描在相同启动身份读到僵尸状态，可结束该进程的本次不可读检查。同一活进程重新读到匹配标记时，观察器保留该身份，后续仍会检查它的归属。启动身份已替换、存活且明确缺标记、持续不可读或租约核对失败时保留故障。局部取样只说明本次读取的进程，各清理阶段依然从新的完整表核实归属和发送信号。该查询使用 `min(markerScanStartedAt + 2000, callerDeadline)` 的剩余预算，查询前及解析后检查同一截止，不增加宽限。可选诊断回调只传有限 PID/启动身份、阶段、毫秒查询时间与 `absent | present | unknown`，异常不改变门禁，成功事件不进入失败诊断首尾队列。终止开始时，已在途的 identity/marker delivery 与新查询并行完成；在阶段预算内，观察器保持活动以保留旧 delivery 中的运行期违规，完成或超时后停止。旧活表仅能用于运行期观察，不能单独证明完成时后代仍活。macOS 预检及运行期观察的首次查询最多 5 秒。运行期相关进程的标记不可读时，第二张完整进程表可使用最多 5 秒。若还需启动字符串与身份补证，两项合用最多 2 秒。每一步都以首次查询开始后 7 秒与调用方截止中更早的时刻为限。Linux 各步共用 2 秒。终止阶段的等待、新查询、一次 marker 复查及 macOS 启动字符串补证仍共用本阶段2秒绝对预算，超时不退回旧表、不取消或缩短其他观察器的共享查询；外层清理截止保持不变。
- **公共协议与收敛链接**：
  面向外部 Provider 与运行期的完整协议规范（包含原生 Codex 进程树监控、`custom-process` 协作式协议硬约束、Marker 检查三值语义、单次复查、僵尸豁免、Fail-closed 保护、以及 `--allow-unmanaged-processes` 直接子进程收尾与 `descendantCleanupGuaranteed: false` 边界）统一收敛于[Review 取证与 Eval 评估合同 §7.1 内置 Provider 与 custom-process 外部协议](../../reference/review-and-eval.md#provider-process-contract)。
- **失败证据保留实现**：
  `ProviderProcessCleanupError.processTreeDiagnostics` 保留 verified-observed 首次与末次观察器诊断，最多两项；只含既有 PID、启动身份、进程状态和 marker 匹配元数据，不含命令、环境或 marker 值。清理错误重包装及随后 lease 释放失败时仍保留这些诊断，不能由其存在推定清理成功。POSIX 诊断另列当前 lease 哨兵的 PID、已知／本次启动身份、是否在同次快照中、身份是否匹配和三值 marker 匹配。查询未取得快照时保留 null；哨兵不混入 root／后代列表，不新增查询、信号或成功条件。缺行、身份变化与 marker 缺失可独立定位，仍按原门禁失败。
  完成前活后代失败使用触发时的 `termination-start` 快照，并列出实际匹配的活后代 PID。离组失败若由身份扫描触发，保存该次身份表中的 PID、PPID、PGID、启动时间和状态；该表未同时验证 marker，因此 `markerMatches` 和 `markerLookupSucceeded` 保持 `null`，不补用较早的 marker 扫描。随后空清理快照不能覆盖首次失败。
  运行或清理失败时在 `outputDir` 中安全持久化脱敏证据（`provider-evidence.json` 与 `provider-trace.json`）并清理符号链接的具体实现与脱敏边界，统一收敛于[Review 取证与 Eval 评估合同 §6.4 失败证据保留与 outputDir 安全清理](../../reference/review-and-eval.md#64-失败证据保留与-outputdir-安全清理)。

<a id="32-windows-原生-job-隔离"></a>
### 4.2 Windows 原生 Job 隔离机制

在 Windows 环境下，由于缺乏可靠的用户态进程树清理能力，引擎强制依赖专用的 Windows 原生辅助程序：

- **Helper 动态加载**：
  - 引擎在启动模型或创建 run 输出前，通过 `prepareWindowsJobHelper` 从自身已安装的可选依赖中解析并定位 `aw-windows-job.exe`；
  - 若依赖缺失，立即抛出错误并安全停止，绝不回退至仅依靠 PPID 观察的伪受管模式。
- **挂起启动与 Job 绑定**：
  - Helper 先以挂起（suspended）状态启动 root 进程；
  - 将 root 进程成功加入配置有 `KILL_ON_JOB_CLOSE` 标志的 Windows Job 对象后，方才恢复子进程执行；
  - 无论父进程正常退出、超时中断或异常崩溃，Windows 内核自动强行终止 Job 内所有后代进程。
- **审计与清空确认**：
  - 停止后 Helper 通过 Windows Job accounting 接口确认 Job 内进程计数归零。

### 4.3 Git 凭据与临时 HOME 隔离机制

- 引擎为评测进程创建专有的临时 `HOME` 与环境上下文，**显式不继承宿主的 Git credential helper**；
- 评测中所有组件（conversation、trigger、workflow、custom process）均被注入配置，禁用 Git system config 与终端交互式认证提示（`GIT_TERMINAL_PROMPT=0`），彻底防止触发 macOS SecurityAgent 弹窗或泄露开发者私有凭据。

---

## 5. 弱状态与恢复策略

评测与审阅涉及的中间产物与输出在架构上统一归类为**弱状态**：

- **Spec 与 Run 输出的弱状态属性**：
  - `EvalSpec` 目录、物化产物以及每次运行输出（`outputDir`）均属于**可删除、可重建的弱状态**；
  - 若准备或执行中途发生网络断开、超时中断或异常崩溃，恢复策略非常明确：**直接删除不完整的临时输出，重新执行 `prepare`、`audit` 与 `run`**；
  - 评测引擎**绝不维护 batch checkpoint ledger，也不承诺自动重试**，以保持架构的精简与状态的确定性。
- **辅助诊断命令的内部触发条件**：
  - `aw dev eval check --json`：仅在首次安装升级、用户显式请求环境诊断、或模型启动后的 run 失败时调用；
  - `aw-skill-eval inspect-result`：仅在异常结果需要按 case、attempt 与 variant 分组深度排查时使用；
  - 正常的评测成功流程（clean success）在结果交付后直接结束，不触发任何额外的模型调用或诊断分析。
