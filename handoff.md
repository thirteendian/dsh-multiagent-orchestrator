# Handoff: dsh-multiagent-orchestrator 0.5.0

- 目标：按 `NEXT-REFACTOR-PLAN.md` 完成 P0-A/P0-B/P1-A/P1-B/P2；非目标见该计划 §1，禁止用本地候选冒充真实 Host 验收。
- 当前阶段与状态：最终本地验收 `in_progress`；P0-A/P0-B/P1-A/P1-B/P2 `verified`；真实 Host `not_run`。
- 已验收：
  - P0-A：根执行目标回归 + `npm test`，exit 0，482/482、0 fail、0 skipped；集成文件 `test/probe-verify.integration.test.js`。
  - P0-B：根执行 `npm test`，exit 0，490/490；fresh verifier 报告 `reports/acceptance/0.5.0-p0b/runs/20261202T090918Z-68271/report.json`，status=pass、exitCode=0，npm test/check 均 exit 0。
  - P1-A：根合并执行 docs/version/package/prompt 与 `npm test` 均 exit 0，505/505、0 fail、0 skipped；版本同源为 0.5.0，root prompt 1499/1500、worker 687/1000，预算未放宽。
  - P1-B：根执行 delegation/prompts/host-core、docs 与 `npm test` 均 exit 0，514/514、0 fail、0 skipped；root/worker prompt 最终 1500/715，预算未放宽，高风险权限边界有防漂移测试。
  - P2/本地完整检查：根执行 P2 目标回归、`npm test`、`npm run check` 均 exit 0；review 修正后的最终本地检查为 532/532、0 fail、0 skipped；docs/version/client/diff-check 通过，client 65,502 B raw / 20,604 B gzip。
  - 独立 review：fresh reviewer 完成两轮只读审查，N1 过期 not_run、N2 自指哈希、N3 reviewer 只读、N4 文档计数漂移均已修正；无未决 blocking。
- 当前 diff / commit：HEAD `a9f37297ca92c44c39db6ed6418d2010fbc8bc64` + 工作树 `/Users/yuxuan/Project/dsh-multiagent-orchestrator` 的 dirty diff；准确 tree/diff/untracked 哈希只认最终 `reports/acceptance/0.5.0-final/manifest.json`，冻结前为 `not_run`。本 handoff 不复制会随自身编辑失效的当前哈希。
- 未决问题：真实 Desktop 重载、真实模型 S1–S10、完整 mountPreset、原生分叉恢复均未执行；由根/用户在真实 Host 决定并留证。
- 已排除方向：Host cwd 隐式 fallback、运行时压缩、token/价格实验、自动重试/根轮换、黑板 DB、自动安装/改记忆、破坏性回滚与历史重写。
- 下一步：
  1. 读取 `AGENTS.md`、`docs/plans/0.5.0/plan.md`、`progress.md` 和本 handoff，核对当前基线。
  2. 独立 review 与 `docs/plans/0.5.0/acceptance-matrix.md` 已完成；最终执行 `node scripts/acceptance-freeze.mjs --round 0.5.0-final --out reports/acceptance/0.5.0-final --frozen-by root` 和 `node scripts/verify-round.mjs --manifest reports/acceptance/0.5.0-final/manifest.json`。
  3. fresh verifier 的 report 写入 reports 排除目录；根在最终答复裁决 local candidate，不在验收后改受保护 plan/progress/handoff。
- 工件路径：`NEXT-REFACTOR-PLAN.md`、`docs/plans/0.5.0/plan.md`、`progress.md`、`docs/ACCEPTANCE.md`、`reports/acceptance/0.5.0-p0b/`、相关源码/测试 diff。
- 风险与权限边界：当前为 workspace-write；read-only 和 worktree 都不是 OS 权限边界。保留全部既有 dirty 基线，不 reset/checkout。真实 Desktop、真实模型会话和完整 mountPreset 全部 `not_run`，所以当前最多是 local candidate，不是 fully accepted。
