---
name: context-discipline
description: "Use when a task involves context pressure, handoff, phase boundaries, long-running work, new-session onboarding, document ownership or freshness, drift recovery, or requests to compress or summarize the running conversation. Covers no-runtime-compaction, raw evidence and JIT reading, document owner/write-scope/freshness, handoff triggers and the complete template, new-session reading order, and the plugin boundary; load lazily and never auto-inject whole documents every turn."
---

# 上下文纪律与交接

这是懒加载 skill：只在需要时读取，不默认注入每一轮。它约束运行时怎么处理上下文、文档怎么保鲜、什么时候交接，不重复 `AGENTS.md` 的稳定命令与写域。

## 相关 skill 索引

| skill | 负责 | 何时读取 |
| --- | --- | --- |
| `skills/context-discipline/SKILL.md` | 本文件：上下文、文档、handoff 与漂移入口 | 上下文压力、阶段交接、文档新鲜度 |
| `skills/drift-recovery/SKILL.md` | 跑偏后的停止、检查点、原生分叉与恢复验收 | 目标偏移、越域、无新证据重复、验收持续失败、假完成、上下文污染 |
| `skills/delegation/SKILL.md` | 委派、等待与 worker 交接 | 派 worker、等待、返工 |

索引只给路径，不自动注入；需要时按路径定点读取。

## 何时加载

- 上下文接近用户阈值、出现反复压缩，或 Host 报告上下文压力/截断。
- 阶段切换（实现→验收、验收→发布）、预算耗尽、准备开新会话。
- 需要判断 `plan.md`、`progress.md`、`AGENTS.md` 或 handoff 是否过期。
- 发现目标偏移、越域、无新证据重复、验收持续失败、假完成或上下文污染：立即停止编辑，读 `skills/drift-recovery/SKILL.md`，再写 handoff。
- 用户要求压缩、摘要、复盘或整理对话。

先读索引、标题、diff 与失败尾部；需要原文时按路径定点读取。不要为了“看全”把整篇计划、日志或 skill 粘进上下文。

## 1. 固定决策：不做运行时压缩

本仓库不实现、不推荐、不依赖运行时上下文压缩：`billion-context`、`dsh-ops` 及同类的动态压缩、自动摘要注入、工具结果裁剪或对话中途重写都不使用。

运行中禁止：

1. 主动压缩当前上下文；
2. 裁剪工具输出后只把摘要交给模型；
3. 自动生成摘要并注入后续轮次；
4. 为省 token 丢弃原始日志、diff、测试输出或 worker 交付；
5. 在任务未结束时把“压缩后版本”当作事实来源。

准确表述：本插件只通过 `preset-compaction-overlay` 精确禁用 `tool-result-pruner`；其它 Host compaction、截断、输出上限、preset 行为或未来版本行为未知或未验证。完整 `mountPreset` 未在真实 Desktop 验收时保持 `not_run`，不能承诺“所有压缩都不存在”。

允许的晚压缩只发生在用户或阶段边界：阶段结束、用户明确要求整理、写 `handoff.md`、生成周报/复盘。它不改变当前运行上下文，摘要必须带原文路径、命令、退出码和未决项，且不自动注入下一轮。运行中接近阈值时，正确动作是 handoff + 新会话，不是压缩后继续。

## 2. 原始证据与 JIT

必须保留：`code_probe` 的 `spillPath`、`verify` 的 `stdoutSpillPath`/`stderrSpillPath`、测试日志、worker 完整结果、diff、验收 manifest 与 handoff。完整结果不可得时，明确写“完整结果不可得”，不能假装摘要就是全部。

JIT 读取顺序：

1. 先读索引、标题、diff、失败尾部；
2. 需要原文时用 `code_probe` / `read` / `grep` 定点读取，或让 worker 读取并回报路径；
3. 委派消息只放路径、决策和验收，不粘贴整份日志或大段文档；
4. worker 回报失败时给退出码、失败测试名和必要尾部日志，完整日志留在原 Session 或 spill 文件。

**摘要不替代原文。** 摘要只能做索引：给人快速定位，不能当作验收证据，也不能覆盖原始日志、diff、测试输出或 worker 原文。

## 3. 文档 owner、写域与新鲜度

| 文档 | owner | 写域 | 更新时机 | 过期条件 |
| --- | --- | --- | --- | --- |
| `docs/plans/0.5.0/plan.md` | 根 | 根独占写，worker 只读 | 波次、范围、验收、基线变化时 | 基线或公共入口变化后 |
| `progress.md` | 根 | 根独占写，worker 通过消息回报 | 可验收状态、失败、阻塞、下一步变化时 | 证据路径与当前 diff 不一致 |
| `AGENTS.md` | 仓库 owner/tech lead | 稳定事实 owner | 命令、边界、不变量、文档索引变化时 | 命令或不变量变化；禁止记录任务状态 |
| `handoff.md` | 根 | 根独占写 | 第 4 节任一触发条件满足时 | 基线、未决项或下一步变化 |
| `skills/<name>/SKILL.md` | 领域 owner | 领域 owner | 同类流程重复、步骤稳定、需要懒加载时 | 步骤与真实命令不一致 |

规则：

