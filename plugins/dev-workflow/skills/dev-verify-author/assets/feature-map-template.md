# <App> Feature Map

> 按用户能力组织，而非按源码目录组织。每个核心功能严格包含下方四个 H2，并落盘于标准参考目录（独立页写相对生成 Skill 根目录的 `<references/features/feature-slug.md>`，紧凑仓库可合并至单文件 `<references/feature-map.md>`）。所有功能页统一由 `SKILL.md` 的 `Drive` 段直接 1-hop 索引，避免两跳嵌套索引链；缺前置条件时记失败并写入 `Gotchas`，绝不削弱场景换绿灯。

## 索引行格式（内联到 `SKILL.md` `Drive` 段，或作为单文件 `<references/feature-map.md>` 顶部索引）

| 用户能力 | 定向命令（相对 Skill 根） | 场景文件 / 小节（相对 Skill 根） | 前置条件 | 最近实跑状态 |
| --- | --- | --- | --- | --- |
| `<功能名称>` | `<定向子命令>` | `<references/features/feature-slug.md>` | `<数据/账号/环境前提>` | `<已实跑 / 失败 / verified-unreachable / 待核验>` |

---

# <功能名称>（`<references/features/feature-slug.md>`）

- **契约来源**：`<repo>/<该能力对应的公开文档、CLI/API 规格或架构合同路径>`（仓库路径统一带 `<repo>/` 前缀，避免与 Skill 根相对资源路径混淆）
- **维护触发**：`<用契约级语义写清何种参数、退出码、状态流或可见行为变更需同步本页；不写细碎源码路径 glob 或易腐烂 commit 字段>`

## Sub-features

- `<该用户能力包含的子路径：主流程、边界、错误恢复>`

## How to get to it (user POV)

- `<从用户视角如何进入该功能、前置状态及代表输入>`

## Driving it with <harness>

- **驱动步骤**：`<使用稳定句柄/真实命令的精确操作序列>`
- **可观察通过终态**：`<用户可见结果 + 持久存储/文件/外部副作用读回>`
- **证据采集**：`<需保存的命令输出、截图或状态快照>`

## Gotchas

- `<已知环境坑、缺失种子前提、易踩时序或失败信号>`
