# DSH Multi-Agent Orchestrator 后续升级报告（v3 两轨版）

**副标题：目标工程生命周期、Harness 能力层、可测的人机协同与项目级多智能体架构**

| 项 | 内容 |
| --- | --- |
| 版本 | v3（2026-12-03），取代 v2；v2 的四层边界与人机/目标工程条款保留，本版新增 Track B（M3–M6）多智能体架构升级 |
| 日期 | 2026-12-03 |
| 报告性质 | 升级建议稿（proposal），**未实施**；本文件是唯一写域，不实现代码 |
| 基线 | `package.json` 0.5.0（`package.json:2-3`）；0.5.0 的 P0-A–P2 已 verified；`docs/plans/0.5.0/plan.md:28` 与 `progress.md:12` 仍写最终验收 in_progress，但仓库已有 `reports/acceptance/0.5.0-final/runs/20261202T095712Z-64262/report.json`（`status=pass`、`exitCode=0`，2026-12-02 冻结）。该证据只证明其冻结树，不证明当前工作树、本报告或目标工程 |
| 结论边界 | 目标工程功能、人机协同、Harness 能力与全部实验均为**候选/未实施**；真实目标会话、真实 Desktop、S1–S10、完整 `mountPreset` 一律 `not_run` |
| 上游报告 | 同批第一份 `docs/research/2026-12-03-multiagent-evaluation-and-cross-session-memory.md`（704 行，下称“调研报告”）：负责四层边界、Harness 核心、人机协同、跨会话修订与评测协议；本报告负责目标插件的升级设计、验收与目录治理 |

## 目录

| 节 | 内容 |
| --- | --- |
| 0 | 版本与纠偏：四层边界、真实反例、v1 结论撤回 |
| 1 | 执行摘要、Track A/B 两轨验收、优先级 |
| 2 | 现状：L1 实现基础 vs L3 目标能力 |
| 3 | 目标架构、资源模型、卸载契约、目标运行 vs 实验归因 |
| 4–6 | P0 目标工程与意图契约；P1 Harness 能力层；P2 受控学习 |
| 7–9 | 生命周期九场景；实验矩阵；目录治理 |
| 10–12 | run-ledger/3；UI；最终验收矩阵（Track A + Track B） |
| 13–17 | 里程碑 M0–M6；反需求；unknown/not_run；来源；自查 |

---

## 0. 版本与纠偏

### 0.1 四层边界（先定层级，再谈能力）

调研报告 `:55-66` 已固定四层。本报告完全沿用：

| 层 | 位置/例子 | 本轮权限 | 能证明什么 | 不能证明什么 |
| --- | --- | --- | --- | --- |
| **L1 插件开发仓库** | `/Users/yuxuan/Project/dsh-multiagent-orchestrator` | 可读；只读审计 | 插件**实现证据**（代码、测试、发布清单） | 目标工程是否具备这些文件或能力 |
| **L2 插件包资源** | 随包发布的 `index.js`、`src/`、`skills/`、`docs/`、`README.md` 等 | 只读随包 | 可分发默认资源 | 是否已落到目标根、是否被目标加载 |
| **L3 目标 Session `workingDirectory`** | 如 `/Users/yuxuan/Project/dsh-knowledge-butler` | 本轮不写、不实现 | 运行时功能的真实落点 | 开发仓库的文档即目标工程文档 |
| **L4 当前报告会话** | 本会话 | 只读调研 + 写本报告 | 文档产出 | 任何功能实现、效果验收或人机协同需求 |

两条硬规则：

1. 报告里任何“已有/已提供”判断必须标注层级；L1 证据不能自动升级为 L3 能力。
2. 目标工程可以是**空目录**、**只有其它工具规则**或**中途接管**；不能把“目标已有 AGENTS/docs”当设计前提。

### 0.2 真实反例：目标生命周期是确实的功能缺口

只读核对与上游调研给出以下事实（本报告不再依赖“目标已有文档”假设）：

- `index.js:157-178` 只在 `agent/created` 事件注入固定 prompt section，没有工作区发现或初始化。
- `index.js:733-751` 的 `apply` 只安装 host extensions 与 prompt；没有 bootstrap、adopt、state namespace 初始化。
- `src/prompts.js:32-64` 只有稳定提示文本；`src/session-workspace.js` 与诊断模块只读。
- `package.json:13-23` 的发布清单包含 `index.js`、`client.js`、`cordis.patch.yml`、`src`、`skills`、`locale`、`docs`、`icon.svg`、`README.md`，**不含根 `AGENTS.md`、`progress.md`、`handoff.md`**；即使 `docs/` 随包，也不会自动落到目标根。
- 指定真实会话 `session-eefb8fb1-44fc-4098-aee2-30139ba8f05f`：`cwd=/Users/yuxuan/Project/dsh-knowledge-butler` 由本地 projcache 核对；该目标无 `AGENTS`/`CLAUDE`/`.cursor`/copilot 规则来自**目标目录只读扫描与用户报告**（两项分别成立；完整会话日志未读，不称全盘审计）。
- 因此：**目标工程的 Discovery / Bootstrap / Adopt 是 P0 缺口**；插件不能把“目标工程必须有文档”当前提，也不能在找不到规则时静默继续或回落到 Host `process.cwd()`。

### 0.3 撤回与替换（不并列保留矛盾结论）

| v1 旧结论 | 本版处理 |
| --- | --- |
| “首选复用仓库现有 `AGENTS.md`、`docs/plans/`、`progress.md`、`handoff.md`” | **撤回**。这些是 L1 开发仓库的实现证据，不是 L3 目标能力；目标侧必须 Discovery/Adopt，缺失时 Bootstrap 提案 |
| v1 曾整体否定目标本地状态目录 | **改为**：禁止**静默**创建通用目录；插件必须提供目标本地状态初始化，`.dsh/orchestrator` 作为**可选**私有 namespace，需兼容/namespace 审查与批准；不可用时显式 `stateDir` 或报能力不可用 |
| v1 曾把 `.cursor` 当纯噪声 | **改为**：`.cursor/rules`、`.cursorrules` 是 Discovery 输入；生成映射/冲突/去重提案，不主动创建、不复制全文，批准才写 |
| v1 把恢复写成只读已存在的 AGENTS/plan/progress | **改为**：Resume 建立在 Discovery/Bootstrap/Adopt 之后；目标无入口时先走提案，不得假设入口存在 |
| v1 把目标插件的人机协同误写成 L4 写作会话需求 | **纠正**：人机协同、提问策略、审批/等待/反馈事件与人在环指标全部是**目标插件应实现、应评测的功能**，不是 L4 验收项 |

### 0.4 本报告的性质

- 本报告只改 `docs/research/2026-12-03-plugin-upgrade-report.md`，不实现代码，不改调研稿、AGENTS/plan/progress/handoff、profile 或记忆。
- 所有新增功能标 `candidate`/`not_run`；既有 `docs/TOKEN-METRICS.md` 与 `scripts/ab-metrics.mjs` 的 `stable-candidate`/发布判定继续有效，**不因本报告降级**。
- L1 的 token/A/A2/B/run-ledger 设计只能作为“实现基础”；不得写成目标工程已具备的运行时能力。

---

## 1. 执行摘要与优先级

### 1.1 最终目标与两轨验收

**作用域**：以下全部条款都是插件安装到 DSH 后，对 **L3 目标工程**的最终功能与验收要求，不是 L4 当前开发会话的行为要求；当前会话只写本报告。**plan 是目标工程产物**，需含用户目标、验收、DAG、root/worker 分配、风险、证据与 resume，不是本开发仓库的 `docs/plans/0.5.0/plan.md`。

| 轨道 | 范围 | 最终验收对象 | 现状 |
| --- | --- | --- | --- |
| **Track A** | M0–M2：目标工程生命周期 + Harness 能力 + 受控学习 | Discovery/Bootstrap/Adopt/Resume、Harness 原子机制、人机协同、P2 资产 | 现有内容保留；全部 `candidate/not_run` |
| **Track B** | M3–M6：多智能体架构持续升级 | 能力分层与策略卸载、项目级 DAG/分层编排、协同可靠性与恢复、架构评测与演化 | 本版新增；全部 `candidate/not_run` |

**最终目标**：在外部质量验收不退步的前提下，让目标工程以 **root 的稀缺高价值判断 + worker 可跨上下文接续的规模化执行**为主要工作模式，最大化 accepted project scope/quality；策略性减少 root token 是手段，不是目标。Track A 完成不是终点，Track B 必须在同一目标工程验收中继续。

### 1.2 四条结论

1. **多智能体只是发动机，Harness 工程系统才是核心。** 目标工程能否被发现、初始化、接管，上下文/工具/原始输出能否被取得与回读，人的意图与审批能否被记录，决定任务能否完成；拓扑与 Harness 机制必须分开报告，不假设两者独立（调研报告 `:232-337`）。
2. **目标工程生命周期是 P0。** 空工程、仅有其它工具规则、中途接管、规则冲突、跨会话恢复都必须有可观察的 Discovery/Bootstrap/Adopt/Resume 行为；批准前 0 写入，已有 AGENTS 默认不改。
3. **人机协同是目标插件功能，不是本报告会话需求。** Root 负责目标与裁决，worker 只能提交 question packet；只在不同解释实质改变交付、缺私有信息、需新增授权或不可逆时阻塞提问；其余显式假设并走可逆路径；人的时间计入成本。
4. **Track B 必须继续升级多智能体架构。** root 的高价值能力与 worker 的规模化执行要分层：root 保留意图、架构、风险、整合与验收，worker 承担可独立、可验证、上下文重的工作；worker 总 token 在目标运行模式不设 cap，但必须完整计账，且不能用“不设限”掩盖失败、死循环或质量下降。

### 1.3 优先级

| 优先级 | 主题 | 为什么在前 | 主要产出 |
| --- | --- | --- | --- |
| **P0** | 目标工程生命周期与意图契约 | 目标可能为空；没有 Discovery/Bootstrap/Adopt，后续所有 Harness 与拓扑功能都无落点 | 只读发现、预览 diff、幂等 managed block、Adopt 提案、公共/私有状态分离、intent/assumption/question 契约、ledger/evidence 衔接 |
| **P1** | Harness 能力层与生命周期验收 | 上下文、原始输出、工具发现、错误分类、人机事件是独立机制，必须与拓扑分开消融 | DCD 原子机制（`rawSpill`/`skillLazy`/`historyRef`/`terminalFile` + `mcpLazy`）、raw-first artifact、MCP progressive discovery、错误分类、提问/审批/等待事件与人在环指标 |
| **P2** | 受控学习与规模化 | 经验复用负迁移风险最高，必须在稳定基线与审批链之后 | Skill 候选晋升、多会话 advisory lease、可重放 fixture、可选价格表、委派 ROI 诊断 |
| **Track B** | 项目级多智能体架构（M3–M6） | Track A 解决“能不能在目标工程工作”；Track B 解决“root 有限能力如何组织 worker 完成更大项目” | 能力分层与策略卸载、项目 DAG/分层编排、协同可靠性与恢复、架构评测与演化 |

### 1.4 本报告不做什么

- 不实现代码、不跑构建、不做真实目标写入、不宣称任何功能已生效。
- 不把 Cursor/Anthropic 的机制数字写成 DSH 插件预期收益。
- 不把社区单例当效果证据；不把 Keep Rate/LLM follow-up 当验收。
- 不把“目标工程必须有 AGENTS/docs”当前提；不静默创建通用目录；不自动修改共享规范或 Skill。

---

## 2. 现状：实现基础 vs 目标能力

### 2.1 L1 已有资产（可作实现基础，不是目标运行时能力）

