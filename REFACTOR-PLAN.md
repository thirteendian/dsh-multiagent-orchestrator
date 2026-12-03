# REFACTOR-PLAN

**版本 0.4.0 · 2026-12-02。**

0.4.0 定稿三组修复：worker sandbox 为不可配置硬边界（无 Config 开关、无 false 旁路；`modelTools=false` 也不能关闭；apply 无条件安装，失败必 throw；本地 `origin=subagent` 模型/工具前 guard + 持久 `workspace-write`，root 不变，缺 policy/root、加宽模式或 escalation fail-closed；worker 外部 CLI 在 `subagents.startActivation` 服务边界按 parent origin/provider capability 封堵，覆盖任意 toolName，root/local 不受影响）、`wait_children` 完整回传所有 task 且 `delegate_many` 不设插件条数上限、根 patch + 后挂载 preset overlay + 主路径用 `ctx.reflect.store` 扫描 active `impl.value` 并 patch `pruneSession`（不是 loader；`internal/config` 覆盖未来 preset；strict/index 失败即拒绝；真实 detached store 测试；`dispose` 恢复原方法）只精确关闭工具结果 pruner。初始专业/证据面细拆不设固定数；下一波综合 worker 只建议，root 终审。本地 `npm run check` exit 0（472/472 tests），`npm pack` `42 files` / `190011 B`；真实 GUI、模型会话冒烟与 Desktop Host 升级/安装启用仍 `not_run`，不写已生效。详细证据见 [`docs/TESTING.md`](docs/TESTING.md)。

> **历史段落（superseded）**：以下 0.3.0 计划、工具草案与结论保留作历史记录，不再作为 0.4.0 的验收口径。

**历史（superseded）：版本 0.3.0 · 本地实现与终审完成 · 2026-12-01。**

本文件修订 `PLAN.md`（0.2.0）的后续方向，不改写既有验收记录。0.3.0 的四个 root-scope 工具、caller 批次、Host watchdog、可选 worktree 与持续 reviewer 均已实现；独立源码定向复审已接受，无剩余 blocking。最终 `npm run check` exit 0（412/412 tests），`npm pack --dry-run --json` exit 0（40 files / 175,186 B）。真实临时 Git fixture 已验证 worktree 的同基线、独立提交、根 cwd 不变与现场保留；真实 DSH 桌面宿主升级、安装启用与模型会话冒烟仍为 `not_run`，不能由本地或 mock 测试代替。

证据分为【DSH 源码】【官方】【社区】【设计推断】。社区经验不等于模型厂商承诺；未实测的工程设计均标注「未验证」。

---

## 0. 本轮六项结论

1. **`delegate_many` 值得保留并提前**：判断「是否委派」与判断「如何批量委派」是两件事。已经决定需要多个 worker 时，应默认一次批量派发，而不是让根逐个输出调用；但不能为了省一次调用，把本来适合根直接完成的小任务硬拆出去。
2. **`wait_children` 可以保留 structured**：复用内置 `subagent` 时没有 `output_schema` 入参；由插件自己 `startActivation` 并持有 `activation.result`，则可取得 `{ output, structured, stopReason }`。本计划选择后者，不接受「只能解析自然语言」的降级。
3. **worktree 提升为 P2 的可选并行工作流**：它有望提高多模块任务的并行吞吐，但当前 DSH 只提供 Git checkout 隔离，不提供沙箱写隔离、自动合并或完整清理；默认仍是单 checkout + 写域不相交。
4. **continuable reviewer 可行**：用一个持续 reviewer 承接同领域的小审查，可复用项目约定和既有发现；它不是零成本，也不能替代高风险任务的根终审或独立新 reviewer。
5. **Flash 1017 抗漂移不能只靠 `outputSchema`**：结构化 schema 约束最终交付形状，不保证事实正确，也不能阻止中途复读、工具循环、错误工具参数或假完成。必须配合短任务、可执行验收、Host 侧异常检测与必要时 handoff 重开。
6. **后续不做 token/价格实验**：不开发 worker token 计量，不扩展 V03/V04 token 对比，不研究 cacheWrite 主口径，也不计算单次委派的 token 盈亏。后续只做功能、质量、并行耗时与稳定性验收。

---

## 1. 固定的设计前提

