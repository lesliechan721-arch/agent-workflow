# 外部适配器文档

本目录面向插件维护者和自定义适配器作者，维护注册配置、Adapter v8、后端实现、7 动词命令输出、分文件耐久落盘及运行生命周期的长期合同。普通技能调用使用 [执行器选型](../skills/spawn-subagent/references/executor-selection.md)、[外部执行](../skills/spawn-subagent/references/external-execution.md) 和 [通信](../skills/spawn-subagent/references/communication.md)，不需要读取本目录。

| 文档 | 读取场景 |
| --- | --- |
| [配置与接入](configuration.md) | 查找源码入口，维护执行器配置、权限分组与模式、任务输入和环境。 |
| [Adapter v8 协议](protocol.md) | 实现或修改 start/ready/binding/draft/answer/result/recover、初始化和通讯桥接。 |
| [运行生命周期与平台支持](runtime.md) | 维护 7 动词命令输出、单写者分文件存储、非破坏性读取、只读回拉、停止、72h 默认保留与异步清理、macOS/Linux/Windows 及安装闭包；核对验证要求。 |
| [Codex](codex.md) | 维护 app-server、CLI 来源、`codexServiceTier` 预设与冲突、精确 `turnId` 只读回拉、profile 阶段路由、黑名单、路径与 hooks 信任。 |
| [Claude Code](claude-code.md) | 维护持续会话、流式草稿与 `user uuid` 绑定、MCP 通讯及工具权限检查。 |
| [Pi](pi.md) | 维护 Pi RPC 会话、多字母单横线别名与思考强度钳位防护、私有扩展工具通信（`transport: "tool"` / `steer` 轮内注入）、续跑、活跃分支只读回拉及统一离线自省。 |
| [ACP（含 agy 等 9 预设）](acp.md) | 维护内建 ACP 适配器（9 预设、`agy` eager MCP / `auto` / 私有工具识别、`acpInspectMode` / `acpMode`、stdio MCP 降级与 `plugin` 扩展边界）。 |

公共协议与平台约束对所有适配器生效；后端文档补充各自差异。实际后端、调用工具和原生操作系统的支持范围须分别取得运行证据，不能以协议声明代替。
