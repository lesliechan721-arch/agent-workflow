# Plugin 组件与配置

根据用户需要的结果选择组件，再查询 `aw dev plugin capabilities --json`、对应 `--surface` 和公开帮助。本文件提供选择与验证方法，字段及 accepted values 由当前 CLI/Core 合同负责。

## 选择组件

| 用户需要 | 选择与核对 |
| --- | --- |
| 可按任务采用的方法或明确指令入口 | Skill；按真实客户端能力设置 model-callable/manual-only，核对最终调用 metadata |
| 常驻指令、角色或 Agent 配置 | 对应 instruction、agent/role 或 extension；Agent 内容采用 `agent-content`，模型配置服从调用方的有效约束 |
| 在事件发生时执行动作 | Hook；写明触发、输入、副作用与失败行为，用受控事件作确定性验证 |
| 访问工具服务 | MCP；按合同声明 command、env、auth、网络和权限，验证实际启动、健康与清理 |
| 脚本需要稳定调用入口、跨插件契约发现或无宿主独立命令包 | 采用 托管命令（`references/managed-commands.md`），按需选择 `kind: "command"` 独立命令插件或宿主伴生命令，声明路由、契约、运行配置和（宿主插件的）权限 |
| 改变工具或 Agent 的可执行范围 | 权限声明；范围与所需动作匹配，核对目标平台的实际支持 |
| 根据配置、scope 或状态生成内容 | 按 平台投影（`references/platform-projection.md`） 选择投影机制；只需复用上游文本片段时声明 `fragments`（零 JS），需要完整组件投影时再采用 renderer（`references/aw-artifact-renderer.md`） |

Skill 显式调用的参数与副作用在用户说明中前置；宿主可将它显示为 slash 入口，作者不声明独立 command 资源。安装和生成结果须保留相应平台的调用语义；不能只看 source frontmatter 就确认两端均生效。

Agent model 有限值由平台能力提供。Antigravity 仅接受 inherit、flash_lite、flash、pro；先查 agent.model.values，不能将精确模型 ID 静默改为另一档位。Skill 需要调用同包 Agent 时，采用 平台投影（references/platform-projection.md）的命名和引用规则；agentOverrides 的 name 改名保留公共引用键，null 声明省略。

Hook 使用 hook-handlers surface 的原生事件、反馈协议和 matcher 事实；有 nativeEvent 但 protocol 为 null 时只允许 notify。context 与 block 须有对应协议，不用通知模拟阻断。

MCP 的凭据值不进入 Skill、日志或分发包。生命周期由实际 runtime/CLI 管理，文字描述不能代替成功运行或清理证据。

## 声明配置

插件配置使用 Config Definition v5，在 manifest 的 `config` 中声明 `schemaVersion: 5`，对应 capability 为 `aw.plugin-config.v5`。common 与 platforms 保存原始定义；平台按名称替换完整 definition/field 后才展开 $ref。用户值按 defaults < common < platforms[P] 解析，无项目配置值层。

条件对象、固定标量和对象内叶级数组/KV 使用该合同提供的结构能力；保存、呈现和运行资源共用该合同，不另写插件专用校验，也不把容器改存成 JSON 字符串。只在 Agent 内容中说明影响任务选择的非显然规则，字段表和默认值保留在其权威声明。

敏感字段沿当前合同限制为顶层 string，且不带 default 或 choices。Skill 产物和运行配置读取只使用允许的非敏感键；renderer 的 configKeys、敏感配置批次与输出隔离采用 Artifact renderer（`references/aw-artifact-renderer.md`）。

配置 helper 只完成合同允许的辅助任务；输出应确定、可测试。不要用 helper 重建另一套配置状态或隐式安装依赖。

固定对象的属性可声明一层对象数组，例如 `defaultPool.candidates[]` 或 `executors[].models[]`。内层 `items` 可复用本地或跨插件定义，展开后需为固定叶级对象；可声明 `variants`（派生 `aw.plugin-config-nested-object-variants.v1`），公共及分支属性可含标量、`type: "set"`（有限标量去重集合，派生 `aw.plugin-config-set.v1`）、标量数组与标量字典，不得再含对象数组。每层数组均可用 `validation.uniqueBy` 约束标识。跨插件复用同源直接依赖的公共 `config.definitions` 或 `config.presentation.summaries` 时使用 `<pluginName>#/config/definitions/<Name>` 或 `<pluginName>#/config/presentation/summaries/<Name>`（派生 `aw.plugin-config-cross-plugin-ref.v1`），构建期按拓扑序展开。

需要从另一插件的对象数组选择标量 key 时，使用 `valueRef.plugin`，并显式声明同 source 的直接安装依赖和 `aw.plugin-config-cross-plugin-value-ref.v1`。省略 plugin 仍是本地引用。provider 必须满足原有字段、uniqueBy、类型及非敏感约束；consumer/provider 采用同一平台，候选使用已保存配置，不读取另一插件的未保存草稿。字段与关联校验以当前 capability registry 和完整作者验证为准，不在 renderer 自建跨插件配置读取。

