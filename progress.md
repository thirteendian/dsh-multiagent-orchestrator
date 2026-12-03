# 0.5.0 Progress

只记录可验收状态、证据、失败和下一步。状态词：`not_started | in_progress | verified | blocked | not_run`。

| 项 | 状态 | 证据/原因 | 下一步 |
| --- | --- | --- | --- |
| P0-A Session cwd / directory read | verified | 根复跑目标回归与 `npm test` exit 0，482/482、0 fail、0 skipped；`test/probe-verify.integration.test.js` 覆盖 Host cwd≠Session cwd、pwd、目录 read、WORKSPACE_UNKNOWN | 已完成，后续变更需重跑 |
| P0-B 冻结与权限边界 | verified | 根复跑 490/490；`reports/acceptance/0.5.0-p0b/runs/20261202T090918Z-68271/report.json` status=pass、exitCode=0，npm test/check 均 490/490，pre/post hash 一致 | 已完成，后续每轮重新冻结 |
| P1-A 文档/技能/prompt/版本 | verified | 根合并执行 docs/version/package/prompt 与 `npm test` 均 exit 0，505/505、0 fail、0 skipped；runtime/package/CHANGELOG/COMPAT=0.5.0 | 已完成，P1-B 改 prompt/skill 后已重跑 |
| P1-B delegation/read-only | verified | 根执行 delegation/prompts/host-core、docs 与 `npm test` 均 exit 0，514/514、0 fail、0 skipped；权限边界和 read-only 表示法有防漂移测试 | 已完成；真实 Desktop 两任务批次仍 not_run |
| P2 诊断/恢复技能 | verified | 根执行 P2 目标回归、`npm test`、`npm run check` 均 exit 0；review 修正后的最终本地检查为 532/532、0 fail、0 skipped；诊断含 cwd/batch/sandbox/pruner/handoff，drift skill 契约通过 | 已完成；真实 Host 诊断与原生分叉仍 not_run |
| 最终本地验收 | in_progress | 实现与根本地 npm test/check 已完成（532/532）；独立 review 已完成且 N1–N4 已闭环；最终冻结和 fresh verifier 尚未完成 | 冻结新 round；结果只写入 reports 排除目录，避免验收后改受保护文档 |
| Desktop 重载与真实模型 S1–S10 | not_run | 未在真实 Desktop/模型会话执行；本地测试不能替代 | 用户/根在真实 Host 中按 §11 执行 |
| 完整 mountPreset | not_run | 未在真实 Desktop 执行 | 适用时按 §11.4 执行，否则写 not_applicable+原因 |

## 已排除方向

- 不用 Host `process.cwd()` 作为 Session 工具或 worktree 的隐式 fallback。
- 不用本地测试、mock 或 schema 通过替代真实 Host 验收。
- 不做运行时压缩、token/价格实验、自动重试、自动根切换、黑板 DB 或历史重写。

## 下一步

1. 根核对 diff 和文档新鲜度，冻结最终 round。
2. fresh verifier 只读复核；根根据 report 做最终 local-candidate 裁决，不在验收后改受保护文档。
3. 真实 Host 项继续保持 not_run，除非另行按 NEXT-REFACTOR-PLAN §11 实际执行。
