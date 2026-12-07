命中下表直接按中列硬判据执行；遇到复杂或高风险情形需要完整检验方法、边界与反例时，**只按需读取右列命中的单个原则文件**（不要全读）。**凡某条判据改变了具体选择，在最终回复中用一句白话说清改变了哪个决定（原则名可按需轻附括号便于追溯）**：

| 触发时机 | 原则与硬判据 | 按需展开 |
| --- | --- | --- |
| 评估改动范围、重构或想加抽象/层/配置 | **Laziness**：先减法再建设（删死代码、单调用方 wrapper 与冗余校验）；收拢同一决定到单一真相源 | `principles/laziness.md` |
| 写核心逻辑之前 | **Foundational Thinking**：先定核心数据形状、状态所有权与并发边界；脚手架与验证基线先于功能 | `principles/foundational-thinking.md` |
| 新要求进入既有设计 | **Redesign From First Principles**：先问“若它从一开始就是前提，结构该是什么”，别只在旧路末尾叠补丁 | `principles/redesign-from-first-principles.md` |
| 写有状态逻辑或分支扩散 | **Model the Domain**：红灯——新需求让 `if/else` 再多一支或加第二个联动布尔值 → 改状态机/可区分联合/查表 | `principles/model-the-domain.md` |
| 定义类型或公开签名 | **Type System**：给同原语不同语义做区分类型；外部数据在边界解析成领域模型；从权威 schema 派生 | `principles/type-system.md` |
| 接入外部输入或框架适配 | **Boundary Discipline**：两问——数据此刻是否跨信任边界？核心逻辑能否抽成薄壳调用的纯函数？ | `principles/boundary-discipline.md` |
| 审视难读或易改错的代码 | **Minimize Reader Load**：**30 秒测试**——新读者能否在 30 秒内答出“X 从哪来”和“谁能改 X”？作用域 `返回值 > 局部 > 字段 > 模块 > 全局` | `principles/minimize-reader-load.md` |
| 替换内部接口 | **Migrate & Delete in One Wave**：同一波迁完所有内部消费者（含字符串、配置、生成源）并删旧路，不留内部双轨 | `principles/migrate-and-delete.md` |
| 并发执行者可能写同一目标 | **Separate Shared State**：两 worker 改同一 `state.json` 不同字段仍是共享写入；先拆独立文件/worktree 再谈锁 | `principles/separate-shared-state.md` |
| 命令或循环会重试、中断、重启 | **Idempotency**：按“当前真实状态 vs 目标”算下一步，写临时文件后原子重命名；检验任意步崩溃与重复跑 | `principles/idempotency.md` |
| 公开 API、CLI、UI 或交互改动 | **Experience First**：先走一遍错误态、空态与部分完成态，不把内部细节甩给调用方，每条报错给出可恢复动作 | `principles/experience-first.md` |
