# Web Feedback

零依赖轻量网页批注与多候选原型对比插件：用同一套页内批注浮层覆盖离线单页/多候选 UI 原型、受控浏览器窗口与已登录日常 Chrome 网页，把点选、划词、框选、轻样式/改字预览、移动意图、整页意见、细项偏好与图片附件统一落盘为只读批次，方便在同一对话中继续迭代。

## 安装

需要 **Node.js 22.12.0 或更高版本**。

```bash
aw target set codex claude
aw plugin install web-feedback --scope user
```

支持全部 8 个 AW 目标平台（Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI、Grok Build 与本机 `generic`），零必填配置，全平台共享同一纯静态 Skill 与托管命令包。

- **离线打包与本地接收器**：开箱即用，无需额外工具。
- **受控浏览器入口（可选）**：需要本机已安装 `agent-browser` CLI。
- **已登录日常网页入口（可选）**：运行导出子命令生成自包含 Manifest V3 目录，在 Chrome 的 `chrome://extensions` 加载一次即可使用。

## 包含的 Skill 与三种入口

| Skill | 什么时候使用 |
| --- | --- |
| [`web-feedback`](skills/web-feedback/README.md) | 打包多候选 UI 原型对比壳、在受控浏览器注入浮层并拉取批注，或配合 Chrome 扩展与本地接收器收集已登录网页反馈 |

三种入口共用同一套顶层浮层（可穿透原型原生弹窗、下拉菜单与高叠层视图直接点选批注）、紧凑图标底部胶囊、5 类批注工具（单元素点选含浏览态 `Alt+X`/`Alt+点击` 拾取与默认折叠的「调样式 / 改字」可撤销预览、划词、框选空白区域、零改写 DOM 移动意图标注、整页意见）、可选双栏细项偏好汇总核对卡（选项直显单/多方案归属胶囊并支持可选锚点滚动定位）与贴图，最终收敛到同一套只读 `batches/batch-NNN.{json,md}` 与 `attachments/<id>.<ext>` 目录：

1. **离线单页与多候选对比壳**：把单页 HTML 或 `≥2` 个独立候选 HTML 打包为全视口离线文件（各候选独立 `srcdoc` 隔离样式、统一标注「方案 A / 方案 B」、切换保留滚动、交互状态与未保存批注草稿）；本机桌面场景支持 `receiver start --serve <html-file> --open` 自动打开默认浏览器并免配对直连（在线直连与受控拉取正常态将「下载 JSON」收纳至「离线导出 ▾」以防误点），纯离线也可直接复制 Markdown、下载 JSON 或按需粘贴配对码。
2. **受控浏览器**：通过 `agent-browser` 专用会话注入浮层（已加载脏表单页支持单标签免刷新注入），用户完成锁定后由 Agent 一键拉取落盘。
3. **Chrome 扩展**：在任意已登录标签页点击扩展图标打开弹窗，粘贴配对码并点击「开始批注」免刷新挂载浮层，经扩展后台回传本地接收器（绕过目标页 CSP）。

多候选对比页和带 `--choices` 的单页可以边看边选。底部胶囊的「选择」显示已答题数和当前总数。点击浮卡里的「定位」会切到对应方案并在浮卡上方高亮目标，浮卡保持打开。没有细项时，多候选页只显示一行候选偏好。点「完成/发送」后仍可在汇总卡中修改选择、定位和核对批注。

## 典型用法

```text
把 artifact/a.html 和 artifact/b.html 打包成全屏多候选对比页，顺便启动本地接收器让我直接点选批注。
```

```text
在 http://localhost:3000 打开一个带批注浮层的受控浏览器窗口，我标完问题后你把这一批反馈拉下来。
```

```text
导出 Chrome 批注扩展并启动本地接收器，我要在已登录的后台页面直接圈出几个布局问题。
```

## 宿主权限与安全边界

- **宿主命令审批**：在 5 个支持通用命令权限投影的 Native 宿主（Codex、Claude Code、Antigravity、OpenCode、Grok Build）上，仅只读查询子命令（`overlay-path`、`receiver status`、`receiver wait`）投影为默认放行，写盘与进程控制子命令（`pack`、`ingest`、`extension`、`receiver start|extend|stop`）遵循宿主默认审批；Pi 与 GitHub Copilot CLI 暂无通用命令权限投影，安装/同步回执会回报 `invocationPolicyNotApplied` 并沿用宿主默认审批；`generic` 平台自动跳过继承的托管命令权限投影。
- **只读反馈、绝不代表批准**：提交批注、样式/改字微调、移动意图或勾选候选/细项偏好仅表达“完成本轮反馈收集（`feedback-only`）”，绝不等价于方案已批准，也绝不自动写入或修改批准/决策结论文件。
- **本地回环与隐私隔离**：本地接收器仅绑定 `127.0.0.1` 随机端口并强制校验单行 Bearer 配对码、拒绝跨站 `http(s)://` 请求；`pack` 与 `--serve` 均面向可信的本地原型 HTML，托管预览仅在内存中为该会话随机路径 `/s/<launchToken>/` 注入仅限健康检查与提交反馈的会话凭证（不可用于 `extend`/`stop`，绝不改写磁盘 HTML，会话停止或过期后路径与凭证同步失效），默认空闲 60 分钟退出（上限 4 小时），停止或过期绝不删除已有批次与图片；扩展仅在用户主动点击的标签页挂载，配对凭证仅驻扩展本地存储、绝不暴露到目标网页 DOM；批注记录默认剥离 `/s/<launchToken>` 前缀、URL query 与敏感 hash，不采集密码或表单值，图片按魔数校验（仅 PNG/JPEG/WebP/GIF，单图 ≤10 MiB、单批 ≤20 张）。
- **断连不丢草稿**：接收器未启、过期、断连或发送失败时保留全部未提交批注与图片草稿并自动直接展开「下载 JSON」，可随时重配对重试，或直接复制 Markdown（零 base64 占位）/ 下载 JSON。
- **不适合使用**：纯源码、文档或文本评审（无渲染网页）；只需常规浏览器预览、多视口截图或控制台/网络排查而无需页内批注；从零制作原型或替用户记录方案批准/接受结论；直接改写目标页面 DOM 树的拖拽重排或自动修改项目源码（浮层仅提供页内可撤销样式/改字预览与零改写 DOM 移动意图记录）。

Skill 详细说明见 [web-feedback Skill](skills/web-feedback/README.md) 与 [SKILL.md](skills/web-feedback/SKILL.md)。
