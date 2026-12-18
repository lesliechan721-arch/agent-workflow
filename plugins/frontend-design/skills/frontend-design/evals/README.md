# Frontend Design Eval

这些用例采用 `aw.eval-suite.v1` 格式提供（`trigger-cases.json` 13 例、`behavior-cases.json` 16 例）。`trigger` 检查是否加载，不要求成为第一个入口；`behavior` 检查实际产物、方向探索门禁、模式分叉、交互工艺、范围和证据。各 case 自带输入、允许写入路径、断言及判定理由。

行为族覆盖开放展示页的写码前方向探索、用户授权直出的新页面、非 Hero 即时简历文稿、操作型后台的克制密度与浮层/动效修补、带多条业务约束的配置弹窗反过度解释、导航吸顶与筛选/装饰噪音治理、非表格内真实业务状态保留对照、无设计文档的既有系统、三分栏只读检查、高频快捷键动效、浮层锚定与触屏悬停隔离、中文数据窄屏适配、已确认原型的局部委派，以及明确授权的视觉重做。委派 fixture 是人工构造的本地消费测试，不证明真实工作流端到端交接或独立性。

手势回归包含自定义音量控件的修复与正确对照：前者已有拖动和键盘操作，但缺少单指针非拖动路径；后者只增加可点击、可轻点的等效控件，不应因仍支持拖动而被判错。判定依据是 [SC 2.5.7](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html) 与键盘要求须分别满足，允许按钮、数值输入等有效替代。这两个用例仅覆盖拖动，不代表多点、路径手势、必需例外或真实触屏设备已验证；模型执行与复核状态见下文。

语义与视觉质量由实际模型结果及合格评审判断，不用 prose 正则、固定字体、截图张数或文件长度代替。没有动画可以是高频操作的正确答案；表格局部横向滚动也可以是有效适配。新增确定性测试仅应保护公开结构或真实产物边界，现有 AW validator 能覆盖的合同不再复制实现。

带 `holdout` 标签的项应在候选方法固定后才用于比较；标签只用于人工选择，不是运行器提供的隔离保证。若已用其结果调整正文，应重新保留未用于调整的任务。当前用例由作者编写和自检，尚未做独立 Oracle 复核，也没有模型运行结果。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