- 根模型能力强、价格高且有使用上限；worker 便宜、无同类上限，但长上下文更容易漂移。
- 根优先承担：用户意图、风险分级、拆解、共享契约、集成与终审。
- worker 优先承担：大范围检索、长日志阅读、独立实现、重复审查和可结构化汇总的工作。
- 减少根输出仍优先于减少根读取；但**不再为此建立 token 成本仪表盘**。
- 质量门槛不退让：不能以减少根参与为理由降低测试、写域隔离或高风险终审标准。

### 1.1 两级委派判断

**第一级：这个任务该不该委派？**

满足至少一项才委派：

- 独立可交付、可验收，且值得携带固定上下文；
- 大范围检索、长文件/日志、重复检查等会挤占根上下文；
- 多模块可真正并行，能缩短关键路径；
- 需要独立 reviewer，或根需要保留容量做集成与高风险决策。

单文件小修、根已经掌握答案的一行确认、没有独立交付物的碎问题，不为了「多智能体」而委派。

**第二级：已经确定要派多个，怎么派？**

- 两个及以上已审定、相互独立的任务：默认 `delegate_many`。
- 一个任务：原生 `subagent`。
- 形状已知、执行中不需要根逐步决策的流水线：优先 `workflow` / `pipeline`。
- 因此，`delegate_many` 的立项理由不是「单次调用一定便宜」，而是**减少根在已确认批量任务上的重复编排，并同时启动独立工作**。

---

## 2. 工具契约修订

以下是接口草案，实施前由根冻结；本轮不创建这些工具。

### 2.1 `code_probe`：根必须亲看时的定点摘要

- 草案参数：`{ target, query?, kind: 'read'|'grep'|'glob'|'git-diff'|'outline', budgetBytes? }`。
- Host 使用 `ctx.fs` 与 `ctx.subprocess`，不绕沙箱直接使用 `node:fs`。
- 只回命中位置、必要摘录、省略数与完整结果 spill 路径；render 自设 8–16KB 上限。
- 大范围探索仍派 worker；`code_probe` 只处理根终审所需的少量证据。

### 2.2 `verify`：命令结果摘要

- 草案参数：`{ command, cwd?, timeoutMs? }`。
- 返回退出码、失败项和必要尾部日志；完整日志写 spill。
- 不以「进程结束」代替「验收通过」，也不吞掉失败退出码。

### 2.3 `delegate_many`：批量启动，不只做语法糖

草案参数：

```text
{
  tasks: [{ description, prompt, name?, cwd?, resultSchema? }],
  isolation: 'shared' | 'worktree',
  baseRef?
}
```

职责：

- 启动前检查任务契约、写域重叠、共享集成文件与并发槽；冲突项明确拒绝，不静默改写任务。
- 超限或部分启动失败时，结构化返回 `started / rejected / unscheduled` 及原因；不得把部分成功说成全部成功。
- 由插件自己调用 `startActivation`，保存每个 activation 的 `result` promise 与 batch/run id。
- 采用 **`delivery: 'caller'`**：结果由 `wait_children` 返回，不再生成一份自动 parent settlement，避免通知与工具结果双份进入根上下文。
- 默认 `shared`；只有满足 §3 门槛时才允许 `worktree`。

约束：

- `maxActiveSubagents=8` 超限会抛错而非排队，批量工具必须自己分批并保留未派发项。
- `delivery:'caller'` 不会用完成通知唤醒已结束的根回合。使用本工具后，根必须继续做独立工作或调用 `wait_children`，**不能把结束回合当作这批任务的等待机制**。
- activation result 的插件内存持有、插件重载和恢复语义尚未实测；未验证前不得宣称崩溃恢复能力。

### 2.4 `wait_children`：等待、回收和结构化返回合一

草案参数：`{ batchId, timeoutMs }`。

- 等待本批全部完成或超时；自己实现超时竞争并转发 abort signal，不能依赖 tool-timeout 释放挂住的调用。
- 返回每项的 `name / stopReason / structured / outputFallback / error`，按根预设摘要预算裁剪。
- `resultSchema` 存在时，`structured` 是一等结果；缺失或校验失败必须显式报错，不能伪造字段或默默改成散文。
- `outputFallback` 只用于无 schema 任务或错误诊断，不让根重新解析整篇 closing message。

**structured 对根判断的实际影响：**

