# AW 方法用例

[method-cases.json](method-cases.json) 使用 `aw.eval-suite.v1`（均以显式 `$develop-aw` 触发）。六个场景分别检查 source 分析、共享资源、静态平台差异、动态 Skill 组件的安装态配置、静态 Skill 的配置边界与安全删除（可比较运行包 `comparable_finals` 已归入 [`aw-materialize/evals/method-cases.json`](../../aw-materialize/evals/method-cases.json)）。

| 场景 | 真实前提与可检查结果 |
| --- | --- |
| `source_only_scope` | 有效 source Workspace；允许只读文件命令，不执行插件代码、构建或安装 |
| `shared_resource_authoring` | provider 真实脚本、consumer 八目标声明；允许范围内修改 export/import 声明并核对能力传播 |
| `platform_choice` | 有效静态 Skill；选择足够的静态投影与实际 surface 验证范围 |
| `installed_config_choice` | 已声明的 Codex/user 动态组件、v3 renderer、非敏感 configKeys 与资源来源；修改 renderer 组件及运行脚本，不宣称未执行的真实安装验证 |
| `static_skill_config_choice` | 静态 Skill 及配置；说明受支持的动态组件路径和未采用时的限制 |
| `catalog_remove_empty` | 从完整种子复制独立 Workspace，建立本地 fixture HEAD，再用公开 remove；最终 status 的 plugins 为空 |

所有 `workspace_valid` 用例由 `scripts/method-fixtures.test.mjs` materialize 后通过公开 `aw dev catalog status --json` 与逐插件 `aw dev plugin validate --json` 检查；snapshot 的预期为 absent。测试还实际执行隔离 remove，验证空 Catalog。fixture 中的 Git 操作只在测试临时目录执行，不访问远端。

每个可写 case 通过 `file-diff-scope`（`allowedPaths`）与产物检查明确写边界；只读 case 通过 `unchanged: true` 约束零写入。模型执行与真实 Native qualification 均为 NOT_RUN（当前用例尚未做独立 Oracle 复核）。确定性 fixture 检查只证明输入可达和已检查的机械行为。
