# 0.5.0 实施计划

唯一需求权威是 `NEXT-REFACTOR-PLAN.md`；本文件是当前执行波次与证据索引，不复制其完整契约。

## 目标与非目标

- 目标：依次落地 P0-A、P0-B、P1-A、P1-B、P2，使 Session cwd、验收冻结、文档/技能、委派语义和只读诊断都有可复核证据。
- 非目标：不做 token/价格实验、运行时压缩、自动重试/根轮换、新黑板、自动安装/改 profile/改记忆、历史重写；不把 worktree 或 read-only 契约当 OS 权限边界。
- 完成口径：本地检查与真实 Host 分开。真实 Desktop、真实模型会话 S1–S10、完整 `mountPreset` 未实际执行时保持 `not_run`，0.5.0 只能称 local candidate。

## 基线与新鲜度

- 起始 commit：`a9f37297ca92c44c39db6ed6418d2010fbc8bc64`；其 dirty 工作树是用户基线，禁止 reset/checkout 覆盖。
- P0-B 独立验收：`reports/acceptance/0.5.0-p0b/runs/20261202T090918Z-68271/report.json` 为 `pass`，pre/post tree、diff、untracked 与 manifest 均未变。
- 最终实现基线：HEAD + 当前 dirty 工作树；根已执行 `npm test` 与 `npm run check`，均 exit 0，532/532、0 fail、0 skipped。独立 review 发现的修正已重跑相关检查。
- 当前 tree/diff/untracked 哈希只由最终 `reports/acceptance/0.5.0-final/manifest.json` 固化；本文件不复制会产生自指失效的“当前哈希”。冻结前该 manifest 为 `not_run`，冻结后它是本轮唯一哈希权威。
- 每个实现波次会改变 tree/diff；根在下一波次前更新本文件的基线引用和 `progress.md`。旧 manifest 只证明其冻结轮，不证明后续树。

## 波次、依赖与写域

| 波次 | 状态 | 实施切片 | 依赖/验收 |
| --- | --- | --- | --- |
| P0-A | verified | `p0a-cwd`：probe/verify、Session workspace、目录 read | 根复跑 482/482，exit 0；集成测试 Host cwd≠Session cwd |
| P0-B | verified | `p0b-acceptance`：freeze/verify-round、权限文档与故障注入 | 根复跑 490/490；fresh verifier 的 npm test/check 均 exit 0 |
| P1-A | verified | 文档/技能 worker 与 prompt/版本 worker 并行；根独占 plan/progress/handoff | 两写域无重叠；根合并 505/505，docs/version/package/prompt exit 0 |
| P1-B | verified | 同一委派域 worker：delegate_many、read-only、wait_children、prompt/skill | 根合并 514/514；权限/prompt/兼容性返工后全绿；真实 Desktop `not_run` |
| P2 | verified | 诊断与 drift-recovery/context-discipline 技能 | 根目标回归、npm test/check 全绿；缺失能力为 `unknown`，未新增模型工具 |
| 最终验收 | in_progress | 根 review → 冻结新 round → fresh verifier | 独立 review 与 N1–N4 修正已闭环；FINAL 冻结/verifier 待完成 |

## 已决接口与边界

1. `WORKSPACE_UNKNOWN` 使用带 `code` 的 typed error；工具入参不变。目录 read 是一层、排序、最多 200 条的列表。
2. 显式 `repoRoot` 配置允许；Host `process.cwd()` 不是任何生产工具的隐式 fallback。
3. 单任务保持 `delegate_many` 兼容但不鼓励；单任务路由到原生 subagent 或根直接做。
4. 省略 `writeScope` = read-only；显式 `[]` 非法；worktree 仍要求非空写域。read-only 是契约、提示与 diff/hash 审核，不是 OS 只读。
5. 运行时版本从 `package.json` 读取，`check-version.mjs` 同时约束 runtime/CHANGELOG/COMPAT，禁止硬编码旧版本。
6. 文档唯一入口：`docs/plans/0.5.0/plan.md`；历史 `PLAN.md` 不改名、不与 `plan.md` 混用。`progress.md` 与 `handoff.md` 在仓库根，由根独占写。

## 文档 owner 与更新时机

| 文件 | owner | 更新时机 | 过期条件 |
| --- | --- | --- | --- |
| 本计划 | 根 | 波次、范围、基线或验收变化前 | 基线/公共入口变化后不得继续旧波次 |
| `progress.md` | 根 | 可验收状态、失败、阻塞、下一步变化时 | 证据路径与当前 diff 不一致 |
| `handoff.md` | 根 | 阶段切换、预算/上下文阈值、跑偏或用户要求时 | 基线或未决项变化 |
| `AGENTS.md` | 仓库 owner | 稳定命令、边界、索引变化时 | 命令或不变量变化；禁止记录当前进度 |
| skills | 对应领域 worker/根 | 稳定重复流程变化时 | 步骤与真实命令不一致 |

## 验收与开放项

- 阶段命令遵循 `NEXT-REFACTOR-PLAN.md` §9；最终冻结默认运行 `npm test` 与 `npm run check`，每个 pass 必须有退出码和日志路径。
- 验收期间受保护树或 manifest 变化即 `round_invalid`，不得在同一 round 继续修改后宣称通过。
- 开放项：真实 Host S1–S10、完整 mountPreset、原生分叉能力；没有真实证据不提前关闭。
