| 多步批量编辑、迁移或提交排序 | **Sequence Verifiable Units**：每小单元闭环验绿再推下一步；先失败测试再修复、先减法再重塑、先基线再优化 | `principles/sequence-verifiable-units.md` |
| 非平凡编辑、迁移、分析或比对 | **Build the Lever**：确定性脚本胜过扇出子代理（跨多文件同形迁移优先用 AST codemod，优于正则替换与手工/子代理逐文件修改，并将 codemod 脚本作为可复跑评审证据）；手工做完第 1 份后写最小可复跑脚本检验（长期检查入 diff；一次性迁移脚本落 `<task>/tmp/` 或仓外临时目录；只读路线仅落仓外临时目录） | `principles/build-the-lever.md` |
| 连续两次同前提修复失败同一检查 | **Attack the Premise（硬停）**：立刻停手不再打同类补丁，一句话写下共同前提并跑直接证伪实验 | `principles/attack-the-premise.md` |
| 同一指令或纠正第 2 次出现 | **Encode Lessons in Structure**：优先把规则编码为结构与机械检查而非叠文字（架构消除 → 类型/Lint/CI 强拦 → 行为测试 → 文档）；新防线须先用坏样本跑红再删被替代文字 | `principles/encode-lessons-in-structure.md` |
| 大输出、大文件、批量读或阶段切换 | **Guard the Context Window**：大负载外移子代理/文件，主线程传指针；阶段边界先分流是否留在当前会话（切环境提示启动 `dev-handoff` / 独立子任务派子代理），留本会话按 `继续 > 建议用户清空（先留指针）> 建议用户压缩` | `principles/guard-the-context-window.md` |