| 资产 | 现有证据 | 可作为 | 不可作为 |
| --- | --- | --- | --- |
| 四类 token 与 per-delivery 口径 | `docs/TOKEN-METRICS.md:5-32`：`uncachedInput`/`cacheRead`/`cacheWrite`/`output`、`rootTotal`、`uncachedProxy`、`perDelivery`；根/worker/system 并列；accepted 是“已验收交付”而非 worker 自称 | 新 ledger 的 token 字段与报告口径 | 不能据此判断目标工程已具备度量/台账 |
| A/A2/B 与发布判定 | `docs/TOKEN-METRICS.md:43-69`、`:84-91`；`scripts/ab-metrics.mjs:899-946` 的 4/5 非劣、质量不退步、sample 充足；`:1026` 工具永不输出 stable | 既有分析器与 stable-candidate 规则继续有效 | 目标插件自动获得该分析能力 |
| 投影读取 | `src/usage.js:1-16` 缺失/畸形投影报 `not_run`，不估算；`:534-594` 的 accepted/per-delivery 派生 | ledger 的纯函数数据来源 | 目标工程的 token 采集已可用 |
| accepted 证据设计 | 本报告 P0-4 的 attempt ledger 设计（未实现） | 说明如何绑定 manifest/hash | 已有 `scripts/run-ledger.mjs` 或目标运行记录 |
| 上下文纪律文档 | `skills/context-discipline/SKILL.md` 的懒加载/不做运行时压缩/摘要只做索引/handoff 模板 | 目标插件的设计参考 | 目标工程已自动加载这些规则 |
| 0.5.0 最终验收报告 | `reports/acceptance/0.5.0-final/runs/20261202T095712Z-64262/report.json`（`status=pass`、`exitCode=0`）与 `manifest.json`（`frozenAt=2026-12-02T09:56:45.720Z`） | 只证明该冻结树 | 当前工作树、目标工程或本报告已被验收 |

### 2.2 关键缺口矩阵

| 能力 | L1 证据 | L3 目标要求 | 当前状态 |
| --- | --- | --- | --- |
| 目标工作区发现 | 无；`index.js` 无扫描逻辑 | 只读扫描 AGENTS/CLAUDE/.cursor/copilot/README/docs，输出 sources/hash/conflicts/missing | `not_run` |
| Bootstrap/Adopt | `index.js:733-751` 无 bootstrap | 空工程预览 diff；已有 AGENTS 默认不改；批准前 0 写入；幂等 | `not_run` |
| 公共规范 vs 私有状态 | 无 namespace | 目标根公共文档经批准；私有状态独立 namespace 或 `stateDir` | `not_run` |
| Intent/assumption/question 契约 | 无 | 原始意图引用、假设、决策、问题包、冲突保留 | 设计候选 |
| append-only attempt ledger | 设计（本报告 §10），无脚本 | attempt 级、Session delta、accepted 证据、recordHash | `not_run` |
| DCD 原子机制（`rawSpill`/`skillLazy`/`historyRef`/`terminalFile`） | Host 文档未核实 | 目标索引/按需读取/loaded manifest/hash 去重/stale；`dcdProfile` 仅派生 | `unknown` |
| Raw-first tool output | 现有 spill 机制只读文档，目标运行时未知 | 全文 artifact + path/sha256/bytes/truncated/producer/turn + 回读 | `unknown` |
| MCP progressive discovery | 标准存在，DSH 实现未核实 | 每 server 索引、schema 按需、listChanged 失效、权限门 | `unknown` |
| 工具错误分类 | 设计候选 | 五类 + unknown 告警，tool×model | `unknown` |
| 人机提问路由/人在环指标 | 无 | question packet、审批/等待/反馈事件、human_minutes 等 | `not_run` |
| 生命周期 fixture | 无 | 空工程/已有 AGENTS/仅其它规则/冲突/接管/幂等/回滚 | `not_run` |

### 2.3 基线与文档状态

`docs/plans/0.5.0/plan.md:28` 与 `progress.md:12` 仍写最终验收 in_progress，但仓库已有 2026-12-02 的 final `pass` 报告；这是**文档状态未随冻结证据更新**的实例。该报告只证明其冻结树，**不证明当前工作树、本报告新增研究稿或目标工程**；真实 Desktop、S1–S10、完整 `mountPreset` 仍 `not_run`。本报告不据此宣布当前树 final accepted。

---

## 3. 目标架构：五层，不是“再造框架”

### 3.1 分层

```text
┌──────────────────────────────────────────────────────────────┐
│ 1 目标工作区层（L3 workingDirectory）                         │
│   Discovery（只读）→ Bootstrap/Adopt（提案→批准→幂等写入）     │
│   → Resume（hash/baseline/stale 校验）                        │
└───────────────┬──────────────────────────────────────────────┘
                │ 输出 sources / hash / conflicts / missing
┌───────────────▼──────────────────────────────────────────────┐
│ 2 公共规范层（目标根）                                        │
│   AGENTS.md（managed block 可选）/ docs/plans/<task>/plan.md  │
│   progress.md / handoff.md（已有则 adopt，路径可配置）         │
└───────────────┬──────────────────────────────────────────────┘
                │ 只读被插件引用，不默认改写
┌───────────────▼──────────────────────────────────────────────┐
│ 3 私有状态层（目标本地，可选 namespace）                       │
│   .dsh/orchestrator/{workspace.json,runs/,context/,           │
│   tool-output/,approvals/} 或显式 stateDir                    │
└───────────────┬──────────────────────────────────────────────┘
                │ 唯一 canonical 状态；对外报告只是导出
┌───────────────▼──────────────────────────────────────────────┐
│ 4 Harness 适配层（与拓扑分开报告）                             │
│   rawSpill/skillLazy/historyRef/terminalFile + mcpLazy / error  │
│   taxonomy / human routing                                      │
└───────────────┬──────────────────────────────────────────────┘
                │ 能力缺失 → unknown/not_run，不假装
┌───────────────▼──────────────────────────────────────────────┐
│ 5 编排与评测层（现有插件资产）                                 │
│   delegation / route / prompts / A-A2-B / ledger / report      │
└──────────────────────────────────────────────────────────────┘
```

### 3.2 两条数据流

1. **规范流**：目标公共规范只在批准后由 root 写入；worker 只读；已有 AGENTS 默认不改。
2. **证据流**：attempt 级 ledger 与 tool/context/approval artifact 写入私有 state；对外 `report.md` 由 state 导出，只读，不是第二账本。

### 3.3 设计原则

- **0 写入原则**：Discovery 只读；Bootstrap/Adopt 先预览 diff，批准前不写；失败回滚。
- **单一事实源**：私有 state 是 canonical；`reports/orchestrator/<round>/report.md` 是导出物；不双写。
- **原始证据优先**：完整 tool output/日志/diff 落 artifact；摘要只做索引，不替代原文。
- **人机边界**：Host 仍管权限/审批；Markdown 不是强制约束；插件只记录、路由与生成提案。
- **fail-closed**：`WORKSPACE_UNKNOWN`、read-only、权限不足、冲突未决、Host 能力未知 → 停止并要求裁决，不猜。
- **目标插件 vs 当前会话**：本报告所有“人/审批/提问”功能都是目标插件行为；L4 只写文档。

### 3.4 资源模型与卸载契约

**资源模型（用户给定；不编造具体参数）**：

| 角色 | 事实 | 使用原则 |
| --- | --- | --- |
| **root/main** | 综合能力高、贵；token/上下文有限 | 把能力用在意图、架构、风险、裁决、整合与最终验收等刀刃上 |
| **worker** | 单上下文较短；token 供应不限量；可跨 worker/会话接续 | 承担可独立、可验证、上下文重/机械量大的工作 |

- Flash 4.1 1017 档案只作 **model profile 示例**；窗口、价格等实施前以 Host/官方核验，本报告不写具体参数。
- 四容量分开：`rootContextCapacity`、`rootTokenBudget`、`workerContextCapacity`、`workerAggregateTokenBudget=unbounded`；四类 token 仍按 root/worker/system 完整记录。
- **目标运行模式不设 worker/system token cap**；不设限不等于不记账，失败、重试、重复与质量下降必须显式记录并进入验收。

**工作分类与卸载契约**：

| root 保留（高价值/不可下放） | worker 承担（可独立/可验证/高上下文） |
| --- | --- |
| 人的意图与澄清；需求与验收条件；架构与公共接口；高风险权限/安全；冲突仲裁；最终整合与 diff 验收；对用户负责 | 大范围检索、长文/日志读取、仓库 mapping；边界清楚的实现；机械 build/test；证据采集；文档草稿；独立审查 |

- root 可以自己处理琐碎/低开销任务，**不为卸载而卸载**。
- 委派条件（同时满足）：边界独立、worker 能力适配、可外部验收、预期 root 上下文收益大于协调/整合成本。
- 高风险公共裁决、共享接口、最终验收、评分器/验收资产**不得下放**给 worker。
- worker 上下文接近上限时：拆分任务、落文件 artifact、handoff、新 worker 接续；**不做运行时压缩，不用摘要替代原文**。

### 3.5 目标运行 vs 实验归因

| 模式 | worker/system token | 目标 | 成本口径 | 禁止 |
| --- | --- | --- | --- | --- |
| **目标运行** | `workerAggregateTokenBudget=unbounded` | 最大化 accepted project scope/quality | 完整记录四桶与人工成本；报告实际用量，不设 cap | 不把“无 cap”写成无限制权限/无限重试；不省略失败与重试计账 |
| **实验归因** | 等任务/模型/Harness/预算（`B_total`） | 只做机制/拓扑归因 | 等预算切片、Pareto、噪声带 | 不把实验预算当线上限制；不以实验 cap 否决目标运行 |

通用调研的等总预算、`B_total`、Pareto 仅保留为**实验归因模式**；最终目标工程运行模式不设 worker 总 token cap，不得把成本上限误写成最终发布否决条件。质量门槛仍优先；主 token 只有在质量非劣且项目完成能力不降时，才可称“策略性节省”。

---

## 4. P0：目标工程与意图契约

### 4.1 P0-1 Target Workspace Discovery / Bootstrap / Adopt

- **价值**：目标工程可能为空或只有其它工具规则；没有发现与接管，插件无法知道该读什么、能写什么、是否冲突。
- **复用**：`src/session-workspace.js` 的 workspace 解析与 typed error；`src/prompts.js` 的稳定 prompt 只作默认文本来源；调研报告 `:320-337` 的生命周期表。
- **最小改动**：新增只读 `discovery` 与写前预览 `bootstrap/adopt` 脚本/工具（候选，名称待定）；**不改**现有 `apply` 的默认行为，不默认写目标。
- **Discovery（只读）**：
  - 输入：目标 `workingDirectory`；root 在新会话启动时自动只读发现，不得回落 Host `process.cwd()`。
  - 扫描：`AGENTS.md`、`CLAUDE.md`、`.cursor/rules/**`、`.cursorrules`、`.github/copilot-instructions.md`、`README.md`、`docs/plans/**`、`progress.md`、`handoff.md`。
  - 输出：`sources[]`（path/kind/sha256/bytes）、`conflicts[]`、`missing[]`、`suggestedActions[]`；Host loaded manifest 不可得 → `unknown`。
  - 约束：root 只读扫描；worker 只读；不跟随可疑 symlink；不读取秘密文件内容，只记类型/hash。
- **Bootstrap（空工程/缺失入口）**：
  - 生成**预览 diff**：最小 `AGENTS.md`（managed block）、可选 `docs/plans/<task>/plan.md`、私有 state 初始化清单。
  - **批准前 0 写入**；批准回执写私有 approvals；写入幂等（第二次运行不产生 diff）。
  - 记录原文 hash、managed block 边界与回滚点；中途失败回滚并 fail-closed。
- **Adopt（已有工程）**：
  - 已有 `AGENTS.md` **默认不改**；只生成映射/冲突/去重提案。
  - `CLAUDE.md`、`.cursor/rules`、`.cursorrules`、copilot、README、docs 只做映射与冲突提案，**不复制全文**。
  - 用户批准才写；repo 级写入 opt-in；原始文件 hash 不变；冲突未决则停止。
- **验收**：
  - 四类 fixture：空目录、已有 AGENTS、仅 CLAUDE/.cursor、规则冲突；每类输出 `sources/hash/conflicts/missing`。
  - 空工程：批准前对目标树做 hash 快照，必须无变化；批准后一次写入，第二次运行 diff 为空。
  - 已有 AGENTS：运行前后原文件 hash 相同；只产生提案。
  - 仅其它规则：生成映射/冲突/去重提案；不创建 `.cursor` 或复制全文。
  - 回滚：删除 managed block 与本次新建文件后，原文件 hash 恢复；私有 state 归档不删除证据。
  - `WORKSPACE_UNKNOWN`/只读/权限不足：fail-closed，0 写入。
- **风险**：误报冲突阻塞接管 → 提案分级 + 人工裁决；managed block 被手工破坏 → 幂等校验与修复提案；symlink 重复注入 → 路径归一化/去重；隐私 → 只记类型/hash，正文不外发。

