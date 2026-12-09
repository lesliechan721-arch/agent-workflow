# 执行估算、权限与安全

准备执行 `aw-skill-eval run <spec.json> --audit <audit.json>` 前读取。

## Provider 调用估算

- `trigger`：`cases × runs × variants`；
- `conversation`：上述 provider attempts 的 2 倍（conversation + grader）；
- `workflow`：`cases × runs × variants` 个 Engine attempt，后代 turn 取决于真实委派；
- `custom-process`：调用数与副作用未知，任何执行均须明确授权。

## 进程、权限与凭据

内置 provider 会访问模型网络并使用现有凭据环境，但不读取或显示凭据值。`custom-process` 是可信协作进程，不是任意程序 sandbox。

Engine 在创建输出目录和启动模型前执行权限、macOS Codex/keychain 与进程管理预检：

- **会话 Full Access 与进程管理**：默认 `managed` 模式要求整个 Codex 会话具备 Full Access 语义且进程树检查可用；单次 `sandbox_permissions=require_escalated` 不改变会话权限。被拒绝后说明如何切换整个会话，不自动重试或绕过。
- **非受管模式边界**：仅当用户明确接受本次风险，才可传 `--allow-unmanaged-processes`。该模式只尽力终止直接 provider child，不保证后代进程清理，且不绕过 macOS 检查；`managed` 模式同样不承诺宿主崩溃或强制结束后的完整清理。
- **macOS 可执行入口与 Keychain**：Engine 解析实际 Codex 可执行入口并只读检查 keychain search list；cmux shim/wrapper 或 `accountsKeychainExport` 会阻断执行。严禁修改用户 keychain、可执行入口或环境来绕过；只披露状态，不读取或显示凭据值。

## 失败与诊断

- 不自动重试；
- validator 失败属于机器合同错误；
- `aw dev eval check --json` / `aw-skill-eval doctor --json` 仅用于安装/升级、用户显式请求诊断或模型已启动后的 run 失败定位；普通成功路径与启动前明确拒绝不追加诊断链，诊断输出不替代 Spec/Audit/Result，也不授权重试。