- 状态词固定为 `not_started | in_progress | verified | blocked | not_run`；只有带证据指针（命令、退出码、测试名、日志路径、diff 路径）的项才能写 `verified`。
- 实现完成但未验收，只能写 `in_progress` 或 `not_run`；失败保留失败测试名和尾部日志路径。
- 基线（commit 或未提交 diff 哈希）变化，`plan.md` 立即过期；重新计划前不得按旧波次继续。
- 验收命令、测试资产、公共入口变化，相关 `verified` 立即降为 `not_run`，必须重新验收。
- 同一 `progress.md` 超过一个阶段未更新，或证据路径与当前 diff 不一致，视为过期；根先核对再继续。
- `AGENTS.md` 只在不变量或命令真的变化时更新，不能用它记录进度。
- skill 步骤与实际命令不一致时，先修 skill 再执行，不能照着旧 skill 试。

## 4. handoff 触发条件

满足任一条件即写完整 `handoff.md`，不等上下文崩掉：

1. 上下文用量接近用户设定阈值（示例配置键 `handoffAtTokens`，默认 `500000`，用户可改）；用量不可得时用轮次/步骤预算、阶段结束或用户手动信号，不假装精确。
2. 同一会话发生 2 次及以上反复压缩，或 Host 报告上下文压力/截断。
3. 阶段切换：P0→P1、实现→验收、验收→发布等边界。
4. 步骤、时间、工具调用或用户给定预算耗尽。
5. 检测到跑偏、越域、无新证据重复、验收持续失败，准备重开会话。
6. 用户明确要求 handoff。

插件可以检测阈值、报告压力、生成模板或诊断提示；不能擅自创建根 Session，不能自动切换根，不能宣称“已自动 handoff 成功”。是否开新会话由根或用户决定。若生成草稿，必须标 `draft` 并要求用户确认，不得把草稿当作已保存或已交接。

第 5 条触发时，先按 `skills/drift-recovery/SKILL.md` 停止编辑并保留 dirty diff；handoff 是索引与交接，不是恢复动作本身。不自动注入摘要、不自动创建根 Session、不自动分叉。

## 5. `handoff.md` 完整模板

```text
# Handoff: <任务名>
- 目标：<用户原始目标与非目标>
- 当前阶段与状态：<not_started/in_progress/verified/blocked/not_run>
- 已验收：<逐项列命令、退出码、测试名、证据路径>
- 当前 diff / commit：<commit SHA 或未提交 diff 哈希；工作树路径>
- 未决问题：<需要谁决定、缺什么信息>
- 已排除方向：<试过什么、为什么排除、证据>
- 下一步：<按顺序可执行的动作，含验收命令>
- 工件路径：<plan/progress/logs/diff/reports/skills>
- 风险与权限边界：<read-only、workspace-write、未验证项、not_run>
```

漂移交接附加字段（与 `skills/drift-recovery/SKILL.md` 一致；普通交接可写 `N/A`）：

- 跑偏点：<第一次偏离目标/写域/基线的时间点与证据>
- 错误假设：<被新证据否定的假设，保留原文，不改成“正确版本”>
- 最后可信检查点：<最后一个 verified 的 commit/diff/测试证据；无法定位写 unknown>
- 脏工作树备份：<patch 或临时目录路径；未备份写 unknown>
- 旧会话只读引用：<会话或日志路径；不修改、不删除>
- 原生分叉可用性：<available / unavailable；unavailable 时 BLOCKED>

要求：不写“已完成”而没有证据；失败和未决不能省略；被排除方向要保留，防止新会话重复踩坑；`handoff.md` 是索引和交接，不替代原始工件；写完后先自检字段完整性，再由根决定是否开新会话。

## 6. 新会话读取顺序

新会话/新根必须先读：

1. `AGENTS.md`（稳定命令、边界、文档索引）；
2. `docs/plans/0.5.0/plan.md`（目标、非目标、波次、验收、基线）；
3. `progress.md`（已验证/失败/下一步）；
4. `handoff.md`（交接摘要、未决、排除方向）；
5. 再按 handoff 的工件路径读原始证据。
6. 若 handoff 标记了漂移恢复，读 `skills/drift-recovery/SKILL.md` 的停止/检查点/分叉/恢复验收条款，并确认原生分叉是否可用、旧会话是否保持只读。

读完先核对基线（commit/diff/测试命令）是否与 handoff 一致；不一致就停止并回报 `BLOCKED`，不能在过期基线上继续。新会话不得直接编辑旧会话留下的未验证改动，先确认归属和 diff。

## 7. 插件与宿主边界

- 插件不自动创建根 Session、不自动切换根、不自动重开或分叉；这些是 Host/用户动作。
- 不自动修改用户 profile、模型路由、记忆或长期设置。
- 不把“已生成 handoff 草稿”写成“已交接成功”；没有真实 Desktop 验证前，自动检测与模板生成保持 `not_run`。
- 没有原始证据时，直接说不可得，不用摘要补全事实。

## 8. 漂移恢复边界（入口在 drift-recovery）

- 本文只负责识别信号、写 handoff 与维护读取顺序；具体停止、检查点、原生分叉与恢复验收读 `skills/drift-recovery/SKILL.md`。
- 检测到漂移时立即停止编辑，保留 dirty diff 与工作树；不在原会话里“纠正”、不重写历史、不删除旧会话证据。
- 摘要不替代原文，也不自动注入后续轮次。
- 不自动创建/切换根 Session，不自动分叉；Host 无原生分叉能力时标记 `BLOCKED`。
- 破坏性回滚需用户显式授权；恢复后重跑失败项与受影响测试，并由独立 verifier 验收。