### 4.2 P0-2 公共规范与插件私有状态分离

- **价值**：公共文档属于目标工程，私有 ledger/approval 属于插件；混写会污染 git、形成第二事实源，或把个人状态带进团队规范。
- **复用**：调研报告 `:331-335`；现有 `reports/acceptance` 只读证据；`AGENTS.md` 的“同一 artifact 单写者”原则。
- **最小改动**：定义目标本地私有 namespace `.dsh/orchestrator/`（可选）或显式 `stateDir` 配置；不默认创建，不静默回退。
- **结构（候选）**：

```text
<target>/.dsh/orchestrator/
  workspace.json          # workspaceId、workingDirectory、discovery/adopt 状态、publicDocsHash
  runs/                   # attempt ledger JSONL + 索引
  context/                # loaded manifest、hash、stale 记录
  tool-output/            # raw-first artifact：path/sha256/bytes/truncated/producer/turn
  approvals/              # 批准回执：diff hash、批准人/时间、回滚点
```

- **规则**：
  - 私有 state 是 canonical；`reports/orchestrator/<round>/report.md` 只是导出物，不双写。
  - `.dsh/orchestrator` 需**兼容/namespace 审查**；提供 `.gitignore` 提案；用户可配置 `stateDir`。
  - namespace 不可用 → 显式报“能力不可用”或要求 `stateDir`；**不得回落 Host `process.cwd()`**。
  - 禁止静默创建通用 `.dsh`；初始化必须走批准与预览。
  - 公共规范（AGENTS/docs/plans/progress/handoff）写入仍由 root/用户批准；worker 只读。
- **验收**：
  - 配置 `stateDir` 后，ledger/artifact/approval 只写该目录；导出报告可由 state 重建。
  - 删除/移动 state 不影响公共文档 hash；公共文档修改不改变私有 state 的 canonical 语义。
  - 同一 run 不出现“private state + reports 双写”；报告只读。
  - 未批准或 namespace 冲突 → 0 写入并报能力不可用。
- **风险**：namespace 与未来 Host 冲突 → 兼容审查 + 可配置；state 膨胀 → 归档/保留策略；隐私 → 默认脱敏与最小正文。

### 4.3 P0-3 Intent / Assumption / Decision / Question / Conflict 契约

- **价值**：目标插件必须知道“用户到底要什么、哪些是假设、哪些必须问、哪些冲突不能合并”；这也是人机协同可评测的前提。
- **复用**：调研报告 `:339-402` 的目标插件提问策略与人在环指标；`skills/context-discipline/SKILL.md` 的 handoff/证据格式作为文档参考。
- **最小改动**：新增五类 ledger 条目与 root/worker 路由规则；不改变 Host 权限审批。
- **契约**：
  - `intentRefs[]`：保留用户原始目标引用；标注隐私级别、作用域、授权。
  - `assumptionRefs[]`：显式假设、验证状态、影响面；可逆继续时登记。
  - `decisionRefs[]`：决定、备选、证据、批准人。
  - `questionIds[]`：worker 只提交 **question packet**（问题、候选答案、影响面、默认建议、截止/回退），由 root 汇总后决定是否问用户。
  - `conflictIds[]`：用户指令与仓库规则/其它工具规则冲突时并列保留，不静默合并。
- **阻塞条件（只有任一才阻塞）**：不同解释会实质改变交付；缺私有信息；需要新增授权；动作不可逆。
- **非阻塞**：能自查仓库/工具/历史先自查；其余显式假设 + 可逆路径继续；能异步/批量则给默认值与截止，不阻塞。
- **问数**：不设“每任务 ≤3 问”之类普世上限；阈值预注册、可调、按任务族报告。
- **验收**：
  - fixture 覆盖“必须问/不必问/可异步/冲突”四类；question packet 只能由 root 汇总，worker 不直接问用户。
  - 记录 `question_yield`、`unnecessary_interruption`、`blocking_human_wait`、`human_minutes`、`assumption_explicit_coverage`、`assumption_validation_rate`、需求性返工、`late_discovery`、验收分歧。
  - 冲突未决 → 停止写入并保留双方原文，不自动合并。
  - 隐私：原始用户输入按授权范围保存，默认不外发。
- **风险**：过度提问 → 以 question_yield/unnecessary_interruption 评估；提问不足 → 假设覆盖率与返工率兜底；隐私泄漏 → 最小化与授权标签。

### 4.4 P0-4 Ledger、accepted 证据、loaded manifest 与 scope 对齐

- **价值**：目标生命周期与 Harness 功能必须可复核；没有 attempt 级账本，所有“更快/更省/更少打扰”都无法验证。
- **复用**：`src/usage.js` 的四桶校验/聚合语义；`scripts/ab-metrics.mjs` 的 A/A2/B 与质量门槛；本报告 §10 的 `run-ledger/3` 设计。
- **最小改动**：新增 ledger/validator 脚本与测试；不改现有 `npm test`/`npm run check` 入口，不改验收冻结资产。
- **必须保留**：`runId`/`attemptId`/`attemptIndex`/`retryOf`、Session `startSnapshot`/`endSnapshot`/`delta`、`acceptedTasks`/`acceptedDeliveries`、`recordHash`/`prevHash`、缺失 `not_run`。
- **新增**：workspace 身份与 discovery/bootstrap/adopt 状态、intent/assumption/decision/question refs、human metrics、context loaded/notLoaded/stale、tool output refs、MCP discovery/errors、harness arm/config。
- **口径**：既有 token 四桶与 `stable-candidate` 发布判定继续有效，不因新报告降级；新增 timing/topology/recovery/human 指标在 scope 附录前标 `candidate/experimental`。
- **验收**：
  - JSON 示例可解析；合成 run 的算术自洽（tokens/system、delta、W/CP、parallelism、accepted 计数）。
  - 负向用例：缺 token 桶、system≠root+worker、accepted 无 evidenceRefs、manifest hash 不匹配、重复 `(runId, attemptId)`、recordHash 断链、Session 区间重叠、delta 为负、重试重复计账。
  - 未通过质量门槛的 run 不进入成本/时延结论。
- **风险**：schema 早期变更 → `schemaVersion` + 兼容读取；state 与导出双写 → validator 拒绝；敏感内容 → 默认 hash/路径，正文最小化。

---

## 5. P1：Harness 能力层（与拓扑分开报告）

### 5.1 P1-1 Dynamic Context Discovery：复合机制包与原子机制

- **价值**：目标工程可能有大量文档/规则；全量注入会挤占上下文，完全没有发现则等于没有规范。
- **复用**：调研报告 `:244-256` 的官方 DCD 机制包；`:280-296` 的候选指标；`:298-318` 的原子消融规则。
- **关键纠正**：DCD 是**复合机制包/总体策略**，不是与 `rawSpill`/`mcpLazy` 并列的单一因子。可观测的原子字段是 `rawSpill`（长工具输出落盘回引）、`skillLazy`（Skills 文件按需读）、`historyRef`（压缩历史保留文件引用）、`terminalFile`（终端输出落文件），以及 `mcpLazy`（工具 schema 按需，见 5.3）；`humanClarify` 是策略维，单列（见 5.5）。`dcdProfile = full|partial|none` 只由原子开关派生（full = 五项全开），**不得与原子字段同时作为独立变量**。
- **最小改动**：adapter 输出原子开关、context 事件与派生标签；`dcdProfile` 只读派生；full vs none 整体 A/B 单列。
- **验收**：
  - baseline 全 off，one-factor 逐个开关，每格记录质量/成本/时延/人成本。
  - 只跑预注册必要交互（如 `rawSpill × mcpLazy`），**不声称因子彼此独立可归因**，不做全因子。
  - `dcdProfile` 可算且不独立入模；整体 full/none 结果与原子结果分开报告。
  - Host 无能力 → `unknown`；不得自动整篇注入全部文档。
- **风险**：把包整体收益误归因给单原子 → 原子 one-factor 解释；交互遗漏 → 预注册；探索变慢 → 与 W/CP 同报。

### 5.2 P1-2 Raw-first tool output artifact

- **价值**：裁剪后只给摘要会丢失证据、破坏复现；目标插件必须保全原始输出并可回读。
- **复用**：调研报告 `:248-256` 的文件化机制；现有 spill 设计文档；`src/usage.js` 的 `not_run` 原则。
- **最小改动**：把完整 tool 输出写入目标 `stateDir/tool-output/` 或既有 spill 区；ref 含 `path`/`sha256`/`bytes`/`truncated`/`producer`/`turn`；提供 range/read/grep 回读与 hash 校验。
- **验收**：
  - 长输出不丢失：回读 bytes 与 sha256 一致；`truncated` 明确；摘要只可作索引。
  - 回读 hash 不一致 → `not_run` 并保留原 artifact；不得用摘要替代原文。
  - 禁止任意路径写入与秘密默认外发；导出走 allowlist。
- **风险**：磁盘/隐私 → 保留期与脱敏策略；路径穿越 → realpath 校验；回读工具不可用 → 明示能力缺失。

### 5.3 P1-3 MCP progressive discovery

