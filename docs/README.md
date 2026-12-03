# 文档导航（docs）

本页只统一导航：**不改变权威来源、物理位置或验收范围**。每条链接的正文与状态以被链接文件为准，本页不复制正文、不记录进度、不承担事实裁决。

## 当前契约

- [`COMPAT.md`](COMPAT.md) — 目标版本、能力探测、降级与升级检查。
- [`TESTING.md`](TESTING.md) — 测试命令、隔离环境、人工验收、回滚与证据口径。
- [`TOKEN-METRICS.md`](TOKEN-METRICS.md) — 四类 token、质量指标与 A/A2/B 对照口径。
- [`ACCEPTANCE.md`](ACCEPTANCE.md) — 验收冻结、独立 verifier 语义与权限边界。

## 当前计划

- [`plans/0.5.0/plan.md`](plans/0.5.0/plan.md) — 0.5.0 唯一计划入口：波次、基线、写域与验收。
- [`plans/0.5.0/acceptance-matrix.md`](plans/0.5.0/acceptance-matrix.md) — 功能验收矩阵（B1–C2）与最终裁决边界。

## 研究

- [`research/2026-12-03-multiagent-evaluation-and-cross-session-memory.md`](research/2026-12-03-multiagent-evaluation-and-cross-session-memory.md) — 多智能体完成度指标、跨会话记忆与评测协议。
- [`research/2026-12-03-plugin-upgrade-report.md`](research/2026-12-03-plugin-upgrade-report.md) — 后续升级路径、目录治理与实验矩阵。

研究文档是输入材料，不是验收契约；与计划冲突时以当前计划与 `NEXT-REFACTOR-PLAN.md` 为准。

## 历史计划

- [`../PLAN.md`](../PLAN.md) — 0.2.0 设计与验证计划（历史档案，保留原位置）。
- [`../REFACTOR-PLAN.md`](../REFACTOR-PLAN.md) — 0.3.0/0.4.0 重构方向、未验证项与风险（历史档案，保留原位置）。
- [`../NEXT-REFACTOR-PLAN.md`](../NEXT-REFACTOR-PLAN.md) — 当前需求权威与完成定义；虽属历史目录外观，**仍是权威、保留根目录原位**。

## 运行时根文档

以下文件是宿主与契约入口，按约定保留在仓库根，不在本目录复制：

- [`../AGENTS.md`](../AGENTS.md) — 稳定事实、命令、写域与文档索引。
- [`../progress.md`](../progress.md) — 根独占：可验收状态、证据指针与下一步。
- [`../handoff.md`](../handoff.md) — 根独占：阶段、预算与漂移交接。
- [`../README.md`](../README.md) — 仓库入口、安装/回滚说明与包契约。
- [`../CHANGELOG.md`](../CHANGELOG.md) — 版本历史与发布说明。

## 懒加载技能

- [`../skills/context-discipline/SKILL.md`](../skills/context-discipline/SKILL.md) — 上下文纪律、文档 owner 与 handoff。
- [`../skills/delegation/SKILL.md`](../skills/delegation/SKILL.md) — 委派、等待语义与交接。
- [`../skills/drift-recovery/SKILL.md`](../skills/drift-recovery/SKILL.md) — 跑偏后的停止、检查点与恢复。

## 证据区（只索引，不搬不移）

- [`../reports/E2E.md`](../reports/E2E.md)、[`../reports/AB-E2E.md`](../reports/AB-E2E.md)、[`../reports/AB-E2E-V02.md`](../reports/AB-E2E-V02.md)、[`../reports/AB-E2E-V03.md`](../reports/AB-E2E-V03.md)、[`../reports/DELEGATION-AB.md`](../reports/DELEGATION-AB.md) — 各版本实验报告与限制。
- [`../reports/acceptance/`](../reports/acceptance/) — 冻结 manifest 与 run 日志；属验收资产，**禁止移动或改写**。

## 资源与附件

- [`DETAIL.md`](DETAIL.md)、[`DETAIL.zh.md`](DETAIL.zh.md) — 插件详情页插图说明，被 `locale/*.json` 的 `detail` 字段引用。
- [`preview.svg`](preview.svg) — 上述两页引用的预览图。

## 维护规则

- 新增、改名或废弃文档时同步本页，并在 `AGENTS.md` 的文档索引里保留指针；本页只做分组，不写状态、不复制正文。
- 本页不代表任何验收结论；验收范围与冻结资产以 `ACCEPTANCE.md`、`docs/plans/0.5.0/` 与 `reports/acceptance/` 为准。
