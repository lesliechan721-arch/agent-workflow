# 平台边界与平台策略

本主题定义客户端发现、固定原生路由、物理部署、能力依据和平台安全边界。作者字段见[Manifest](../../reference/manifest-and-config.md)，动态组件见[运行时](../../reference/plugin-runtime.md)，维护编排见[生命周期](lifecycle.md)。Windows 辅助工具的执行与交付规则在本主题后半部分。

## 1. 客户端与可用性

target 为 codex、claude、antigravity、opencode、pi、copilot、grok、generic。具体 Agent 使用原生包或原生扩展，必要宿主资源由 AW 明确托管；generic 管理通用 Skills，并可绑定共享的 AW 托管命令包。Native 失败不改走散文件安装。

七个原生目标在 User 和 Project 范围按标准映射处理 Skill、Agent、MCP、Hook 和 Instruction。V3 能力输入由平台协议、AW 标准写入器和已确认宿主限制决定；所有类别及跨类别要求使用同一份二态能力真值。OpenCode 不交付 Agent；generic 在宿主组件维度仅交付 Skill（共享托管命令包独立发布）。现场入口可用性与真实宿主运行取证分别保留；历史取证不进入生产能力输入。作者输入和映射字段见[运行时合同](../../reference/plugin-runtime.md#33-平台能力与具体要求)，结果与恢复见[生命周期](lifecycle.md#平台执行入口与结果)。

各命令共用同一只读发现与 adapter 注册表。可用性分为 available、missing、unsupported、unknown、notApplicable（仅 generic）。它与用户选择、插件能力、实际安装、登录和模型可用性分开。同名可执行文件或配置目录不能证明身份；probe 有时限、输出限制和安全诊断，不下载、不登录、不调用模型。显式 status `--observe-native` 的 OpenCode 私有本地服务启动与副作用见[状态与配置](config-and-status.md#31-只读观察)。

一个 target 包含本机已识别且受支持的 CLI/App；Claude 与 Copilot 只识别 CLI。未安装的另一产品面不自动成为要求。某产品面可用即可选择 target，其他已发现面仍保留限制；没有基础可用路径时依事实报告 missing/unsupported/unknown。App 已存在但缺少可用入口不能报 missing。发现覆盖不足也不能报 missing。

### 1.1 宿主根与接口最低条件

Codex 使用 CODEX_HOME，缺省用户 .codex；Claude 使用 CLAUDE_CONFIG_DIR，缺省用户 .claude。家目录遵循 Node os.homedir 与当前 OS 规则，Windows 环境名不区分大小写。空、相对或 Windows 缺 drive 的路径拒绝。AW_CODEX_HOME/AW_CLAUDE_HOME 不参与生产解析。其余平台只采用该路由公开根，不推测私有 cache。

| 平台 | 接口最低条件 | 产品面与发现边界 |
| --- | --- | --- |
| Codex | CLI 及 App 内置 CLI 均 >=0.155.0 | PATH 与已确认 App 入口，macOS bundle ID com.openai.codex；Windows 已注册 Codex package；Linux 仅 CLI |
| Claude Code | CLI >=2.1.292 | 仅 CLI |
| Antigravity | CLI >=1.3.4；App 目录路由不套 CLI 数字门槛 | CLI 与已确认 App 的公开发现目录 |
| OpenCode | 实际本地 runtime >=2.0.0，V2 API | CLI 与 Desktop 本地 server；远程连接不代表本机包可加载 |
| Pi | 核心 >=1.0.0 | CLI；无产品名的版本输出须由官方帮助身份补证；固定 1.5.0 官方 npm 入口可按下述元数据规则省去 help，Windows npm 入口验证 `@earendil-works/pi-coding-agent`；Agents 消费者身份/版本另验 |
| Copilot CLI | >=1.0.95 | 仅 CLI，保留 managed/repo overlay |
| Grok Build | install/list JSON/enable/disable/uninstall 与 trust 接口合同 | CLI；Windows npm 入口验证 `@xai-official/grok`，没有已证明数字最低版本 |
| generic | 无客户端条件 | notApplicable，需显式选择 |

数字门槛是必要接口条件，不是完整运行资格。所有组件使用同一确定性平台基线，不要求版本等于历史实测值。作者 profile ID 为平台 ID 与接口基线拼接（如 codex:0.155.0），不含 OS、架构或取证版本。本机存在任一可用入口即可采用该能力基线，若无可用入口则按缺失、不支持或未知原因报告。无需 CLI 且没有必要版本门槛的目录路由，身份和接口已确认时可 available，另显示版本未知；代码扩展仍检查实际 runtime API。Copilot 官方版本句末的单个句点只在完整品牌行内规范化，随后仍走严格版本解析；其他客户端和非法版本不放宽。历史记录未覆盖的 OS、产品面、消费者或子能力仍缺少实测证据，不由相邻版本或文档推定运行成功。Pi 的 npm JS 入口每次运行原生版本 probe。仅在原生输出为 `1.5.0`、元数据为 `@earendil-works/pi-coding-agent@1.5.0` 且 `bin.pi` 精确指向本次 `dist/bundle/cli.js` 时省去重复 help。元数据读取有界，不是发布者签名；缺失、损坏、不匹配或越界时回到原帮助身份 probe，不缓存版本或降低最低版本条件。

只读版本探测与只读 JSON 清单查询由统一策略表 `packages/cli/src/platforms/read-only-retry-policy.ts`（`resolveReadOnlyProbeBudget`）控制：`--version` 基础时限为 5 秒，Windows 上的 Copilot CLI、Grok Build 和 Antigravity CLI 额外享有跨多 PATH 候选共享的 5 秒余量（首候选最高 10 秒，超时耗尽余量；首个候选超时重试预算为 10 秒），其余受支持客户端及全部 POSIX 宿主首候选预算及重试预算均为 5 秒。在未设置 `AW_NATIVE_CLI_TIMEOUT_MS`（Windows 大小写无关）、未取消且已确认超时进程清理的前提下，仅首个 PATH 候选的 `--version` 允许单次重试（非首个候选不重试）；全部精确白名单只读 JSON 清单查询（Claude/Copilot 的 `plugin list --json` 与 `plugin marketplace list --json`、Codex scoped list、Grok `plugin list --json`/`inspect --json`、Antigravity `plugin list --json`）跨平台与作用域统一允许单次 5 秒重试。显式设置 `AW_NATIVE_CLI_TIMEOUT_MS` 时维持固定只读探针预算并禁用隐式重试。写操作、OpenCode `api GET --standalone` 与非 JSON 的 `pi list` 严禁重试。成功输出仍须通过客户端身份和最低版本核验，需要 `--help` 补证身份时期限为 5 秒；持续失败保留未知。

独立 CLI 候选一次最多并行检查四个入口，Pi 保持最多两个。Windows Copilot/Grok/Antigravity 共享额外时限，必须按 PATH 顺序探测；Windows Codex 先完成首候选的重试与取消判定，再并行检查剩余候选。CLI 和独立 App 发现可并行进行。每个入口先读自身版本，再按上述条件决定是否执行 help。候选与普通失败诊断保持原发现顺序。取消或失败时等待本批全部探测结束，优先报告未确认的进程清理错误。

普通 Skill 的原生管理实测范围见下列独立资格记录。

- Codex CLI `0.167.0` 和 Pi CLI `1.5.0` 覆盖 Linux、macOS、Windows 的 x64/arm64。[六环境原生记录](../../../scripts/qualification/evidence/native-skills-2026-11-12.json)
- Copilot CLI `1.0.95` 在同样六环境取得 User/Project 证据，Project 需要显式宿主信任。Claude CLI `2.1.317` 在六环境取得 User/Project 管理与有效启用证据，Skill 发现与加载保持未知。[Copilot 六环境原生记录](../../../scripts/qualification/evidence/native-copilot-skills-2026-11-12.json) · [Claude 管理与启用记录](../../../scripts/qualification/evidence/native-claude-skills-2026-11-12.json)
- Grok CLI `1.0.77` 在 Linux x64/arm64、macOS arm64、Windows x64 取得 User/Project 证据。Project 使用固定版本的临时项目与信任条件，Skill 发现与加载保持未知。[Grok User 记录](../../../scripts/qualification/evidence/native-grok-skills-2026-11-12.json) · [Grok Project 记录](../../../scripts/qualification/evidence/native-grok-project-skills-2026-11-13.json)
- OpenCode CLI `2.0.0` 在六环境取得 User/Project 管理、实际消费字节与有效范围证据。POSIX 使用普通管理观察，Windows 保留 Job 结果，Provider 与 OS 隔离另行判断。[OpenCode 原生记录](../../../scripts/qualification/evidence/native-opencode-skills-2026-11-13.json)

原生管理资格限于记录中的产品、宿主、范围和行为。App、会话加载、调用策略、模型采用、动态内容的实际消费字节和公开 AW 全链分别按其证据判断。版本达到接口最低条件即可沿当前安全路由准备交付，历史实测范围另行保留。

Antigravity CLI `1.3.4` 在 Linux、macOS、Windows 的 x64/arm64 六环境取得 User 普通 Skill 管理证据。记录覆盖安装、版本更新、同版本正文刷新、目标 Git 项目和 neutral 的有效启用、实际副本字节、归属以及移除。Linux x64 的公开 AW 编排已另行验证。Project、App、其他宿主及其他组件的运行证据分别核对。[六环境 User 记录](../../../scripts/qualification/evidence/native-antigravity-user-skills-six-hosts-2026-11-14.json)

Codex 发现复用安全 PATH/npm launcher 与 App 边界；App 内置入口须在合法 bundle/package 内，版本同样通过。macOS 检查 ~/Applications 与 /Applications；Windows 每次发现先在当前用户注册的 Main 包中查找 `OpenAI.Codex`，存在候选时核对开始菜单的精确 `<PackageFamilyName>!App`、架构和路径链，再做有界搜索。包查询失败时仍查开始菜单，有对应家族则报告发现不完整。单候选失败保留安全诊断，继续独立候选。多个产品面在同一 target 下分别保留，不以最高版本结果覆盖另一个面。

Codex 平台发现与 scoped plugin list 探测遵循上述统一只读重试策略表：首个候选 `--version` 与 scoped list 在未设置 `AW_NATIVE_CLI_TIMEOUT_MS`、未取消且已确认清理的超时后最多单次 5 秒重试；重新取得的结果仍须通过身份与最低版本核验，持续失败的产品面保持未知。

手动 Skill 与普通 Skill 使用同一交付路径。AW 交付完整正文和资源，并写入宿主定义的调用字段。安装按统一平台能力及现场观测产生[CLI 诊断](../../reference/cli.md#4-业务-payload-的边界)，不因缺少实测记录单独提示。以下表格保存实际取证范围，不是能力配置。[固定版本取证](../../../scripts/qualification/evidence/native-manual-skill-invocation-2026-11-20.json)

| 客户端 | 显式入口与自动调用控制 | 独立实测范围或适用限制 |
| --- | --- | --- |
| Codex | 用户选择 Skill，`agents/openai.yaml` 的 `allow_implicit_invocation` 控制隐式调用 | 0.167.0 CLI 的 User 在六个宿主验证了显式正文和自动候选。Project 使用同一加载器和独立激活，接口最低版本为 0.155.0；App 会话另取证 |
| Claude Code | `/插件名:技能名`，原生 frontmatter 禁止自动调用 | 2.1.317 的会话命令列表与模型上下文可核对两项行为。按有记录的宿主和 scope 判断 |
| Pi | `/skill:技能名`，原生 frontmatter 禁止自动调用 | 1.5.0 的显式正文、自动候选和安装范围均有独立检查 |
| OpenCode | `@技能名`，手动 Skill 注册时写入 `autoinvoke: false`。2.0.0 读取 `location`，2.2.6 读取 `path`，两字段指向同一份 `SKILL.md` | 2.0.0 和 2.2.6 均可独立检查原生登记、显式附件正文及作用域 |
| Copilot CLI | `/插件名:技能名`，原生 frontmatter 禁止自动调用 | 1.0.95 的离线 ACP 需要显式挂载已登记的插件才能观察到手动入口；默认会话未实测 |
| Grok Build | `/技能名`，原生 frontmatter 禁止自动调用 | 1.0.77 的 User 已验证显式正文和普通模型候选；Project 会话另取证 |
| Antigravity | Skill 保留原生 `disable-model-invocation`。CLI 的 User 和 Project 包均以插件名作为技能前缀 | 1.3.4 具备上述 User 管理证据。macOS arm64 的 1.5.13 登录 CLI 以 `/skills` 确认 User/Project 发现和原生 `model_invocable`，显式调用加载正文仍未取证。App 单独使用和 CLI/App 共读的会话行为分别保留未知 |
| generic | 通用文件以 `metadata` 保留作者的调用意图 | Skill 全部交付。安装提示说明该目录没有绑定实施调用限制的客户端 |

Antigravity CLI 的 macOS arm64 Project 会话对照确认，声明 `user-invocable: false` 的 Skill 仍出现在 `/skills`。Antigravity User 和 Project 的标准映射均没有隐藏开关，对 `skill.visibility=hidden` 报不支持；实测范围仍仅限记录中的 CLI 与宿主。[原生会话证据](../../../scripts/qualification/evidence/native-antigravity-cli-skills-1.5.13-darwin-arm64.json)

Codex 子代理安装使用普通 Skill 的 CLI 接口门槛及 Linux、macOS、Windows 的 x64/arm64 范围。User 和 Project 支持独立上下文、宿主默认提示词组合、角色 TOML 和 AW 安装态配置读取。角色文件及 TOML 中 name 使用统一 Agent 命名策略，`ProjectionResult.nativeName` 与实际文件名（不含扩展名）一致。子代理开关和会话实际使用由 Codex 决定。

### 1.2 身份与物理实例

逻辑需求、产品安装、包位置、render scope 和 activation scope 分开。产品 ID 绑定平台、产品面、规范入口和配置根；版本是可变证据。部署绑定 sourceIdentity/pluginId、平台、需求 scope 与真实 route/位置。

physicalKey 为 sha256: 加下列对象的规范序列化完整 SHA-256 小写 hex，规范序列化见[命令包身份](../../reference/managed-commands.md#包身份与发布)：

~~~ts
interface PhysicalIdentity {
  sourceIdentity: string;
  pluginId: string;
  platform: PlatformId;
  route: InstallRoute;
  namespaceRoot: string;
  resourceKey: string;
}
~~~

namespaceRoot 是稳定公开安装命名空间：CLI 注册使用实际配置根，目录路由使用公开发现根，补足使用 scope 的受管入口根，generic 使用通用输出根。已有路径 realpath；缺失目标从已存在祖先解析再拼接验证过的相对路径。Windows 不将全路径小写。resourceKey 是稳定原生包逻辑键，补足包含固定类别槽。版本化 cache、staging、Skill resourceRoot 和配置值不进入身份。

共享真实位置的 CLI/App 与多个 activation 复用同一 key，不同配置根/发现根分别生成。具有不同物理身份的原生包分别写入计算出的命名空间。插件的共享命令包在 AW_HOME 中独立维护。AW 来源目录按固定平台和 namespace 分组，writer 对计算出的精确 AW 根验证，不接收作者路径。源别名重绑定不能认领旧 sourceIdentity 的包。

Codex、Claude 和 Copilot 在各自的客户端配置根中使用 `aw-<source-id>` 作为本地市场登记名，插件登记 ID 为 `<plugin>@aw-<source-id>`。市场冲突按所选客户端的配置根判断，同名市场须指向本次 AW 来源目录才能复用。

现场盘点同时识别原 `<AW_HOME>/marketplaces/<sourceId>` 和当前 `<AW_HOME>/platforms/<platform>/<namespaceId>/marketplaces/<sourceId>`。当前 namespace 按规范化后的宿主配置根、platform 和 route 推导，读取 schema 2 市场配置及该平台自己的 manifest，再匹配精确的宿主登记和当前可见 scope 的激活记录。离线清理复用已核验的恢复候选；相互冲突的市场名、无法绑定的同名原生条目或外来路径仍为未知，symlink 和非 canonical 路径不能授予归属。

activationKey 另含启用位置与需求 scope。身份字符串、路径存在或需求记录本身均不授予删除权；归属和共享检查仍由现有公共管线执行。

提供者图冻结逻辑范围及实际部署单元，两者可以是一对多。平台按同一[布局策略表](../../../packages/cli/src/lifecycle/platform-policy.ts)提供绑定候选。

| 平台 | 包与项目依赖的提供位置 | 独立观察 |
| --- | --- | --- |
| Codex、Claude、Copilot | 原生包位于 canonical User 位置，独立登记或启用仍按需求范围判断 | Codex 的 Agent TOML 补足可以独立存在，项目显式禁用可覆盖个人启用。Claude 区分 User、Project local 与 managed 登记。Copilot 的原生登记可在 AW 包缺席时继续存在。 |
| Antigravity、OpenCode、Pi、Grok | 包分 User 与 Project，可继承同源个人静态 Skill | Antigravity 的用户 CLI 消费副本和项目旧前缀目录、OpenCode 可选原生观察、Pi 隐藏项目段、Grok 原生消费副本、规则补足与项目信任分别观察。 |
| generic | 受管目录分 User 与 Project，依赖可复用个人 Skill，显式项目根保留项目输出 | 核对归属与内容摘要，无原生登记、启用或宿主权限。 |

个人提供者的选择与恢复门禁见[生命周期](lifecycle.md#依赖与部分成功)。

### 1.3 固定 render scope

| 路由/输出 | render scope |
| --- | --- |
| Codex 原生包（Skills/MCP/Hooks/Instructions） | user |
| Codex Agent 角色补足 | 角色真实 user/project 位置 |
| Claude、Copilot 共享包 | user；项目需求只改变 activation |
| Antigravity CLI | user |
| Antigravity directory、OpenCode、Pi | 真实 user/project 包位置 |
| Grok | CLI 为 user，项目目录为 project；包与规则分单元但同 scope |
| generic | 真实通用输出位置，只含 skill |

同物理单元只计算一次，使用 canonical 配置并保留全部已知实际消费者。任一可用入口提供确定性平台能力，缺少实测证据本身不是共享冲突。真实消费者的投影、配置或归属冲突仍阻断该物理分组，未知引用仍保护共享内容。project-only 后新增 user 或只同步一 scope 都不能改变共享包配置来源。artifacts.scopes 按 render scope 判断，不能借项目 activation 改写 user 包。若同 physicalKey 的 scope、类别布局、来源或最终集合冲突，返回 shared-projection-conflict，保留旧包，其他独立分组继续。

Codex 共享 package 单元中的 Agent 引用总是按 user 渲染视图评估，包含静态 Agent 和适用的 user 动态 Agent 批次。Project-only 时可以只在内存补评 user Agent，但不产生 User supplement 文件；共享包不能引用仅 Project 提供的角色。共享包输入摘要纳入 Agent 命名与对应 user Agent 输入，不依赖是否存在实际 user supplement 单元，绝不纳入 project supplement 输入。因此 User-only、Project-only、User+Project 的共享包输入摘要一致。

## 2. 原生包、正文与 lifecycle 路由

| 平台/route | 包与能力投影 | ensure/refresh 与撤销 |
| --- | --- | --- |
| Codex / codex-marketplace | .codex-plugin；包内 Skills/MCP/Hooks，Instructions 用 SessionStart/SubagentStart 直接 additionalContext；Agent 角色为对应 scope 的 agents TOML | Marketplace/add 与 scope activation；刷新按审核 remove/add；撤销先 activation，无引用才 native remove 与精确补足清理 |
| Claude / claude-marketplace | .claude-plugin；五类包内，Instructions 合并主/子代理 Hook 直接正文 | Marketplace install/update，user 或项目 local scope；项目级撤回直接 local uninstall 恢复 user 继承；卸载后按有效引用清理无引用 AW 来源 |
| Antigravity / antigravity-cli | .antigravity-plugin，Skills/MCP/Agents/Hooks/Rules | 本地 install/list JSON；版本与同版本正文更新直接 install；disable/uninstall 后观测 |
| Antigravity / antigravity-directory | 同一格式，公开 App 用户目录或项目 .agents/plugins | 精确独占目录发布/更新/撤销，不修改 CLI 私有状态 |
| OpenCode / opencode-directory | V2 默认 `{id, setup}` 对象，无外部 SDK 运行时依赖；skill/mcp transform、tool/session hook；Skill 的 location 为绝对路径，context hook 直接追加 system 正文 | 公开本地插件目录；更新后 reload/新会话，移除独占包；不写远程 server |
| Pi / pi-package | pi package Skills；MCP 与 Hook/Instructions extension；Agents 仅 Markdown 加 pi.subagents.agents 声明 | pi install 本地来源，项目 --local；对应 scope remove 后清理包，不安装/移除 Agents 消费者 |
| Copilot / copilot-marketplace | 标准1.0包及 com.github.copilot Agents/Hooks/Rules；AW Agent 组合正文 | 本地 Marketplace/install；user 与 repo enabledPlugins 分开；目录更新由新会话/restart读取 |
| Grok / grok-cli、grok-directory | .grok-plugin 的四类包及同 scope AW rules，AW Agent 组合正文 | user 完整新包发布后按审核计划卸载重装；project .grok/plugins 独占目录；启用、范围授权与实际来源分别观测 |
| generic / generic-skills | 通用 Skills writer | 精确 owner/digest 写入与清理，无原生注册/激活/加载承诺 |

本机 `generic` 生命周期在插件的 `command.platforms` 命中时使用共享命令包，并按 `command.runtimeConfig.scope` 将 Skill 的 `{{aw.command}}` 绑定到两段 `<source/plugin>`（无运行配置或 `common`）或三段 `<source/plugin/generic>`（`platform` 级快照，写入 `.aw/runtime-config/generic.json`）。混选 Native 时各目标使用同一份共享命令包并各自保留独立平台快照，不覆盖其他已发布平台快照；`generic` 仍跳过托管命令权限继承与显式覆盖。独立的 `aw dev skill export --platform <target>`（含 `generic` 与全部 Native 目标）中 `skill.managed-commands` 为 `unsupported`，静态命令占位符仍 fail-closed 报 `commandReferenceInvalid`，动态/片段消费方按该能力降级为纯原生导出。见[托管命令](../../reference/managed-commands.md)。

表格定义固定适配方式。AW 检查实际入口、scope 和组件映射后发布可交付的内容，并记录具体缺口。各版本、宿主和产品面的会话资格另按实际证据记录。

`claude-marketplace` 在项目级非退役观测与撤回（普通 `remove`、`--only outputs` 清理、同步期有意空集或纯补足撤回既有原生包）下，统一通过 `resolveClaudeProjectKey` 按规范物理项目路径匹配当前 `local` 登记；只要 `observation.scopeRegistration === 'present'` 且 `observation.ownership === 'aw'`，即使激活键缺失或已禁用，也直接发出 `unregister`（`nativeScope: 'local'`）执行 `claude plugin uninstall <id> --scope local`，从 `~/.claude/plugins/installed_plugins.json` 清除当前 `projectPath` 的 `local` 登记并删除 `.claude/settings.local.json` 中对应 `enabledPlugins[id]` 键以恢复 `user` 继承，无需 `deactivate`（`claude plugin disable --scope local`）。Claude Code 2.1.347 在 linked worktree 中读写主工作树的 `.claude/settings.local.json`，因此卸载当前工作树的 `local` 登记也可能清除主工作树的同名激活键。当为 `cleanup` 或存在其他引用时，共享原生包目录（`packageRoot`）、`user` 登记及它项目 `local` 登记保持不动；仅继承 `user`（`scopeRegistration === 'absent'`，即使 `.claude/settings.local.json` 存在 `enabledPlugins[id]` 键）时保持零写入；当 `scopeRegistration === 'unknown'` 或 `registration === 'unknown'`（如原生列表观测失败）时同样保持零写入并阻断（`nativeObservationUnknown`），绝不回退发出 `deactivate` 禁用 User 插件或静默遗留 `local` 登记。该路径的 `unregister` 后置复核检查 `checked.scopeRegistration === 'absent'`（允许 `user` 登记继续存在使聚合 `registration` 仍为 `present`）并确认激活已撤回。

评估 `claude-marketplace` 的 `sharedReferences` 时，读取 `~/.claude/plugins/installed_plugins.json` 中同注册 ID 的 `user` 与 `local` 记录：对 `local` 记录的 `projectPath` 先经 [`probeRecordedClaudeProjectPath`](../../../packages/cli/src/platforms/claude-shared-references.ts) 探测磁盘状态，再经现存祖先规范路径键（`resolveClaudeProjectKey`，消除如 macOS `/var` 与 `/private/var` 的符号链接别名）与当前 `binding.scope.projectRoot` 比对，避免将当前项目自身误判为外部引用。若其它项目的 `projectPath` 在磁盘上已删除（`ENOENT`/`ENOTDIR`）且最近非根祖先目录可达（POSIX 上识别 `/Volumes/<vol>`（大小写无关）、`/mnt/<vol>`、`/media/<user>/<vol>` 与 `/run/media/<user>/<vol>` 挂载点，对现存祖先统一求规范真实路径并还原完整缺失目标后判断：规范祖先为根 `/`、目标挂载点缺失或为空目录均视为可能离线；Windows 上逐级校验中间祖先直至盘符/共享根可达），跳过该死路径记录，不再因已直接删除的 worktree 或项目目录永久阻断主工作树/User 共享包清理；对目标存在且为目录且异于当前项目根的记录返回 `present`；对悬空符号链接、非目录、相对/含 `..` 或非法路径、挂载点或卷根不可达、`stat`/`lstat` 报权限或 I/O 错误（如 `EACCES`/`EPERM`/`EIO`）以及畸形 JSON 记录，一律保守返回 `unknown`，不降低共享包保护边界。

健康 Active 确认插件已下架的[退役](lifecycle.md#停用已从-catalog-移除的插件)复用同一 adapter 计划与执行管线。共享原生包的退役动作与普通停用不同：

- Codex 撤销精确的全局 `plugin remove` 登记；退役删除相应的激活键（而非保留 `enabled = false`）。有包的 project 退役还清除同源用户激活，保留其他项目配置与 User 独占补足。
- Claude 先区分当前 scope、user 和 managed 登记。managed 或无法证明归属的登记阻断；project 登记按真实项目目录身份匹配，合法路径别名不能漏掉当前 local，也不扩大 canonical 市场路径的归属判断。project 有包退役仅对实际存在的当前 local 和同源 user 登记执行 `plugin uninstall`，全部所需卸载完成才检查聚合登记缺席。仅继承 user 时不调用 local 卸载；登记已缺席的孤儿包不调用 disable。对已经缺包的其他项目，须经 canonical 市场配置、原生 marketplace list 及 `known_marketplaces.json` 证明同源后，才解绑该项目的 local 登记。
- Copilot 先成功执行精确的全局 `plugin uninstall`，再删除当前 scope 及有包退役涉及的用户 `enabledPlugins[id]` 键、市场条目和包。全部完成后才检查登记缺席，避免把 `source: live` 的市场候选误作未卸载。普通卸载和停用仍按原有布尔激活与共享引用规则处理。

清理已验证的市场投影时，只原子移除对应平台 manifest 内精确匹配 `name` 和 `source: ./plugins/<plugin>` 的条目（Codex `.agents/plugins/marketplace.json`、Claude `.claude-plugin/marketplace.json`、Copilot `.github/plugin/marketplace.json`）；不覆盖损坏或未证明归属的清单。保留其他条目、合法的空 `plugins: []` 及市场登记。所有无包收尾只改当前 scope，仍要求 canonical 市场归属和同源 Active 证据，并阻断未知原生观测。

Agent 命名由 Core 单一策略表决定，规则与 renderer 可见前缀见[运行时命名合同](../../reference/plugin-runtime.md#32-platformrendercontext-v3)。Claude 的角色写入包内默认的 `agents/` 目录，以规范化短名落盘，由宿主以插件命名空间调用；其余支持 Agent 的宿主使用 AW 来源与插件前缀。安装可以直接启用所选 scope。后续激活先重新观察精确 AW 登记；已经达到目标状态时不重复执行会返回错误的 enable/disable。未知状态仍执行对应原生操作，并保留失败与恢复结果。动态内容按原生清单的 `readFromFolder` 核对原地加载目录；没有该字段时才读取 `installPath` 副本。[Claude 清单参考](https://code.claude.com/docs/en/plugins-reference#component-path-forms)

Antigravity CLI `1.3.4` 的 User 清单将 `source` 表示为 `antigravity` 类型，`path` 指向实际配置根下的 `plugins/<packageId>` 副本。该类型不证明 AW 归属。AW 核对精确路径、无 symlink 路径链、副本自己的完整 source/plugin/platform/scope/physical owner、物理身份及旧包完整摘要；仅 AW 来源目录的 owner 不足以授权原生更新或移除。foreign、共享、弱 owner、额外或改写的本地数据均保留。来源目录丢失时，精确原生副本证据仍可用于移除，不建立安装 ledger。普通 ensure 比较实际副本与本次冻结包的摘要，即使来源目录已是当前内容，也会为旧副本安排直接 `plugin install <packageRoot>` 刷新；版本变化与同版本正文变化共用该路径。执行前重验实际归属，执行后及最终 grouped postcheck 均核对实际副本字节；原生命令退出 0 或版本相同不能代替内容证据。

Antigravity Project 使用 `.agents/plugins/<pluginName>/`，因此两个范围的技能都以 `<pluginName>:<skillName>` 调用。AW 仍按完整 Catalog 来源、插件身份和实际目录判断归属。同名目录有其他来源或本地修改时保留现场。同步旧版带来源前缀的项目包时，AW 核对旧包归属与完整内容，确认短目录已就绪后才可以清理旧目录。独立项目 B 和 User 位置单独观察和维护。Project 不调用会写入 User 的 `agy plugin install`。User 只识别到 App 时使用公开用户目录，有可用 CLI 且 App 共用同一用户根时，由 CLI 管理同一副本。CLI 和 App 在 Project 共读同一路径时只发布一次，分别保留各自的资格。

另行验收项目发现时，在已登录的 CLI 中用 `agy -p /skills --output-format json` 核对成功、零模型轮次的会话清单。分别检查 A、独立项目 B、更新和移除后的完整原生名称，保留 User 同名 Skill 及独立工作区 Skill 作对照。项目目录包不以 `plugin list --json` 为发现证据。日常预览、安装、状态与更新使用目录和本地交付证据，无需启动登录会话。

每个配对原生动作后，AW 只在配置完全等于固定版本预期变换时窄恢复此前的全局、全部项目与其他插件字段，并更新本次快照；失败时也只接受未改变或已知变换，遇到 stale 不覆盖外部修改。重装后再核对实际原生副本与本次冻结投影的完整摘要，原生退出 0、版本或登记存在均不能替代字节检查。失败保留 AW 源包和已核验的激活规则，以 partial/unknown 及 `nativeInstallContentPostcheckFailed` 等诊断给出恢复；不回滚包、不删除未知数据、不新建恢复 ledger，也不为其他项目新增信任。用户须先保留或处理本地数据、修复弱 owner 或安装现场，再在同一工作区显式运行许可恢复命令。

Copilot 的用户配置根遵循 `COPILOT_HOME`，未设置时使用 `HOME/.copilot`。项目启用规则独立写入项目配置。原生 marketplace 的 `Local: ` 显示前缀可以解析，后续路径须为与本次 AW marketplace 精确一致的绝对路径。`plugin list --json` 可能显示尚未发布的本地 marketplace 候选。若该条目报告 `source: live`、`enabled: false`，`installedFrom` 精确匹配已确认的 marketplace，包路径确实缺席，且适用的用户、项目共享和项目本地配置都没有该插件条目，则登记判为缺席。禁用条目若已有包或配置中有显式记录，保留其登记和激活事实。来源缺失或相关配置不可读时保持未知，来源不符时保护外来内容。只读 `plugin list --json` 与 `plugin marketplace list --json` 查询遵循统一只读重试策略表，同一只读快照中的插件共享最终结果。在 `ensure`/`reinstall` 路径中，凡有已确认生效的变更且写后观察仅因市场查询超时无法确认归属时，调用 `recheckCopilotMarketplaceTimeout` 复核；在 `remove` 且存在共享引用的保留卸载路径中，严格互斥地只调用 `checkRetainedCopilotDeactivation`，按选中的实际插件清单行核对原归属、同源登记及所选作用域的禁用状态，不先用市场重查覆盖首读证据。双重未知、其它错误、外来来源或仍启用均报告未完成，未知/共享文件不删除。

Codex 本地 marketplace 登记在 Windows 上接受完整 drive/UNC 路径与对应 `\\?\` / `\\?\UNC\` 写法等价。仅统一 drive letter，目录组件及 UNC server/share 仍逐字比较；相对路径、其他设备路径、点组件、内部空组件、尾点/空格、ADS 和保留设备名均不匹配。不通过 realpath、symlink、8.3 或全串大小写折叠扩大来源归属。此比较不证明目录存在或 AW 所有，物理路径、owner、共享引用及锁内检查继续按[生命周期](lifecycle.md#ownership-与删除权限)执行。

Codex scoped plugin list 与 Claude Code 只读清单（`plugin list --json` / `plugin marketplace list --json`）均遵循统一只读重试策略表，同一观察会话共享最终读回；设置 `AW_NATIVE_CLI_TIMEOUT_MS`、取消、清理未确认或持续失败沿用现有诊断，不重试写入或放宽保护。

Codex Instructions 不写顶层 developer_instructions 或共享 AGENTS；角色本身的 prompt 仍属于 Agent。直接注入覆盖受支持的 Startup/Fork，接受子代理压缩后不再注入的限制。Hook 禁用、trust 或管理策略受限时保持未满足，不回退其他载体。Claude 主会话和子代理分别核验，不能用一条事件推定另一条。

Pi 在 User 和 Project 都按 `aw.pi.agents.v1` 交付可保真的角色。在包中写入按统一 Agent 命名策略带前缀的 Markdown，并用 `package.json` 的 `pi.subagents.agents` 声明目录。AW 检查名称冲突，跳过无法保留必要限制的角色。用户自行选择和安装执行扩展。

Pi、Codex、Copilot 与 Grok 的项目部署共享统一四态项目授信观测（`hostProjectTrust`，内部原始文件内容 `rawTrustFileText` 不进入公开投影）：

- **Pi**：按规范化项目根路径在所选配置根的 `trust.json`（默认 `~/.pi/agent/trust.json`）中查找本目录或最近祖先的布尔决定（跳过 `null`，按路径边界匹配，Windows 大小写冲突键拒绝优先）；仅在无保存决定（`savedDecision === null`）时回退用户 `settings.json` 的 `defaultProjectTrust`（`never` → `denied`、`ask`/缺省 → `required`、`always` → `trusted`）。
- **Codex**：读取 `~/.codex/config.toml` 中 `[projects."<canonicalProjectRoot>"].trust_level`（`"trusted"` → `trusted`、`"untrusted"` → `denied`、缺失 → `required`，其余非法值或无法安全扩展的内联/点号表 → `unknown`）。
- **Copilot**：读取 `~/.copilot/config.json` 的 `trusted_folders`，按规范路径边界匹配当前项目根或祖先目录（如 `/tmp/proj` 绝不误匹配 `/tmp/proj-other`）；使用 `jsonc-parser` 检测并拒绝重复 `trusted_folders` 键。
- **Grok**：联合核对 `~/.grok/trusted_folders.toml` 的 `[folders."<canonicalProjectRoot>"]`（`trusted` 布尔与安全整数 `decided_at`）与实时 `grok inspect --json` 的 `projectTrusted`（持久拒绝优先，持久记录缺失为 `required`，实时字段不可判或与已授信记录冲突为 `unknown`）。

| 状态 | 判定与处理 |
| --- | --- |
| `trusted` | 宿主已明确信任当前项目，直接按原生登记与配置证据部署。 |
| `required` | 尚未决策。统一经 `confirmation.effects` 中的 `trustHostProject` 请求一次确认（同一项目与信任文件只提示一次），确认前不写信任文件或项目包。 |
| `denied` | 用户已显式拒绝（Pi 保存 `false` 或默认 `never` 报 `piProjectTrustDenied`；Codex `trust_level = "untrusted"` 报 `codexProjectTrustDenied`；Grok `trusted = false` 报 `grokProjectAuthorizationDenied`），严格阻断部署且绝不覆盖。 |
| `unknown` | 信任文件存在语法错误、非法 Schema、重复键、符号链接/不安全路径、超过 1 MiB 限制或实时观察不可判定，阻断部署并原样保留原文件。 |

用户确认（Web 控制台确认或 CLI `--yes`）后，AW 在锁内执行 `trust-project` 原子授信并按固定顺序进入后续发布、登记、激活与权限写入；授信失败即阻断全部后续依赖效应：

- **Pi**：准备写入与原子替换前均重读磁盘 `settings.json` 与 `trust.json` 复核拒信与原文后写入该项目的 `true`，再发布包并执行 `pi install --local`。
- **Codex**：`~/.codex/config.toml` 的全部写者（含 `trust-project` 与 `setActivation`）经 `atomicReplaceConfigFile` 启用生产级 `beforeRename` 原始字节 CAS 比对；在原生 `codex plugin add` / `marketplace add` 之后恢复 User 激活前，重新读取最新磁盘配置并复核当前项目未被外部改判为 `trust_level = "untrusted"`（命中拒信立即以 `codexProjectTrustDenied` 零写入中止，其他外部漂移报 `operationPlanStale`），保留原文件其余节与注释。
- **Copilot**：经 `jsonc-parser` `modify`/`applyEdits` 向 `trusted_folders` 追加规范项目根路径并原子落盘，完整保留原文件 `//` 注释、格式与无关字段。
- **Grok**：原子写入 `~/.grok/trusted_folders.toml` 的 `trusted = true` 与 `decided_at`（不刷新既有决定的时间戳），随即运行非缓存 `grok inspect --json` 复核持久记录与实时 `projectTrusted === true` 双重授权成立（实时仍拒绝或未确认时阻断后续激活与权限写入）。

各平台写入信任文件后均立即失效对应平台的观测缓存（Codex 同步失效 `codexObservationSession`），同批后续目标仅接受 `PlatformRebuildSession` 中由本批合法写盘序列解释的精确文件变化与状态迁移，外来并发改动仍触发 `operationPlanStale`。

inspect 只读返回候选身份、版本、有效 scope、enabled、trust、packageAccess、promptMode/loadExtensions 和配置证据。识别 `pi-subagents` 和 `@tintinweb/pi-subagents` 以改善提示。完成发现但未找到可用扩展，或已确认所有相关候选停用、受信任限制或拒绝包访问时，角色仍正常交付并附提示。配置不可读时，执行保持未知，另用实际读取失败原因 `piConfigurationUnconfirmed` 生成非阻塞角色提示；可能有未知自定义消费者或候选状态无法判定时仍保持未知，不声称扩展缺失。多个候选及未核验版本不影响角色写入。已知缺少必要的执行限制仍按交付能力处理。Pi 注册所需状态若无法安全写入或核验，按原生包实际结果报告。

Pi 的原生登记来自经结构校验的 `pi list` 的可见包、scope 和实际路径。普通包以精确登记和内容作为安装依据。清单未报告的 activation 保持 unknown。有效清单隐藏 `Project packages:` 段时，登记保持 unknown。若 `.pi/aw-packages/...` 下的完整或部分包已确认归 AW 所有，且项目设置没有引用该包，安装或重建可补登记。若已有引用且仍需授信，确认后也可恢复登记。已授信且有引用却仍不可见时阻断恢复。移除或清理时仅在确认无引用且归属独占时跳过原生注销并删除自有包，不撤销项目信任。查询失败或清单无法解析时，以 `nativeObservationUnknown` 阻断写入。

公开 settings、已安装包 manifest、资源过滤及消费者 subagents.json 提供配置补充和 Agent 消费者能力证据。User binding 只读取用户 settings/subagents，执行所用 neutral cwd 的项目配置不参与观察或摘要。Project binding 读取用户和项目配置，项目 subagents 覆盖同名用户配置，也适用于安装在 User scope 的消费者。没有完成发现范围或无法证明配置含义时保留 unknown。包名和版本元数据本身不授予消费者协议资格。扩展观察只影响运行提示，不改变角色或依赖角色的 Skill 交付能力，也不因扩展变化使角色输入摘要漂移。原始配置摘要保留在锁内 stale 检查。

Pi 会将 AW 包来源保存为相对 settings 所在目录的 `aw-packages/...`，不保证带 `./` 前缀。检查设置中的本地包引用时，除直接匹配外，还通过规范路径或设备号与 inode 识别别名。无法安全核实时，配置激活状态保持 unknown，不能据此清理包。原生登记仍须由清单确认。已知扩展版本无法读取实际来源写法时，按包访问缺口提示，保留 Pi 的原生登记。npm、Git 与无法解析的来源保持独立，仅凭名称不能认领 AW 包。

在 macOS arm64 的 Pi `1.5.0`，User 和 Project 已登记包的角色可由 `@tintinweb/pi-subagents` `0.22.0` 和 `0.26.1` 发现。对照中的 `pi-subagents` `0.87.0` 和 `0.89.1` 需要 `./` 前缀才能读到同一角色。证据覆盖角色发现，完整会话和执行仍未知。[Pi 原生包与角色发现证据](../../../scripts/qualification/evidence/native-pi-package-agents-2026-11-20.json)

Copilot/Grok 按[角色正文组合合同](../../reference/plugin-runtime.md#35-合并命令闭包与冻结)投影 Instructions。Grok User 和 Project 都将同范围的包与规则补足一起准备，专属角色正文通过包内角色文件核验。Grok 的 Claude 兼容来源仅观测并报告，Grok 清理不删除 Claude 内容。

Grok Project（`grok-directory`）在确认执行后严格按序完成：① 原子写入 `~/.grok/trusted_folders.toml` 并立即经 `grok inspect --json` 复核双重授权成立 → ② 发布独占目录 `.grok/plugins/<packageId>` → ③ 经无损 TOML 编辑在 `<project>/.grok/config.toml` 的 `[plugins].enabled` 登记 `<packageId>`（`activate` 效应；若 `<packageId>` 仅位于 `disabled` 且用户显式执行 `ensure`/`reinstall`，则从 `disabled` 移出并加入 `enabled`；若同时出现在 `enabled` 与 `disabled`，判定配置冲突并 fail-closed 报 `configurationActivationConflict`；配置不可验证时报 `grokConfigurationUnconfirmed`）→ ④ 写入补充规则与 `[permission].rules`。卸载或清理（`deactivate`）仅在归属确认且 `<packageId>` 位于 `enabled` 时将其从 `enabled` 移除，绝不误删非 AW 条目、其余节或注释；离线目录清理移除已确认的 AW 项目包后同步执行该包的 `deactivate` 并刷新权限归属侧车的 `hostDigest`。

Grok Project 处理同批的后续目标时，重新核对本批在该项目新增或更新的包、独立规则及 `.grok/config.toml` 的激活/权限指纹变化（含本批 `hostProjectTrust` 由 `required` 转为 `trusted` 且 `projectTrusted` 翻转为 `true` 的合法迁移）。更新已有包需要确认更新前后的同一原生来源、独占归属和已发布的新包内容。当显式安装的项目包遮住同名个人包时，还要核对个人包的登记、AW 源和原生副本。包内 Hook 必须指向该包实际交付的 Hook 文件，AW 核对个人和项目两份安装清单后才能接受生效路径的变化。独立规则须匹配已确认写入的路径、原生规则记录，以及含 AW 归属头的完整字节。切换静态 Skill 依赖时，后续目标核对旧 Project 副本的精确删除回执，并匹配刚显现的同源 User 原生副本及其完整包字节。只有本次已确认操作能够解释的变化可以继续，其余 `scopeDigest` 字段、来源顺序、外来文件及其他原生组件顺序的变化仍会使计划失效。

Grok 的 `list` 提供登记信息。`inspect` 的版本须有效且与本次入口一致，匹配精确来源的 `enabled` 表示原生报告的启用状态。加载状态另行取证。配置中的 `enabled`/`disabled` 集合用于补充展示与项目激活判定。Project 目录就绪需要双重项目授权、`[plugins].enabled` 有效启用与消费副本核验一致。

Grok 全局（`grok-cli`）的首次安装、刷新与配置生效在确认计划（含 `config-apply` 过滤）中统一规划 `trustHostPlugin` 确认影响（`subject: { pluginId, target: 'grok', scope: 'user' }`、`impact: 'selected-scope'`）。用户确认后，AW 直接执行 `grok plugin install <aw-package-root> --trust` 完成首次安装，或在刷新已核验同源独占的既有登记时执行 `uninstall --confirm --keep-data` 后再执行 `install --trust`，保留插件持久数据并核对实际消费副本的完整摘要，不再依赖 `$AW_HOME/runtime/user` 写入 `~/.grok/trusted_folders.toml`。当 `$AW_HOME` 或其祖先目录存在杂散 `.agent-workflows` / `.agents` 目录导致默认用户工作目录不可用时，Grok 全局只读探测与原生执行（`list`、`inspect`、`install --trust`、`enable`、`disable`、`uninstall`）自动回落至临时中性工作目录 `createSafeNeutralCwd(env, true)`。最终移除使用默认卸载；安装或刷新中途失败且登记缺失时，AW 保留新源包并在回执中给出恢复提示，每次重试均重新核验现场。

User 批量安装和同步在 `PlatformRebuildSession` 中同时核销本批已确认的首次 `register --trust` 与 `refresh`（核对登记来源、独占归属、`nativePackageContentDigest` 及兄弟来源顺序）及独立规则写入。两种范围都允许升级包新增或移除自己的组件。已有组件的顺序与批次开始时核对，新组件的位置与写入后的原生回执核对。升级一个包后，内容未变的其他包可以返回无需改动，外来的顺序变化仍会中止后续写入。User 批量移除同样在同一次操作会话中核销前序已确认的卸载、仅变更 `[plugins]` 列表的 `disable` 配置改写、自有规则删除与离线权限撤回；已禁用包和存在兼容层重叠的包按精确原生安装根核销并保留兼容内容，半途失败、外源变更或剩余登记顺序漂移仍中止后续移除。

### 平台权限投影

宿主审批规则按实际配置文件和部署范围维护。安装、同步、重建与配置应用使用已冻结的规则候选和归属证据。每个客户端已经实测的版本、产品面、范围和模式见[宿主审批验证范围](../../reference/managed-commands.md#宿主审批验证范围)。

#### OpenCode V2

- User 使用绝对 `OPENCODE_CONFIG_DIR` 下的 `opencode.json`。未设置时使用发现的 User 配置根，通常为 `$XDG_CONFIG_HOME/opencode` 或 `~/.config/opencode`。该覆盖只用于权限路径。Project 写入本次所选项目根下的 `opencode.json`。遇到相对 `OPENCODE_CONFIG_DIR`，停止权限投影并提示设置可核验的绝对路径。
- AW 只修改可证实归属的 V2 `permissions` 条目，保留手工规则的相对顺序、注释和其他配置。已有 `opencode.jsonc`、当前调用目录到项目根及祖先的配置、已知环境覆盖和 agent 规则参与保守冲突判断。未知的额外策略按可能重叠处理。
- OpenCode 匹配 Shell 命令文本。AW 的字面前缀合同覆盖[标准书写](../../reference/managed-commands.md#宿主审批验证范围)，并保留宿主对 `ask` 与已记住允许的处理。AW 将生成的允许规则放在手工规则之前，将限制规则放在之后。标准书写中重叠的 AW 规则按 `deny > ask > allow` 生效。同一文件中，若已知手工 `ask` 或 `deny` 只覆盖更宽 `allow` 的一部分，并可通过顺序保留该限制，AW 会写入 `allow` 并在 Review 和回执注明仍受手工规则约束的交集。整项被更严格的规则遮蔽或已知冲突无法保留时，报告跳过。其他规则来源无法核验时，Review 提示其影响并列出已知位置。限制规则受更高层的宽松规则影响时，可以保留在目标文件供其他会话使用，当前结果仍会报告冲突。
- 调整 User 限制时，AW 只检查当前 `AW_HOME` 的有效 Project 归属记录所指向、且声明与本次限制重叠的配置。需变更时 Review 列出确切项目路径和待增删的规则，经确认并复核后与 User 规则一起更新。已有项目手工规则可能覆盖 User 限制，AW 保留这些规则并报告受影响的动作和位置。归属或现场字节无法核实时停止相关修改。同批插件分别提交时，已写入的 User 限制会推进已确认的项目更新。回执保留完成的写入，列出仍需恢复的项目，按[宿主权限恢复](lifecycle.md#宿主权限恢复)处理。
- Windows 允许含字母和 `/` 的标准书写，包括 `aw command run`。OpenCode 的大小写折叠和斜杠归一化可能匹配其他写法，Review 会标明这一点。`--%`、`%NAME%`、`^` 转义、`@args` 展开和不合法的逗号列表等 Shell 语法以 `opencode-windows-command-syntax` 跳过。普通字面百分号词（如 `100%`）仍可投影。若环境已关闭 Project 配置加载，本次结果以 `config-disabled` 说明，文件中供其他会话使用的规则按归属维护。[OpenCode v2.2.6 通配匹配](https://github.com/anomalyco/opencode/blob/v2.2.6/packages/core/src/util/wildcard.ts#L3-L13) · [PowerShell 参数解析](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_parsing#argument-mode)

#### Antigravity

- 可用的 Antigravity CLI User 部署写入 `~/.gemini/antigravity-cli/settings.json`。写入只涉及 `permissions.allow`、`permissions.ask`、`permissions.deny` 内 AW 的 `command(...)` 条目。Project、Shared 和仅 Desktop 的部署各保留自己的设置，超出可写范围的声明按动作报告 `antigravity-cli-global-only`。Guide 子会话的临时通信规则见[Guide 运行说明](../../../plugins/agent-subagent/docs/runtime.md)。
- 通常按 `command(...)` 生成逐词前缀。可识别的 `timeout`、`nohup`、`nice`、`env` 包装和前置变量赋值使用内部命令生成规则，并提示该内部命令直接执行时也会匹配。Windows 路径或特殊形式、部分开发工具命令以及其他可能进入整行匹配的前缀可追加有边界的原文规则，覆盖常见的字面书写和后续字面参数。复合命令的其他段仍由宿主独立判断。Windows 的 `%`、`!` 和 `^` 扩展语法使用逐词规则并提示整行匹配限制。无法确定目标命令或无法表达为字面前缀的声明按动作报告跳过。
- Antigravity 按 `deny > ask > allow` 决策。`toolPermission: "strict"` 下跳过 `allow`，可表达的 `ask` 和 `deny` 仍可写入。若某个跳过的限制与请求允许的前缀重叠，也会跳过该允许规则。已存在的手工规则、其他设置和顺序予以保留。JSON 无法解析、出现重复的顶层或 `permissions` 键、权限动作数组形状错误或模式不受支持时，AW 停止写入。[权限规则](https://antigravity.google/docs/permissions?tab=cli) · [设置 schema](https://antigravity.google/schemas/v1/settings.json)

#### Grok Build

- AW 合并多个插件的声明时，无法写入的 `ask` 或 `deny` 仍会阻止可能重叠的 AW 允许规则。手工限制只覆盖一部分允许范围时，Review 和回执列出相关限制。通配符交集无法确定时，提示可能重叠。需要处理权限时，附加配置层无法读取会在 Review 和回执中指明文件，即使没有新增规则或声明全部跳过。重复同步无需写入时，回执仍保留这个提醒。目标配置仍须通过校验。
- User 写入 `GROK_HOME` 下的 `config.toml`，默认位置为 `~/.grok/config.toml`。Project 使用本次选择的项目根下的 `.grok/config.toml`。Project 权限写入须核验精确项目根的持久授权与实时宿主观察双重成立：仅当预检识别 `hostProjectTrust: 'required'` 且同计划包含 `trust-project` 时，允许预检静态 fail-closed 解析既存 `.grok/config.toml`（文件不存在视为空配置，不可读/非法/符号链接仍阻断）并以确定性 `planned-grant` 占位完成权限预检；执行期在 `trust-project` 原子写入 `trusted_folders.toml` 并复查实时 `projectTrusted === true` 后，仅接受本批刚提交的 `decided_at` 精确推进 `reviewDigest`，其余规则或配置漂移仍触发 `permissionConfigurationConflict`。显式拒绝（`trusted = false`）与损坏信任文件始终 fail-closed，绝不覆盖。
- AW 只编辑 `[permission].rules` 数组或等价 TOML 表中的自有条目，保留其他配置、规则顺序和注释。Grok 对 `env` 等包装，以及 `command`、`exec`、`builtin` 的执行形式，使用内部命令匹配 `allow`。AW 在内部命令可确定时写入对应 pattern，并提示直接执行内部命令也可能放行。声明停在包装命令时，AW 保留宿主可以匹配的外层用法并报告部分施加。附加参数指定的内部命令由 Grok 单独审核。`command -v` 和 `command -V` 等查询形式保留原文，`ask` 和 `deny` 也保留原文。`sh -c` 等内联脚本的外层规则会标明脚本内命令由 Grok 另行审核。Grok 按 `deny > ask > allow` 决策。已读取的更严格规则阻挡声明时，按动作报告冲突，仍可应用未被遮挡的匹配范围。Review 展示实际规则和额外影响。会话模式、其他已加载规则和记忆审批仍由 Grok 决定。[宿主审批验证范围](../../reference/managed-commands.md#宿主审批验证范围)

#### 宿主规则归属

OpenCode、Antigravity CLI Global 与 Grok Build 使用 `<AW_HOME>/platforms/<platform>/permission-ownership/<路径哈希>.json` 保存可重建证据。记录绑定规范宿主配置路径、平台、配置摘要和各 owner 的声明。多个 owner 可以共享一条规则，手工同值规则也独立保留。重复同步不会重复添加同一规则。写入继续使用现有 AW_HOME 锁，在替换前复核宿主字节、其他规则来源和归属记录。

只有可确认归 AW 所有、且无剩余 owner 的贡献才可撤回。宿主文件已被编辑时，AW 需要能确认原有规则序列的位置。单条同值规则移动后，单凭值相同无法核对出处，会留在原处。归属记录缺失或损坏、规则序列有歧义或路径不安全时，保留无法确认的规则。离线卸载的保护和恢复动作见[宿主权限恢复](lifecycle.md#宿主权限恢复)。

## 3. 适配器职责与执行证据

AgentPluginAdapter 提供 discover、resolve、inspect、capabilities、project 和 lifecycle.prepare/execute。discover/resolve/inspect 不修改部署或信任；显式 status 原生观察可启动客户端并产生其运行状态。capabilities 与 prepare 是纯函数；capabilities 只使用已解析的 binding、render unit 与确定性 profile，不需要 inspect 结果。project 只写私有 staging。公共管线拥有 renderer、命令闭包、冻结、Review、写锁、owner/共享检查和结果汇总。execute 使用同一冻结字节、route、位置与动作，不重新渲染、换路由或运行未审核的卸载重装。

Codex 的平台安装从 adapter 的冻结 product binding 构造管理入口，平台观察在读取前绑定同一产品；重建入口不再提前调用没有有效计划消费者的旧 manager 发现。adapter 发现、版本探测、锁内重新准备及执行前指纹校验仍重新读取现场，客户端入口、版本或 App 集合变化使旧 Review 失效。入口发现在普通观察、构建基线、收口和执行窗口之间独立取证。作者 renderer 退出后使所有平台的发现和原生清单失效。锁内执行窗的已知输出写入只失效原生清单，不重复探测未变的入口。普通 status 可在一次只读操作中复用同一入口发现，必要的 scope 清单仍独立查询；下一命令和写入复核重新读取。

效果分类为 trust-project、publish-package、register、refresh、activate、deactivate、unregister、write-supplement、remove-owned，用于 Review/回执关联，不是通用 shell 动作语言。每个回执效果对应审核 ID；未执行项显式 skipped。原生命令超时或异常后先有限只读观测，未知写入保留 unknown/possible，不盲目重试。安装成功但激活失败、卸载成功但补足清理失败分别保留事实。

后置观察确认登记成功，不能消除后续必需激活被跳过的事实；因失败跳过的必需 effect 仍使目标未完成。同一命令按真实物理范围复用共享 register/refresh 的结果，各 scope 分别激活；Claude 按 scope 独立的安装不合并。

包、注册、owner、各产品面的 activation 和 load 和组件 presence 分开。load=observed 只表示取得宿主加载证据，不证明模型行为。status 不为补证调用模型。没有客户端时仍允许证据充分的 AW 独占补足清理，原生卸载受阻则保留来源与精确恢复入口，不猜注册已消失。

所有原生来源先准备完整新包、校验并冻结，再按路由执行。单平台或物理分组失败不回滚其他成功；共享配置只修改自身 entry，foreign/shared/unknown 继续保护。

macOS 和 Linux 上，每条原生命令启动时成为独立进程组的组长，组内后代随该组一并收尾。主进程正常退出且返回 0、对原组的首次 TERM 得到 `ESRCH`、成功回调交齐 stdout 和 stderr 时，可以提前结束原有的 100 毫秒宽限。通常随后发送 KILL，以信号 0 复核进程组，再完成适用的后代检查。

进程审计与客户端默认超时分别决定。PATH 候选、JavaScript 包装器、远端 Git 传输和作者脚本在成功退出后仍检查脱离进程组的后代。退出审计共用一次进程表快照；若发现存活后代，继续终止并复核。固定本地工具、隔离配置的本地 Git 和经过身份检查的原生客户端可在确认正常退出时省略快照。POSIX Antigravity CLI 仅在真实路径上验明本次原生 Mach-O/ELF 身份且执行入口身份未变时，对精确的 `plugin list --json`、本地绝对路径 install 和 enable 使用此策略；脚本 shim、身份探测、未验明或变化的入口、其它命令仍完整审计。失败、超时、取消或输出溢出仍审计；显式要求完整审计时始终执行。

macOS 上，原生程序自然退出时，向正在消失的进程组发送 TERM 或 KILL 有时会返回 `EPERM`。对于始终完整审计的命令，退出码非零但未超时、被取消或收到信号时也使用完整宽限并完成原有后代清理和检查。只有检查通过、标准输出和错误输出均完整且收尾期间没有取消，才用信号 0 复核同一组号。系统返回 `ESRCH` 时确认清理完成，保留原始退出码。原组消失后停止向该组号发送终止信号。该组仍存在、复核被拒或后代检查失败时，回执保留清理故障。

正常退出时省略快照的调用若在收尾时遇到 `EPERM`，会报告 `cleanupError`。

Linux 容器中，已退出的进程可能仍等 PID 1 回收。若 TERM 和 KILL 均已送达，且完整可见的 `/proc` 确认组内只剩单线程僵尸进程，则清理完成。活体、可见性不足、输出未到齐或命令取消均沿用相应的清理时限。

真实资格分别固定版本、OS、产品面、scope 和格式，验证安装、列出、激活、更新、移除、新会话加载、冲突与所声称组件。确定性 fake 只验证编排和失败边界。现有资格脚本及证据范围见[测试指南](../testing.md)，不能把相邻版本、help、静态源码或文件写入当完整资格。

---

<a id="5-windows-原生辅助程序windows-job-helper"></a>
## 4. Windows 原生辅助程序：文件与进程安全

权威实现位于 `native-tools/windows-job/`（Go 实现），拥有文件安全、进程观察和 Job 管理的唯一 Go 源、固定工具链和候选制品，版本与 CLI 产品完全保持一致。`aw-windows-job.exe` 仅使用固定操作集合和有界 UTF-8 JSON，**绝对不接收脚本文本**。

### 4.1 独立进程模型与生命周期

- **短命进程与专有监护**：文件和进程操作每批启动一个短命子进程；每次执行的 Job 仍由专有独占监护进程持有，**绝不使用共享后台服务、跨进程权限缓存或新增锁**。

<a id="52-安全对象管理acl-与-job"></a>
### 4.2 文件与目录安全操作门禁

- **拒绝重解析点**：文件与目录操作严格拒绝路径链和树中的重解析点（reparse points/junctions）与错误节点类型。
- **独占资源安全 ACL 初始化**：
  - 安全 ACL 初始化**只用于调用方本次成功独占创建的资源**。
  - Windows 新对象可能默认归属于 token 中的组，初始化将 owner 设置为当前用户，并使用同一已打开句柄回读 owner 和受保护 DACL。
  - **已有资源只验证，绝不重新初始化**；每个目标单独验证。
  - NULL、空、foreign、inherited、deny 和不支持的 ACE 均不能作为私有访问的证明。
  - 祖先检查仅在当前批次复用，下一次读取和删除前必须重新验证。
- **根目录无覆盖移动发布**：
  - 运行根目录使用**无覆盖移动发布**（move-without-overwrite），与 JSON 文件的替换发布明确区分。
  - 若已有文件或目录占据目标根目录，保留现场并验证现有根，仅清理本次产生的空临时 staging 目录。

### 4.3 进程快照与高精度时间戳比较

- **PID/PPID 观察属性**：进程快照中的 PID/PPID 只是瞬态观察结果。已有归属链或待确认 PID 无法读取时，清理保持未确认。
- **高分辨率时间戳精度**：
  - CLI 锁保留完整 100 ns 精度的 `win32:<.NET ticks>`；
  - 插件和 Eval 保留 CIM 的微秒精度，时间以十进制字符串传输。
  - 旧 `instance:<token>` 与启动时间身份不可比较，活跃 PID 不因两者字符串格式不同而失去锁。
- **安全停止与句柄校验**：停止进程时，必须在同一个打开句柄上严格核对创建时间戳和 token SID，核验一致后再终止并等待退出。
- **单进程 SID 缓存**：`whoami.exe` 读取当前用户 SID，并仅在单进程内存生命周期内缓存成功结果。

---

## 5. Windows 原生辅助程序：Job 管理与交付流水线

### 5.1 Windows Job 隔离与执行合同

- **接口合同分工**：
  - Eval 模块调用保留 `--config`、stdio、argv 和退出码合同。
  - 插件模块调用使用独立的私有命名 Job、owner SID、受保护 DACL、名称碰撞拒绝和 ready 通道。
- **挂起启动与强行绑定（`KILL_ON_JOB_CLOSE`）**：
  - 无论是 Eval 还是插件，均先以挂起（suspended）状态创建 root 子进程；
  - 成功将 root 进程分配加入配置有 `KILL_ON_JOB_CLOSE` 的专有 Windows Job 对象后，方才恢复（resume）子进程执行；
  - 若加入 Job 失败，立即终止子进程，**绝对不得降级为仅按 PID/PPID 执行**。
- **后代收敛与 Job 审计**：
  - 当父进程退出、超时中断、主动取消或 root 正常退出后，Windows 内核自动清理并终止 Job 内所有后代进程。
  - 停止后必须通过 Job accounting 确认 Job 内进程计数已归零。
  - 取消插件 renderer 时，Windows 可能先报告辅助进程已经退出，随后 Node 才收到 `close`。AW 设置 4.5 秒的关闭计时器。若先收到正常清理或本次强制终止的关闭通知，AW 确认中断。若计时器先触发、停止出错，或关闭时得到含义不明的 `250`、`251`，AW 报告清理未确认。
- **环境与模块路径继承**：插件后端完整继承原环境、工作目录和 stdio，包括 PowerShell 模块路径（`PSModulePath`）的有值和缺失状态。
- **Native CLI 工作目录**：普通 Windows 短路径保留调用方写法，避免改变客户端项目信任键。解析后达到 260 个 UTF-16 code unit 的路径保留既有 namespace 转换；调用方显式的 namespace 不被删除。这不证明所有客户端的长项目或 UNC 信任语义已通过资格。

<a id="51-架构与产品包交付"></a>
### 5.2 原生工具构建与交付边界

- **双架构独立交付**：
  - 显式原生构建生成两架构 EXE：`win32-x64` 与 `win32-arm64`，并连同平台 archive 和构建证据输出至 ignored staging。
  - EXE 仅打包发布至对应的 `os/cpu` 专属 npm 平台包中。
  - **干净源码与纯净主包**：源码树、Catalog 仓库及三个通用 npm 包（`@lesliechan721/aw` 等）**严禁包含 EXE 二进制文件**。正常安装不编译 Go，也不运行下载或复制 EXE 的 postinstall 脚本。
- **发布准备与资格验证**：
  - CLI 发布准备构建本次工具，并以同一组五包通过固定工具链重建、在真实 Windows x64 与 arm64 上完成资格验证，并执行六平台候选 smoke 测试。
  - Catalog-only 流程使用固定的已完成渠道 CLI，不编译 Go。
  - 升级 CLI 配套工具不改变插件声明，无须插件重新发布、重装或单独 Review；插件改变协议或消费者时仍走现有 Review。

### 5.3 低频 PowerShell 查询例外

为避免不必要的子进程开销，系统对 PowerShell 的调用施加严格限制：
- **受保护的低频例外**：仅低频 Windows 宿主 App 发现（如 Codex 注册包 `Get-AppxPackage` 与 App 可执行文件版本元数据读取）允许使用固定的单行 PowerShell 查询。
- **CI 与测试隔离**：CI 外层的 `pwsh` 运行、独立 ACL 核验、文件占用与跨卷资格验证属于构建与测试基础设施，不属于产品运行时重复启动 PowerShell 的替换范围。

---

## 6. 本机浏览器启动器

`aw ui`（实现位于 `packages/cli/src/ui/browser-open.ts`）在交互式 TTY 且未传 `--no-open` 时，使用各操作系统原生的无 shell 启动器直接唤起默认浏览器，**严禁通过 `cmd /c start` 或任何 shell 字符串拼接传递 URL**，固定使用 `spawn(command, args, { shell: false, windowsHide: true, stdio: 'ignore', timeout: 5000 })`：

| 操作系统 | 启动命令与参数 | 说明 |
| --- | --- | --- |
| macOS（`darwin`） | `open <url>` | 直接传递单个参数，避免 shell 解释 `#token=` |
| Linux / 其他 POSIX | `xdg-open <url>` | 直接传递单个参数 |
| Windows（`win32`） | `rundll32.exe url.dll,FileProtocolHandler <url>` | 无 shell 直接唤起系统 URL 处理器，避免 `cmd /c start` 的参数/元字符注入风险 |

当启动器进程报错、超时或非零退出时，`aw ui` 不视作致命失败，自动降级在终端打印可手动复制的带 `#token=` 本机地址与会话安全提示。