- **价值**：工具目录膨胀会挤占上下文；按需 schema 是宿主/Harness 责任，不是 MCP 标准自动提供。
- **复用**：调研报告 `:274-278` 的三栏边界（标准/宿主/DSH）；`:268-272` 的 Anthropic 工具定义数字。
- **最小改动**：`mcpLazy` 作为 DCD 五原子之一，适配器只依赖标准 `tools/list`、schema、`listChanged`；每 server namespace/工具索引；schema detail on demand；变更失效；权限门。
- **数字边界**：Cursor 的 **−46.9%** 仅统计“调用过 MCP tool 的 runs”（[Dynamic Context Discovery](https://cursor.com/blog/dynamic-context-discovery)）；Anthropic 的 **150k→2k / 98.7%** 只针对大目录工具定义的特定实现（[Code execution with MCP](https://www.anthropic.com/research/code-execution-with-mcp)）。两者**都不是本插件预期收益**。
- **验收**：
  - mock MCP server：工具索引、lazy schema、`listChanged` 失效、权限拒绝、`tool_not_found`/`schema_mismatch` 计数。
  - DSH 实际支持情况 `unknown`；无能力时 fail-closed 或明确报错，不假定已实现。
- **风险**：schema 缓存过期 → listChanged/版本失效；权限绕过 → Host 审批 + 权限门；标准假设错误 → 以 Host 实测为准。

### 5.4 P1-4 工具错误分类与未知错误告警

- **价值**：把“模型/环境/工具/用户中止/超时”混成一个失败率，无法定位 Harness 缺陷。
- **复用**：调研报告 `:258-266` 的 Cursor Harness 分类（`InvalidArguments`/`UnexpectedEnvironment`/`ProviderError`/`UserAborted`/`Timeout`）。
- **最小改动**：在 ledger 与报告增加分类计数，按 `tool × model` 聚合；未知错误单列并作为 Harness bug 候选。
- **验收**：
  - fixture 注入五类错误；计数可复现；unknown 不被静默归入其它类。
  - 权限拒绝/越权单列为安全门槛项，不混入效率指标。
- **风险**：分类歧义 → 保留原始错误文本与分类理由；模型差异 → tool×model 分开报。

### 5.5 P1-5 人机提问路由、审批/等待/反馈事件与人在环指标

- **价值**：人的注意力是预算；目标插件必须能“少打扰、问得准、可追溯”，而不是把问题全部甩给人。
- **复用**：调研报告 `:339-402`；`skills/context-discipline/SKILL.md` 的 handoff 模板；Host 现有 approval 机制。
- **最小改动**：新增 question packet 路由、approval/wait/feedback 事件记录与人在环指标；`humanClarify` 单列为策略维（off/blocking-only/deferred），不计入 Harness 原子；Host 仍负责权限审批；Markdown 不作为强制约束。
- **指标**：`intent_traceability`、需求覆盖率、`question_yield`、`unnecessary_interruption`、`blocking_human_wait`、`human_minutes`、`assumption_explicit_coverage`、`assumption_validation_rate`、需求性返工、`late_discovery`、`user_correction`、验收分歧。
- **验收**：
  - fixture：必须问/不必问/可异步/冲突；worker 不直接问用户；root 汇总并可拒绝提问。
  - `human_minutes`、`blocking_human_wait` 进入成本/时延；未采集 → `not_run`，不估算。
  - 审批状态可恢复不等于副作用幂等；执行侧仍需幂等（调研报告 `:477-490` 的官方工程口径）。
  - 人工指标只作过程、成本与意图保真诊断，不替代外部质量验收。
- **风险**：过度打扰 → `unnecessary_interruption`；提问不足 → 返工/验收分歧；隐私 → 原始输入授权与脱敏。

---

## 6. P2：受控学习与规模化

> 目标插件能力；必须在 P0/P1 有稳定基线与审批链后做，全部 `not_run`。

### 6.1 P2-1 Skill / decision 候选晋升

- **价值**：把目标工程中重复出现的流程沉淀为可审计、可回滚的 Skill/decision，而不是自动写进 AGENTS 或记忆。
- **复用**：调研报告 `:452-474` 的事件驱动写入；目标公共规范（AGENTS/docs）与 decision ledger；P0-3 的 intent/decision 条目。
- **最小改动**：新增候选文件与人工审批清单；不自动生成/修改 Skill；版本与回滚方式记录在 decision，不改现有 Skill frontmatter 契约。
- **验收**：候选含适用范围、证据、反例与“何时不该用”；同模型/effort/fixture 下与无 Skill 基线做小样本对比；每轮最多一个候选；个人/团队文件物理隔离；共享 AGENTS 写入 opt-in。
- **风险**：候选质量差/规则膨胀 → 小样本评测与复审；自动写污染 git → 审批与隔离；Skill 与真实命令不一致 → 复审即撤回。

### 6.2 P2-2 多会话 advisory lease 与清理

- **价值**：同一目标多会话并发时减少重复初始化/双写；但 lease 只是 advisory，不是 OS 权限或安全边界。
- **复用**：P0-2 的私有 state；`AGENTS.md` 的单 artifact 单写者原则；`reports/acceptance` 的审计习惯。
- **最小改动**：在目标 state（或显式 `stateDir`）记录 `sessionId`、workspace hash、artifact、`acquiredAt`、`heartbeatAt`、`ttl`；失败返回 `LOCK_HELD`；过期回收写审计，**不自动杀用户会话**。
- **验收**：两会话并发只有一个获得 lease；过期回收有审计行；清理只归档旧 run/state，不删除证据、不改公共文档；不声称 OS 级锁。
- **风险**：lease 文件本身冲突 → 短 TTL + fail-closed；用户不认同 advisory → 文档明确非安全边界；state 膨胀 → 归档策略。

### 6.3 P2-3 可重放 fixture、工具回放与隐私导出

- **价值**：让生命周期与 Harness 结论在工具层面可复现；同时明确模型输出不可逐 bit 复现。
- **复用**：P0-1 生命周期 fixture；目标 `tool-output/` 的 raw artifact；`reports/acceptance` 的 manifest/fixture 习惯。
- **最小改动**：fixture manifest 记录输入、目标状态（空/已有 AGENTS/仅其它规则/冲突）、期望验收、工具 stub、seed；工具回放记录 `tool`/`argsHash`/`resultHash`；模型侧只保证同 prompt/参数，不承诺逐 token 一致。
- **验收**：同一工具 transcript 回放得到同一验收；模型方差单列；默认脱敏（prompt 正文最小化、密钥剥离、trace 本地化）；导出走 allowlist 并有人审记录。
- **风险**：回放掩盖真实工具行为 → 定期真实工具对照；fixture 腐化 → 版本化 + fixture hash；隐私 → 默认最小化与授权。

### 6.4 P2-4 可选价格表（version / effectiveDate / source）

- **价值**：把 token 折算为货币成本，但只在用户提供可信价目表时；否则保持 `not_run`。
- **复用**：`docs/TOKEN-METRICS.md:5-32` 的四桶；`TotalCost_money` 公式（调研报告 `:148-151`）。
- **最小改动**：新增可选价目表（路径可配置），字段含 `schemaVersion`、`currency`、`effectiveDate`、`source`、每模型四桶单价。
- **验收**：缺 `effectiveDate`/`source`/单价非有限数 → 校验失败；无价表 → `TotalCost_money` 与 money per-cost `not_run`；报告同时给 token 与 money（若有），不替换 token。
- **风险**：价格过期 → `effectiveDate` + 报告日期；跨模型 tokenizer 不可比 → 只比 money/归一化；来源不可信 → 记录 source 并标注。

### 6.5 P2-5 委派 ROI 诊断

- **价值**：回答“多派一个 worker/多开一个 Agent 是否值得”，防止 Agent 数量膨胀与重复工作。
- **复用**：`src/usage.js:534-594` 的重派/失败派生；P0-4 ledger 的 subagent 事件与 attempt 成本。
- **最小改动**：分析器输出重复工作、`workerAmp`、合并/返工率、边际 Agent 数 k 对 Q/`CP_total` 的影响与建议；**不自动调整**路由或数量。
- **验收**：建议附证据（k 增加后 Q/CP 是否超出噪声带）；边际收益不成立时建议降 k，但不自动执行；诊断不进入发布判定。
- **风险**：指标被当 KPI → 明确“诊断非裁决”；重复工作误报 → 以 artifact 路径与命令 hash 为准。

## 7. 目标工程生命周期：九类场景

> 全部为目标插件功能；本报告会话不执行这些场景，状态一律 `not_run`。

| # | 场景 | 触发/输入 | 预期行为 | 可观察证据 |
| --- | --- | --- | --- | --- |
| L1 | 首次空工程 | 目标目录为空/无入口 | Discovery 空清单 → Bootstrap 预览 diff → 批准后幂等写 managed block 与私有 state | 批准前目标 hash 不变；第二次运行 diff 为空；回滚恢复 hash |
| L2 | 已有 AGENTS | 目标已有 `AGENTS.md` | Adopt：默认不改；生成映射/去重/冲突提案；批准才写 | 原文件 hash 不变；提案 diff 可见 |
| L3 | 仅有其它工具规则 | 只有 `CLAUDE.md`/`.cursor/rules`/copilot | 映射、冲突、去重提案；不复制全文、不创建 `.cursor` | 原始规则 hash 不变；冲突/映射清单 |
| L4 | 中途接管 | 已有部分 plan/progress/handoff 或未完成状态 | Discovery + 现状核对；Adopt 或 Resume；不覆盖未验证改动 | baseline/hash、owner/写者、未决项清单 |
| L5 | 规则冲突 | 用户指令与仓库规则/多工具规则冲突 | 停止写入；并列呈现双方原文；root/用户裁决 | conflict 记录；0 写入 |
| L6 | 跨会话 resume | 上一会话有目标/决策/证据指针 | 按 hash/baseline 校验后恢复；过期/冲突停止 | loaded manifest；stale/冲突项；恢复后的证据索引 |
| L7 | 多会话幂等 | 同一目标重复初始化/两会话并发 | 初始化幂等；advisory lease；`LOCK_HELD`；不重复写 managed block | 第二次 0 写；lease 审计；文件 hash 不变 |
| L8 | 撤销/回滚 | 用户撤销初始化或接管 | 删除 managed block/新建文件；归档私有 state；保留原始证据 | 原文件 hash 恢复；回执与回滚点 |
| L9 | 指定真实会话验收 | `session-eefb8fb1-44fc-4098-aee2-30139ba8f05f` | 端到端 Discovery/Bootstrap/Adopt/Resume | `not_run`（完整会话日志未读） |

**通用规则**：任何场景都先只读、后提案、再批准、最后写入；失败回滚并 fail-closed；worker 只读；公共文档与私有 state 分开。

---

## 8. 实验矩阵与指标

### 8.1 原子机制实验矩阵（one-factor + 预注册交互，全部 `not_run`）

| ID | 问题 | 臂/开关 | 默认起步规模 | 主终点 | 护栏 |
| --- | --- | --- | --- | --- | --- |
| E0 | 噪声带与测量校准 | 同臂重复 | 5 场景 × 3 轮 | 配对差波动 | 只估噪声，不判定 |
| E1 | 生命周期可用性 | 空/已有 AGENTS/仅其它规则/冲突 | 4 类 fixture × 3 轮 | 0 写入、幂等、hash、回滚 | 批准前 0 写是硬门槛 |
| E2 | DCD 机制包整体 | `dcdProfile` full vs none | 单 Agent 基座 × 5 场景 × 3 轮 | Q、TotalCost_tokens、context used/useful/stale | 仅整体包效果；原子机制解释来源 |
| E3 | 上下文原子 one-factor | `rawSpill`/`skillLazy`/`historyRef`/`terminalFile` 各 on/off（baseline 全 off） | 5 场景 × 4 机制 × 3 轮 | Q、raw traceability、context used/useful | 每次一个原子；不声称彼此独立 |
| E4 | `mcpLazy` 与必要交互 | `mcpLazy` on/off；预注册 `rawSpill × mcpLazy` | 5 场景 × (2+1) × 3 轮 | tool discovery error、discovery p50/p95 | 只跑预注册交互；`wrong_tool` 需外部/抽样 label |
| E5 | `humanClarify` 策略 | off/blocking-only/deferred | 人机 fixture × 3 轮 | Q、human_minutes、question_yield | 单列策略维，不混入 Harness 原子 |
| E6 | 拓扑对照 | T0/T1/T2/T3 | 5 场景 × 4 臂 × 3 轮 | Q、TotalCost_tokens、p95 W、CP_total | Harness 配置必须相同 |
| E7 | 跨会话记忆 | S0–S6（初始化后 fixture） | 3 类任务 × 7 臂 × 3 轮 | resume_success、恢复 W/token、stale | 记忆不豁免验收 |
| E8 | 组合上限探索 | 单因子 + 少量 2×2 | 仅 dev | 边际收益/交互 | 不做全组合爆炸 |

**规则**：Harness 原子字段为 `rawSpill`/`mcpLazy`/`skillLazy`/`historyRef`/`terminalFile`；`humanClarify` 单列；`bootstrap`/`adopt` 属 `lifecycleArm`/`lifecycleState`，不是 Harness 原子。先 one-factor（baseline 全 off），只跑预注册必要交互（如 `rawSpill × mcpLazy`），**不声称因子彼此独立可归因**；`dcdProfile` 仅派生标签，full vs none 整体 A/B 另列。Harness 与拓扑分开报告；质量门槛先行；样本量由 δ/噪声带反推，不写“一律 ≥N”；pilot 只标 `experimental`。

### 8.2 指标

| 维度 | 指标 | 说明 |
| --- | --- | --- |
| 质量 | `Q=accepted_tasks/total_tasks`、`Q_delivery`、`pass^k`、外部验收通过率 | 硬门槛；不达标不看成本 |
| 成本 | `TotalCost_tokens`、`TotalCost_money`（有价表才报）、`rootTPAD`、`workerAmp`、`cost_per_accepted_task_tokens` | 失败/重试/被拒绝交付全计入；零分母 `not_run` |
| 时延 | `W` p50/p95、`CP_total`、`CP_compute`、`Work_active`、`blocking_human_wait` | queue/human 只计一次 |
| 人的成本 | `human_minutes`、`question_yield`、`unnecessary_interruption`、`assumption_explicit_coverage`、`assumption_validation_rate`、需求性返工、`late_discovery`、验收分歧 | 目标插件评测；仅过程/成本/意图保真诊断，不替代外部验收 |
| Harness | `raw_output_traceability`、`context_used_rate`/`context_useful_rate`/`context_needed_not_found`/`context_duplicate_hash_rate`/`context_stale_rate`、`tool_discovery_error_rate`（`errorClassCounts` ÷ `toolCalls`）、`discovery_p50/p95`（`needTs→callTs`）、权限拒绝/越权 | 效率指标以质量非劣为前提；缺事件 `not_run` |
| 线上辅助 | Keep Rate、LLM follow-up 语义信号 | **仅辅助**；保留≠正确，反馈≠验收 |

**人工指标边界**：`human_minutes`、`question_yield`、`unnecessary_interruption`、`blocking_human_wait`、假设指标等只作**过程、成本与意图保真诊断**，不替代外部质量验收；质量结论仍以独立 verifier 与 §8.3 门槛为准。

### 8.3 判定顺序

沿用调研报告 `:545-553`：质量门槛 fail 即结束 → 非劣检验（配对差 CI 下界 > -δ）→ 等 token/等 wall-clock 两条切片取 Pareto → 成本归因检查 `workerAmp`/`systemTokens_total` → 证据分级 `local candidate/experimental/stable`。不造加权总分；`experimental` 不写成 `stable`。本节及 `B_total`/Pareto **仅用于实验归因**；目标运行模式不设 worker cap，不能用实验预算否决最终发布。

---

## 9. 目录治理：目标模板 + 私有状态

### 9.1 目标工程模板（批准后才写）

```text
<target>/
  AGENTS.md                     # 项目权威；managed block 可选
  docs/plans/<task>/plan.md     # 任务计划；批准才建
  progress.md                   # 若已有则 adopt；路径可配置，避免覆盖
  handoff.md                    # 若已有则 adopt；路径可配置
  .dsh/orchestrator/            # 可选私有 state（见 8.2）
```

- `AGENTS.md` 是目标项目权威；插件只能写 managed block 或经批准的提案，不能默认改全文。
- `docs/plans/<task>/plan.md` 只在任务需要且用户批准时创建；不要预先建空计划。
- `progress.md`/`handoff.md` 已有则 adopt；路径可配置；不得覆盖未验证内容。
- 公共规范写入属于目标工程，需要 owner/用户批准；worker 只读。

### 9.2 私有状态（目标本地，可选）

```text
<target>/.dsh/orchestrator/
  workspace.json      # workspaceId、workingDirectory、discovery/bootstrap/adopt 状态、publicDocsHash
  runs/<runId>/       # attempt ledger + 原始证据
    ledger.jsonl
    raw/              # acceptance manifest、日志、diff
  context/            # loaded manifest、hash、stale
  tool-output/        # raw-first artifact（path/sha256/bytes/truncated/producer/turn）
  approvals/          # 批准回执、diff hash、回滚点
```

- `.dsh/orchestrator` 需兼容/namespace 审查；提供 `.gitignore` 提案；可用 `stateDir` 配置替换。
- 若 namespace 不可用 → 显式报能力不可用或要求 `stateDir`；**不回落 Host `process.cwd()`**。
- 私有 state 是唯一 canonical；原始证据在 `runs/<runId>/raw/` 或既有 `reports/acceptance`；`reports/orchestrator/<round>/report.md` 只是导出物，不双写、不是第二账本。

### 9.3 开发仓库与报告

- L1 开发仓库（`docs/plans/0.5.0/`、`reports/acceptance/`、`progress.md`、`handoff.md`、`AGENTS.md`）**保持不动**；它们是实现证据，不是目标模板。
- 本报告的 `reports/orchestrator/<round>/report.md` 是目标插件导出报告的格式示例，不写开发仓库的运行状态。

---

## 10. run schema（run-ledger/3，示例）

> 实际 JSONL 一行一个 attempt；字段为占位，数值仅用于算术自检，不是测量结果。

```json
{
  "schemaVersion": "run-ledger/3",
  "runId": "2026-12-10T021108Z-e1-t3-r02",
  "attemptId": "2026-12-10T021108Z-e1-t3-r02-a2",
  "attemptIndex": 2,
  "retryOf": "2026-12-10T021108Z-e1-t3-r02-a1",
  "lineageId": "L-2026-12-10-e1-t3",
  "experimentId": "E6-topology",
  "configId": "T3__B__prompt-v4__model-x__effort-high",
  "taskId": "multi-module-003",
  "taskSet": "fixture-2026-12-v1",
  "project": {
    "projectId": "proj-001",
    "planPath": "<target>/docs/plans/<task>/plan.md",
    "targetMilestoneId": "target-milestone-1",
    "acceptedMilestones": [],
    "acceptedProjects": [],
    "dagId": "dag-001",
    "architectureProfile": "hierarchical-dag-v1",
    "acceptedScope": ["cross-module-1"],
    "derived": {"rootTokensPerAcceptedMilestone": null, "rootTokensPerAcceptedProject": null, "accepted_scope_per_hour": null, "status": "not_run"}
  },
  "roles": {
    "root": {"profile": "root-main-example", "rootContextCapacity": "unknown", "rootTokenBudget": "bounded"},
    "workers": [
      {"workerId": "worker-1", "profile": "flash-4.1-1017-example", "workerContextCapacity": "short", "workerAggregateTokenBudget": "unbounded", "lineageId": "wl-1"}
    ]
  },
  "assignment": {
    "rootHighValueClasses": ["intent", "architecture", "risk", "integration", "acceptance"],
    "rootSteps": [],
    "offloadEvents": [],
    "offloadReasons": ["independent-boundary"],
    "workerLineageId": "wl-1",
    "rootIntegrationRequired": true,
    "derived": {"eligible_offload_coverage": null, "root_low_level_leakage": null, "root_high_value_share": null, "status": "not_run"}
  },
  "workspace": {
    "workingDirectory": "/Users/yuxuan/Project/dsh-knowledge-butler",
    "workspaceId": "ws-sha256:...",
    "discoveryState": "ok",
    "bootstrapState": "not_needed",
    "adoptState": "proposed",
    "sourcesHash": "sha256:...",
    "publicDocsHash": "sha256:...",
    "privateStateRoot": "/Users/yuxuan/Project/dsh-knowledge-butler/.dsh/orchestrator"
  },
  "harnessArm": {
    "rawSpill": "on",
    "mcpLazy": "off",
    "skillLazy": "on",
    "historyRef": "on",
    "terminalFile": "off"
  },
  "dcdProfile": "partial",
  "humanClarify": "blocking-only",
  "lifecycleArm": {"bootstrap": "on", "adopt": "propose", "stateMode": "namespace"},
  "arms": {"topologyArm": "T3", "legacyArm": "B"},
  "intentRefs": ["intent:2026-12-10-001"],
  "assumptionRefs": ["assumption:001"],
  "decisionRefs": ["decision:004"],
  "questionIds": ["q:002"],
  "conflictIds": [],
  "intent": {
    "requirements": [
      {
        "requirementId": "req-001",
        "textRef": "intent:2026-12-10-001",
        "deliveryIds": ["multi-module-003-d1"],
        "evidenceRefs": [
          {"manifestPath": "<stateDir>/runs/2026-12-10T021108Z-e1-t3-r02/raw/acceptance/multi-module-003.json", "manifestHash": "sha256:...", "commands": [{"cmd": "node --test test/example.test.js", "exitCode": 0}], "artifactHash": "sha256:..."}
        ]
      }
    ],
    "assumptionAudit": {"auditedActualCount": null, "loggedIds": ["assumption:001"], "validatedIds": []},
    "events": [],
    "derived": {"intent_traceability": null, "requirement_coverage": null, "assumption_explicit_coverage": null, "assumption_validation_rate": null, "status": "not_run"}
  },
  "provenance": {
    "pluginVersion": "0.5.0",
    "gitCommit": "0000000000000000000000000000000000000000",
    "dirtyTreeHash": "sha256:...",
    "model": "model-id",
    "effort": "high",
    "fixtureHash": "sha256:...",
    "seed": 17,
    "replicate": 2
  },
  "sessions": [
    {
      "sessionId": "s-root-r02",
      "role": "root",
      "startSnapshot": {"capturedAt": "2026-12-10T02:11:08Z", "total": 0, "buckets": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}},
      "endSnapshot": {"capturedAt": "2026-12-10T02:24:41Z", "total": 0, "buckets": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}},
      "delta": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "total": 0},
      "status": "ok"
    },
    {
      "sessionId": "s-worker-1-r02",
      "role": "worker",
      "startSnapshot": {"capturedAt": "2026-12-10T02:13:59Z", "total": 0, "buckets": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}},
      "endSnapshot": {"capturedAt": "2026-12-10T02:20:58Z", "total": 0, "buckets": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}},
      "delta": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "total": 0},
      "status": "ok"
    }
  ],
  "tokens": {
    "rootTokens": {"status": "ok", "buckets": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}, "total": 0},
    "workerTokens": [
      {"id": "worker-1", "status": "ok", "buckets": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}, "total": 0}
    ],
    "systemTokens": {"status": "ok", "buckets": {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0}, "total": 0}
  },
  "acceptedTasks": [
    {
      "taskId": "multi-module-003",
      "requiredDeliveryIds": ["multi-module-003-d1"],
      "acceptedDeliveryIds": ["multi-module-003-d1"],
      "evidenceRefs": [
        {"manifestPath": "<stateDir>/runs/2026-12-10T021108Z-e1-t3-r02/raw/acceptance/multi-module-003.json", "manifestHash": "sha256:...", "commands": [{"cmd": "node --test test/example.test.js", "exitCode": 0}], "artifactHash": "sha256:..."}
      ]
    }
  ],
  "acceptedDeliveries": [
    {
      "taskId": "multi-module-003",
      "deliveryId": "multi-module-003-d1",
      "evidenceRefs": [
        {"manifestPath": "<stateDir>/runs/2026-12-10T021108Z-e1-t3-r02/raw/acceptance/multi-module-003.json", "manifestHash": "sha256:...", "commands": [{"cmd": "node --test test/example.test.js", "exitCode": 0}], "artifactHash": "sha256:..."}
      ]
    }
  ],
  "timing": {
    "startedAt": "2026-12-10T02:11:08Z",
    "endedAt": "2026-12-10T02:24:41Z",
    "W_ms": 813000,
    "Work_active_ms": 540000,
    "CP_compute_ms": 470000,
    "CP_total_ms": 610000,
    "F_artifact_ms": 402000,
    "queueMs": 47000,
    "humanWaitMs": null,
    "parallelism": 1.1489,
    "source": "caller"
  },
  "human": {
    "questionCount": 1,
    "questionYield": null,
    "humanMinutes": null,
    "blockingHumanWaitMs": null,
    "events": [],
    "blockingWaitEvents": [],
    "unnecessaryInterruption": null,
    "lateDiscovery": null,
    "acceptanceDisagreement": null,
    "derived": {"human_minutes": null, "blocking_human_wait_p50_ms": null, "blocking_human_wait_p95_ms": null, "status": "not_run"}
  },
  "workerRuns": [
    {
      "workerId": "worker-1",
      "lineageId": "wl-1",
      "overflowEvents": [],
      "continuityEvents": [],
      "duplicateEvents": [],
      "reworkEvents": [],
      "denominators": {"continuityNeeded": null, "tasksExecuted": null, "deliveries": null},
      "derived": {"worker_context_overflow_count": null, "worker_continuity_success": null, "duplicate_work": null, "rework": null, "root_integration_rework": null, "status": "not_run"}
    }
  ],
  "context": {
    "loadedManifest": [{"path": "AGENTS.md", "hash": "sha256:...", "loadedAt": 0}],
    "notLoaded": [{"path": "handoff.md", "reason": "host-support-unknown"}],
    "neededRefs": [],
    "events": [],
    "usedRefs": [],
    "usefulSamples": [],
    "duplicateHash": [],
    "stale": [],
    "derived": {"context_used_rate": null, "context_useful_rate": null, "context_needed_not_found": null, "context_duplicate_hash_rate": null, "context_stale_rate": null, "status": "not_run"}
  },
  "toolOutputRefs": [
    {"path": "<stateDir>/tool-output/turn-3.txt", "sha256": "sha256:...", "bytes": 0, "truncated": false, "producer": "shell", "turn": 3}
  ],
  "mcp": {
    "schemaMode": "lazy",
    "toolCalls": 0,
    "servers": [],
    "errorClassCounts": {"tool_not_found": 0, "wrong_tool": 0, "schema_mismatch": 0, "invalid_args": 0, "other": 0},
    "discoveryEvents": [],
    "wrongToolLabels": [],
    "derived": {"tool_discovery_error_rate": null, "discovery_p50_ms": null, "discovery_p95_ms": null, "status": "not_run"}
  },
  "failures": [],
  "humanInterventions": [],
  "privacy": {"redaction": "default", "promptBody": "omitted", "tracePath": null},
  "stopReason": null,
  "cancellationEvents": [],
  "partialSuccess": null,
  "verifierRefs": [],
  "failureClassCounts": null,
  "protectedAssets": [],
  "scorerMutationAttempts": [],
  "approvalRefs": [],
  "status": "ok",
  "recordHash": "sha256:...",
  "prevHash": "sha256:...",
  "notes": []
}
```

**字段规则**：

- **attempt 身份**：`runId` 标识逻辑 run；`attemptId` 唯一；`attemptIndex ≥ 1`；`retryOf` 指向同 run 上一 attempt，首条为 `null`；`replicate` 是独立 run，不得写成 `retryOf`。
- **workspace 状态**：`discoveryState` 为 `ok|missing|unknown`；`bootstrapState` 为 `not_started|proposed|approved|applied|failed|not_needed`；`adoptState` 为 `not_needed|proposed|approved|applied|conflict`；未知 Host 能力记 `unknown`。
- **project**：`project.planPath` 指向 **目标工程** `<target>/docs/plans/<task>/plan.md`，计划必须含用户目标、验收、DAG、root/worker 分配、风险、证据与 resume，不是本仓库 `docs/plans/0.5.0/plan.md`；`project` 必须带 `projectId`/`targetMilestoneId`/`dagId`/`architectureProfile`/`acceptedScope`。`acceptedMilestones[]`/`acceptedProjects[]` 每项带 `id`+`evidenceRefs`；`rootTokensPerAcceptedMilestone = rootTokens_total ÷ len(acceptedMilestones)`，`rootTokensPerAcceptedProject = rootTokens_total ÷ len(acceptedProjects)`；分母 0 或缺证据 → `not_run`；`project.derived` 只在项目聚合层计算，不按 attempt 估算。
- **roles**：区分 `rootContextCapacity`/`rootTokenBudget` 与 `workerContextCapacity`/`workerAggregateTokenBudget`；`workerAggregateTokenBudget=unbounded` 是目标运行事实，worker/system 四桶仍完整记录。
- **assignment**：`rootHighValueClasses`/`offloadReasons`/`workerLineageId` 必须来自分类事件与 ledger，不靠自评。`rootSteps[]` 每项为 `{stepId,class,steps,tokens,evidenceRef}`；`offloadEvents[]` 每项为 `{eventId,actor,eligible,class,rootOrWorker,steps,tokens,evidenceRef}`。`eligible_offload_coverage = eligible 且 worker 承担事件 ÷ eligible 事件`；`root_low_level_leakage = rootSteps 中低层/可卸载 steps ÷ rootSteps 总 steps`；`root_high_value_share = 高价值 class steps/tokens ÷ root 总量`；三者只能由事件 + 预注册审计抽样派生，缺事件 → `not_run`。
- **workerRuns**：数组，每个 `workerId`/`lineageId` 独立记录，禁止单标量汇总；每项含 `overflowEvents[]`/`continuityEvents[]`/`duplicateEvents[]`/`reworkEvents[]` 与 `denominators {continuityNeeded,tasksExecuted,deliveries}`；派生 `worker_context_overflow_count`/`worker_continuity_success`/`duplicate_work`/`rework`/`root_integration_rework`；缺事件或分母 → `not_run`；多 worker 必须可归因。
- **生命周期与防篡改证据**：`stopReason`、`cancellationEvents[]`、`partialSuccess`、`verifierRefs[]`、`failureClassCounts` 缺事件 → `not_run`；连续失败 BLOCKED 与取消传播须可观察。`protectedAssets[]` 每项为 `{path,hash,diffRef}`，`scorerMutationAttempts[]` 记录 worker 的每次尝试/拦截，`approvalRefs[]` 指向批准；优先由**独立 verifier 的 protected-tree diff + acceptance manifest** 作证；缺证据 → `not_run`。
- **运行 / 归因模式**：目标运行模式 `workerAggregateTokenBudget=unbounded`，不把 cap 当发布否决；`B_total`/Pareto 只用于实验归因，不得写成线上限制。`project.derived` 与 `rootTokensPerAcceptedMilestone`/`rootTokensPerAcceptedProject` 只在项目聚合层计算，零分母或缺失 → `not_run`。
- **harnessArm / dcdProfile / lifecycleArm**：`harnessArm` 仅五个原子字段 `rawSpill`/`mcpLazy`/`skillLazy`/`historyRef`/`terminalFile`；`humanClarify` 顶层单列为策略维（`off|blocking-only|deferred`）；`dcdProfile` 仅由五原子派生（`full`=五项全开、`partial`=部分、`none`=全 off），不得与原子字段同时作独立变量；`bootstrap`/`adopt`/`stateMode` 在 `lifecycleArm` 与 `workspace.*State`，不与 Harness 原子混。
- **intent/assumption/decision/question/conflict**：`intent.requirements[].requirementId` 必须映射 `deliveryIds` + `evidenceRefs`；`intent_traceability = 有证据映射的 requirement 数 / requirement 总数`，`requirement_coverage = 被交付证据覆盖的 requirement 数 / 有映射 requirement 数`；`assumptionAudit.loggedIds`/`auditedActualCount` 算 `assumption_explicit_coverage`，`validatedIds`/`loggedIds` 算 `assumption_validation_rate`；`events` 按 `user_correction|requirement_rework|late_discovery|acceptance_disagreement` 分类；缺映射/审计 → `not_run`。refs 必须可回指原始条目；原始输入标隐私/scope/授权；question 只由 root 汇总；冲突不静默合并。
- **Session 快照**：`delta = end - start`；负值/缺失/区间重叠/共享 Session 无法唯一归因 → `not_run`；同一 Session 多 attempt 只能记录非重叠区间，Σ delta ≤ 起止差；两行都带全量 total 或区间重叠 → 校验失败。
- **tokens**：`tokens.rootTokens` 即 `rootTokens(a)`；`tokens.workerTokens` 是数组，**各元素四桶之和合计 = `workerTokens(a)`**；`rootTokens(a).total + workerTokens(a).total = tokens.systemTokens.total`，各桶也逐项相等；run 级 `rootTokens_total`/`systemTokens_total` 只在聚合层算；重试成本全计入，`retryTokens` 只诊断、不重复相加。
- **accepted**：`acceptedTasks[]` 必须带 `taskId`/`requiredDeliveryIds`/`acceptedDeliveryIds`/`evidenceRefs`；`acceptedDeliveries[]` 带 `taskId`/`deliveryId`/`evidenceRefs`；全部 required delivery 通过外部验收才算 accepted task；同一 attempt 内重复 ID 校验失败；跨 attempt 保留证据但 run 级 Q 去重一次。`evidenceRefs` 指向 `<stateDir>/runs/<runId>/raw/` 或既有 `reports/acceptance`，不指向导出的 `report.md`。
- **timing**：`startedAt`/`endedAt` 为 ISO 8601，`W_ms = endedAt - startedAt`；`Work_active_ms` 含重试主动工作、不含 queue/human；`CP_compute_ms` 只覆盖主动工作；`CP_total_ms` 含 queue/human/blocking；`parallelism = Work_active_ms / CP_compute_ms`（0 → `not_run`）；`F_artifact_ms` 是首次产生“事后被外部 verifier 接受的可用 artifact”的离线时间戳；`humanWaitMs` 与 `human.blockingHumanWaitMs` 同源，未采集为 `null`；queue/human 只在 `CP_total` 计一次。
- **human**：字段是**目标插件**评测数据，不是当前报告会话；`questionCount === questionIds.length`；`humanMinutes`/`blockingHumanWaitMs` 由 `events`/`blockingWaitEvents` 计算，未采集为 `null`（`not_run`），**不写 0 假精确**；`questionYield`、`unnecessaryInterruption` 等缺事件 → `not_run`；`events[]` 类型为 `approval|wait|feedback|question|correction`，`blockingWaitEvents[]` 为 `{startTs,endTs,minutes,reason}`。
- **context / tool / mcp**：`context` 必须有 `loadedManifest`/`notLoaded`/`neededRefs`/`events`/`usedRefs`/`usefulSamples`/`duplicateHash`/`stale`；`events[]` 为 `inject|read|cite|needed|not-found`，`usefulSamples[]` 为 `{ref,label: useful|not_useful, labeler: human|verifier}`；`context_used_rate = usedRefs / loadedManifest`（或注入条目，预注册），`context_useful_rate = usefulSamples 中 useful / usefulSamples`（须人/verifier 标注，回读≠有用），`context_needed_not_found = needed 事件中未找到次数`；缺事件 → `not_run`。MCP 的 `tool_discovery_error_rate` 按 `errorClassCounts[class] / toolCalls` 分别计算；`discovery_p50/p95` 由 `discoveryEvents[]`（`needTs`/`callTs`/`status: ok|error|not_found`）计算；`wrong_tool` 必须有外部/抽样 label，否则 `not_run`；`toolOutputRefs` 必须可回读并 hash 校验。
- **recordHash / prevHash**：canonical JSON 为键排序、UTF-8、无多余空白；`recordHash = sha256(canonical JSON(含 prevHash、不含 recordHash 自身))`；`prevHash` = 上一条 `recordHash`（首条 `null`）；未外部锚定只诊断意外损坏，不保证防重算。
- `status` 为 `ok|partial|not_run`；缺失必需字段 → `not_run`，不补 0。

---

## 11. 报告与 UI（目标插件导出物）

- `reports/orchestrator/<round>/report.md` 从私有 state **导出**，只读；不是第二账本。
- 首屏：质量门槛 → project/milestone/DAG/architectureProfile → workspace 状态 → root/worker token（worker unbounded 但完整计账）→ accepted scope → offload/root 高价值分类 → 成本/时延 → 人在环指标 → context/tool/MCP 可追溯性。
- 必须显示 DAG、role/capability profile、offload 原因、root 高价值分类、worker lineage 与 accepted scope；worker token 不设 cap 但必须显示实际用量，不能显示为 0 或省略。
- 不得只显示主 token；不得显示单一加权总分；`unknown`/`not_run` 用文字 badge；样本不足/`experimental` 明示。
- 报告明确区分：目标插件行为（P0/P1 候选）与 L4 本报告会话；不展示本会话的“人机协同”数据。

---

## 12. 最终验收矩阵（Track A + Track B）

### 12.1 Track B 目标插件指标

| 指标 | 定义 | 口径/约束 |
| --- | --- | --- |
| `eligible_offload_coverage` | `assignment.offloadEvents` 中 `eligible=true` 且 `rootOrWorker=worker` 的事件 ÷ `eligible=true` 事件 | 分类需预注册并审计 |
| `root_low_level_leakage` | `assignment.rootSteps` 中低层/可卸载 `class` 的 steps ÷ 总 steps | 分类规则需审计；不靠 agent 自评 |
| `rootTokensPerAcceptedMilestone` | `rootTokens_total ÷ len(project.acceptedMilestones)` | 分母 0/缺 evidenceRefs → `not_run` |
| `rootTokensPerAcceptedProject` | `rootTokens_total ÷ len(project.acceptedProjects)` | 分母 0/缺 evidenceRefs → `not_run` |
| `root_high_value_share` | `rootSteps` 中高价值 `class` 的 steps/tokens ÷ root 总量 | 需分类事件；不靠 agent 自评 |
| `worker_context_overflow_count` | `workerRuns[].overflowEvents` 计数（可含拆分/接续动作） | 与 worker 续接方式一起报 |
| `worker_continuity_success` | `continuityEvents` 成功数 ÷ `denominators.continuityNeeded` | 缺事件/分母 → `not_run` |
| `duplicate_work` | `duplicateEvents` 计数 ÷ `denominators.tasksExecuted` | 与 ledger 事件对齐 |
| `rework` / `root_integration_rework` | `reworkEvents` 计数 ÷ `denominators.deliveries`；root 整合返工单列 | 缺事件/分母 → `not_run` |
| `accepted_scope_per_hour` | `project.acceptedScope` items ÷ 实测 W 小时 | 固定 scope 定义；不得用“活动量”冒充 scope |

**约束**：所有 Track B 指标必须由 `assignment.rootSteps`/`offloadEvents`、`workerRuns` 的事件/分母、`project.acceptedMilestones`/`acceptedProjects` 与 verifier 证据派生；缺事件/分母 → `not_run`，不得用 agent 自评或估算。全部 worker/system token 照记，但**不以最小化为目标**；root token 只有在质量非劣且项目完成能力不降时，才可称策略性节省。人工与过程指标只作诊断，不替代外部质量验收。

### 12.2 最终验收矩阵

> 每行都是 L3 目标工程验收；未执行一律 `not_run`。Track A 是门槛，Track B 不得绕过。

| ID | 轨道 | 场景 | 通过证据 | 状态 |
| --- | --- | --- | --- | --- |
| A1 | A | M0 目标工程生命周期 | 四类 fixture 的 `sources/hash/conflicts/missing`；批准前 0 写入；幂等/回滚/hash | `not_run` |
| A2 | A | M1–M2 Harness、人机与 P2 | 原子开关 one-factor；context/tool/MCP 指标；Skill/lease/价格缺失口径 | `not_run` |
| B1 | B | 空项目 bootstrap 后执行跨模块任务 | 目标 plan/DAG/验收；root/worker 分配；accepted scope；完整 ledger | `not_run` |
| B2 | B | 已有项目 adopt 后执行 | 原 AGENTS hash 不变；Adopt 提案；任务完成与验收 | `not_run` |
| B3 | B | root 只保留高价值决策 | `assignment.rootSteps`/`offloadEvents` + 审计抽样；`root_high_value_share`、`eligible_offload_coverage`、`root_low_level_leakage` 可派生；适合卸载工作落到 worker | `not_run` |
| B4 | B | 小 worker 上下文完成较大任务 | `workerRuns[].continuityEvents`/`denominators`；artifact/handoff 接续成功；无全文回灌 root | `not_run` |
| B5 | B | 总 worker token 无 cap 配置真实生效 | 配置/运行记录 `workerAggregateTokenBudget=unbounded`；四桶与 system token 完整；无隐藏截断 | `not_run` |
| B6 | B | 同任务、同 deadline 对比强单 Agent | accepted scope、Q、W、CP_total；不预设多 Agent 必胜；失败/负结果保留 | `not_run` |
| B7 | B | 共享接口/高风险/最终验收 | 独立 verifier 的 protected-tree diff + acceptance manifest；`protectedAssets[]`/`scorerMutationAttempts[]`/`approvalRefs[]` 完整；worker 未改评分器/验收资产 | `not_run` |
| B8 | B | 停止/取消/partial success/drift 恢复 | `stopReason`、`cancellationEvents[]`、`partialSuccess`、`verifierRefs[]`、`failureClassCounts`；连续失败 BLOCKED/取消传播可观察 | `not_run` |

**验收规则**：B6 必须与强单 Agent 同任务、同 deadline、质量门槛相同；不以 root “少做事”或 worker “无 cap”代替质量。Track B 的任何收益都不得归因于未受控的 Harness 差异；不测则 `not_run`。

## 13. 里程碑与依赖

| 里程碑 | 内容 | 依赖 | 退出条件 | 状态 |
| --- | --- | --- | --- | --- |
| **M0** | P0-1..P0-4：Discovery/Bootstrap/Adopt、公共/私有状态、意图契约、ledger/3 | 0.5.0 冻结完成 | 四类生命周期 fixture 通过；批准前 0 写入；幂等/回滚/hash 证据；JSON 与负向用例通过；真实目标会话仍 `not_run` | 建议（未实施） |
| **M1** | P1-1..P1-5：Harness 原子机制、raw-first、MCP、错误分类、人机事件；生命周期九场景 | M0 | 每个 Harness 原子开关可单独消融；质量门槛先行；DSH 无能力项 `unknown`；真实 Desktop 仍 `not_run` | 建议（未实施） |
| **M2** | P2：Skill 候选晋升、advisory lease、可重放 fixture、可选价格表、委派 ROI | M1 | 一个候选评测后被接受/拒绝；lease 并发/过期通过；价格缺失 `not_run` | 建议（未实施） |
| **M3** | 能力分层与策略卸载：task classifier、worker profile、root 高价值分配、offload decision/ledger、root context pressure 观测 | M2 | 分类规则审计；`eligible_offload_coverage`/`root_low_level_leakage`/`root_high_value_share` 可计算；不强制卸载 | 建议（未实施） |
| **M4** | 项目级 DAG 与分层编排：依赖/波次、fan-out/fan-in、写域隔离、领域整合 worker（仅建议权）、动态 critical path、worker renewal 与文件 artifact 交接 | M3 | DAG 可执行；写域不冲突；root 保留最终裁决；accepted scope 可追踪 | 建议（未实施） |
| **M5** | 协同可靠性与恢复：独立 verifier、失败分类、重复无新信息停止、连续验收失败 BLOCKED、partial success、取消传播、drift 恢复、多 session lineage | M4 | 失败/停止/取消有证据；无限 token 不等于无限重试；停止以时间/步骤/无新证据/风险为界；恢复不静默合并；B8 通过 | 建议（未实施） |
| **M6** | 架构评测与演化：版本化 architecture profile；对比强单 Agent、采样投票、固定 manager-worker、分层/DAG 编排；版本化任务集、真实目标工程验收、负结果保留 | M4/M5 | 同任务/同 deadline 对比；质量门槛先行；建议不自动改模型路由/长期设置 | 建议（未实施） |

**依赖说明**：M0–M2 是 Track A，完成不是终点；M3–M6 是 Track B，必须在同一目标工程验收中继续。M3 依赖 M2；M4 依赖 M3；M5 依赖 M4；M6 依赖 M4/M5。任何里程碑未满足时不得用“架构升级”跳过 Track A 门槛。

---

## 14. 反需求（明确不做）

| 反需求 | 原因 | 允许的替代 |
| --- | --- | --- |
| 把 L1 开发仓库的 AGENTS/docs/progress 当作 L3 目标能力 | 根本误判；目标可能是空目录 | Discovery/Bootstrap/Adopt |
| 把“目标工程必须有规则文件”当前提 | 反例 `dsh-knowledge-butler` 无规则 | 空工程预览 diff + 批准 |
| 静默创建通用 `.dsh` 或默认改写 AGENTS | 作用域/污染/不可回滚 | 可选 namespace + 复核 + 批准 + `stateDir` |
| 批准前写入目标 | 无法撤回、破坏用户树 | 预览 diff、0 写入、回滚点 |
| 公共规范与私有状态混写/双账本 | 第二事实源、git 污染 | 公共文档 + 私有 state + 报告导出 |
| 裁剪后只给摘要/摘要替代原文 | 证据丢失、不可复现 | raw-first artifact + hash 回读 |
| 每轮强制读全部历史/每轮更新 Skill | 上下文退化、规则膨胀 | Discovery 索引 + 事件驱动 + 审批 |
| 自动问人/固定“≤3 问”/worker 直接问用户 | 打扰成本与越权 | root 汇总 question packet + 可调阈值 |
| 把目标插件的人机协同误当 L4 写作需求 | 混淆 L3 功能与 L4 写作 | 全部标目标插件功能/评测 |
| 单一加权总分/Keep Rate 当正确 | 质量不可补偿；保留≠正确 | 质量门槛 + Pareto + 独立验收 |
| 把 Cursor 46.9%、Anthropic 150k→2k 当插件收益 | 条件特定、指标不同 | 只作机制证据，不写预期 |
| 假定 DSH 已有 DCD 原子机制/MCP lazy/loaded manifest/trace | 未核实 | 一律 `unknown`，fail-closed |
| 自动路由/根切换/分叉/改记忆/profile | 越权 | 诊断 + 人工决策 |
| 修改调研稿/开发仓库状态 | 越界 | 只改本报告 |
| 把 read-only/worktree 当 OS 权限边界 | 虚假安全 | 契约 + diff/hash + verifier |
| 把 2026-12-02 final pass 当当前树验收 | 只证明冻结树 | 新树重新冻结/fresh verifier |
| 未实施功能写成已实现 | 无证据 | 全部 `candidate`/`not_run` |
| 把 root“少做事”冒充效率 | root token 低可能只是把成本/质量转移给 worker 或减少验收 | 质量门槛 + accepted scope + total token 并列 |
| 把 worker token unbounded 当成无限制权限/无限重试 | “不设限”只描述目标运行成本模型，不是权限或循环许可 | 完整计账 + 时间/步骤/无新证据/风险停止边界 |
| 要求所有任务都多 Agent | 小任务/低开销任务 root 自己做更优 | 委派条件 + 不强制卸载 |
| 把当前开发仓库的 plan/progress 当目标工程产物 | L1/L4 与 L3 混淆 | 目标工程 plan + 私有 state |
| 把新架构写成已验证 | 全部 `candidate/not_run` | M3–M6 先跑再报 |
| 用实验 cap 否决目标运行 | `B_total`/Pareto 只用于归因 | 目标运行无 worker cap；质量门槛为准 |
| 把 M0–M2 完成当终点 | Track B 尚未开始 | Track A + Track B 两轨验收 |

---

## 15. `unknown` / `not_run` 清单

| 项 | 状态 | 原因/关闭条件 |
| --- | --- | --- |
| 目标插件 Discovery/Bootstrap/Adopt | `not_run` | 未实现；四类 fixture 未跑 |
| 指定真实会话 `session-eefb8fb1-44fc-4098-aee2-30139ba8f05f` | `not_run` | 完整会话日志未读 |
| 目标真实 Desktop/S1–S10/完整 `mountPreset` | `not_run` | 未做 Host 级验收 |
| 目标本地 `.dsh/orchestrator` namespace | `unknown` | 语义/兼容未核实；需 namespace 审查 |
| Host loaded manifest / trace | `unknown` | 稳定能力未核实；不可得即 `unknown` |
| DCD 原子机制适配 | `unknown` | Host 是否支持按需读取/加载清单未知 |
| Raw-first artifact 回读 | `unknown` | 目标运行时/路径策略未验证 |
| MCP progressive discovery | `unknown` | DSH 实现未核实；只按标准适配 |
| 工具错误分类 | `unknown` | 目标错误码映射未验证 |
| 人机提问/审批/等待事件 | `not_run` | 未实现，指标未采集 |
| run-ledger/3 与 validator | `not_run` | 未实现；JSON 示例已自检 |
| 生命周期九场景 | `not_run` | 未跑 fixture |
| 多会话 advisory lease | `not_run` | 未实现 |
| 价格换算 | `not_run` | 无价表/`effectiveDate` |
| 线上 Keep Rate/LLM follow-up | `not_run` | 只辅助；不等于验收 |
| 当前工作树 final accepted | `not_run` | 冻结 pass 只证明其冻结树 |
| M3 能力分层/策略卸载 | `not_run` | classifier/offload ledger 未实现 |
| M4 项目 DAG/分层编排 | `not_run` | DAG/fan-out/fan-in/写域隔离未实现 |
| M5 协同可靠性/恢复 | `not_run` | verifier/停止/取消/lineage 未实现 |
| M6 架构评测/演化 | `not_run` | architecture profile 与四类对照未跑 |
| assignment.rootSteps / offloadEvents / derived | `not_run` | 未实现分类事件与审计抽样；指标不可派生 |
| project.acceptedMilestones / acceptedProjects | `not_run` | 无目标工程验收证据；分母为空 |
| workerRuns 事件与分母 | `not_run` | 未实现 worker 级事件/接续记录 |
| 停止/取消/partial success/drift 证据 | `not_run` | stopReason/cancellationEvents/verifierRefs 未采集 |
| protectedAssets / scorerMutationAttempts | `not_run` | 无独立 verifier protected-tree diff 与批准回执 |
| 真实目标工程多智能体用例 B1–B8 | `not_run` | 未执行；不预设多 Agent 必胜 |
| worker unbounded 配置真实生效 | `not_run` | 未在目标运行验证；ledger 未采集 |

---

## 16. 来源与本地证据

### 16.1 外部来源（数字与 URL 同格；均为作者/厂商自报，未复现）

| ID | 结论/数字 | 来源 | 边界/用途 |
| --- | --- | --- | --- |
| S1 | 多 Agent 研究系统内部评测比单 Agent Opus 4 高 90.2%；多 Agent 约 15× chat token；并行最多降 90% 研究时间；需 tracing/checkpoint/文件交接 | [Anthropic: multi-agent research system](https://www.anthropic.com/research/multi-agent-research-system) | 研究型任务、混合模型；不能外推到编码 |
| S2 | 长工具响应写文件、摘要引用历史、Skills 文件化、每 MCP server 文件夹、终端会话文件；调用过 MCP 的 runs 总 token −46.9%，随 MCP 数方差变大 | [Cursor: Dynamic Context Discovery](https://cursor.com/blog/dynamic-context-discovery) | 只作机制证据；不是端到端质量/普适收益 |
| S3 | benchmark + 真实使用双轨；Keep Rate；未知 tool error 视为 harness bug，五类错误；保留≠正确、反馈≠验收 | [Cursor: improving the agent harness](https://cursor.com/blog/continually-improving-agent-harness) | 机制/指标参考；偏差已声明 |
| S4 | JIT 轻量引用；MCP 工具定义 150k→2k（98.7%）只针对大目录工具定义 | [Anthropic: effective context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)、[Code execution with MCP](https://www.anthropic.com/research/code-execution-with-mcp) | 不写插件预期收益 |
| S5 | MCP 标准只定义 `tools/list`/schema/`listChanged`；工具 annotations 不可信，权限由宿主实现 | [MCP tools spec](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)、[MCP security](https://modelcontextprotocol.io/docs/2025-11-25/tutorials/security/security_best_practices) | 标准≠DSH 支持 |
| S6 | trace/span、usage、HITL、testing 是 SDK 一等能力 | [OpenAI tracing](https://openai.github.io/openai-agents-python/tracing/)、[usage](https://openai.github.io/openai-agents-python/usage/)、[HITL](https://openai.github.io/openai-agents-python/human_in_the_loop/)、[testing](https://openai.github.io/openai-agents-python/testing/) | 不代表 DSH 已有 |
| S7 | checkpoint + interrupt 可恢复；恢复会重跑节点，副作用需幂等 | [LangGraph persistence](https://docs.langchain.com/oss/python/langgraph/persistence)、[interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts) | 恢复≠副作用只执行一次 |
| S8 | 轨迹 + 终稿评测；效率指标报告项不是门槛项；conformance replay | [Google ADK evaluate](https://adk.dev/evaluate/)、[traces](https://adk.dev/observability/traces/) | 与质量门槛优先一致 |
| S9 | 成本受控评测必须联合报告准确率与成本 | [AI Agents That Matter](https://arxiv.org/abs/2407.01502) | 禁单报 token/质量 |
| S10 | `pass^k` 衡量连续可靠性；`pass@k` 不可替代 | [τ-bench](https://arxiv.org/abs/2406.12045) | 成本随 k 上升 |
| S11 | 多 Agent 基准需同时看任务分/协调分；协调分不能补偿执行 | [MultiAgentBench](https://arxiv.org/abs/2503.01935) | CS=75.00、TS=0.21（论文口径） |
| S12 | 多 Agent 失败可归为规范/协调/验证；1600+ 轨迹、7 框架、14 模式 | [MAST](https://arxiv.org/abs/2503.13657) | 失败归因，不是质量分 |
| S13 | 固定模型下外部反思/经验可能有益，但依赖反馈与任务同质 | [Reflexion](https://arxiv.org/abs/2303.11366)、[ExpeL](https://arxiv.org/abs/2308.10144)、[Voyager](https://arxiv.org/abs/2305.16291)、[AWM](https://arxiv.org/abs/2409.07429) | 支持候选机制，不支持自动写 |
| S14 | 跨任务实例记忆可能负迁移；多会话指令分散退化 | [CTIM-Rover](https://arxiv.org/abs/2505.23422)、[MemoryCode](https://arxiv.org/abs/2502.13791) | 跨任务复用需负迁移检测 |
| S15 | 长上下文位置效应；长期记忆基准显示退化 | [Lost in the Middle](https://arxiv.org/abs/2307.03172)、[LongMemEval](https://arxiv.org/abs/2410.10813) | 反对全量注入 |
| S16 | Claude Code memory 是 context 注入非强制；建议单文件 <200 行、按需加载、承认冲突/陈旧 | [Claude Code memory](https://code.claude.com/docs/en/memory) | 需加载可观测/冲突诊断 |
| S17 | Codex 每次 run 构建 AGENTS.md 链，逐级拼接，默认 32KiB 上限 | [Codex AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) | 规则少而准；全量历史不进规则 |
| S18 | 嵌套规则加载静默：27 种访问方式仅 `Read` 生效（该 issue 为特定版本/配置自测） | [claude-code#90450](https://github.com/anthropics/claude-code/issues/90450) | 与当前官方文档冲突；只作加载可观测线索 |
| S19 | 个人记忆自动写进 tracked AGENTS 污染 git；规则文件膨胀/一次性事项误入 | [Cursor 论坛 171122](https://forum.cursor.com/t/171122)、[HN 50688056](https://news.ycombinator.com/item?id=50688056) | 个人/团队隔离；准入/修剪 |
| S20 | 澄清式提问：定向澄清在 10 人用户研究、MBPP 上 70.96→80.80；Ambig-SWE 交互最高提升 74% 是上限 | [ClarifyGPT](https://arxiv.org/abs/2310.10996)、[HumanEvalComm](https://arxiv.org/abs/2406.00215)、[Ambig-SWE](https://arxiv.org/abs/2502.13069)、[Pareto clarification](https://arxiv.org/abs/2610.04089) | 模拟/小样本；不设普世问数上限 |
| S21 | 任务简报/缺信息 flag 不猜/人负责最终采用；sandbox 与 approval 分开（能写不等于被批准） | [Codex working with agents](https://learn.chatgpt.com/docs/working-with-agents.md)、[permission modes](https://learn.chatgpt.com/docs/permission-modes.md)、[prompting](https://learn.chatgpt.com/docs/prompting.md) | 官方操作指南，非效果证据 |
| S22 | 计划审批/`AskUserQuestion` 不自动批准；plan mode 形态 | [Claude Code permission modes](https://code.claude.com/docs/en/permission-modes)、[Grok plan mode](https://docs.grok.com/build/agents-window/agent/plan-mode) | 版本/品牌会变 |
| S23 | DSH 知乎问题：访问时 21 回答/34 关注/2.6 万浏览；开放宿主 vs 成熟 coding 产品；不同 Agent 不自动协商、上下文不自动交接 | [DSH 知乎问题](https://www.zhihu.com/question/2074768400707073334) | 只读已加载的 5 个回答；非代表性样本；排除直答 AI 汇总 |
| S24 | 个人多角色 Harness：4 rules/7 subagents/3 skills/机器 verify/PROJECT_BOARD/DEV_MAP；作者自承角色重复 | [个人多角色 Harness](https://zhuanlan.zhihu.com/p/2033683249877271933) | 单例自报；不证明 7 角色优越 |
| S25 | `load map`/`lint`/诱惑演练/KEEP-REPAIR-RELOCATE-AUTOMATE-FUSE-CUT；四次前后对比是虚构 Ferrybook 示例 | [规则加载治理](https://zhuanlan.zhihu.com/p/2098473920189953183) | 功能线索；不是生产事故/统计 |
| S26 | 跨工具重复/冲突/过期；权威单源 + 薄适配 + 定期审计；“让 AI 复述”不算加载证明 | [文档整理](https://zhuanlan.zhihu.com/p/2053214320008471110) | 经验总结，无量化 |

### 16.2 本地证据

| 路径:行 | 内容 | 用途 |
| --- | --- | --- |
| `index.js:157-178` | 仅 `agent/created` 注入固定 prompt | 反例：无 Discovery/Bootstrap |
| `index.js:733-751` | `apply` 安装 extensions/prompt，无 bootstrap | 反例：无初始化 |
| `src/prompts.js:32-64` | 只有固定提示文本 | 反例：无目标工程适配 |
| `package.json:13-23` | 发布清单不含根 AGENTS/progress/handoff | 反例：包资源≠目标文档 |
| `docs/TOKEN-METRICS.md:5-32` | 四桶/per-delivery/accepted 口径 | 既有口径不降级 |
| `docs/TOKEN-METRICS.md:43-69`、`:84-91` | A/A2/B、stable/pilot、发布判定 | 既有发布规则继续有效 |
| `src/usage.js:1-16`、`:534-594` | not_run/四桶/派生 | ledger 数据来源 |
| `scripts/ab-metrics.mjs:899-946`、`:1026` | 4/5 非劣/质量不退步/永不输出 stable | 质量门槛 |
| `reports/acceptance/0.5.0-final/runs/20261202T095712Z-64262/report.json` | `status=pass`、`exitCode=0` | 只证明冻结树 |
| `reports/acceptance/0.5.0-final/manifest.json` | `frozenAt=2026-12-02T09:56:45.720Z` | 冻结边界 |
| `docs/plans/0.5.0/plan.md:28`、`progress.md:12` | 仍写 in_progress | 文档状态漂移 |
| `docs/research/2026-12-03-multiagent-evaluation-and-cross-session-memory.md:55-66` | 四层边界 | 纠偏依据 |
| 同上 `:86-231` | MAS 指标/公式 | 质量-成本-时延口径 |
| 同上 `:232-337` | Harness 核心/生命周期 | P0/P1 设计 |
| 同上 `:320-337` | Discovery/Bootstrap/Adopt/Resume | 生命周期 |
| 同上 `:339-402` | 人机协同与指标 | P0-3/P1-5 |
| 同上 `:452-474` | 跨会话修订答案 | 目录/读写策略 |
| 同上 `:492-503` | 中文社区样本 | 功能线索 |
| 同上 `:515-598` | 协议/验收 | 实验矩阵 |

### 16.3 使用规则

- 外部数字只作机制/方向证据；不写成 DSH 或本插件的预期收益。
- 社区样本只发现需求/痛点，不作效果统计与发生率；中文样本排除知乎“直答”AI 汇总。
- 任何“目标侧已具备”判断必须回到 L3 证据；L1/L2 不能替代。
- 中文样本到功能的映射：S23（开放宿主、上下文不自动交接）→ Discovery / loaded manifest / Resume；S24（rules + 7 roles + skills + verify + `PROJECT_BOARD`/`DEV_MAP`）→ 初始化模板、机器验证、代码地图；单例不证明 7 角色。S25（`load map`/adopt/lint/drills）→ 加载清单、Adopt 提案、规则 lint、演练 fixture；其四次前后对比是虚构示例，不作统计。S26（冲突/过期审计）→ Discovery conflicts/stale、权威单源、薄适配；“AI 复述”不算加载证明。

---

## 17. 自查与未执行项

### 17.1 本报告做了什么

- 只读核对 L1 代码/文档、L3 反例描述（来自上游只读审计）、调研报告指定行；
- 重写升级设计：四层纠偏、目标生命周期、公共/私有状态、意图契约、Harness 能力层、九类生命周期、原子机制实验矩阵、Track B（M3–M6）资源模型/卸载契约/DAG/恢复/架构评测、run-ledger/3、来源与反需求；
- 只改本文件；未实现代码、未跑构建、未改调研稿/AGENTS/plan/progress/handoff。

### 17.2 未执行项

| 项 | 状态 |
| --- | --- |
| Discovery/Bootstrap/Adopt 脚本 | 未实现 |
| 目标 `.dsh/orchestrator` 初始化/兼容审查 | 未实现 |
| intent/question/approval ledger | 未实现 |
| run-ledger/3 与 validator | 未实现 |
| Harness 原子机制/raw-first/MCP/错误分类/人机事件 | 未实现 |
| 生命周期九场景 | `not_run` |
| T0–T3 / Harness 开关 / S0–S6 实验 | `not_run` |
| 真实目标会话/真实 Desktop/S1–S10/mountPreset | `not_run` |
| 价格换算/线上 Keep Rate 校验 | `not_run` |
| M3 能力分层/策略卸载 | `not_run` |
| M4 项目 DAG/分层编排 | `not_run` |
| M5 协同可靠性/恢复 | `not_run` |
| M6 架构评测/演化 | `not_run` |
| 真实目标工程多智能体用例 B1–B8 | `not_run` |
| assignment.rootSteps/offloadEvents 与 Track B 派生 | `not_run` |
| workerRuns 事件/分母与多 worker 归因 | `not_run` |
| 停止/取消/partial success/drift 证据 | `not_run` |
| protectedAssets/scorerMutationAttempts | `not_run` |
| worker unbounded 配置真实生效 | `not_run` |

### 17.3 检查项（只读）

- 尾随空格、JSON 示例解析与算术自检、Markdown 表列、本地/跨报告行号、旧结论残留（目标工程预先有文档、否定本地状态目录等）、M0–M2 保留与 M3–M6 存在、unbounded 不被写成 cap、B1–B8 验收覆盖、rootSteps/offloadEvents/workerRuns 指标来源、目标插件 vs 当前会话措辞；
- 结果见交付回报；未运行构建。

---

**报告结束。**
