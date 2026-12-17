# Develop AW

面向 AW 插件与 Catalog 作者的手动开发入口：实时读取本机 `aw dev guide` 同源开发指南与 CLI 能力定义，协助完成插件创建、修改、验证、本地开发源刷新及安全可控的 Catalog 发布。

## 适合使用

- 在 AW Catalog Workspace 中新建、修改、验证、测试、构建或安全删除插件。
- 设计 Manifest v4、Config v5、托管命令、原生工具、构建共享或跨平台投影，并从本机 CLI 取得与当前版本一致的规则与能力定义。
- 维护 Catalog 版本、激活或刷新本地开发源（`aw dev source sync`）、生成 GitHub Actions CI 工作流（`aw dev catalog init-ci`）或执行受控的 Catalog 发布。

## 不适合使用

- 仅需读取、评审或修改单个含待展开/注入/动态源的 AW host 插件 Skill 并物化其最终产物（由自动触发的 `aw-materialize` 护航即可）。
- 编写或只读评审普通纯静态标准 Skill 及 Eval 用例/Oracle 质量（直接使用 `agent-skill` 与 `agent-content`）。
- 终端用户查询插件手册、安装或配置排错（改用手动入口 `aw-help`）。
- 校验 `aw.eval-suite.v1` 套件、跑前预演估算、运行模型评测或对冻结产物做跑后归因（改用 `aw-skill-eval`，运行前须经预演与明确授权）。

## 调用方式与边界

本 Skill 仅支持用户显式调用（如 Codex 使用 `$develop-aw`，Claude Code 使用 `/aw-development-toolkit:develop-aw`），默认关闭模型隐式触发；`generic` 目标保留手动意图元数据并附平台降级提示。

- **同源事实**：所有主题指南与命令参数均通过本机 `aw dev guide` 与 `aw <cmd> --help --json` 实时获取，不在插件内复制易漂移的离线手册。
- **修改边界**：所有更改落在授权的权威源码与提供方，不手工编辑生成快照或最终运行包。
- **发布安全红线**：仓库已配置 CI 发布工作流时，严禁绕过 CI 在本地强推远端发布分支；凡涉及远端推送、打 tag、触发发布工作流或罕见本地直推 `publish apply`，必须先展示完整目标与计划（本地直推须含完整 `planDigest`，缺必需字段即停）并获用户当次明确确认。