- 有 structured：根可直接读取「改动文件、命令与退出码、风险、是否需要返工」，减少追问和自然语言解析。
- 没有 structured：不一定导致错误判断，但会增加根阅读、追问和混淆「完成声明」与「验收证据」的风险。
- 即使有 structured，也只证明交付形状合规；根仍须查看 diff、退出码和必要的原文行。

---

## 3. P2 重点：worktree 并行工作流

### 3.1 能力边界

【DSH 源码】

- `create_worktree({ name?, from? })` 从本地 commit/branch/tag 创建分支和目录，`from` 缺省为 `HEAD`；不 fetch。
- 未提交、未跟踪和 ignored 文件不会自动进入新 worktree。
- 创建成功会切换调用 Session 的有效 cwd；连续创建时必须防止嵌套，也不能让根无意停留在某个 worker 的 worktree。
- `subagent({ cwd: 绝对路径 })` 可把 worker 派到指定 checkout。
- 沙箱写边界来自 Session 记录的 workspace root，不会随 worktree cwd 自动收窄；worker 仍可能写主 checkout。**所以这里称为「Git checkout 隔离」，不是「真沙箱隔离」。**
- DSH 当前没有成套的批量创建、diff/merge/cherry-pick、验收和公开清理工具；这些属于插件编排与根集成责任。

### 3.2 适用门槛

同时满足才启用：

1. 至少两个独立模块或文件集合，写域不相交；
2. 每个任务可独立 build/test，并可形成单独 commit；
3. 根先建立干净、已提交的基线，并冻结共享集成文件；
4. 依赖安装、构建产物、测试端口和外部服务的冲突已处理；
5. 任务规模足以抵消创建、依赖准备、提交、集成和清理开销。

小改、共享 `index.js` / `package.json` / lockfile / reports 的任务，不启用。

### 3.3 标准流程（未实测）

1. **Wave 0：根冻结基线**。确认基线 commit，指定唯一集成 owner；共享集成文件只允许该 owner 修改。
2. **批量创建**：插件从同一 base commit 创建 worktree，返回 `path / branch / baseCommit`；根自己的 cwd 保持项目主 checkout。
3. **批量派发**：每个 worker 只收到自己的绝对 cwd、写域、验收命令与提交要求。
4. **worker 内验收**：在各自 worktree 安装/复用依赖、测试、查看 diff 并 commit，返回 sha 和证据。
5. **根验收**：先看 diff/stat、改动行和退出码；高风险变更仍读相关源码。
6. **固定顺序集成**：根在 main 逐个 cherry-pick；冲突即停止并交原 worker 返工，不做静默自动合并。
7. **总验收后清理**：只有接受交付且确认无未提交改动时才清理；失败 worktree 保留用于定位，不自动删除。

### 3.4 明确不承诺的能力

- **同文件不同区块并行**不是默认能力。Git 只能做行/hunk 级合并，语义冲突可能到集成后才暴露；同一文件仍坚持单 owner 或串行。
- worktree 不隔离全局 npm 缓存、固定端口、外部数据库或系统服务。
- 分支各自通过测试不等于合并后正确，根必须做集成后总验收。
- 小任务未必提速；依赖重建和集成串行段可能抵消并行收益。
- 初期限量 2–3 个并行 worktree，再依据功能稳定性调整，不以 token 实验决定数量。

---

## 4. continuable reviewer：从一次性子 agent 改为审查队列

### 4.1 新策略

- 一次性、极小且根已有充分上下文的检查：根直接做。
- 同领域、连续的小审查：交给一个命名 reviewer，通过 `send_message` 续跑。
- 实现 worker 不审查自己的工作；reviewer 与实现者分离。
- 中高风险、结果有争议、需要全新视角时：新开独立 reviewer，根保留最终裁决。

### 4.2 为什么可能划算

【DSH 源码】`send_message` 继续同一子 Session；无 resident 时可冷恢复，但会重放持久历史。收益来自复用项目约定、前次发现和审查上下文，而不是「以后调用免费」。根仍需发送目标、接收结果并做必要验收。

### 4.3 防漂移边界

每次消息仍必须包含当前审查目标、范围、验收标准和需要复核的具体 diff；不能只写「继续看看」。

出现以下任一情况就结束复用并新开：

- 切换任务域、模型路由或审查标准；
- 接近自动压缩，或已有上下文明显干扰当前任务；
- 重复结论、遗忘约束、无新证据的重复工具调用；
- 高风险终审需要独立性。

