# Git PR

通过手动调用，先只读核对分支改动与远端态并展示确认预览，经用户确认后按需普通推送并默认创建远端 `ready` PR / MR（支持 `draft` 与缺 CLI / 显式草稿降级）。

## 怎样调用

在 Codex 中使用 `$git-pr`，在 Claude Code 中使用 `/git-toolkit:git-pr`，在 Pi 中使用 `/skill:git-pr`，在 OpenCode 中使用 `@git-pr`，在 Grok Build 中使用 `/git-pr`。可选附带基线 ref、`draft`、标题线索或“仅生成草稿”。

```text
$git-pr 目标分支 main，先给我看预览，确认后创建 ready PR。
$git-pr draft 基于 release/1.0 创建草稿 PR。
$git-pr 仅生成草稿，不要推送或创建远端 PR。
```

技能声明仅由用户显式调用。使用 `generic` 文件时，读取文件的客户端决定是否执行这项限制。

## 适合使用

- 功能分支已完成本地提交，希望生成结构清晰、带最小视图与风险标注的 PR 并经确认后推送建单。
- 缺少 `gh` / `glab` 或暂不想推送时，快速生成同格式本地 Markdown PR 草稿。

## 工作方式

1. **只读预检**：核对当前非 detached 分支、目标 remote（多 remote 优先取 tracking remote，有歧义停问）、实时远端默认分支与目标 `base`、相对基线的已提交差异（隔离工作树改动）、未提交改动、远端实时同步态、forge CLI 登录态与同分支已有 open PR / MR。
2. **预览并待批**：默认生成 `type(scope): subject` 标题（仓库或用户指定模板则优先遵循）与 3 段正文（仓库指定 PR 正文模板如 `.github/PULL_REQUEST_TEMPLATE.md` 时优先遵循并守住证据诚实与风险底线；默认含 `## Summary`［按需 `0–N` 种最小视图，琐碎改动仅文字］、`## Evidence`［`Before` / `After`，不编造］、`## Merge Danger`）。远端模式下将正文单次暂存于仓外系统临时文件，预览展示 `head → base`、`ready` / `draft` 状态、推送计划、标题、关键摘要与临时文件路径（可按需展开全文或局部修改）；命中已有 open PR 时置顶链接与覆盖正文警示并按目标 `head` 对齐正文。
3. **确认后执行**：仅在用户确认后执行普通 `git push -u`（如需）并直接复用已确认正文创建或更新远端 PR / MR，成功后清理临时文件并返回 URL；远端不可达、缺 CLI、未认证或要求仅草稿时降级输出本地草稿。

## 安全边界

- 确认前不改动仓库文件、Git 状态或远端（仅允许在系统临时目录暂存 PR 正文草稿）；绝不静默 `git add` 或 `git commit` 未提交改动。
- 绝不执行 `--force` / `--force-with-lease` 强推（历史分叉立即停报）。
- 绝不在默认主分支（如 `main` / `master`）直接推送或建 PR。
- 绝不自动合并 PR；同分支已有 open PR 时在单次预览中置顶链接与覆盖警示并按目标 `head` 对齐正文（切换推送/仅改文案计划须重起草再确认），不重复建单。
- 不会自动拉起，也不影响 `git-commit` 与 `git-reconcile`“绝不执行 `git push`”的边界。

主要指令见 [`SKILL.md`](SKILL.md)，视图菜单致谢见 [`CREDITS.md`](CREDITS.md)。