同一字段需要在每个平台单独设置时，在 v5 顶层字段声明 `platformOnly: true`。若同一共享对象只需按平台设置部分属性，在固定对象或对象数组项的标量、`set` 或标量数组属性（含变体分支）上声明 `platformOnly: true`。顶层对象标量属性派生 `aw.plugin-config-platform-only.v2`，内层对象数组项的标量属性派生 `aw.plugin-config-platform-only.v3`，叶级 `set` 或标量数组属性派生 `aw.plugin-config-platform-only.v4`；可同时需要多项。公共视图递归隐藏平台专属属性。`clearsOnChange` 写在固定对象的标量属性上，列出修改它时需要确认清除的同级属性。用 `aw dev plugin requirements` 检查源码派生的 platform-only、ref-override、cross-plugin-ref 与 clears-on-change 能力。

摘要只影响展示：`join.omitMissing: true` 跳过缺失或隐藏属性，派生 `aw.plugin-config-summary.v2`；`parts[].format: "count"` 展示数组或 `set` 项数，`fieldViews.<field>.propertyViews.<property>.itemSummary` 为内层固定对象数组指定元素摘要，两者均派生 `aw.plugin-config-summary.v3`；`parts[].format: "list"` 按规范序以 `, ` 拼接 `set` 或标量数组元素，派生 `aw.plugin-config-summary.v4`。按 `aw dev plugin capabilities --surface config --json` 检查合法路径和组合。

实时建议使用 `aw.plugin-config-suggestions.v2`。标量与 `set` 字段/属性可声明 `suggestions: { provider, dependsOn?, hint? }`（`set` 建议及含 `set` 目标的复合对象建议额外派生 `aw.plugin-config-set-suggestions.v1`）；固定对象及两层对象数组项再声明可同时修改的 `targets`（内层另派生 `aw.plugin-config-nested-object-suggestions.v1`）。复用模型组合时可在对象 `$ref`（含 `items.$ref`）上完整替换 `suggestions`，或做部分补丁覆写 `{ hint?, title?, description? }`。提供方在 `scripts.config.suggestions` 注册 Node 入口，跨插件时填写同源直接依赖的 `plugin` 裸名。按 stdin 的 `kind`（`scalar` / `set` / `object`）返回单元素值或两级对象的 `set`、`unset` 候选（`set` 目标属性在 `set` 补丁中传入规范化数组），叶项可用 `recommendedHints` 标出适用档位。响应带 `schemaVersion: 2`，按实际情况返回 `ok`、`not-applicable`、`no-probe` 或 `unavailable`。在已启用平台用 `aw plugin config suggestions <source/plugin> <field-path> --platform <platform> --json` 验证对象、标量与集合路径（如 `defaultPool.candidates.0.efforts`）；公共层仍声明对象建议但当前分支无可编辑目标时，AW 不调用提供方。POSIX 探针及其后代须留在 AW 进程组内。

跨插件复用按配置/平台渲染的文本片段时，使用 `aw.artifact-fragments.v1`：提供方在 Manifest 声明 `fragmentProviders.<name>`（可选 `providerConfigKeys`）和 `scripts.fragments.render`，消费方在 Manifest 声明 `fragments.<slot>: { plugin, provider, configKeys?, params? }`，并在非 author-only Skill Markdown 正文（不含 frontmatter）或 `InstructionContent.content` 中以双花括号包裹 `aw.fragment:<slot>` 引用。消费方无需自带 JS renderer，同时仍自动纳入配置影响分析、只读漂移检测与便携导出。

## 读取本次安装生效的配置

runtimeConfig 位于动态 Skill 组件，不是静态 Skill 或 Manifest 顶层字段。需要该能力时采用完整组件 renderer，并声明 aw.installed-runtime-config.v2。keys 非空、无重复，属于 artifacts.configKeys 的非敏感闭包；平台须实际支持此运行合同。

AW 在最终 Skill 注入 reader 和配置快照。脚本从真实调用位置解析该产物的 reader，不读最新全局 store，不手写保留 receipt。保存新配置不改变已安装产物。按实际平台及 render scope 验证；共享包配置来源见 renderer 方法。共享命令脚本使用 托管命令（`references/managed-commands.md`）的 `common` 或 `platform` 运行配置快照。

## 生命周期与交付

安装前环境校验或外部工具安装使用 `scripts.preApply`，读取 preApply（`references/aw-pre-apply.md`）。它在目标 preflight 后、cleanup 或 AW-owned 写入前运行；失败阻止该目标写入，外部动作的恢复由现有合同负责。构建期 Node 依赖和插件安装依赖分别按 构建与共享（`references/build-and-sharing.md`） 处理。

实现后验证真实受影响的组件和平台 final。README 说明用户可观察能力、入口、权限和限制；不复制 manifest 字段全集或内部生成算法。
