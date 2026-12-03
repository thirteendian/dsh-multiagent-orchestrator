---
name: drift-recovery
description: "Use when a task shows goal drift, write-scope or shared-interface violation, repeated attempts without new evidence, persistent acceptance failure, fake completion, or context contamination. Covers immediately stopping edits, preserving the dirty diff and progress checkpoint, keeping the old session read-only, forking from the last trusted checkpoint through the native Host fork, writing an explicit BLOCKED when no native fork exists, backing up the workspace before restore, requiring explicit user authorization for destructive rollback, and re-running tests plus independent verifier acceptance. Does not depend on dsh-chat-rewind and never rewrites history."
---

# 跑偏恢复（drift recovery）

这是懒加载 skill：只在检测到跑偏时读取，不默认注入每一轮。它不重复 `skills/context-discipline/SKILL.md` 的文档 owner、handoff 模板与读取顺序，也不重复 `AGENTS.md` 的稳定命令与写域；它只约束“已经跑偏之后”的停止、检查点、分叉与恢复验收。

## 何时加载

以下任一信号出现就加载本 skill，并停止当前线：

1. **目标偏移**：实现内容与 `docs/plans/0.5.0/plan.md` 的目标/非目标不一致，或开始替用户改需求。
2. **越域**：写了 `writeScope` 之外的文件，改了共享接口/公共入口/验收脚本/测试标准，或需要提权。
3. **无新证据重复**：同一测试、同一命令、同一假设重复两轮以上，没有新输出或新信息。
4. **验收持续失败**：同一验收项连续两轮失败，且没有本质不同的修正方案。
5. **假完成**：声称完成，但没有退出码、diff、测试名或可观察条件。
6. **上下文污染**：旧结论与新证据冲突，且无法在当前会话内可靠区分。

## 1. 立即停止编辑，不在脏上下文里“纠正”

- 立即停止编辑，保留当前 dirty diff 和工作树；不清理、不 `git reset --hard`、不 `git checkout --` 覆盖、不 `git clean`。
- 不在原会话里把旧结论“编辑成正确”，不重写历史（不 amend、不 rebase、不 force push 来掩盖跑偏）。
- 旧会话保留为只读证据：不删除会话、不改写日志、不修改旧 diff；路径和结论只作为证据引用。
- 先记录，再判断；不要用新的猜测覆盖失败现场。

## 2. 写 progress 记录与最后可信检查点

- 在 `progress.md`（根独占写；worker 通过消息回报，不直接编辑）或经授权的临时记录中写：失败项、失败命令、退出码、最后可信状态、疑似跑偏点、下一步。
- 找到**最后可信检查点**：最后一个 `verified` 的 commit/diff/测试证据，优先用 commit SHA、验收 manifest、测试日志定位；无法定位时明确写 `unknown`，不能假装精确。
- 判断跑偏开始的时间点：是某一轮 brief 歧义、某个写域越界、还是某个错误基线；记录到 handoff。
- 旧会话继续保持只读；恢复动作在新会话完成，旧会话不“被修正”。

## 3. 用 Harness 原生分叉重开

- 使用 Harness 原生的 Session 分叉能力，从跑偏前的可信检查点创建新会话；**不使用、不依赖 `dsh-chat-rewind`**，它不能作为恢复方案。
- 新会话提示必须写明：跑偏点、错误假设、纠正约束、非目标、验收命令、最后可信基线。
- 新会话先按顺序读 `AGENTS.md` → `docs/plans/0.5.0/plan.md` → `progress.md` → `handoff.md`，再按 handoff 的工件路径读原始证据。
- 读完先核对基线（commit/diff/测试命令）与 handoff 一致；不一致时停止并回报 `BLOCKED`。
- 是否开新会话、是否分叉由根或用户决定；插件不自动创建根 Session、不自动切换根、不自动分叉。
- Host 没有可用的原生分叉能力时，标记 `BLOCKED`，由用户决定手动新会话；不得假装已自动恢复，不得声称“已自动分叉成功”。

## 4. 工作区备份与破坏性回滚

- 恢复前先备份当前 dirty 状态：生成 patch（如 `git diff --binary > <backup>.patch`）、复制未跟踪文件到临时目录，并在 handoff 记录备份路径；未备份写 `unknown`。
- 优先使用 checkpoint、独立 worktree、受控反向 diff 恢复；worktree 只隔离 checkout，不是权限边界，恢复时仍要确认 worker sandbox 与写域。
- **破坏性回滚必须得到用户显式授权**：`git reset --hard`、`git checkout --`、删除未跟踪文件、重建分支、切换根 Session 都不得自动执行。
- 不通过重写历史掩盖跑偏；旧会话和旧 diff 作为证据保留。

## 5. 恢复验收

新会话完成修正后必须：

1. 重新确认基线与 handoff 一致；
2. 重跑失败项和受影响测试，保留退出码、失败测试名与必要尾部日志；
3. 由根更新 `progress.md` 的证据指针（worker 只回报，不直接编辑）；
4. 由**独立 verifier** 按冻结资产验收；实现者不能自审通过；
5. 在 handoff/复盘中写根因和防止再发的规则，而不是只写“已修复”。

同一验收连续两轮失败且没有本质不同的修正方案时，停止并回报 `BLOCKED`，不要重跑到过为止。

## 6. 边界与非目标

- 不自动创建/切换根 Session，不自动分叉，不做历史重写。
- 不自动修改 profile、模型路由、记忆或长期设置。
- 不自动注入摘要；摘要不替代原文。
- `read-only` 是契约 + prompt + `git status`/diff/hash 审核，不是 OS 只读；worker sandbox 仍是 `workspace-write`。
- 没有真实 Host 证据时，原生分叉、自动检测与恢复结果一律 `not_run`，不能写成已生效。

## 相关索引

- `skills/context-discipline/SKILL.md`：handoff 触发条件、完整模板、新会话读取顺序、文档 owner 与新鲜度。
- `skills/delegation/SKILL.md`：委派、等待与 worker 交接。
- `AGENTS.md`：稳定命令、写域与根决策边界。
- `docs/plans/0.5.0/plan.md`：当前波次、基线与验收。
- `docs/TESTING.md`：命令、隔离环境与 `not_run` 口径。
