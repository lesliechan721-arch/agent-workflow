# AW Materialize

在读取、评审或修改含待展开、注入或动态生成源的 AW host 插件 Skill 时，负责物化并校验目标平台的完整运行包，确保所有修改映射回权威源码并完成验证闭环。

## 适合使用

- 评审或修改使用了 `skillIncludes`、`fragments`、`skillRuntimeFiles`、`generatedSkillRuntimeFiles`、`templates`、`fileRules`、Agent 占位符或动态 `artifacts` 渲染器的 AW host 插件 Skill。
- 缺少与目标平台（8 个标准目标之一）、作用域或配置匹配的最终运行包，需要准备隔离副本核对真实交付内容。
- 比较基线与候选改动时，需要保留完整工作区输入并在相同 profile 下生成可对照的运行包与来源绑定。

## 不适合使用

- `kind: "command"` 无 Skill 独立命令插件，或非插件 Skill 的常规应用/CLI/Core 源码与测试夹具。
- 不含展开、注入或动态渲染的普通纯静态标准 Skill（直接读源码或使用 `agent-skill` 即可）。
- 终端用户查询、安装、配置或排错 AW 插件（改用手动入口 `aw-help`）。
- 新建插件、设计配置 Schema 或发布 Catalog（改用手动入口 `develop-aw`）。

## 工作方式与边界

- **先取证后物化**：优先通过只读 `aw dev review inspect` 核对已有产物是否处于 `ready` 且匹配当前输入；缺少当前产物且任务授权本地准备时，再通过 `aw dev review prepare` 向新隔离目录生成运行包。
- **尊重只读限制**：若明确禁止运行 build 或 renderer，仅输出源码观察并标注未核验最终运行包，不会通过其他命令绕过限制。
- **修改回写权威源**：所有改动落在权威 Skill 源、共享提供方或动态渲染器源码，绝不直接编辑生成的 `final`，并在修改后按范围运行 `validate` / `test` / `build` 验证闭环。
- **模型可自动调用**：默认允许模型在命中非标准 AW host 插件 Skill 时自动加载，也可由用户显式触发。
