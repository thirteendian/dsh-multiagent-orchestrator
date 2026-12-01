# PLAN

**插件版本 0.2.0 · experimental · 目标 DSH `0.2.2-rc.5`。**
本文件是当前设计与验收计划，不把未运行的检查写成已通过。历史 0.1.0 证据只作回归参考。

## 1. 目标

在不新增模型工具、不修改 `maxDepth`/`maxActiveSubagents` 的前提下，让一个便携插件提供：

1. 根/worker 路由的 setup、写入、回读与诊断。
2. 基于父 Session policy 的 route lock，失败 fail closed。
3. worker 级默认 `reasoningEffort`，区分显式、缺省与 fallback。
4. 稳定、低预算的 root/worker prompts，插件启用后对新 Agent 注入。
5. 单页设置与诊断，以及每接受交付的根四类 token 口径。

## 2. 非目标

- 不新建持久任务台账、DAG、通知队列、费用估算、自动重试或自定义 Session 事件。
- 不注册模型工具；真实请求中的工具应全部是 DSH 原生工具。
- 不替用户卸载/禁用旧插件，不自动迁移 profile，不手写 profile 文件。
- 不降低根模型档位或 reasoning effort 来换 token 数字。
- 不把 Scenario/Wave 变成运行时概念。

## 3. 0.2.0 增量

| 增量 | 实现 | 状态 |
|---|---|---|
| 公开 Config | `@deepseek-ai/schemastery ~3.19.0`；`prompts`、`defaultWorkerReasoningEffort`；`.volatile()` | 源码完成 |
| worker 默认 effort | 插件 volatile settings namespace `multiagent-orchestrator` + Config 读取 | 源码完成；V02 实测 worker Flash@high、HTTP write/readback 与 live settings pass |
| prompts 修订 | 按真实 Session 的 174 次根工具调用重写 root/worker 规则 | 源码完成；v3 ROOT 1199/1500、WORKER 417/1000；V03 6/18 run，收益未证明 |
| setup 主流程 | 一个主按钮两次点击：preview → confirm；apply 内强制 readback | 源码完成；新 GUI `not_run` |
| Scenario/Wave 定位 | 纯测量标签，默认折叠在实验诊断 | 源码完成 |

## 4. Setup：两次有意点击

**一个主按钮，两次点击：**

1. 第一次点击“应用并验证”：只调用 preview，展示 diff、来源层、能力检查、冲突与“需要新 Session”提示；**不写设置**。
2. 第二次点击“确认写入并验证”：携带 preview 的 `planHash` 与 `confirm=true` 调用 apply；Host 重新校验、写入、**在 apply 内部强制 readback**，返回 `confirmed`/`readback`。

**没有第三个“再点一次回读”的步骤。** 页面上的“立即回读”只是高级诊断，用于手动检查当前值。

**create+bind 是可选的“现在新建对话并使用路由”**，不是 setup 生效条件。apply 成功后：

- 同一 profile 的**之后创建的根对话/新工作区默认继承**已写入设置；
- 显式模型选择优先于默认设置；
- 旧 Session 不回填；缺 policy 的旧 Session 走 fail closed；
- 换 profile 或换机器必须重新 setup。

setup 服务仍要求 `confirm`、`clientRequestId`、`planHash`；未确认、无 hash、直接调用或任意 settings 字段一律拒绝。apply 的并发/部分失败需回滚并报告缺口。

## 5. 三个概念

| 概念 | 作用范围 | 事实来源 |
|---|---|---|
| 全局设置 | 之后创建的根对话/新工作区 | `agent-default-model`、`subagent-model-selection-settings`、`multiagent-orchestrator` |
| Session policy | 单个 Session 的实际权限与默认顺序 | `subagentModelSelectionPolicy` |
| route lock | 归一化子 Agent 的缺省/越权路由 | 父 Session policy |

Session policy 缺失不等于“无限制”，也不等于“已锁定”。

## 6. route lock 决策表

先读父 Session 的 `subagentModelSelectionPolicy`，再用 `decideRoute` 单点决策：

| 输入 | 行为 |
|---|---|
| policy 缺失，enforce | `ROUTE_POLICY_MISSING_NEW_SESSION_REQUIRED`，不回填 |
| policy 缺失，audit | 放行并告警一次 |
| `enabled=false` | 完全 skip：不归一化、不补 effort、不 fallback |
| `stateVersion` 不识别 / 形状非法 | fail closed，提示升级或重新 setup |
| 显式完整且在 allowlist | 保留 provider/model；显式 effort 优先 |
| 显式完整但不在 allowlist | 回落到 `allowedModels[0]`；强制默认 effort 或清除继承 effort |
| 缺省 / 残缺 | 回落到 `allowedModels[0]`；同上 |
| backend 不支持 `agentOptions` | `BACKEND_CAPABILITY_UNSUPPORTED`，不静默放行 |
| 最终 `resolveCallConfig` 失败 | `PREFLIGHT_FAILED`，不回退父路由 |

`allowedModels` 只存 `provider/model`；effort 不是 allowlist 权限轴。

## 7. worker 默认 effort

- 配置来源优先级：插件 settings namespace `multiagent-orchestrator` → volatile Config → 空。
- 官方 `subagent-model-selection-settings.allowedModels` 仍只有 provider/model，不写 effort。
- 显式允许请求的 `reasoningEffort` 优先，默认只补缺省，不覆盖显式值。
- fallback 是路由变更：设置了默认就强制使用默认；没有默认就显式写 `reasoningEffort: undefined`，清除从父路由继承的 effort。
- route lock disabled 时不注入任何 effort。
- `Config` 使用 `.volatile()`；Host 内 live update 已在 V02 隔离真实 web 验证（HTTP high→low→high apply 200、alive、readback high），GUI 视觉/点击仍未验收。