因此它是**有生命周期的 reviewer 队列**，不是永久常驻、无限累积上下文的 agent。

---

## 5. Flash 1017 漂移：证据与插件对策

### 5.1 先区分五类故障

| 现象 | 可能类别 | 首要处理 |
|---|---|---|
| 忘目标、扩大范围、修 A 改坏 B | 语义漂移/指令歧义 | 短任务、明确非目标、写域和验收契约 |
| 反复复读或同一工具调用无新证据 | 重复/循环 | Host 检测、停止当前路径、handoff 后重开 |
| 未完成却宣布完成 | 假完成/过早收尾 | 命令+退出码验收，根看 diff，结构化风险清单 |
| 思考中途截断 | 输出上限或传输问题 | 查 `max_tokens`、finish reason、重试与版本，不归因「漂移」 |
| 工具参数键错误、DSML 文本泄露 | 模型/协议/运行时交互 | 参数校验、运行时升级与针对性回归，不靠最终 schema |

### 5.2 公开证据能支持到什么程度

- 【官方】`deepseek-flash` 对应 DeepSeek-V4.1-Flash-1017；发布说明提到 agent/coding benchmark 与运行时间、输出长度改善，没有承诺消除漂移。
- 【社区】长上下文复读、工具循环和 handoff 的报告最一致；但「300k 后必然漂移」只是社区经验，不设为硬阈值。
- 【社区】1017 的个案与对照涉及先验依赖、二阶后果推演不足、收尾预算误算等；样本有限，不能当普遍定律。
- 【官方】thinking 模式不支持 temperature / presence_penalty / frequency_penalty；对 flash 的 top_p 也有特殊限制。因此不把「降低 temperature」写成抗漂移方案。
- 【设计推断】短任务、结构化交付、检查点和重开符合已观察到的故障方向，但不是经过 1017 对照实验证实的疗法。

### 5.3 插件采用的对策

1. `workflow agent(..., { schema })` 与自定义 `delegate_many` 的 `resultSchema` 用于**机器可消费的最终交付**；要求改动文件、验收命令、退出码、风险与未完成项。
2. 完成标准写成可执行条件，不写「尽量完善」「确保一切正常」。
3. worker 返回「注意到但未处理的风险」，根对静默扩大写域、缺验收和假完成显式报错。
4. Host 侧识别完全重复的工具调用、低熵复读和长时间无状态推进；先记录，再引导 handoff，不自动杀死长 build。
5. 到达里程碑、换任务域或出现上述异常时，新 worker 只接收精简 handoff，而非继续堆积整个上下文。
6. 优先评估已有 repeat-guard / loop-guard 的兼容性，不重复造模型专用检测器；未安装、未验证前不声称已有此能力。

**最终判断：保留 `outputSchema`，但把它从「抗漂移方案」改称为「交付契约与防假完成的一部分」。**

---

## 6. 分阶段实施顺序

### P0｜策略与 presetting

- 根提示词加入两级委派判断、批量派发、写域责任与 reviewer 复用边界。
- 原生子 agent 的纯等待仍使用一次 `wait_agent(timeout_ms=600000)`；自定义 caller 批次使用 `wait_children`，两套语义不混用。
- 形状已知的 fan-out 优先 workflow；需中途观察时后台运行并处理异常项。
- ROOT_PROMPT 维持 1500 字符预算；低频模板放 `skills/delegation/SKILL.md`。

### P1｜核心工具

- `code_probe`、`verify`。
- `delegate_many`、`wait_children`，先只支持 `shared`，打通 structured 与 caller 返回语义。
- 所有工具自设 render 上限、错误状态和 signal/timeout 处理。

### P2｜并行加速与复用

- `delegate_many` 增加 opt-in `worktree` isolation 和内部 worktree 管理；不绕过沙箱，不自动合并或删除。
- continuable reviewer 队列；按里程碑/域/异常重开。

### P3｜稳定性

- Host watchdog：默认只记录，显式 `notify` 才打扰根，不自动 interrupt。
- 重复/循环检测与 handoff；优先复用成熟 companion 能力。

---

## 7. 后续验收（不做 token 实验）

只做以下类型的验证：

