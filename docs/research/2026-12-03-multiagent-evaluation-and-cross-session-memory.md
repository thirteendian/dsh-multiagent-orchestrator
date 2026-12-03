# 多智能体任务完成评测、Harness 工程系统与跨会话记忆调研报告

**日期**：2026-12-03
**版本**：v3（同日修订：确立「Harness 工程系统」为核心，新增人机协同与目标工程生命周期，纠正层级混淆）
**范围**：① 多智能体（MAS）任务完成的量化评测指标；② 决定任务完成的 Harness 工程系统（上下文发现、原始输出保全、工具发现、验收、恢复、人的审批与成本核算）；③ 同一工作目录下跨会话上下文的连续性价值与治理；④ 学术之外的一手社区与官方实践侧证。
**不覆盖**：本插件的实现代码与目录落地（见同批次第二份报告）。
**证据状态**：本文是文献、公开资料与只读代码审计的调研，**未执行任何功能实现或效果实验**；外部数字均为原作者/厂商在其自报条件下给出，本文未复现；所有「目标插件候选功能」均**未实施**，相应验收标 `not_run`。

---

## 目录

- [执行摘要](#执行摘要)
- [1. 研究问题、范围与方法](#1-研究问题范围与方法)
- [2. Part I：多智能体任务完成的量化指标](#2-part-i多智能体任务完成的量化指标)
- [3. Part II：Harness 工程系统（核心）](#3-part-ii-harness-工程系统核心)
- [4. Part III：任务发起人与人机协同](#4-part-iii任务发起人与人机协同)
- [5. Part IV：跨会话记忆的连续性与治理](#5-part-iv跨会话记忆的连续性与治理)
- [6. Part V：社区观点与官方实践](#6-part-v社区观点与官方实践)
- [7. Part VI：综合评测协议](#7-part-vi综合评测协议)
- [8. 证据限制](#8-证据限制)
- [9. 参考来源（分类）](#9-参考来源分类)

---

## 执行摘要

1. **结论先行：多智能体只是发动机，Harness 工程系统才是核心。** 拓扑与委派只决定“算力怎么组队”；真正决定任务能否完成的是上下文如何取得、原始输出如何保全、工具与 schema 如何被发现、交付如何验收、失败如何恢复、人的审批与成本如何核算。MAS 指标仍然必要，但必须与 Harness 机制消融**分开报告**（不假设两者独立），不能把所有收益归因于拓扑。
2. **层级纠偏（本版最重要更正）**：① 插件开发仓库（实现证据）；② 插件包资源（随包分发但不落目标根）；③ 目标 Session `workingDirectory`（运行时功能落点）；④ 当前报告会话（只负责调研写作，未授权实现）。**开发仓库里已有 `AGENTS.md`、`progress.md`、`handoff.md`，绝不等于目标工程已有对应能力。** 此前“复用现有 AGENTS/docs”的建议混淆了 L1 与 L3，现予撤回。
3. **实测反例（功能缺口）**：`index.js:157-178` 只在 `agent/created` 注入固定 prompt；`index.js:733-751` 的 `apply` 只安装 host extensions 与 prompt，**无 bootstrap**；`src/prompts.js:32-64` 只有提示文本；`src/session-workspace.js` 与 diagnostics 模块只读；`package.json:13-23` 发布清单不含根 `AGENTS.md`/`progress.md`/`handoff.md`。指定会话 `session-eefb8fb1-44fc-4098-aee2-30139ba8f05f`：`cwd=/Users/yuxuan/Project/dsh-knowledge-butler` **由本地 projcache 核对**；该目标无 `AGENTS`/`CLAUDE`/`.cursor`/`copilot` 规则**来自目标目录只读扫描与用户报告**（两项分别成立；完整会话日志未读，不称全盘审计）。结论：**目标工程的 bootstrap / adopt 是确实的功能缺口**。
4. **主框架不变**：**独立验收质量门槛 → 总成本与端到端时延约束 → Pareto 比较**；token 仍是**上下文压力/协调开销的次级指标**。已验收的公式与 MAS 证据（TS/CS、pass^k、MAST、Agentless、Anthropic 内部数字等）全部保留。
5. **Harness 机制有独立证据，但不能外推**：Cursor Dynamic Context Discovery 在“调用过 MCP tool 的 runs”上总 agent token **−46.9%**（统计显著，但随 MCP 数增大方差变大，不是端到端质量证明）；Cursor Harness 用 benchmark + 真实使用 A/B、Keep Rate 等机制级指标；Anthropic 的 JIT 上下文与 MCP 代码执行 150k→2k / 98.7% 只针对**大目录工具定义**的特定实现。这些都不能写成普适收益或质量提升。
6. **新增候选 Harness 指标（本文建议，非行业标准）**：`raw_output_traceability`、context useful-use/miss/duplicate/stale、schema tokens per accepted task、tool discovery error rate、discovery p50/p95、权限拒绝/越权计数。**所有效率指标必须以质量非劣为前提**；“保存全文 + 引用”与“不裁剪只给摘要”兼容，摘要只能作索引。
7. **用目标工程生命周期取代旧结论**：**Discovery（只读扫描）→ Bootstrap（空工程生成预览 diff，批准前 0 写入）→ Adopt（已有工程生成映射/冲突/去重提案，默认不改已有 AGENTS）→ Resume（按 hash 恢复，冲突则停止）**。**不再笼统否定建立目录**：公共规范（AGENTS/docs）与插件私有状态（ledger/loaded manifest/hash/批准回执）分离；`.dsh/orchestrator` 是**可选**的目标本地状态 namespace，需兼容性审查，具体结构留第二报告。
8. **人机协同是目标插件应实现、应评测的功能**（全文标【目标插件功能/评测】），不是本写作会话的额外需求。人是目标、私有约束、风险容忍、审批与最终接受的来源，**人的注意力是预算**；提问策略为“先自查仓库/工具；仅当不同解释实质改变交付、缺私有信息、需新增授权或不可逆时才阻塞问；其余显式假设 + 可逆继续”。
9. **中文社区只作痛点与机制参考**：DSH 知乎问题（访问时 21 回答 / 34 关注 / 2.6 万浏览，只读页面已加载的 5 个回答）呈现“开放插件宿主 vs 成熟 coding 产品”的定位差异，以及“不同 Agent 不自动协商、上下文不自动交接”；个人多角色 Harness 案例是单例自报、无对照。**均不作质量统计，排除知乎直答 AI 汇总。**
10. **协议升级**：在全量评测中加入 **Harness 原子机制消融**（`rawSpill` / `mcpLazy` / `skillLazy` / `historyRef` / `terminalFile` 的 one-factor 与必要交互，`dcdProfile` 仅作派生复合标签）、**人在环成本**、**目标工程 bootstrap/adopt 验收 fixture**；仍保留质量门槛 + Pareto + 主 token 次级。
11. **未实施声明**：上述功能均为**候选设计**，未在本插件实现，本文未跑实验；相应检查一律 `not_run`。

---

## 1. 研究问题、范围与方法

### 1.1 研究问题

| 编号 | 问题 | 对应章节 |
|---|---|---|
| RQ1 | 除“更少主 Agent token 完成更多任务”外，哪些指标能更早、更稳地区分“结构更好/更快/更多”？ | Part I |
| RQ2 | 决定任务完成的 Harness 工程系统包含哪些机制？它们相对 MAS 拓扑的独立贡献如何测量？目标工程没有规则文件时，插件应如何发现、初始化与接管？ | Part II |
| RQ3 | 任务发起人与人机协同，如何成为目标插件可实现、可评测的功能？人的成本如何计入？ | Part III |
| RQ4 | 在同一工作目录的多次会话之间，plan/记录/Skill/Agent prompt 的连续性有什么可验证价值？该强制读、强制写、建专用目录吗？ | Part IV |
| RQ5 | 学术之外的社区与官方实践，能提供哪些痛点、约束与可复用工程口径？ | Part V |
| RQ6 | 上述结论如何落成一个可预注册、可复现、成本敏感的评测协议？ | Part VI |

### 1.2 四层边界：谁在实现，谁只有证据权

本报告此前把“插件开发仓库里已有文档”误当作“目标工程已有能力”。这一混淆会直接导致错误设计，先固定四层：

| 层 | 位置/例子 | 本轮权限 | 能证明什么 | 不能证明什么 |
|---|---|---|---|---|
| **L1 插件开发仓库** | `/Users/yuxuan/Project/dsh-multiagent-orchestrator` | 可读；本轮只读审计 | 插件**实现证据**（代码、测试、发布清单） | 目标工程是否具备这些文件或能力 |
| **L2 插件包资源** | 随包发布的 templates/prompts/skills | 只读随包 | 可分发默认资源 | 是否已落到目标根、是否被目标加载 |
| **L3 目标 Session `workingDirectory`** | 如 `/Users/yuxuan/Project/dsh-knowledge-butler` | 本轮不写、不实现 | 运行时功能的真实落点 | 开发仓库的文档即其文档 |
| **L4 当前报告会话** | 本会话 | 只读调研 + 写本报告 | 文档产出 | 任何功能实现或效果验收 |

由此得出两条硬规则：① 报告里任何“已有/已提供”判断必须指明层级；② L1 的证据不能自动升级为 L3 的能力。本轮据此做了只读代码审计与指定会话的 projcache 核对（详见执行摘要第 3 条与 §3.8）。

### 1.3 方法

- **证据分级**（本文自用，后文表格标注）：
  - **E1**：同行评审或 arXiv 预印本论文（含作者自报实验）。
  - **E2**：产品官方文档（OpenAI / LangChain / Google ADK / Anthropic / Claude Code / Codex）。
  - **E3**：可复核的一手社区原文（Hacker News 评论、GitHub issue、厂商论坛帖），按 issue/版本限定。
  - **E4**：厂商博客与自报内部评测（如 Anthropic 多 Agent 研究系统），只作方向性证据。
- **检索范围**：arXiv（多智能体、成本-准确率、评测统计、跨会话记忆、澄清式提问）；官方文档站（OpenAI/Codex、Claude Code、Cursor、Anthropic、MCP）；Hacker News（含 Algolia API 复核）；GitHub issues；Cursor/Grok 官方论坛；中文社区（知乎问答与专栏，仅读具体回答/文章）。本轮新增官方博客、MCP 规范与中文样本，来源清单见 §9。
- **只读审计**：本轮按给定文件:行核对 `index.js:157-178`、`index.js:733-751`、`src/prompts.js:32-64`、`package.json:13-23`；未做全仓审计，未运行任何会改变仓库的命令。
- **访问限制与工具差异**（不得以搜索摘要冒充原文）：Reddit 与 old.reddit.com 返回 403；V2EX 被 Cloudflare 拦截；**知乎站内搜索 API 缺 Access Secret、脚本/无头请求返回 403**，但已由登录 agent browser 实际读取具体回答/文章（**排除知乎“直答”类 AI 汇总**）；Stack Overflow **未覆盖检索**，因此本文不写“Stack Overflow 上没有讨论”。
- **引用纪律**：论文/厂商自报数字紧邻来源；跨模型 raw token 不直接比较；社区个案不用于因果与发生率推断；中文社区排除知乎“直答”类 AI 汇总，只读可指认作者与页面的具体回答/文章。

### 1.4 一句话立场

本报告**不提出新的加权总分**，也不建议用单一数字排名结构。它提出的是一个**门槛 + 约束 + Pareto**的判定框架，以及一组可独立核算的指标。

---

## 2. Part I：多智能体任务完成的量化指标

### 2.1 为什么现有主指标会骗人

**先校准定位**：多智能体只是“发动机”，它决定算力如何组队；任务能否完成取决于承载它的 **Harness 工程系统**（Part II）。因此 Part I 的指标只用于比较拓扑，不应被当作插件目标本身；拓扑与 Harness 机制必须**分别消融**，不能混在一个“多 Agent 更好”的结论里。

现有指标“子 Agent 无限供应时，更少主 Agent token 完成更多任务”在三种情况下会给出错误结论：

| 失效方式 | 机制 | 观测症状 |
|---|---|---|
| **成本转移** | root 把工作外包给大量 worker/system，root token 降、system token 升 | `workerAmplification` 暴涨，总成本不降反升 |
| **质量漂移** | 减少 root 审阅与验收，交付“看起来完成” | 验收通过率降、返工率升、pass^k 崩 |
| **任务偷换** | 只统计“被声称完成”的任务，不统计被验收拒绝的任务 | task 级 `Q` 与 delivery 级 accepted 口径混用，`Goodput` 虚高 |

因此 token 指标必须**并列**报告，且必须先通过质量门槛才允许比较成本。这也与仓库既有的 token 口径一致：四类 token 分开记录、`cacheRead` 仍占上下文不能当成消失、以“验收后的交付”为分母（见 [`docs/TOKEN-METRICS.md`](../TOKEN-METRICS.md)）。

### 2.2 主框架：门槛 → 约束 → Pareto

```text
┌────────────────────────────────────────────────────────────┐
│ 1) GATE   独立验收质量门槛：任一硬项失败 → 结论 fail        │
│            官方测试/验收命令、独立验收者、证据完整、无越界  │
├────────────────────────────────────────────────────────────┤
│ 2) CONSTRAINT  总成本 + 端到端时延约束                      │
│            TotalCost_tokens、cost_per_accepted_task_tokens、│
│            p50/p95 W、CP_total                              │
├────────────────────────────────────────────────────────────┤
│ 3) PARETO  在“等 token 预算”与“等 wall-clock 预算”两条切片  │
│            上比较 (Q, TotalCost_tokens, p95 W)，不合成总分  │
└────────────────────────────────────────────────────────────┘
```

Pareto 判定规则（建议）：

- 若 A 在 Q 上**非劣**（在预注册 margin δ 内）且 `TotalCost_tokens` 与 p95 `W` 都不劣，且至少一维显著更优 → A **支配** B。
- 若 A 质量更优但成本更高 → 不是“更好”，是**不同价位**，需按任务价值单独裁决。
- 若 A 未通过预注册的非劣/优效判定（Q 的配对差 CI 下界 ≤ -δ，或无法证明优效）→ **不得宣称“更好”**；成本优势不能翻盘支配结论，只能作为“不同价位”单独报告。
- 任何“质量不变、成本更低”的主张，必须给出**成本转移证据**（worker/system token 与放大倍数）。

### 2.3 指标定义与公式

```text
# ── 质量（task 级为主口径，delivery 级为辅助） ────────────────
Q                 = accepted_tasks / total_tasks
                    # 一个任务的全部必需交付都通过独立验收，才算 accepted_task
Q_delivery        = accepted_deliveries / total_deliveries
                    # 交付级通过率，辅助口径，不能替代主 Q
pass^k            = Pr(k 次独立试验全部通过)
                    # 可靠性；pass@k（至少一次成功）不能替代
pass@k            = Pr(k 次中至少一次成功)      # 仅用于采样类基线

# ── 成本（token 与 money 分开命名，四类 token 分开记） ─────────
rootTokens(a)     = 第 a 次 attempt 的 uncachedInput + cacheRead + cacheWrite + output
workerTokens(a)   = 第 a 次 attempt 所有子 Agent 的四类 token 之和
rootTokens_total  = Σ_a rootTokens(a)
systemTokens_total = Σ_a [ rootTokens(a) + workerTokens(a) ]
                    # 失败、重试、重派、被拒绝交付所在 attempt 全部计入
TotalCost_tokens  = systemTokens_total
                    # retryTokens = 仅“重试 attempt”的 systemTokens 子集，已含于
                    #   上式，只作诊断，不再相加
                    # systemOverheadTokens 仅当“未包含于 root/worker 且与两者
                    #   定义互斥”时才可另加到上式；否则并入 systemTokens 或 not_run
TotalCost_money   = Σ_{attempt, model} 四桶 token × 对应价目表单价
                    + tool + infra + human 成本
                    # 价表必须带 effectiveDate 与 source；缺价表、缺
                    #   effectiveDate 或无法可靠归因 → not_run（不填估算价）
rootTPAD          = rootTokens_total / accepted_deliveries
                    # 全名 rootTokensPerAcceptedDelivery
workerAmp         = systemTokens_total / rootTokens_total   # rootTokens_total = 0 → not_run
                    # 全名 workerAmplification = system / root
cost_per_accepted_task_tokens     = TotalCost_tokens / accepted_tasks
cost_per_accepted_delivery_tokens = TotalCost_tokens / accepted_deliveries
cost_per_accepted_task_money      = TotalCost_money / accepted_tasks
cost_per_accepted_delivery_money  = TotalCost_money / accepted_deliveries
                    # 四个 per-cost：accepted_tasks = 0 或 accepted_deliveries = 0
                    #   → 对应指标 not_run（不输出 Infinity / 0）；money 无价表 → not_run

# ── 速度（时延口径统一，queue/human 不重复计） ─────────────────
W                 = 实测 wall-clock（会话开始 → 终态）；报 p50 与 p95
Work_active       = Σ 节点主动工作时长（含重试的主动工作；不含 queue/human）
CP_compute        = 主动工作的关键路径（只覆盖 Work_active 区间）
CP_total          = 含 queue / human / blocking 的端到端依赖最长路径
parallelism       = Work_active / CP_compute        # CP_compute = 0 → not_run
F_artifact        = 首次产生“事后被外部 verifier 接受的可用 artifact”的离线时间戳
                    # 即跨会话指标 TTFA；离线判定，不表示线上即时知道它可用
Goodput           = accepted_tasks / fixed_window        # 主口径
Goodput_delivery  = accepted_deliveries / fixed_window   # 辅助口径
                    # fixed_window = 预注册、各臂一致的任务批评估窗口；固定并发
                    #   上限与 task mix；截止未完成计未成功，但已产生成本照计
```

使用规则：

1. **跨模型 raw token 不可直接比**；只做同模型比较，或折算为同一价目表下的 money，或同时报告“归一化成本”。**token 与 money 不得混称**：`*_tokens` 与 `*_money` 必须带后缀；无价目表时 money 一律 `not_run`。
2. `not_run` 是合法结果：无可靠价目表、无 token 采集、root 无调用时，相应指标标 `not_run`，**不估算、不插值**。
3. 质量门槛优先于成本：门槛未过，成本数字不进结论。
4. 时延必须给分布（p50/p95）与关键路径；平均值会掩盖长尾，而长尾正是多 Agent 同步等待的典型症状（Anthropic 明确写到其主控同步等待子 Agent 造成信息流瓶颈，见 [Anthropic 多 Agent 研究系统](https://www.anthropic.com/research/multi-agent-research-system)）。
5. **`Work_active` 与 `CP_compute`/`CP_total` 口径统一**：`Work_active` 含重试的主动工作、不含 queue/human；queue 与 human 只在 `CP_total` 中计一次，不重复加入 `Work_active` 或 `CP_compute`；`parallelism` 只用同一口径的 `Work_active / CP_compute`。
6. **零分母一律 `not_run`**：`accepted_tasks = 0` 或 `accepted_deliveries = 0` 时，对应 per-cost 指标标 `not_run`，不输出 `Infinity`、`NaN` 或 0；`rootTokens_total = 0` 时 `workerAmp` 与 `rootTPAD` 同样 `not_run`。

### 2.4 质量维度：学术里可借用的操作化

| 指标/方法 | 来源 | 提供什么 | 使用边界 |
|---|---|---|---|
| **TS（Task Score）+ CS（Coordination Score）+ 里程碑 KPI** | [MultiAgentBench](https://arxiv.org/abs/2503.01935)（[v2 全文](https://arxiv.org/html/2503.01935v2)） | 任务结果分与协调过程分分开记；里程碑达成率可作过程指标 | TS/CS 由 LLM detector/judge 参与评分，存在判分噪声；论文在 Minecraft 中给出 Meta-Llama-3.1-70B 的 CS=75.00 而 TS=0.21，说明**协调分不能补偿执行能力** |
| **失败模式分类** | [MAST](https://arxiv.org/abs/2503.13657) | 1600+ 轨迹、7 框架、14 种失败模式归为 3 类（系统设计/规范、智能体间失配、任务验证与终止） | 用于**失败归因表**，不是质量分；说明“多 Agent 增益”不能默认 |
| **pass^k** | [τ-bench](https://arxiv.org/abs/2406.12045)、[代码仓库](https://github.com/sierra-research/tau-bench) | 要求 k 次独立试验**全部**成功，衡量可靠性而非能力上限；论文报告可靠性随 k 增大而下降 | 成本随 k 线性上升；引用须带基准版本，跨版本不可直接比（版本漂移） |
| **通用 Agent 基线** | [AgentBench](https://arxiv.org/abs/2308.03688)、[GAIA](https://arxiv.org/abs/2311.12983)、[AgentBoard](https://arxiv.org/abs/2401.13178) | 多环境基线、长程工具使用、过程进度（progress rate） | 用于**外部效度参照**，不能替代本仓库任务集的验收 |

**判分纪律**（对所有 LLM-as-judge 指标）：[Judging LLM-as-a-Judge](https://arxiv.org/abs/2306.05685) 报告了位置偏差、冗长偏差与自我增强偏差。因此 judge 只能作为**非程序化产物**的补充，且必须盲评（隐藏 arm 标签）、随机顺序、rubric 固定、抽样人工校准；能写成断言的一律走官方测试。

### 2.5 成本-准确率必须联合报告

| 证据 | 结论 | 对本项目的含义 |
|---|---|---|
| [AI Agents That Matter](https://arxiv.org/abs/2407.01502) | 只报 accuracy 会系统性高估 agent 进展，必须与 cost 联合 | 主表必须同时有 Q 与 `cost_per_accepted_task_tokens`（money 另列） |
| [HAL](https://arxiv.org/abs/2510.11977) | 摘要口径：21,730 次 agent rollout、9 模型 × 9 基准、总成本约 $40,000；并报告“更高 reasoning effort 在多数运行中降低准确率” | 成本可测、可批量；本文只按摘要引用，未复现 |
| [Adding Error Bars to Evals](https://arxiv.org/abs/2411.00640) | 实验规划、差异比较与误差条的方法论 | 支撑“配对 + CI + 预注册”，不支撑单点百分比结论 |
| [Evaluating LLMs Trained on Code](https://arxiv.org/abs/2107.03374) | pass@k 随采样数上升，本质是**成本换性能** | 采样/投票类多 Agent 必须把 k 倍成本计入 |
| [Optima](https://arxiv.org/abs/2410.08115) | 把质量、token、沟通量放在同一优化目标下 | 其收益含**训练变量**，不能整体归因于“结构更好” |

### 2.6 多智能体增益的条件性（必须写入结论的三条反证）

1. **结构不是免费午餐**：MAST 的 14 种失败模式说明多 Agent 引入新的协调失败面；MultiAgentBench 的 research 场景对 1/3/5/7 个 agent 做消融，性能**不随 agent 数单调上升**（论文口径）。
2. **强单 Agent 可追平讨论式多 Agent**：[Rethinking multi-agent discussions](https://arxiv.org/abs/2402.18272) 显示，在强 prompt 下单 Agent 可达到甚至超过多 Agent 讨论的效果——比较时必须**扣除提示强度差异**，否则把 prompt 收益算成结构收益。
3. **简单多 Agent 采样是必须扣除的基线**：[More Agents](https://arxiv.org/abs/2402.05120) 的 sampling-and-voting 在多个任务上带来增益，若不作为基线，复杂 MAS 的“增益”可能只是采样与投票。

**反例**：[Agentless](https://arxiv.org/abs/2407.01489) 用固定三段式简单流程在 SWE-bench Lite 上报告 32%（96/300）、约 $0.70/实例（作者自报）。它是**单系统、单基准**的反例，不能泛化成“多 Agent 无用”，但足以否定“复杂编排必然更优”的先验。

**厂商内部证据的正确读法**：Anthropic 报告其内部 research eval 中“Opus 4 主控 + Sonnet 4 子 Agent 比单 Opus 4 高 90.2%”，并给出普通 agent 约 4× chat token、多 Agent 约 15× chat token；BrowseComp 上 token 用量单独解释 80% 方差（三因素合计 95%）；并行化使复杂查询研究时间最多降低 90%。这些数字**限定在其内部评测、混合模型、研究型任务**，未给样本量与置信区间，**不能写成普适结论**；但其中三条工程事实可直接借用：分工要写到“目标/输出格式/工具/边界”、子 Agent 产物落文件系统以减少“传话损耗”、同步等待是瓶颈。

### 2.7 公平对照：四个拓扑 arm（topology arm，不改动 A/A2/B）

仓库既有 A（无插件基线）/A2（路由配置）/B（prompts）三组含义**保持不变**。拓扑比较另设独立 arm，避免污染既有口径：

| Arm | 结构 | 预算对齐 | 作用 |
|---|---|---|---|
| **T0** | 强单 Agent（同模型、同工具、强 prompt） | `B_total` | 上界基线；防止把 prompt 收益算成结构收益 |
| **T1** | 简单多 Agent：k 次独立采样 + 投票/聚合 | `B_total`（每份 `B_total/k`） | 扣除 sampling-voting 增益 |
| **T2** | 固定小结构：root + n 个 worker，固定分工，无动态路由 | `B_total` | 隔离“并行”本身 |
| **T3** | 完整编排（路由 + 委派 + 验收 + 恢复） | `B_total` | 目标系统 |

规则：T0–T3 使用**相同任务集、相同模型与 effort、相同 fixture、相同并发上限**，且**统一总预算 `B_total`**；T1 的每份采样预算为 `B_total/k`，任一臂超预算即记 fail，已花费仍计入成本。等 wall-clock 是**另一条切片**（固定 deadline 下比 `Q` 与 `TotalCost_tokens`），不与等成本结论混用；若另设“成本倍数臂”（如 `k×B_total`），必须标注为不参与等成本结论。报告 `(Q, TotalCost_tokens, p95 W)` 的 Pareto 集，不合并为总分。

---

## 3. Part II：Harness 工程系统（核心）

### 3.1 为什么核心是 Harness 而不是 MAS

MAS 拓扑解决“谁和谁一起干”；Harness 解决“干的时候看不看得见、拿不拿得到、验不验得了、断了能不能接、人批不批、钱算不算得清”。三项独立证据支持这一优先级：

1. **Cursor Dynamic Context Discovery 改的是“上下文怎么投喂”**，与拓扑无关（§3.2）。
2. **Cursor 的 Harness 迭代流程改的是“机制怎么被验证与替换”**，其指标落在 token/latency/tool error 上（§3.3）。
3. **MCP 只定义工具原语**，不定义“按需把 schema 给模型”，后者是宿主/Harness 的实现责任（§3.5）。

因此本报告的顺序调整为：**先固定 Harness 机制，再比较拓扑**；任何“多 Agent 更好”的主张，必须同时给出 Harness 机制是否相同的对照。

### 3.2 Cursor Dynamic Context Discovery（官方，2026-01-06）

来源：[Dynamic Context Discovery](https://cursor.com/blog/dynamic-context-discovery)。官方给出五种机制：

| 机制 | 做法 | 解决什么 |
|---|---|---|
| **长工具响应写文件** | 超长输出落盘，回传路径与引用 | **避免截断导致的数据丢失**，顺带省 token |
| **摘要引用历史文件** | 压缩历史时保留文件引用而非全文 | 压缩后可回溯到原始材料 |
| **Skills 作为文件** | 技能写成文件，相关时才读 | 技能不常驻上下文 |
| **每 MCP server 一个文件夹 + 仅静态给工具名** | 工具定义不全量注入，先给名称，需要时再读 | 工具目录膨胀 |
| **终端会话文件** | 终端输出落文件，可回读 | 长日志不占上下文 |

官方 A/B（**仅统计调用过 MCP tool 的 runs**）：总 agent token **−46.9%**，统计显著；但**随 MCP server 数量增加方差变大**，作者未给端到端质量结论。作者同时明确：长输出落盘的首要目的是**避免数据丢失**，不只是省 token；**“文件是否是最终接口”作者明确表示不确定**。本文只把它当作机制级证据，不当作质量或普适收益证据。

### 3.3 Cursor Harness 的持续改进（官方，2026-04-30）

来源：[Continually improving the agent harness](https://cursor.com/blog/continually-improving-agent-harness)。可借用的工程口径：

- **双轨验证**：benchmark + 真实使用 A/B，二者都要看，不能只用离线基准。
- **指标集**：latency、token、tool count、cache；外加 **Keep Rate**——固定时间后仍被保留的 agent 代码比例；并用 LLM 读取用户后续反馈作**语义辅助信号**。
- **负结果也有用**：更贵的摘要模型带来的质量改善**可忽略**，因此不值得为它付成本。
- **未知 tool error 视为 harness bug**，分类为 `InvalidArguments` / `UnexpectedEnvironment` / `ProviderError` / `UserAborted` / `Timeout`，并按 **tool × model** 监测。
- **偏差声明**：Keep Rate 与 follow-up 反馈都有偏差（保留不等于正确，反馈不等于验收），**不能替代测试与独立验收**。

### 3.4 Anthropic：JIT 上下文与 MCP 代码执行

- [Effective context engineering for AI agents](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)：主张**即时（JIT）轻量引用**——常驻的只是标识与指针，正文在需要时取；代价是**运行时探索可能更慢，甚至走进死路**。这是“按需发现”而非“全量注入”的官方论证。
- [Code execution with MCP](https://www.anthropic.com/research/code-execution-with-mcp)：报告工具定义 token 从 150k 降到 2k（约 **98.7%** 降幅）。该数字**只针对“大目录工具定义”这一特定实现**，不涉及端到端任务质量，不可外推。
- 两篇合起来的工程含义：上下文是**发现与投喂**问题；省 token 必须与“探索变慢/走错路”的成本一起算。

### 3.5 MCP 标准的边界

- [MCP 2026-07-28 server/tools 规范](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)只定义 `tools/list`、工具 schema、`listChanged` 等**原语**；它**不定义**“按需把 schema 给模型”的策略。后者属于宿主/Harness 实现。
- [MCP 安全最佳实践](https://modelcontextprotocol.io/docs/2025-11-25/tutorials/security/security_best_practices)：工具 `annotations` **不可信**，不能当作安全保证；权限、审批与沙箱必须由宿主另行实现。
- 三栏必须分开写：**标准定义了什么 / 宿主实现了什么 / 本 DSH 实际支持什么**。第三栏本轮**未验证**，一律写 `unknown`，不得从标准存在推断 DSH 已支持。

### 3.6 候选 Harness 指标（本文建议，非行业标准）

| 指标 | 定义 | 说明 |
|---|---|---|
| `raw_output_traceability` | 每条原始输出可复读：`path` + `sha256` + `bytes` + `truncated` + `producer` + `turn`；重读时 hash 一致 | 与“不裁剪、不只给摘要”兼容；摘要只能作索引 |
| `context_used_rate` | 注入条目中被**显式证据引用或触发回读**的比例（事件可观测） | 回读 ≠ 有用 |
| `context_useful_rate` | 抽样条目中由人/verifier 标注“确实有用”的比例 | 需预注册抽样框；不得用回读代替有用 |
| `context_needed_not_found` | 需要但注入集中没有的次数（需 `needed` / `not-found` 事件） | 缺事件 → `not_run` |
| `context_duplicate_hash_rate` / `context_stale_rate` | 注入条目中重复 hash、已过期或被推翻的比例 | 依赖加载可观测 |
| `schema_tokens_per_accepted_task` | 工具 schema 注入 token ÷ accepted task | 与总成本分开看 |
| `tool_discovery_error_rate` | `errorClassCounts[class]` ÷ `toolCalls`，四类分别计数 | 分母必须是 `toolCalls`；不合并成单一失败率 |
| `discovery_p50` / `discovery_p95` | 由 `need_ts → call_ts` **事件数组**计算的分位数 | 无事件数组 → `not_run` |
| `permission_denial` / `overreach` | 权限拒绝次数、越权尝试次数 | 安全门槛项，不是效率项 |

**使用规则**：所有效率类 Harness 指标都必须以**质量非劣**为前提；保存全文与引用机制不得退化为“裁剪后只给摘要”；任一指标缺采集即 `not_run`。

**字段来源**：上述原始事件（`inject` / `read` / `cite` / `needed` / `not-found` / `tool_call` / `need_ts` / `call_ts` / `permission`）**由第二份报告的 run ledger 承载**；本报告只定义口径，不声称已采集。

### 3.7 Harness 机制消融（原子机制分解，与拓扑分开报告）

DCD 是官方**机制包/总体策略**，不是单个原子因子，**不能**与 raw spill、MCP lazy 并列做“三因子”设计。消融按下列**原子机制**进行：

| 原子机制 | 开关 | 说明 |
|---|---|---|
| `rawSpill` | on/off | 长工具输出落盘并回引 |
| `mcpLazy` | on/off | 工具 schema 按需读取，仅静态给工具名 |
| `skillLazy` | on/off | Skills 作为文件按需读取 |
| `historyRef` | on/off | 压缩历史保留文件引用而非全文 |
| `terminalFile` | on/off | 终端会话输出落文件 |
| `humanClarify` | 策略维（off / blocking-only / deferred） | 人机澄清，非 Harness 原子，单列 |

设计规则：

1. **one-factor**：先对每个原子机制单独开关（基线 = 全 off），报告质量、总成本、时延、人成本。
2. **必要交互**：只跑预注册的少量交互（例如 `rawSpill × mcpLazy`，因为 schema 注入量改变输出体量）；**不做全因子，也不声称因子正交**。
3. **复合标签**：`dcdProfile = full | partial | none` 仅由原子开关**派生**（full = 五项全开），用于整体 A/B 与对外沟通；**不得与原子开关同时作为独立变量**。
4. **整体 A/B**：固定拓扑下比较 `dcdProfile = full` 与 `none`，作为机制包整体效果；原子机制用于解释增益来源。
5. 固定**单 Agent**与**同一拓扑**两个基座，每格报告：质量（`Q`、pass^k、官方测试通过率）、`TotalCost_tokens`、p50/p95 `W`、`CP_total`、`human_minutes`、`blocking_human_wait`。
6. Harness 开关增益不得归给拓扑；拓扑增益须在 Harness 配置相同时比较；两类结果分别报告，不合成总分。

### 3.8 目标工程生命周期：Discovery / Bootstrap / Adopt / Resume（目标插件候选，未实施）

本节取代旧版“强制读写 + 是否建 `.dsh`”的建议，回答“目标工程本来就可能是空的”这一现实：

| 阶段 | 输入 | 输出 | 写策略 | 失败处理 |
|---|---|---|---|---|
| **Discovery** | 目标 `workingDirectory` | `sources` / `hash` / `conflicts` / `missing` 清单 | **root 只读扫描**：AGENTS、CLAUDE、`.cursor/rules`、`.cursorrules`、`.github/copilot`、README、docs/plans；Host loaded manifest 不可得 → `unknown` | 读不到或权限不足 → 记 `unknown`，不猜 |
| **Bootstrap** | 空工程或缺失入口 | 最小 `AGENTS.md` + plan/progress/handoff/state 目录的**预览 diff** | **批准前 0 写入**；批准后幂等写入 managed block/文件，记录 hash 与回滚点 | 中途失败 → 回滚到记录点并 fail-closed |
| **Adopt** | 已有 AGENTS / CLAUDE / 其它规则 | 映射、冲突、去重提案（不复制全文） | **已有 AGENTS 默认不改**；用户批准才写；repo 级写入 opt-in | 冲突未决 → 停止写入并提请裁决 |
| **Resume** | 上一会话的目标、已确认决策、证据指针 | 恢复后的目标/约束/证据索引 | 按 hash 校验后再恢复 | 过期或冲突 → 停止编辑，问根/用户 |

配套决定：

- **`.dsh/orchestrator` 是可选的目标本地状态 namespace**（ledger、loaded manifest、hash、批准回执），需兼容性审查；**不再笼统否定建立目录**，但**禁止静默创建通用目录**。
- **公共规范与插件私有状态分离**：`AGENTS.md`/docs 属于目标工程公共规范，插件不得默认改写；ledger/manifest/hash/批准回执属于插件私有状态，写在自己的 namespace。
- **验收 fixture 至少覆盖**：空目录、已有 AGENTS、仅有 CLAUDE/.cursor、规则冲突、多会话幂等、`WORKSPACE_UNKNOWN` 与 read-only、以及指定真实会话 `session-eefb8fb1-44fc-4098-aee2-30139ba8f05f`（`cwd` 由 projcache 核对；规则缺失由只读扫描/用户报告；完整会话日志未读 → 当前 `not_run`）。

---

## 4. Part III：任务发起人与人机协同

> 本节全部内容标【目标插件功能/评测】：描述目标插件应实现与应评测的能力，**不是本写作会话的需求，也未实施**。

### 4.1 人的角色与注意力预算【目标插件功能】

人是**目标、私有约束、风险容忍、审批与最终接受**的来源。由此推出三条：提问不是越多越好；人的注意力是预算（`human_minutes`、`blocking_human_wait` 要计入成本）；目标插件必须能判断“**何时不该问**”。

### 4.2 官方证据

| 来源 | 提供什么 | 边界 |
|---|---|---|
| [Codex: working with agents](https://learn.chatgpt.com/docs/working-with-agents.md) | 任务简报结构（Task / Context / Actions / Output）、缺信息时怎么办、**人负责最终采用** | 官方操作指南，非效果证据 |
| [Codex: permission modes](https://learn.chatgpt.com/docs/permission-modes.md) | **sandbox 与 approval 相互独立**：能写不等于被批准，被批准不等于可越界 | 审批不等于副作用恰好执行一次 |
| [Codex: prompting](https://learn.chatgpt.com/docs/prompting.md) | 缺信息应 **flag 而非猜**；计划与审批的使用 | 同上 |
| [Claude Code: permission modes](https://code.claude.com/docs/en/permission-modes) | plan 审批、`AskUserQuestion` 不自动批准、auto 模式减少澄清 | 行为随版本变化 |
| [Cursor/Grok: plan mode](https://docs.grok.com/build/agents-window/agent/plan-mode) | 计划先行的交互形态 | **当前品牌/版本**（Cursor→Grok 漂移），谨慎引用 |

### 4.3 学术证据

| 工作 | 机制/指标 | 作者自报 | 边界 |
|---|---|---|---|
| [ClarifyGPT](https://arxiv.org/abs/2310.10996) | 定向澄清（针对歧义点提问） | 10 人用户研究、MBPP 上 GPT-4 从 **70.96 → 80.80** | 模拟用户，样本小；作者自报 |
| [HumanEvalComm](https://arxiv.org/abs/2406.00215) | `Communication Rate`、`Good Question Rate` | 指标定义可直接借用（本文不取未核数字） | 基准与模拟设定限制 |
| [Ambig-SWE](https://arxiv.org/abs/2502.13069) | 欠定需求检测与交互 | 交互带来的最高提升 **74% 是上限，不是均值** | 上限值不可当预期收益 |
| [Pareto clarification](https://arxiv.org/abs/2610.04089) | 预算约束下“问得准”而非“问得多” | workshop 论文 | 模拟器设定；不构成普适策略 |

**结论**：不采用“每任务 ≤ 3 问”之类固定规则为普世标准；问数与阻塞阈值应**预注册、可调**，并按任务族分别报告。

### 4.4 目标插件的提问策略（候选，未实施）

1. **先自查**：仓库、工具、历史记录能回答的，不问人。
2. **仅以下情形阻塞提问**（任一）：不同解释会**实质改变交付**；缺**私有信息**；需要**新增授权**或动作**不可逆**。
3. **其余情形**：显式写出假设 + 走**可逆**路径继续，把假设登记进 ledger。
4. **能异步/批量则不阻塞**：给默认值、截止时间与回退方案。
5. **worker 不直接越权问人**：worker 产出 **question packet**（问题、候选答案、影响面、默认建议），交 root 汇总后再问用户。
6. **冲突保留**：用户指令与仓库规则冲突时并列呈现，不静默合并、不擅自改共享规则。

### 4.5 人在环指标【目标插件评测】

| 指标 | 定义 |
|---|---|
| `intent_traceability` | 交付证据可回溯到 `intent_requirement_id` 的比例；**无 ID→证据映射 → `not_run`** |
| 需求覆盖率 | 有映射的 requirement ID 中，被交付证据覆盖的比例；无映射 → `not_run` |
| `question_yield` | 导致 plan 或验收条件发生实质修改的提问数 ÷ 提问总数 |
| `unnecessary_interruption` | 事后判定本可避免的阻塞提问数 |
| `blocking_human_wait` | 因等待人而阻塞的时长（p50/p95） |
| `human_minutes` | 人实际投入的分钟数（含审批、澄清、复核） |
| `assumption_explicit_coverage` | 审计确认“已记录”的假设数 ÷ 审计抽样发现的隐含假设数 |
| `assumption_validation_rate` | 已被验证（成立或推翻）的假设数 ÷ 已记录假设数 |
| 需求理解性返工 | 按**分类事件**（原因码 × 次数）统计后 ÷ 交付数 |
| `late_discovery` | 在交付后期才发现的约束/歧义数 |
| `user_correction` | 按**分类事件**统计（纠正类型 × 次数） |
| 验收分歧 | 用户验收结论与插件自评不一致的次数 |

两项假设指标必须同时报告：`assumption_validation_rate` 不能替代 `assumption_explicit_coverage`（前者高可能只是“记得少”）。审计抽样规则（抽样框、样本量、双人标注/仲裁）必须**预注册**。

以上均为**目标插件评测项**，不是本次写作会话的验收项；且仅作**过程、成本与意图保真**诊断，**不替代外部质量验收**——质量结论仍以 §7 的门槛与独立验收为准。

### 4.6 候选工件【目标插件功能】

`intent` / `assumption` / `decision` / `question` / `conflict` 五类 ledger 条目；原始用户输入需标注**隐私级别、作用域与授权**；worker 只能提案，root/用户裁决；**不自动修改共享规则**。

---

## 5. Part IV：跨会话记忆的连续性与治理

### 5.1 机制边界：记忆能改变什么，不能改变什么

- 写 Markdown、建索引、存 Skill **不改变模型参数**，因此不提升模型固有能力上限；它只能通过**外部状态**改善固定模型上的：恢复（resume）、重复工作避免、决策一致性、证据可追溯。
- 记忆系统真正的四个问题是：**检索**（找得到）、**保鲜**（不过期）、**权限**（谁能写、写到哪）、**噪声**（注入什么、注入多少）。存储量不是目标函数。
- 直接反证：[Lost in the Middle](https://arxiv.org/abs/2307.03172) 显示相关信息在长上下文中的位置显著影响利用率（中段最差）——这反对“每轮把所有历史塞进去”。

### 5.2 学术证据

| 工作 | 机制 | 作者自报效果 | 域与边界 |
|---|---|---|---|
| [Reflexion](https://arxiv.org/abs/2303.11366) | 外部反思文本，非权重更新 | HumanEval 91% vs GPT-4 80%（作者自报） | 代码生成任务域；依赖反思质量与反馈信号 |
| [ExpeL](https://arxiv.org/abs/2308.10144) | 经验累积与抽取，无参数更新 | 摘要未给统一效应量（不编数字） | 跨任务迁移；经验选择策略敏感 |
| [Voyager](https://arxiv.org/abs/2305.16291) | Minecraft 技能库 + 课程 | 3.3× 独特物品、科技树最快 15.3×（作者自报） | 游戏域；技能可组合性极强，外推需谨慎 |
| [Agent Workflow Memory](https://arxiv.org/abs/2409.07429) | 从轨迹归纳可复用工作流 | Mind2Web +24.6%、WebArena +51.1%（相对提升，作者自报） | 网页导航域 |
| [MemGPT](https://arxiv.org/abs/2310.08560) | 分层记忆 + 多会话管理 | 摘要无效应量 | 提出“操作系统式”记忆管理概念 |
| [A-MEM](https://arxiv.org/abs/2502.12110) | 动态索引与链接（Zettelkasten 式） | 摘要无数字 | 记忆组织方式，非端到端任务增益 |
| [LongMemEval](https://arxiv.org/abs/2410.10813) | 500 题、5 项长期记忆能力 | 报告长期交互中性能退化，问题分布在索引/检索/阅读三阶段 | 聊天域；不是编码任务基准 |
| [Mem0](https://arxiv.org/abs/2504.19413) | 抽取式长期记忆层 | LOCOMO 上质量 +26%，p95 延迟与 token 大幅下降（作者/厂商自报） | 基线需复核；厂商参与 |
| [MemoryCode](https://arxiv.org/abs/2502.13791) | 多会话编码任务 | 指令分散到会话历史后性能退化 | 直接反证“存得多就好” |
| [CTIM-Rover](https://arxiv.org/abs/2505.23422) | AutoCodeRover + 跨任务实例记忆 | 任何配置都**未超过**基线 | 短论文、单系统；负迁移证据 |

**读法**：正向证据集中在“有明确反馈信号 + 任务同质”的场景（反思、技能库、工作流）；负向证据集中在“指令分散、跨任务实例复用”。这正好对应本项目的两端风险：**恢复类收益**可能真实，**跨任务经验复用**很可能负迁移。

### 5.3 官方工作区规则（已实际访问）

| 产品 | 机制 | 关键约束 | 对本项目的含义 |
|---|---|---|---|
| Claude Code [memory 文档](https://code.claude.com/docs/en/memory) | CLAUDE.md / auto memory | 明确是 **context 注入，不是强制约束**；建议单文件 < 200 行；子目录按需加载；skills 相关时加载；auto memory 的 MEMORY.md 只读前 200 行 / 25KB；外部 import 需审批；承认冲突与陈旧风险 | “写了就会遵守”不成立；需要**加载可观测 + 冲突检测** |
| Codex [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) | 每次 run 构建指令链 | global + project；从 root 到 cwd 逐级拼接，近目录优先；默认 32KiB 上限；有 fallback 与审计路径 | 层级拼接有**预算上限**，天然要求“少而准”，不适合把全量历史放进去 |
| [agents.md](https://agents.md/) | 开放文件格式 | 支持嵌套；显式用户指令优先 | 采用数量为站点自报，**不作效果证据** |
| Cursor 官方文档 | 旧 URL 当前重定向到 docs.grok.com | 品牌漂移 | 只能按重定向后页面引用，**不作为稳定 Cursor 官方承诺** |

### 5.4 社区暴露的真实失效（按 issue/版本限定）

| 证据 | 现象 | 支撑的需求（不是因果） |
|---|---|---|
| [claude-code#90450](https://github.com/anthropics/claude-code/issues/90450) | 该 issue 中用户在其版本/配置下的自测：27 种访问方式只有 `Read` 会加载嵌套 CLAUDE.md，Bash 不触发且**静默**；**但当前 Claude 官方 memory 文档称**：在子目录读/写/编辑文件会触发该目录 CLAUDE.md 加载，`cat`/`head` 等单文件 Bash 读取也算读取——两者冲突，并列记录，不写成当前普遍事实 | **加载可观测性**是强需求：必须能回答“这次注入了哪些文件、为什么” |
| [HN 50688056](https://news.ycombinator.com/item?id=50688056)（经 [Algolia API](https://hn.algolia.com/api/v1/items/50688056) 复核） | 缺 eval；一次性事项被误写进 AGENTS；低层 ticket 限制后续任务；需要修剪 | 规则文件需要**准入与修剪机制**，不能只增不减 |
| [HN 50736864](https://news.ycombinator.com/item?id=50736864) | 对“软件工厂”、token 花费、多 agent 管理既有赞扬也有质疑 | 个案不能证明生产率；只能说明**争议真实存在** |
| [Cursor 论坛 155477](https://forum.cursor.com/t/155477) | 多根工作区规则泄漏 | 作用域必须显式，禁止跨根隐式继承 |
| [Cursor 论坛 176473](https://forum.cursor.com/t/176473) | 同一文件经 symlink 被重复注入，规则 token 膨胀 | 注入前需**路径归一化 + 去重** |
| [Cursor 论坛 171122](https://forum.cursor.com/t/171122) | continual-learning 把个人记忆写进 tracked AGENTS | 个人/团队记忆必须隔离；repo 写入应 opt-in |
| [HN 49840054](https://news.ycombinator.com/item?id=49840054) | plan mode 的争议在“计划形态”，不在“是否要计划” | 计划本身有价值，但形态需适配任务 |

补充：另有若干 issue（分布于 claude-code 等工具仓库）分别涉及规则不遵循、compact 后丢失、跨工具重复配置、workdir 解析、语言漂移；本文未逐一复核其仓库归属，故不列具体编号。它们共同指向：**规则生效与否不可观测、上下文压缩后状态丢失、多工具配置源重复**。注意 HN 50688056 中提到的“6KB→24KB”是**规则文件本身**的 token 增长，不是多 Agent 成本，引用时不得混用。

### 5.5 三个决策问题的修订答案：读、写、目录

旧版“不默认建通用 `.dsh` 目录 / 索引常驻（AGENTS.md + progress）”把**开发仓库的既有文档**误当成**目标工程已具备的能力**，现按 §1.2 四层边界与 §3.8 生命周期修订：

| 问题 | 修订后结论 | 理由 |
|---|---|---|
| 是否强制每轮读取 plan/记录/Skill/prompt？ | **否，但必须“能发现、能按需取用”**：入口清单由 Discovery 产出，正文按需，原始证据定点；目标工程没有入口时先走 Bootstrap 提案，**不能假设它已存在** | Lost in the Middle；Claude Code memory 只是 context；Codex 指令链有 32KiB 上限；全量注入会挤占工作上下文 |
| 是否强制每轮结束更新？ | **否，事件驱动写入**：验收状态变化、决策变更、交接、失败与回滚；Skill 与公共规则变更需版本化 + 人工审批 | 每轮写会产生噪声与冲突；HN 50688056 的“一次性事项误入长期规则”是真实退化 |
| 是否建 `.dsh` 目录？ | **改为**：必须提供目标工程**发现 / 初始化**能力；默认**自动只读检查 + 生成提案**，写入需预览/批准；**不静默创建通用目录**。`.dsh/orchestrator` 作为**可选**私有状态 namespace，需兼容性审查 | symlink 重复注入、多根泄漏、个人记忆污染 tracked 文件；公共规范与私有状态必须分离（§3.8） |

**修订后的操作口径（目标插件候选，未实施）**：

```text
读取：Discovery 产出入口清单（sources/hash/conflicts/missing）→ 按需正文 → 证据定点
      触发：新会话首轮 / 任务类型切换 / 验收失败 / 跨会话续接
写入：根独占 + 事件驱动（验收、决策、交接、失败）；批准前 0 写入
观测：每次注入记录 来源 / 触发原因 / 字节数 / 是否命中；静默失败视为缺陷
审批：公共规范与 Skill 变更需人工确认；repo 级写入 opt-in
目录：公共规范留在目标根；私有状态（ledger/manifest/hash/回执）在 .dsh/orchestrator（可选）
```

---

## 6. Part V：社区观点与官方实践

### 6.1 官方工程口径（可直接借用的四个能力）

| 能力 | 来源 | 提供什么 | 注意 |
|---|---|---|---|
| **轨迹级 tracing** | [OpenAI Agents SDK tracing](https://openai.github.io/openai-agents-python/tracing/) | trace/span 层级、每 span 的 token usage、可序列化导出 | 敏感数据采集有默认策略与 ZDR 限制，开启前需评估 |
| **人工审批点** | [OpenAI HITL](https://openai.github.io/openai-agents-python/human_in_the_loop/) | 审批可序列化、可跨进程恢复 | 审批状态可恢复**不等于**副作用恰好执行一次；工程上仍需幂等（本文推论，非文档承诺） |
| **用量核算** | [OpenAI usage](https://openai.github.io/openai-agents-python/usage/) | 从运行结果直接取 token 用量 | 与四类 token 口径对齐后才能跨系统比 |
| **确定性测试** | [OpenAI testing](https://openai.github.io/openai-agents-python/testing/) | 假模型 + 固定响应，做确定性回归 | 只能测编排逻辑，不能测真实模型质量 |
| **持久化与中断** | [LangGraph persistence](https://docs.langchain.com/oss/python/langgraph/persistence)、[interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts) | checkpoint/thread、按 thread 恢复 | 恢复会**重跑节点**，副作用必须幂等，否则恢复即重复执行 |
| **离线/在线评测** | [LangSmith evaluation](https://docs.langchain.com/langsmith/evaluation-concepts) | dataset + experiment（离线）与生产在线评估分离 | 在线指标不能替代离线验收 |
| **轨迹 + 终稿评测** | [Google ADK evaluate](https://adk.dev/evaluate/) | 同时评最终响应与工具调用轨迹；效率指标自动报告但**不直接判 fail**；conformance replay | 效率是报告项，不是门槛项——与本文“质量门槛优先”一致 |
| **可观测标准** | [Google ADK traces](https://adk.dev/observability/traces/) | OTel 兼容的 span 结构 | 便于把多 Agent 调用链落成可计算的关键路径 |

**综合**：四家官方实践的公共交集是 **轨迹可观测 + 终态验收 + 人工审批点 + 可回放**。这四条恰好对应本文四个核心指标族：Q（终态验收）、CP_total/p95（轨迹时序）、cost_per_accepted_task_tokens（span usage）、pass^k（可回放重复试验）。

### 6.2 中文社区一手样本（只读具体回答/文章，排除知乎“直答”AI 汇总）

| 来源 | 访问时快照 | 提供的观点/机制 | 使用边界 |
|---|---|---|---|
| [DSH 知乎问题](https://www.zhihu.com/question/2074768400707073334) | 21 回答 / 34 关注 / 2.6 万浏览；root 只读页面已加载的 5 个回答 | 回答者“杨波波”区分“DSH 是开放插件宿主”与“成熟 coding 产品”，并指出不同 Agent 不自动协商、上下文不自动交接；另有生产使用者称仍需人工纠错兜底 | 不能代表全部回答；只作定位与痛点观点，不是质量统计 |
| [Cursor Harness 中文解读](https://zhuanlan.zhihu.com/p/2033520572144030920) | 作者“迷途小书童”，编辑 2026-05-01；327 赞 / 10 评论 | 官方三篇博客的二手解读；机制可参考 | 二手转述；效果数字一律回引官方原文 |
| [个人多角色 Harness 实践](https://zhuanlan.zhihu.com/p/2033683249877271933) | 单篇 | 4 rules / 7 subagents / 3 skills / 机器 verify / 6 阶段文档 / `PROJECT_BOARD` / `DEV_MAP`；含角色分离、任务分重、测试基线防删、歧义与假设、闸门前置；作者自承角色重复与知识沉淀不足 | 单例自报、无对照；**不证明 7 角色优越** |
| [规则加载治理](https://zhuanlan.zhihu.com/p/2098473920189953183) | 作者“一点点点flq”，2026-10-27；1 赞 | `load map` / `lint` / “诱惑演练” / `KEEP-REPAIR-RELOCATE-AUTOMATE-FUSE-CUT`；四次前后对比是**虚构 Ferrybook 示例**，作者明确非生产事故 | 只作加载观测与规则接管的功能线索，非效果证据 |
| [文档整理](https://zhuanlan.zhihu.com/p/2053214320008471110) | 作者“哔噗”，2026-06-24 | 跨工具重复/冲突/过期；主张权威单源 + 薄适配 + 定期审计；“让 AI 复述”不算加载证明，旧工具说法需按当前官方复核 | 经验总结，无量化 |

补充：更早的 9 篇中文样本（掘金 / 少数派 / 知乎营销教程）存在转述与代理渲染局限，不纳入结论；知乎问答虽已用浏览器补读，仍**不是代表性样本**（知乎页面以浏览器打开；脚本/无头请求返回 403，属反爬限制）。**不引用未核的 1% / 1536 等数字，不引用知乎直答 AI 汇总。**

### 6.3 社区证据的使用规则

| 用法 | 允许 | 禁止 |
|---|---|---|
| 需求发现 | ✅ 从 issue/论坛提炼“加载可观测、作用域隔离、注入去重” | ❌ 用单个 issue 推断发生率 |
| 机制假设 | ✅ 提出“静默加载导致规则失效”的假设 | ❌ 当作因果证据 |
| 效果证明 | ❌ | ❌ 任何“社区说更快”当作性能结论 |
| 代表性 | ❌ | ❌ 忽略选择偏差（发帖者多为遇到问题的人）、幸存者偏差、语言偏差（英文平台为主）、时间偏差（2025–2026 产品快速迭代） |

---

## 7. Part VI：综合评测协议

### 7.1 预注册（跑之前写死）

| 项 | 要求 |
|---|---|
| 主终点 | `Q`（accepted_tasks）或 pass^k（二选一，不得事后换） |
| 非劣 margin δ | 预注册，按业务可接受退化定；不得用“跑完看差距再定” |
| 次终点 | `cost_per_accepted_task_tokens`、p95 `W`、`CP_total`、`Goodput`（accepted_tasks） |
| 任务集 | 固定 fixture；dev / holdout 划分预先声明 |
| seed 与重复 | ≥3 seed/格；stable 判定沿用本仓库“每场景每组 ≥3 轮、全新根 Session”口径（仅本仓库规则，不当作普世样本量） |
| 成本核算 | 失败、重试、重派、被拒绝交付所在 attempt 全部计入；无价目表 → money 口径 = `not_run` |
| 停止规则 | 预算或轮次上限预先写死；不得“跑出显著就停” |
| Harness 因子 | 原子机制（`rawSpill`/`mcpLazy`/`skillLazy`/`historyRef`/`terminalFile`）各自作为独立开关登记；`dcdProfile` 仅作派生复合标签；与拓扑 arm 分开报告，不假设独立 |
| 人在环 | 预注册阻塞阈值与默认值；`human_minutes`、`blocking_human_wait` 计入成本 |
| 目标工程状态 | fixture 必须声明为“空目录 / 已有 AGENTS / 仅 CLAUDE/.cursor / 规则冲突”之一 |

### 7.2 设计与统计

```text
配对：同一任务上比较 arm（within-task paired），不比较不同任务集合的均值
聚类：bootstrap 重采样单位 = 任务（task cluster），不是 run
区间：报告配对差的 95% CI；同时给 p50 / p95
种子：每格 ≥3 seed；报告 seed 间离散度
留出：调参只在 dev；holdout 只做一次**最终判定批次**，批次内按预注册跑多 seed/config 并给配对 CI；批次开始后不得因结果回调改配置或任务集
判分：官方测试优先；非程序化产物用盲评 judge + 人工校准抽样
```

**关于样本量**：不写“一律 ≥ N”。样本量由 **δ、基线重复波动（噪声带）、期望功效** 反推；**pilot 只用于估计噪声带与效应量级，不用于判定**，且必须标 `experimental` / `sample_sufficient=false`。这与仓库既有“pilot 允许 1 轮但只能称观察”的规则一致。

### 7.3 判定顺序

```text
Step 1  质量门槛：任一硬项失败 → fail（不看成本）
Step 2  非劣检验：Q 的配对差 CI 下界 > -δ ？否 → fail
Step 3  Pareto：在等 token / 等 wall-clock 两条切片上取非支配集
Step 4  成本归因：成本更优时，检查 workerAmp 与 systemTokens_total，排除成本转移
Step 5  证据分级：local candidate / experimental / stable，按证据强度标注
```

### 7.4 跨会话记忆的评测指标

```text
resume_success       = 成功续接的会话数 / 需续接会话数
                       # 成功 = 目标与验收未漂移、全部必需外部验收通过、证据可追溯
TTFA                 = 会话开始 → 首次产生“事后被外部 verifier 接受的可用 artifact”的离线时间戳
                       # 即 Part I 的 F_artifact；离线判定，不表示线上即时知道它可用
duplicate_work_rate  = 重复执行已完成子任务的次数 / 总执行子任务次数（含重复）
stale_injection_rate = 注入条目中已过期/被推翻的比例
negative_transfer    = 同一 task 配对：报 (无记忆成功 ∧ 有记忆失败) 与
                       (无记忆失败 ∧ 有记忆成功) 两个计数及 CI
verification_erosion = 有记忆时跳过验收次数 / 应验收次数
traceability         = 结论可回溯到原始证据（提交/日志/页码）的比例
```

**核心红线**：记忆命中**不豁免验收**。任何“因为之前验证过”而跳过当前验收的行为，都计入 `verification_erosion`，并在质量门槛中直接判 fail。

### 7.5 报告模板

```text
DSH / 插件版本 / 隔离 profile / 日期 / 模型与 effort
arm（A / A2 / B / T0–T3）与任务集（dev | holdout）
每场景：tasks、accepted_tasks、deliveries、accepted_deliveries、Q、pass^k(k=?)
成本：root / worker / system token，workerAmp，TotalCost_tokens（money 或 not_run），cost_per_accepted_task_tokens
时延：p50、p95、CP_total（另附 CP_compute 与 Work_active），固定并发上限与 task mix 说明
质量门槛：逐项 pass/fail/not_run + 证据指针
统计：配对差、95% CI（task cluster bootstrap）、seed 数
结论：dominated / non-inferior / superior / fail / not_run
```

### 7.6 Harness、人机协同与生命周期验收

| 对象 | 验收项 | 当前状态 |
|---|---|---|
| Harness 机制消融 | 每个开关的质量/成本/时延/人成本同表；只有 Harness 配置相同才比较拓扑 | `not_run` |
| 原始输出保全 | 每条输出 `path`+`sha256`+`bytes`+`truncated`+`producer`+`turn` 可复读、hash 一致 | `not_run` |
| 工具发现 | 错误四分类计数 + `discovery_p50/p95`，可复现 | `not_run` |
| 人机协同 | `question_yield`、`unnecessary_interruption`、`human_minutes`、`assumption_explicit_coverage` + `assumption_validation_rate` | `not_run` |
| Discovery | 空目录、已有 AGENTS、仅 CLAUDE/.cursor、冲突四类 fixture 均输出 `sources`/`hash`/`conflicts`/`missing` | `not_run` |
| Bootstrap | 批准前 0 写入；批准后幂等；hash 与回滚点可验证 | `not_run` |
| Adopt | 已有 AGENTS 默认不改；提案可 diff；批准才写；失败 fail-closed | `not_run` |
| Resume | 按 hash 恢复；冲突停止；不静默合并 | `not_run` |
| 指定真实会话 | `session-eefb8fb1-44fc-4098-aee2-30139ba8f05f` 端到端（`cwd` 由 projcache 核对；规则缺失由只读扫描/用户报告） | `not_run`（完整会话日志未读） |

---

## 8. 证据限制

1. **作者/厂商自报**：本文引用的所有效果数字均未复现；Anthropic 内部 eval、Mem0 的 LOCOMO 结果、Agentless 的 SWE-bench 数字都限定在其自建条件，且部分无样本量与 CI。
2. **域不匹配**：正向的多 Agent 证据多来自研究型、广度优先任务（web research、Minecraft、网页导航）；编码编排的并行度与验证方式不同，不能直接迁移。
3. **跨模型 token 不可比**：不同 tokenizer、缓存策略与价目表下，raw token 不是同一单位；跨模型只能比 money 或归一化成本。
4. **judge 噪声**：位置、冗长、自我增强偏差已被实验证实；judge 分数必须与人工校准样本一起报告。
5. **社区偏差（英文）**：HN / GitHub / 论坛样本存在选择偏差（遇问题才发帖）、幸存者偏差、语言偏差与时间偏差（2025–2026 迭代快）；只用于提炼需求，不做因果与发生率推断。
6. **中文社区偏差**：9 篇早期样本含转述与营销教程；本轮 5 个中文来源中 1 个是二手解读、1 个是单例自报、1 个用虚构示例、1 个仅 1 赞；知乎问答为快照且只读了 5 个回答。**均非代表性样本，不用于效果统计。**
7. **层级混淆风险**：L1 开发仓库的证据不能升级为 L3 目标工程能力；本轮只按 `文件:行` 做只读审计，未做全仓审计；指定会话的 `cwd` 由 projcache 核对、规则缺失由目标目录只读扫描与用户报告，**两项分别成立**，但完整会话日志未读。
8. **新来源性质**：Cursor DCD 的 −46.9% 仅覆盖“调用过 MCP tool 的 runs”，且作者未给端到端质量结论；Cursor Harness 与 Anthropic 的 JIT/代码执行属于厂商自报与机制级证据；MCP 规范版本为 2026-07-28，**本 DSH 的实际支持情况为 `unknown`**。
9. **访问限制**：Reddit/old Reddit 403、V2EX Cloudflare、知乎站内检索 API 缺 Access Secret（页面本身已用浏览器读取，脚本请求 403）、Stack Overflow 未覆盖；因此“某平台没有讨论”一类结论**不成立**。
10. **时效**：资料截至 2026-12-03；产品文档、博客与基准版本会变，引用需带日期与版本。
11. **本文性质**：调研报告，不是实验报告；文中功能全部是**目标插件候选**，未实现、未运行，相应验收项均为 `not_run`。

---

## 9. 参考来源（分类）

### A. 学术论文 / 预印本（E1）

| 主题 | 来源 |
|---|---|
| 多 Agent 基准（TS/CS/里程碑） | [MultiAgentBench, arXiv:2503.01935](https://arxiv.org/abs/2503.01935)（[v2](https://arxiv.org/html/2503.01935v2)） |
| 多 Agent 失败模式 | [MAST, arXiv:2503.13657](https://arxiv.org/abs/2503.13657) |
| 讨论式多 Agent 的对照 | [Rethinking multi-agent discussions, arXiv:2402.18272](https://arxiv.org/abs/2402.18272) |
| 采样-投票基线 | [More Agents, arXiv:2402.05120](https://arxiv.org/abs/2402.05120) |
| 简单流程反例 | [Agentless, arXiv:2407.01489](https://arxiv.org/abs/2407.01489) |
| 可靠性 pass^k | [τ-bench, arXiv:2406.12045](https://arxiv.org/abs/2406.12045)、[仓库](https://github.com/sierra-research/tau-bench) |
| 通用 Agent 基线 | [AgentBench, arXiv:2308.03688](https://arxiv.org/abs/2308.03688)、[GAIA, arXiv:2311.12983](https://arxiv.org/abs/2311.12983)、[AgentBoard, arXiv:2401.13178](https://arxiv.org/abs/2401.13178) |
| 质量-成本联合 | [AI Agents That Matter, arXiv:2407.01502](https://arxiv.org/abs/2407.01502) |
| 评测基础设施与成本 | [HAL, arXiv:2510.11977](https://arxiv.org/abs/2510.11977) |
| 误差条与实验规划 | [Adding Error Bars to Evals, arXiv:2411.00640](https://arxiv.org/abs/2411.00640) |
| judge 偏差 | [Judging LLM-as-a-Judge, arXiv:2306.05685](https://arxiv.org/abs/2306.05685) |
| 采样与成本 | [Evaluating LLMs Trained on Code, arXiv:2107.03374](https://arxiv.org/abs/2107.03374) |
| 质量/token/沟通联合优化 | [Optima, arXiv:2410.08115](https://arxiv.org/abs/2410.08115) |
| 外部反思 | [Reflexion, arXiv:2303.11366](https://arxiv.org/abs/2303.11366) |
| 经验累积 | [ExpeL, arXiv:2308.10144](https://arxiv.org/abs/2308.10144) |
| 技能库 | [Voyager, arXiv:2305.16291](https://arxiv.org/abs/2305.16291) |
| 工作流记忆 | [Agent Workflow Memory, arXiv:2409.07429](https://arxiv.org/abs/2409.07429) |
| 分层记忆 | [MemGPT, arXiv:2310.08560](https://arxiv.org/abs/2310.08560) |
| 动态记忆索引 | [A-MEM, arXiv:2502.12110](https://arxiv.org/abs/2502.12110) |
| 长期记忆基准 | [LongMemEval, arXiv:2410.10813](https://arxiv.org/abs/2410.10813) |
| 长上下文位置效应 | [Lost in the Middle, arXiv:2307.03172](https://arxiv.org/abs/2307.03172) |
| 记忆层效果 | [Mem0, arXiv:2504.19413](https://arxiv.org/abs/2504.19413) |
| 多会话指令分散（反证） | [MemoryCode, arXiv:2502.13791](https://arxiv.org/abs/2502.13791) |
| 跨任务记忆负迁移（反证） | [CTIM-Rover, arXiv:2505.23422](https://arxiv.org/abs/2505.23422) |
| 定向澄清（人机） | [ClarifyGPT, arXiv:2310.10996](https://arxiv.org/abs/2310.10996) |
| 沟通指标（人机） | [HumanEvalComm, arXiv:2406.00215](https://arxiv.org/abs/2406.00215) |
| 欠定需求检测 | [Ambig-SWE, arXiv:2502.13069](https://arxiv.org/abs/2502.13069) |
| 澄清预算（Pareto） | [Pareto clarification, arXiv:2610.04089](https://arxiv.org/abs/2610.04089) |

### B. 官方文档与厂商研究（E2 / E4）

| 主题 | 来源 |
|---|---|
| 多 Agent 生产实践与内部评测 | [Anthropic: How we built our multi-agent research system](https://www.anthropic.com/research/multi-agent-research-system) |
| 追踪与 span | [OpenAI Agents SDK tracing](https://openai.github.io/openai-agents-python/tracing/) |
| 人工审批 | [OpenAI Agents SDK HITL](https://openai.github.io/openai-agents-python/human_in_the_loop/) |
| 用量核算 | [OpenAI Agents SDK usage](https://openai.github.io/openai-agents-python/usage/) |
| 确定性测试 | [OpenAI Agents SDK testing](https://openai.github.io/openai-agents-python/testing/) |
| 持久化 / 中断 | [LangGraph persistence](https://docs.langchain.com/oss/python/langgraph/persistence)、[interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts) |
| 离线/在线评测 | [LangSmith evaluation concepts](https://docs.langchain.com/langsmith/evaluation-concepts) |
| 轨迹评测 / 追踪 | [Google ADK evaluate](https://adk.dev/evaluate/)、[traces](https://adk.dev/observability/traces/) |
| 工作区记忆规则 | [Claude Code memory](https://code.claude.com/docs/en/memory) |
| 指令链（AGENTS.md） | [Codex: Custom instructions with AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) |
| 开放格式 | [agents.md](https://agents.md/) |
| Dynamic Context Discovery | [Cursor: Dynamic Context Discovery](https://cursor.com/blog/dynamic-context-discovery)（2026-01-06） |
| Harness 持续改进 | [Cursor: Continually improving the agent harness](https://cursor.com/blog/continually-improving-agent-harness)（2026-04-30） |
| JIT 上下文工程 | [Anthropic: Effective context engineering for AI agents](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) |
| MCP 代码执行 | [Anthropic: Code execution with MCP](https://www.anthropic.com/research/code-execution-with-mcp) |
| MCP 工具原语 | [MCP 2026-07-28 server/tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) |
| MCP 安全最佳实践 | [MCP security best practices](https://modelcontextprotocol.io/docs/2025-11-25/tutorials/security/security_best_practices) |
| 任务简报与最终采用 | [Codex: working with agents](https://learn.chatgpt.com/docs/working-with-agents.md) |
| 权限模式（sandbox × approval） | [Codex: permission modes](https://learn.chatgpt.com/docs/permission-modes.md) |
| 提示与计划/审批 | [Codex: prompting](https://learn.chatgpt.com/docs/prompting.md) |
| 权限模式（plan/提问） | [Claude Code: permission modes](https://code.claude.com/docs/en/permission-modes) |
| plan mode（品牌漂移，谨慎） | [Grok/Cursor: plan mode](https://docs.grok.com/build/agents-window/agent/plan-mode) |

### C. 社区一手原文（E3，仅用于需求发现）

| 主题 | 来源 |
|---|---|
| 规则文件与 eval 缺失 | [HN 50688056](https://news.ycombinator.com/item?id=50688056)（[Algolia 复核](https://hn.algolia.com/api/v1/items/50688056)） |
| 多 Agent 花费与管理争议 | [HN 50736864](https://news.ycombinator.com/item?id=50736864) |
| plan mode 形态之争 | [HN 49840054](https://news.ycombinator.com/item?id=49840054) |
| 嵌套规则加载静默 | [claude-code #90450](https://github.com/anthropics/claude-code/issues/90450) |
| 多根规则泄漏 | [Cursor 论坛 155477](https://forum.cursor.com/t/155477) |
| symlink 重复注入 | [Cursor 论坛 176473](https://forum.cursor.com/t/176473) |
| 个人记忆写入 tracked 文件 | [Cursor 论坛 171122](https://forum.cursor.com/t/171122) |
| DSH 定位与协作痛点（中文问答） | [知乎问题 2074768400707073334](https://www.zhihu.com/question/2074768400707073334)（快照，只读 5 答） |
| Cursor Harness 中文解读（二手） | [知乎专栏 p/2033520572144030920](https://zhuanlan.zhihu.com/p/2033520572144030920) |
| 个人多角色 Harness 实践（单例） | [知乎专栏 p/2033683249877271933](https://zhuanlan.zhihu.com/p/2033683249877271933) |
| 规则加载治理（含虚构示例） | [知乎专栏 p/2098473920189953183](https://zhuanlan.zhihu.com/p/2098473920189953183) |
| 跨工具文档整理 | [知乎专栏 p/2053214320008471110](https://zhuanlan.zhihu.com/p/2053214320008471110) |

### D. 本仓库内部口径（非互联网来源）

- [`docs/TOKEN-METRICS.md`](../TOKEN-METRICS.md)：四类 token、per-accepted-delivery、A/A2/B 与发布判定，本报告的“验收后交付”分母与 `not_run` 规则沿用其口径。
- 只读代码审计（L1 实现证据）：`index.js:157-178`（`installPromptSections` 仅注入固定 prompt）、`index.js:733-751`（`apply` 只装 host extensions 与 prompt）、`src/prompts.js:32-64`（仅提示文本）、`package.json:13-23`（发布清单不含根 AGENTS/progress/handoff）；`src/session-workspace.js` 与 diagnostics 模块只读。本轮未做全仓审计。
- 目标会话证据（分项）：`cwd=/Users/yuxuan/Project/dsh-knowledge-butler` 由 `session-eefb8fb1-44fc-4098-aee2-30139ba8f05f` 的本地 projcache 核对；无 `AGENTS`/`CLAUDE`/`.cursor`/`copilot` 规则由目标目录只读扫描与用户报告；**完整会话日志未读**。

---

**报告性质声明**：本文为调研与协议建议（v3），未在本仓库执行任何实验，也未证明任何结构在本项目任务上更优；文中所有「目标插件候选功能」均未实施、未运行，验收项为 `not_run`；具体实现与目录设计见同批次第二份报告。