## 8. prompts

### 8.1 注入

- 插件启用后，在 `agent/created` 对后续 Agent 注入；已存在 Agent 不追溯。
- 按 identity 选择：只有精确 `"root"` 取 root section，其他（含 child/grandchild/unknown）取 worker section。
- **不需要 Scenario/Wave**；两者不触发 prompts。
- 预算是软约束：root ≤1500、worker ≤1000 字符；不放时间、任务 ID、计数或动态任务表。

### 8.2 真实 Session 证据

一次真实 Session 的 174 次根工具调用中：

- 仅 **2 次** `subagent`；
- **111 次** `read`/`grep`/`glob`；
- **13 次** patch；
- 两个 worker 都只做了只读 reviewer。

问题不是“没有 worker”，而是根把取证和机械迭代留给了自己，委派只覆盖了 reviewer。

### 8.3 新规则

- 高风险决策、契约、共享接口、迁移、安全由根决定/终审；源码/日志/命令等高风险取证交 worker，根只复核证据位置与退出码。
- 写域独立实现派 worker，不只派 reviewer；只读调查可并行，同写域串行或回原 worker。
- 同一文件第二次完整读取、同一验收命令第三轮、单文件连续两次 patch 被拒绝时，必须委派剩余机械工作或写不委派理由。
- 每个 brief 必须含时间/步骤预算、写范围、非目标、验收条件、停止条件、返回格式。
- 返工回原 worker；独立 reviewer 只用于中高风险或证据冲突。

以上是软约束，不保证行为。V03 已做 6/18 run 的真实回归（B 臂 7 次委派/7 个 worker，3/3 run 有写域 worker），但只有 1 个 replicate，不能据此确认行为或收益。

## 9. Scenario / Wave

- 纯测量标签，用于 token/诊断快照分组。
- 不触发 setup、route lock、prompts，也不是新的运行时状态。
- 单页默认折叠在“高级诊断 / 实验诊断”；API 字段保留以兼容度量脚本。
- 不得把“设置了 Scenario/Wave”当成插件已生效。

## 10. 单页与诊断

单页包含：路由编辑、worker 默认 effort、preview diff、应用结果、能力/冲突提示、根/worker 四类 token、Scenario/Wave 快照。要求：

- 明暗主题、390 px 窄栏、长模型名、空态与错误边界可读；
- 键盘可达、焦点归还、`aria-live="polite"`；
- 失败保留旧数据并显示错误；隐藏页不轮询；
- 不在页面显示密钥。

这些视觉/交互项在 0.2.0 为 `not_run`。

## 11. token 与质量

- 根四类：`uncachedInput`、`cacheRead`、`cacheWrite`、`output`；总和为 `rootTotal`。
- 主指标：每接受交付的根四类 token 总和；另报 `uncachedInput + output`。
- 同时记录 worker/total token、根请求数、原始结果读取次数、重派率、质量门槛。
- A=无新插件/无新 prompts 基线，是否保留旧 route-lock 必须记录；A2=新 setup/route lock，无 prompts；B=A2+prompts。
- 1 轮 pilot 只能 experimental；stable 要求每场景每组至少 3 轮并加入真实委派。
- 历史 0.1.0 pilot：1 replicate、0 次委派、B/A2 +9.11%，不能声称收益。

## 12. 验证计划与状态

| 项 | 0.2.0 状态 |
|---|---|
| `npm test` | **pass 301/301** |
| `npm run check:docs` / `check:version` | 本轮执行；以退出码为准 |
| 新增模型工具为 0 | **pass（静态）** |
| 不修改 maxDepth/maxActiveSubagents | **pass（静态）** |
| 新 GUI 视觉/交互 | `not_run` |
| settings live update | **pass（V02）**：HTTP high→low→high apply 200、alive、readback high；medium 被拒 |
| 真实 worker effort | **pass（V02/V03）**：B worker Flash@high；V03 所有 worker 普通缺省 child |
| V03 真实回归（A2/B） | **experimental（6/18 run，1 replicate）**：总体 B/A2 1.621；仅 multi-module 0.803，未证明节省 |
| V02 真实委派 A/A2/B | **experimental（9/27 run，历史）**：B/A2 总体 +3.1% |
| 0.2.0 安装/升级/卸载 | 安装 pass（真实 Desktop + 可移植 profile）；升级/卸载 `not_run` |

0.1.0 的 headless 路由、负对照、真实 Desktop applied 与单轮 pilot 只作历史证据，不替代 0.2.0 验收。

## 13. 风险

- `ctx.subagents.startActivation` 是内部契约，升级 DSH 必须优先回归。
- 共享 projection 的 `stateVersion`/schema 可能漂移；不识别即 fail closed。
- `@deepseek-ai/schemastery` 与 Host settings live update 已在 V02 实测，但只在隔离 web，GUI 内仍未验收。
- 旧 route-lock 同时启用会形成双 wrapper/双策略源；参考 orchestrator 是重叠编排工具/预设风险。
- 切换或 live removal 后，旧 Session 的工具上下文可能失效；必须新建协调者 Session。

## 14. 开放项

1. 0.2.0 GUI 视觉、键盘、窄栏、图标与详情页验收。
2. V03 目标 18 run 未跑满：补齐每场景每组 ≥3 轮；按任务规模/合并小修复给一个 worker、减少等待的自适应尚未实现。
3. V02 目标 27 run 未跑满；V02 保留为历史，不当作最终优化。
4. 真实 worker effort 的显式/缺省/fallback 边界仍需更大样本。
5. 0.2.0 的安装/升级/卸载与重启持久化。