1. **单元/契约测试**：prompt 预算、工具注册、写域预检、部分失败、超时、退出码和 render 上限。
2. **structured 测试**：schema 成功、缺字段、校验失败、无 schema fallback；同一结果不得通过 caller 与 parent 双份回传。
3. **续跑测试**：reviewer 能接续同一任务；重开后不依赖旧隐式上下文；实现者不能成为自己的独立 reviewer。
4. **worktree 功能测试**：根 cwd 不变、worker cwd 正确、基线一致、依赖准备明确、重叠写域拒绝、同文件任务拒绝、冲突停止、失败现场保留。
5. **集成质量**：每个 worktree 独立验收，main 集成后再全量验收；任何冲突或失败不得标记完成。
6. **并行效率**：只观察 wall-clock、关键路径和人工介入次数；不采集 token、价格或「单次委派 token 盈亏」。
7. **漂移故障注入**：用合成重复工具调用/低熵事件测试 Host 检测和 handoff，不做模型 token 对照实验。

---

## 8. 工程影响面（实施时）

| 位置 | 预期改动 |
|---|---|
| `index.js` | 增加 tools 注入、真实工具数 diagnostics、生命周期清理 |
| `src/prompts.js` | 两级委派、等待语义、写域与 reviewer 规则 |
| `src/tools/` | code_probe / verify / delegate_many / wait_children |
| `src/worktrees.js` | 批量创建、状态登记、路径与基线校验；不自动合并/删除 |
| `src/reviewers.js` | 命名 reviewer 路由与重开条件 |
| `src/watchdog.js` | Host 状态表、日志、可选 notify |
| `skills/delegation/SKILL.md` | workflow、worktree 和结构化交付模板 |
| `test/` | 上述功能与故障注入测试 |

具体文件边界在实施前另列写域；本计划没有授权修改这些源码。

---

## 9. 风险登记

1. **worktree 假安全感**：checkout 隔离不等于权限隔离；写域纪律和根集成仍不可省。
2. **集成成为新瓶颈**：并行只缩短 worker 段，cherry-pick、冲突与总验收仍由根串行完成。
3. **caller 等待误用**：根若结束回合，不会收到该批自动完成通知；提示词和工具描述必须明确。
4. **activation 生命周期**：插件重载后的 result promise、恢复和清理未验证。
5. **reviewer 累积漂移**：复用越久越需要显式当前契约和阶段性重开。
6. **schema 假保证**：字段齐全不代表内容真实，验收仍看可观察证据。
7. **工具结果反噬**：没有体积预算，摘要工具会变成新的根上下文黑洞。
8. **watchdog 假阳性**：长 build/等待可能无 seq 推进；默认只 log，不自动杀。

---

## 10. 本轮建议的默认决策

- 已确认的多 worker 批量任务：默认 `delegate_many`；单个小任务不为了摊薄工具调用而拆。
- `delegate_many + wait_children` 使用 caller delivery 并保留 structured；通知只走一条路径。
- worktree 作为 P2 的 opt-in 大任务加速能力，不设为默认，不承诺同文件并行或沙箱隔离。
- 一个持续 reviewer 承接同领域小审查；高风险和有争议任务仍新开独立 reviewer并由根终审。
- `outputSchema` 保留，但与短任务、可执行验收、异常检测和 handoff 组合使用。
- 永久取消本插件后续 token 计量与价格对比实验；V03 仅作历史记录，不再扩展。

## 参考资料

- 官方模型与价格：[DeepSeek Pricing](https://api-docs.deepseek.com/quick_start/pricing/)
- 官方发布说明：[DeepSeek-V4.1-Flash-1017](https://api-docs.deepseek.com/news/news261017/)
- 官方思考模式：[Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)
- DSH 社区：[DSML 输出问题 #10100](https://github.com/deepseek-ai/deepseek-harness/discussions/10100)、[快照堆积与复读 #1802](https://github.com/deepseek-ai/deepseek-harness/discussions/1802)
- 社区个案：[karminski 1017 POV 对照](https://github.com/karminski/deepseek-v4.1-flash-1017-issue-pov)
- 截断反例：[Windmill PR #11282](https://github.com/windmill-labs/windmill/pull/11282)
- 社区工具线索：[repeat-guard](https://www.npmjs.com/package/dsh-repeat-guard)、[loop-guard README](https://unpkg.com/@mrweicodes/dsh-loop-guard@1.0.12/README.md)
