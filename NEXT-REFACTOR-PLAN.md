# NEXT-REFACTOR-PLAN

目标版本：`0.5.0`
基线版本：`0.4.0` 当前工作树（含未提交改动）
状态：根已审定，待实施；**不是已实现、已验收或已生效**
编写日期：2026-12-02
适用对象：后续实现者、独立 verifier、根 Agent

本文件只描述下一版怎么做、做到什么算完成。文件存在不等于功能完成；计划写完也不等于交付完成。真实 Desktop、真实模型会话与完整 `mountPreset` 在真正执行前一律写 `not_run`，不得用本地测试或模拟结果替代。

## 0. 目标、边界与阅读方式

### 0.1 目标

0.5.0 的目标不是增加更多“智能体概念”，而是把 0.4.0 已经存在的编排能力变成可执行、可验收、可恢复的工作制度，并修掉几处会导致错误路径和错误验收的工程问题。具体包含：

1. 上下文纪律：不做运行时压缩，不用裁剪工具输出或自动摘要换短期省钱；保留原始工件与证据，按需读取，在阶段边界做 handoff 而不是在运行中改写上下文。
2. 文档纪律：大任务有 `plan.md` 和 `progress.md`；仓库有稳定的 `AGENTS.md`；重复流程进入可懒加载的 skill；文档有 owner、写域、更新时机和过期规则。
3. 主动 handoff：接近用户设定阈值、反复压缩、阶段切换或预算耗尽时，写完整 `handoff.md`；新会话先读工件再读 handoff。插件不创建根 Session，也不宣称自动 handoff 成功。
4. 跑偏恢复：发现目标偏移、越域、无新证据重复或验收持续失败时停止当前线；从跑偏前的可信检查点用 Harness 原生分叉重开；旧会话保留为只读证据；不原地改历史掩盖。
5. 拓扑与权限：按任务选择单 agent、主 + 专项 worker、pipeline、fan-out/fan-in、独立 verifier/对抗裁判；只有 Host 具备 ready→notify→claim 时才考虑事件驱动/黑板；不做无中心自由群聊；实现、综合、验证、对抗评审权限分离；同一 artifact 单写者。
6. 工程修复：`code_probe` / `verify` 按 `exec.agent` 的 Session `workingDirectory` 解析绝对路径，不回落 Host 进程 cwd；目录 read 有明确行为；增加 Host cwd 与 Session cwd 不同的真实集成测试；收紧 `delegate_many` / `wait_children` / `writeScope` / read-only / 等待语义。
7. 验收治理：实现和 review 完成后冻结 baseline/diff 与验收资产；独立 verifier 只读跑 `verify`；验收期间任何源码、测试或验收脚本变化使本轮作废；实现者不能独立修改公共验收入口；worktree 只是 checkout 隔离，不是权限边界。
8. 分阶段实施：P0 先修 cwd，并建立验收冻结机制与权限边界；P1 做文档、拓扑和 `delegate_many` 真实覆盖，P2 做诊断和技能沉淀；每阶段都有改动范围、接口影响、回滚和可观察验收。

### 0.2 要求覆盖映射

| 用户要求 | 本计划章节 |
| --- | --- |
| A 上下文策略 | §3 |
| B 文档与提示词 | §4 |
| C 主动 handoff | §5 |
| D 跑偏恢复 | §6 |
| E 多智能体拓扑 | §7 |
| F 已知工程修复 | §8，尤其 §8.1–§8.6 |
| G 验收治理 | §8.6、§9 P0-B、§10、§11 |
| H 分阶段实施 | §9 |
| I 非目标 | §1 |
| 完成定义 | §13 |

### 0.3 阅读顺序

实现者先读 §1、§2、§13，再按 §9 的阶段进入；每个阶段开始前读对应工程模块和验收矩阵行。verifier 只读 §8.6、§10、§11 和冻结 manifest，不读实现者的口头解释作为验收依据。

## 1. 非目标

以下事项在 0.5.0 明确不做。除非用户另行给出明确需求和授权，不得用“顺手优化”扩大范围。

1. 不做 token、价格、缓存命中率实验；不建立 worker token 计量、成本对比或“省了多少钱”的结论。0.5.0 的验收只做功能、质量、稳定性、权限与可观察路径。
2. 不做自动重试、自动根轮换、自动切换模型或自动重开根会话。
3. 不新建黑板数据库、消息总线或持久化事件表；只有 Host 明确提供 ready→notify→claim 能力且用户明确要求时，才另行立项。
4. 不自动安装、启用、升级或卸载任何插件；不自动修改用户 profile、模型路由、记忆或长期设置。
5. 不自动改用户记忆；不从运行中的对话自动提炼并写入长期记忆。需要沉淀时走用户确认的笔记/文档流程。
6. 不把 `plan.md` 写完、工具注册完或本地测试通过当成交付完成；完成定义见 §13。
7. 不实现运行时上下文压缩，不在运行中裁剪工具输出，不自动注入摘要来节省上下文；不推荐或依赖 `billion-context`、`dsh-ops` 及同类动态压缩插件。
8. 不重写、篡改或删除旧会话历史来“修正”跑偏；不使用 `dsh-chat-rewind` 作为本方案的依赖。
9. 不把 worktree 当作权限隔离或安全边界；不承诺同文件并行写、自动合并、自动清理或崩溃恢复。
10. 不修改公共验收入口、测试标准或验收脚本让本轮“通过”；验收资产只能在验收前冻结，不能在验收中放宽。

## 2. 基线证据

### 2.1 版本与工作树

- `package.json` 当前版本：`0.4.0`，包名 `@local/dsh-multiagent-orchestrator`。
- 当前工作树不是干净提交：本文件创建前的 `git status --short` 显示 15 个已跟踪文件被修改，另有 4 个未跟踪文件；本文件创建后多出 `NEXT-REFACTOR-PLAN.md`，它属于计划产物，不进入实现基线：

```text
 M CHANGELOG.md
 M README.md
 M REFACTOR-PLAN.md
 M cordis.patch.yml
 M docs/COMPAT.md
 M docs/TESTING.md
 M index.js
 M package.json
 M skills/delegation/SKILL.md
 M src/prompts.js
 M src/tools/delegation.js
 M test/delegation.test.js
 M test/host-core.test.js
 M test/package.test.js
 M test/prompts.test.js
?? src/preset-compaction-overlay.js
?? src/worker-sandbox.js
?? test/preset-compaction-overlay.test.js
?? test/worker-sandbox.test.js
```

这些改动就是 0.5.0 的基线，不等于已经验收。P0-B 冻结时必须记录 commit（或未提交 diff 的哈希）和未跟踪文件内容哈希；不能只写“当前工作树”。

### 2.2 本次计划编写时实际执行的检查

- `npm test`：exit code 0，`tests 472`、`pass 472`、`fail 0`、`cancelled 0`、`skipped 0`、`todo 0`，耗时约 7.5 秒（2026-12-02）。
- 本次**没有**重跑 `npm run check`。历史 `CHANGELOG.md` 记录 0.4.0 的 `npm run check` 为 472/472，但历史记录不替代 0.5.0 的新检查。
- 本次没有执行真实 Desktop 重载、真实模型会话或 `mountPreset`；这些全部是 `not_run`。
- 本次没有执行 token/价格实验，也不应执行。

### 2.3 现有实现事实（计划依据）

以下事实来自当前工作树，不是推测：

1. `src/tools/probe-verify.js` 的 `resolveCwd` 当前使用：

```text
const path = requested ?? deps.cwd ?? '.'
```

   然后调用 `fs.resolve(path, { cwd: deps.cwd })`。`index.js` 注册 probe/verify 时传入 `tools`、`fs`、`subprocess`、`logger`，没有把 Session `workingDirectory` 传给 `deps.cwd`。`executeVerify` 和 `code_probe` 的 git-diff 分支都会走到这个默认 `.`。现有测试 `test/probe-verify.test.js` 通过 `deps.cwd` 固定为 `/w`，没有覆盖 Host 进程 cwd 与 Session cwd 不同的情况。
2. `code_probe` 的 `read` / `outline` 遇到目录时，当前返回 `found: true`，文本是“is a directory; use kind "grep" or "glob" for directories”。这比静默读空好，但还不是一个可验收的目录读取契约，也没有对应测试。
3. `test/host-core.test.js` 只覆盖了 worktree 的 repoRoot 解析：`resolveAgentRepoRoot` 优先 `workingDirectory.get(session)`，再回退 `session.header.cwd`；该测试还断言 `index.js` 不出现 `process.cwd()`。它没有覆盖 `code_probe` / `verify` 的实际 `exec.agent` 路径。
4. `src/tools/delegation.js` 中 worktree 的 repoRoot 还有一个 `process.cwd()` 兜底；生产路径通过 `repoRoot: () => resolveAgentRepoRoot(agent, agentCtx)` 注入，所以正常不会走到，但这个兜底本身与“不能回落 Host cwd”的原则不一致，P0-A 一并审计。
5. `delegate_many` 的描述写“two or more independent subagent tasks”，但参数校验只要求 `tasks` 非空；现有测试也接受单任务批次。0.5.0 需要明确这是兼容路径还是硬拒绝。
6. `writeScope` 当前可选；显式 `[]` 会被 `validateWriteScope` 拒绝（要求非空数组）；shared 模式只对写域做重叠检查，没有 read-only 的专门提示或语义。
7. `wait_children` 的实现和现有测试已经覆盖：超过 12 个任务不切片、无插件截断、部分启动失败保留成功任务、超时后再次等待可回收结果。0.5.0 要做的是补齐真实路径覆盖和边界文档，不是重新发明。
8. `src/prompts.js` 已写明原生 subagent 只剩等待时结束回合，自定义 caller 批次只能继续独立工作或 `wait_children`，不能结束回合等通知；0.5.0 保留这个区分并补测试。
9. `src/preset-compaction-overlay.js` 只禁用 `tool-result-pruner`（`PRUNER_ID = 'tool-result-pruner'`，`PRUNER_NAME = '@deepseek-ai/dsh-compaction-tool-result-pruner'`），并声明保留其它 row、字段和顺序。它不是一个通用压缩器。
10. 仓库当前没有 `AGENTS.md`、`progress.md`；根目录存在历史 `PLAN.md`（0.2.0）。macOS 大小写不敏感，`plan.md` 可能和 `PLAN.md` 落到同一个文件；0.5.0 建立文档协议时必须显式处理，不能假设两个文件名可以共存。

## 3. 上下文策略（要求 A）

### 3.1 固定决策

0.5.0 不实现、不推荐、不依赖任何运行时上下文压缩插件。明确点名并拒绝以下方向：

- `billion-context`；
- `dsh-ops`；
- 任何同类的动态上下文压缩、自动摘要注入、工具结果裁剪、对话中途重写上下文的插件。

“不推荐”不是措辞问题：实现者不得在 `index.js`、`package.json`、`cordis.patch.yml`、prompt 或 skill 里新增对上述插件的依赖、默认启用或安装建议；也不得把它们包装成“可选优化”绕过本计划。

### 3.2 禁止的运行时行为

运行中禁止：

1. 主动压缩当前上下文；
2. 裁剪工具输出后只把摘要交给模型；
3. 自动生成摘要并注入后续轮次；
4. 为了省 token 丢弃原始日志、diff、测试输出或 worker 交付；
5. 在任务未结束时把“压缩后版本”当作事实来源。

理由不是“压缩一定错误”，而是当前场景下信息损失会直接导致错误判断和返工：根看不到完整失败尾部、看不到被裁掉的冲突证据、看不到 worker 的完整风险列表，最后会用更多轮次补证据，反而更贵。原始工件和证据必须保留：完整日志放 spill 文件并在结果里给路径；diff、测试输出、验收命令、失败退出码、worker 原文都保留在文件或原 Session 中。摘要只能做索引，不能替代原文。

### 3.3 必须区分的两件事

必须同时写清楚，不能虚假保证：

- **本插件禁用 `tool-result-pruner`**：0.4.0 的 `preset-compaction-overlay` 精确地把 `tool-result-pruner` 这一行设为 `disabled: true`，并中和已经挂载的那个 service 实例；它保留其它 row、字段和顺序。启动时如果发现可见 pruner 无法中和，当前实现会拒绝启动，而不是假装安全。
- **“所有压缩均不存在”是假的**：Host 仍可能有其它 compaction、截断、输出上限、preset 行为或未来版本新增的压缩；本插件无法证明全部不存在。完整 `mountPreset` 场景尚未在真实 Desktop 验收，`not_run`。

因此，0.5.0 的准确说法是：“本插件只做 `tool-result-pruner` 的精确关闭，不实现运行时压缩；其它 Host 压缩行为未知或未验证，必须如实报告，不能承诺不存在。”

### 3.4 允许的“晚压缩”

允许的晚压缩只发生在用户或阶段边界，且不改变当前运行上下文：

- 阶段结束、用户明确要求整理、写 `handoff.md`、生成周报/复盘时，可以写摘要文档；
- 摘要文档必须带原文路径、命令、退出码和未决项，不能替代原文；
- 不把摘要自动注入下一轮；下一轮按需读取；
- 运行中如果上下文接近阈值，正确动作是 handoff + 新会话，不是压缩后继续。

### 3.5 工程约束

1. 稳定先验：把长期不变的规则放在 `AGENTS.md`、`src/prompts.js` 的稳定段和 skill 索引里；不放时间戳、任务 ID、动态状态。
2. JIT 按需读取：根和 worker 先读索引、标题、diff、失败尾部；需要原文时用 `code_probe` 定点读取，或让 worker 读取并回报路径。不要每轮把大文档整篇注入。
3. 证据保留：`code_probe` 的 `spillPath`、`verify` 的 `stdoutSpillPath` / `stderrSpillPath`、测试日志、worker 完整结果必须可追溯；没有 spill 时要显式说“完整结果不可得”，不能假装摘要就是全部。
4. 不新增压缩实现：0.5.0 的代码改动中不得出现新的摘要器、裁剪器、上下文重写器或自动注入器。`preset-compaction-overlay` 只作为已有 pruner 的精确修复维护，不扩展成通用压缩框架。
5. 外部压缩插件检测：如果用户环境已装 `billion-context`、`dsh-ops` 或同类插件，诊断可以报告“检测到外部压缩插件”，但不得自动接管、自动禁用或宣称本插件能保证其行为；是否需要卸载由用户决定。

## 4. 文档与提示词协议（要求 B）

### 4.1 文档清单、owner、写域和更新时机

| 文件 | owner | 写域 | 何时创建/更新 | 禁止内容 |
| --- | --- | --- | --- | --- |
| `plan.md` | 根 | 根独占写；worker 只读 | 大任务开始；波次、范围、验收、基线变化时 | 流水账、未验证完成声明、动态心跳 |
| `progress.md` | 根 | 根独占写；worker 通过消息回报 | 每个可验收状态变化；失败、阻塞、下一步变化时 | 逐轮过程日志、复制粘贴大段输出 |
| `AGENTS.md` | 仓库 owner / tech lead | 稳定事实 owner | 命令、边界、稳定不变量、文档索引变化时 | 当前任务状态、日期、进度、临时决定 |
| `handoff.md` | 根 | 根独占写 | §5 触发条件满足时 | 只写“已完成”、没有证据指针 |
| `skills/<name>/SKILL.md` | 该领域 owner | 领域 owner | 同类流程重复出现、步骤稳定、需要懒加载时 | 动态任务表、密钥、一次性日志 |

`plan.md` 必须包含：目标、非目标、拆解、波次/依赖、验收命令或可观察条件、基线（commit/diff/测试）、关键决策与未决问题。大任务没有 `plan.md` 不允许进入实现阶段；可以先用 `docs/plans/<task>/plan.md`，但根必须在 `AGENTS.md` 的文档索引里给出唯一入口。

`progress.md` 只记录已验证状态、证据指针、失败、下一步。状态词固定为：

```text
not_started | in_progress | verified | blocked | not_run
```

只有带证据指针（命令、退出码、测试名、日志路径、diff 路径）的项才能写 `verified`。实现完成但未验收，只能写 `in_progress` 或 `not_run`。失败要保留失败测试名和尾部日志路径，不写“应该没问题”。

### 4.2 `AGENTS.md` 的稳定内容

`AGENTS.md` 写长期不变的事实，建议不超过 120 行，必须包含：

- 仓库/项目的一句话目标和不变量；
- 安装、构建、测试、检查命令；
- 写域和禁止修改的公共入口；
- 文档索引（`plan.md`、`progress.md`、`docs/`、skills）；
- 已知限制和 `not_run` 口径；
- 需要 root 决策的边界（权限、发布、真实 Host）。

禁止写：当前进度、今天的日期、当前分支、当前任务负责人、临时 TODO、token 统计、模型会话 ID。`AGENTS.md` 不自动整篇注入每轮；只在会话开始或需要时读取，任务 brief 只引用路径。

### 4.3 提示词规则

1. 稳定层（`src/prompts.js` 的 root/worker 固定段）只放长期规则；动态任务契约放在委派消息里。
2. 提示词要足够明确，但避免无意义重复：同一约束不在 root prompt、worker prompt、skill、plan 里各写一遍还互相矛盾；重复时指定唯一权威位置。
3. 纯文本或少量 bullets；不用装饰性符号堆砌；不把大段 schema、日志、文件内容塞进 prompt。
4. 新增长规则优先放 skill（懒加载），不直接膨胀稳定 prompt。现有字符预算由 `test/prompts.test.js` 约束；若必须调整预算，需在 P1-A 明确记录原因和旧/新值，不能静默放宽。
5. 不自动把 `plan.md`、`progress.md`、`AGENTS.md`、handoff 全文注入每轮；只给索引和按需读取路径。
6. 委派 brief 至少包含：目标、输入路径与已知决定、写范围或 read-only 声明、非目标、验收命令/可观察条件、停止条件、返回格式；时间或步骤预算按现有 worker 约定执行。

### 4.4 新鲜度与过期规则

- 基线（commit 或未提交 diff 哈希）变化，`plan.md` 立即过期；在重新计划前不得继续按旧波次实现。
- 验收命令、测试资产、公共入口变化，`progress.md` 中相关 `verified` 立即降为 `not_run`，必须重新验收。
- 同一 `progress.md` 超过一个阶段未更新，或出现与当前 diff 不一致的证据路径，视为过期；根必须先核对再继续。
- `AGENTS.md` 只在不变量或命令真的变化时更新；不能用它记录进度。
- skill 过期：流程步骤与实际命令不一致时，先修 skill 再执行，不能“照着旧 skill 试一下”。

## 5. 主动 handoff（要求 C）

### 5.1 触发条件

满足任一条件即写完整 `handoff.md`，不等到上下文崩掉：

1. 上下文用量接近用户设定阈值。示例：用户配置约 `500k` tokens；0.5.0 提议配置键 `handoffAtTokens`，默认 `500000`，但阈值必须用户可改。用量不可得时，不假装精确，改用轮次/步骤预算、阶段结束或用户手动信号。
2. 发生反复压缩（同一会话 2 次及以上），或 Host 报告上下文压力/截断。
3. 阶段切换：P0→P1、实现→验收、验收→发布等边界。
4. 预算耗尽：步骤、时间、工具调用或用户给定预算用完。
5. 检测到跑偏、越域、无新证据重复、验收持续失败，准备重开会话。
6. 用户明确要求 handoff。

### 5.2 `handoff.md` 必填内容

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

要求：

- 不写“已完成”而没有证据；每个已验收项必须有命令/退出码/路径。
- 失败和未决不能省略；被排除的方向要保留，防止新会话重复踩坑。
- `handoff.md` 是索引和交接，不替代原始工件；原始日志、diff、测试输出保留。
- 写完后先自检字段完整性，再由根决定是否开新会话。

### 5.3 新会话读取顺序

新会话/新根必须先读：

1. `AGENTS.md`（稳定命令、边界、文档索引）；
2. `plan.md`（目标、非目标、波次、验收、基线）；
3. `progress.md`（已验证/失败/下一步）；
4. `handoff.md`（交接摘要、未决、排除方向）；
5. 再按 handoff 的工件路径读原始证据。

读完先核对基线（commit/diff/测试命令）是否与 handoff 一致；不一致就停止并回报 `BLOCKED`，不能在过期基线上继续。新会话不得直接编辑旧会话留下的未验证改动；先确认归属和 diff。

### 5.4 插件边界

- 0.5.0 的插件可以检测阈值、报告上下文压力、生成 handoff 模板或诊断提示；**不能擅自创建根 Session，不能自动切换根，不能宣称“已自动 handoff 成功”**。
- 是否开新会话由根或用户决定；创建新会话是 Host/用户动作，不是插件副作用。
- 如果未来做 handoff 草稿，必须标 `draft`、要求用户确认，且不得把草稿当作已保存或已交接。
- 没有真实 Desktop 验证前，handoff 的自动检测和模板生成都只能写 `not_run`，不能写成已生效。

## 6. 跑偏恢复（要求 D）

### 6.1 检测信号

以下任一信号出现，停止当前线，不在脏上下文里继续“纠正”：

- 目标偏移：实现内容与 `plan.md` 的目标/非目标不一致，或根开始替用户改需求。
- 越域：写了 `writeScope` 之外的文件、改了共享接口/公共入口、改了验收脚本/测试标准。
- 无新证据重复：同一测试、同一命令、同一假设重复两轮以上，没有新输出或新信息。
- 验收持续失败：同一验收项连续两轮失败，且没有本质不同的修正方案。
- 假完成：声称完成但没有退出码、diff、测试名或可观察条件。
- 上下文污染：旧结论与新证据冲突，且无法在当前会话内可靠区分。

### 6.2 停止与检查点

1. 立即停止编辑，保留当前 dirty diff 和工作树，不清理、不 `reset --hard`、不 `checkout --` 覆盖。
2. 在 `progress.md`/临时记录中写：失败项、失败命令、退出码、最后可信状态、疑似跑偏点。
3. 找到最后可信检查点：最后一个 `verified` 的 commit/diff/测试证据；优先用 commit SHA、测试日志、验收 manifest 定位。
4. 判断跑偏前的时间点：是某一轮 brief 歧义、某个写域越界、还是某个错误基线；记录到 handoff。
5. 旧会话保留为只读证据：不删除、不改写历史、不把旧结论“编辑成正确”。

### 6.3 用 Harness 原生分叉重开

- 使用 Harness 原生的 Session 分叉能力，从跑偏前的可信检查点创建新会话；不要用 `dsh-chat-rewind` 作为方案依赖。
- 新会话提示必须明确写：跑偏点、错误假设、纠正约束、非目标、验收命令、最后可信基线。
- 新会话先读 `AGENTS.md`、`plan.md`、`progress.md`、`handoff.md` 和原始证据，再改动。
- 如果 Host 没有可用的原生分叉能力，标记 `BLOCKED`，由用户决定手动新会话；不得假装已自动恢复。

### 6.4 工作区恢复

- 优先使用 checkpoint、独立 worktree、受控反向 diff；恢复前备份当前 dirty 状态（例如生成 patch 或复制到临时目录，并在 handoff 记录路径）。
- 破坏性回滚（`git reset --hard`、`git checkout --`、删除未跟踪文件、重建分支）必须得到用户显式授权；不得自动执行。
- worktree 只隔离 checkout，不是权限边界；恢复时仍要确认 worker sandbox 和写域。
- 不通过重写历史来掩盖跑偏；保留旧会话和旧 diff 作为证据。

### 6.5 恢复验收

新会话完成修正后必须：

1. 重新确认基线与 handoff 一致；
2. 重跑失败项和受影响测试；
3. 更新 `progress.md` 的证据指针；
4. 由独立 verifier 按冻结资产验收；
5. 在 handoff/复盘中写根因和防止再发的规则，而不是只写“已修复”。

## 7. 多智能体拓扑与角色权限（要求 E）

### 7.1 拓扑选择

| 拓扑 | 适用 | 不适用 | 交付/验收 |
| --- | --- | --- | --- |
| 单 agent | 单文件小修、根已掌握答案、没有独立交付物 | 需要大范围检索、独立实现、独立验证 | 根直接交付并给证据 |
| 主 + 专项 worker | 一个根保留意图/风险/共享接口，专项 worker 做独立实现或取证 | 任务不可拆、写域冲突、根无法整合 | 每个 worker 一个交付；根集成和终审 |
| pipeline | 形状已知、阶段有依赖、中途不需要根逐步决策 | 需求仍在探索、阶段间强交互 | 每阶段有输入/输出/验收；失败保留阶段产物 |
| fan-out / fan-in 综合 | 多专业/多证据面并行，最后需要合并判断 | 结果互相依赖、无法并行取证 | 第一波专项完整收割，第二波综合只建议，根终审 |
| 独立 verifier / 对抗裁判 | 中高风险、验收争议、需要独立只读复核 | 低风险小改、没有可执行验收 | verifier 只读跑冻结验收；裁判给结论，不改源码 |
| 事件驱动 / 黑板 | 仅当 Host 明确提供 ready→notify→claim，且任务确实需要异步领取 | Host 无此能力、团队规模小、中心协调足够 | 事件和 claim 记录可审计；否则不实现 |

当前 0.4.0 的能力检测中没有 ready→notify→claim 的服务证据；0.5.0 不新建黑板 DB，也不做无中心自由群聊。没有该能力时，用根协调的批次/队列，不假装有事件总线。

### 7.2 角色与权限分离

| 角色 | 可以做 | 不可以做 |
| --- | --- | --- |
| 根 | 用户意图、风险分级、共享接口/契约、拆解、波次、集成、最终裁决与答复 | 把最终验收外包给实现者；用综合 worker 代替自己裁决 |
| 实现 worker | 在授权写域内实现、跑局部测试、提交证据 | 改共享接口/公共验收脚本；审自己的变更并宣布通过；越域 |
| 综合 worker | 汇总多专项结论、比较取舍、列冲突、给建议 | 做最终裁决；改源码；把建议写成已验收 |
| verifier | 只读检查冻结 baseline/diff/验收资产，跑 `verify`，报告失败 | 改源码/测试/验收脚本；在验收中放宽标准；提权 |
| 对抗评审 | 独立找反例、边界、失败路径、权限漏洞 | 直接改实现；用“看起来没问题”代替证据 |
| continuable reviewer | 同域、低/中风险的小审查，复用上下文和既有发现 | 高风险/争议自审；跨域强行复用；替代独立 verifier |
| fresh reviewer | 高风险、争议、换域、实现者自审被拒时新开 | 与实现者共享未公开的结论而失去独立性 |
| prompt steward（可选） | 只读分析跑偏原因、生成纯文本 brief、建议分叉点 | 不写代码/文档/配置；不直接启动会话；不代替根终审 |

权限规则：

1. 实现、综合、验证、对抗评审权限分离；同一 artifact 只有一个写者。只读任务可以共享证据文件，读取重叠不是错误。
2. 同一 artifact 的多写者必须串行或交同一 worker；worktree 不改变这一点。
3. 同域低/中风险小审查可用 continuable reviewer；高风险、争议、换域、发现漂移时用 fresh 独立 reviewer。
4. 综合 worker 只建议；根保留最终裁决，可以全部、部分或不采纳。
5. 实现者不能审自己的变更；`implementer: "self"` 继续拒绝。
6. 根不把“worker 已交付”写成“已验收”；验收看退出码、diff、测试名和可观察条件。
7. prompt steward 是可选的只读提示词角色，不是另一个根；无写权限、无工具副作用，是否采纳提示词和是否分叉由根/用户决定。

### 7.3 选择规则

- 先判是否委派，再判单 worker/多 worker；不按固定 Agent 数凑人头。
- 两个及以上已审定、相互独立的任务：优先 `delegate_many`；一个任务：原生 `subagent` 或根直接做；形状已知的 fan-out：优先 `workflow` / pipeline。
- 写任务按写域拆分；只读任务按证据面拆分，可以重叠。
- 至少一个写域 worker 实现；不要只派 reviewer 然后根自己实现。
- 不为“多智能体”把一个小任务硬拆；无独立交付物、无独立证据面时不 fan-out。
- 需要跨专项合并/仲裁时，先完整收割第一波，再派综合 worker；不能边跑边综合。

## 8. 工程改造（按模块）

### 8.1 `code_probe` / `verify` 的 Session cwd（P0-A）

**问题证据**

- `src/tools/probe-verify.js` 的 `resolveCwd`：`requested ?? deps.cwd ?? '.'`，再用 `fs.resolve(path, { cwd: deps.cwd })`。注册处没有传 Session cwd；`executeVerify` 和 `code_probe` 的 git-diff 都走这个默认 `.`。
- 现有测试通过 `deps.cwd = '/w'` 注入，不证明真实 Host 中 `exec.agent` 的 Session workspace 被使用。
- `test/host-core.test.js` 的 cwd 测试只覆盖 `resolveAgentRepoRoot`，没有覆盖 probe/verify。

**目标行为**

1. 新增一个共享解析器（建议 `src/session-workspace.js`，或从 `index.js` 导出可测试函数）：
   - 输入 `agent`、`agentCtx`；
   - 优先 `agentCtx.get('workingDirectory').get(agent.session)`；
   - 回退 `agent.session.header.cwd`；
   - 都没有时返回空，并让工具显式报 `WORKSPACE_UNKNOWN`，**绝不回退 `process.cwd()`**。
2. `code_probe`/`verify` 在 `execute` 内从 `exec.agent` 取 Session workspace，再解析：
   - `args.cwd` 为绝对路径：直接使用；
   - 相对路径：以 Session workspace 为基准解析；
   - 未提供 cwd：使用 Session workspace；
   - 解析结果必须是绝对 process path。
3. `code_probe` 的 `read`/`outline`/`grep`/`glob` 目标路径同样以 Session workspace 为基准；`git-diff` 的进程 cwd 用 Session workspace 或解析后的目标目录。
4. `deps.cwd` 只保留为测试注入或内部显式覆盖，不作为生产默认；生产路径不得出现 `process.cwd()` 兜底。
5. 同批审计 `src/tools/delegation.js` 的 worktree repoRoot 兜底：生产必须有 `repoRoot`；未知时显式报错，不落 Host cwd。

**目录 read 的明确行为**

`code_probe` 的 `read` 遇到目录时，0.5.0 定义为：返回该目录的**一层**有界列表（名称 + 类型，排序，最多 N 条，N 建议 200），并带 `truncated`、`scannedFiles` 或等价字段；不递归、不把目录当文件读、不静默返回空。若 Host 的 `fs.listDir` 不可用，返回显式错误状态，不猜测。`outline` 仍只接受文件；目录应提示使用 `read` 或 `grep`/`glob`。该行为要有测试和文档，不再停留在“is a directory”这一句。

**测试**

- 单元测试：`test/probe-verify.test.js` 增加目录 read、无 Session workspace、绝对/相对 cwd。
- 集成测试：新增 `test/probe-verify.integration.test.js`（或扩展 `test/host-core.test.js`），构造 Host 进程 cwd 与 Session workspace 不同的临时目录：
  - Session workspace 放 `a.txt`，Host cwd 放同名不同内容文件；
  - `verify` 执行 `pwd`，断言输出是 Session workspace，不是 Host cwd；
  - `code_probe` 读相对路径，断言读到 Session workspace 内容；
  - `code_probe` 目录 read 断言一层列表，而不是错误文案；
  - 模拟无 `workingDirectory` 且无 `header.cwd`，断言显式 `WORKSPACE_UNKNOWN`。
- 命令：`node --test test/probe-verify.test.js test/probe-verify.integration.test.js test/host-core.test.js`。

**接口影响**

- 工具入参不变；错误状态新增 `WORKSPACE_UNKNOWN`（或既有错误格式中的明确 code），文档和 render 要显示。
- 以前依赖 Host 进程 cwd 隐式解析的相对路径会改变为 Session workspace 解析；这是修正，不是兼容性破坏。升级说明要写清楚。
- 目录 read 从提示文案变为列表，属于行为变化；测试和 README/COMPAT 同步。

**回滚**

- 回滚 `src/tools/probe-verify.js`、`index.js`、新 helper 和对应测试；保留旧的 `deps.cwd` 测试注入能力。回滚后 0.5.0 不应发布。

### 8.2 `delegate_many` 与 `wait_children`（P1-B）

**现状**

- 描述写“two or more”，但单任务仍被接受；测试中存在单任务调用。
- `writeScope` 可选，`[]` 被拒绝；shared 模式只做写域重叠检查，没有 read-only 提示。
- `wait_children` 已实现完整回传、无插件截断、部分失败保留成功、超时后可再次等待；现有测试覆盖较好。

**目标行为**

1. `delegate_many` 保持面向“两个及以上独立任务”的路由；单任务默认走原生 `subagent` 或根直接做。0.5.0 **不硬拒绝**单任务，避免破坏兼容测试；但 `description`、root prompt 和 skill 都明确“单任务不要用 delegate_many”。是否未来硬拒绝，列为开放问题（§12）。
2. `wait_children` 继续是自定义 caller 批次的唯一结果返回路径：任何 task 的 `structured`、`outputFallback`、`error`、`description` 完整返回；不得按字符数、条数或 batch 大小裁剪；不得把部分成功写成全部成功。
3. 超时返回 `pending` 快照；已完成任务的结果保留；再次 `wait_children` 能回收剩余结果。不能因超时丢弃。
4. 部分失败保留成功结果；`started`、`rejected`、`unscheduled` 三态明确；不把容量错误、启动错误、删除错误混成一个“失败”。
5. 不做短间隔轮询；原生 subagent 只剩等待时结束回合，自定义 caller 批次用 `wait_children`。测试固定这两种等待语义，防止文档回退。
6. 真实覆盖：本地契约测试之外，增加真实 Desktop 的 `delegate_many` 两任务批次与 `wait_children` 回收场景；在真正执行前写 `not_run`。

**测试**

- 单任务行为测试：明确当前兼容路径，并断言 prompt/skill 不鼓励单任务批次（如果采用软约束）。
- 大结果：>12 个任务、每个输出 > 数 KB，断言 render 和结构结果不丢。
- 部分失败：一个成功 + 一个启动失败/结构校验失败，断言成功结果仍完整。
- 超时：先 timeout，再 wait 收齐。
- 等待语义：原生 subagent 结束回合一侧用 prompt 测试；自定义 caller 断言 `wait_children`。
- 命令：`node --test test/delegation.test.js test/prompts.test.js test/host-core.test.js`。

**接口影响**

- 0.5.0 不改变 `delegate_many` 参数形状；只明确语义和路由。
- `wait_children` 输出字段不变；不新增截断开关。
- 如果后续决定硬拒绝单任务，属于 breaking change，必须单独版本和迁移说明，不能夹在 P1 里。

**回滚**

- 回滚 `src/tools/delegation.js`、`src/prompts.js`、`skills/delegation/SKILL.md` 和测试；不改变 Host 服务边界。

### 8.3 `writeScope` 与 read-only 语义（P1-B）

**定死的选择**

0.5.0 采用：**省略 `writeScope` = read-only 任务**；显式 `writeScope: []` 继续视为非法（当前校验已拒绝空数组）。理由：

- 不需要 read-only 任务编造一个虚假写路径；
- 不为“空数组”和“省略”保留两个等价表示；
- 现有 `validateWriteScope` 的非空约束不需要放宽，兼容成本低。

必须在 `delegate_many` 的 description、参数说明、root/worker prompt、skill 和测试里统一这一条，不能一处说“省略等于未知”。

**语义边界**

- shared 模式：省略 `writeScope` 的任务不参与写域重叠检查；允许和其它 read-only 任务共享证据文件。
- worktree 模式：仍要求 `writeScope` 非空；worktree 的 checkout 不是 read-only 权限边界。
- read-only 任务仍运行在 worker 的 `workspace-write` sandbox 中（Host 目前没有路径级只读强制）；read-only 是契约 + 提示 + 根 diff 审核，不是 OS 权限。不得宣称“绝对写不了”。
- shared 模式的 worker prompt 对省略 `writeScope` 的任务追加明确约束：“只读任务：不得修改任何文件；如需变更，停止并回报 BLOCKED”。不能只靠模型自觉，根验收要看 `git status`/diff。
- 读取重叠不是冲突；写域重叠才拒绝。

**测试**

- 省略 `writeScope` 的 read-only 任务可以启动，prompt 含只读约束；
- `writeScope: []` 仍被拒绝；
- 两个 read-only 任务共享文件不报冲突；
- 有写域和无写域混排时，只有写域冲突被拒绝；
- worktree 缺 `writeScope` 仍拒绝。
- 命令：`node --test test/delegation.test.js test/prompts.test.js`。

**接口影响**

- 文档语义明确化；不新增参数；不改变 `[]` 的拒绝行为。
- 如果根决定接受 `[]` 作为 read-only 等价表示，需要改校验和全部测试，属于另一个决定；在 §12 列为开放问题。

### 8.4 外部 CLI 与 worker sandbox（P0-B 复核，P1 保持）

0.4.0 已实现 worker sandbox 硬边界：worker `origin=subagent` 在模型/工具前加 guard，持久 `workspace-write`，缺 policy/root、加宽模式或 escalation fail-closed；外部 CLI 由 `subagents.startActivation` 服务边界按 parent origin/provider capability 封堵，覆盖任意 toolName；root/local 不受影响。0.5.0 不重新设计，只做回归和文档：

1. 测试：worker 不能提权、不能请求 approval、不能通过外部 CLI 绕过；worktree 不改变 sandbox 边界；`modelTools=false` 也不能关闭 guard。
2. 文档：明确 worktree 是 checkout 隔离，不是权限边界；read-only 不是 OS 只读。
3. 验收：`node --test test/worker-sandbox.test.js test/delegation.test.js`。

### 8.5 等待语义（P1-B）

- 原生 `subagent`：只剩等待时结束回合，由完成通知唤醒；确需本回合等待才一次 `wait_agent(timeout_ms=600000)`。
- 自定义 caller 批次：派发后只能继续独立工作或 `wait_children`；结束回合意味着结果永远不会送达。
- 不做短间隔轮询；watchdog 默认只 log，不自动 interrupt。
- 测试：`test/prompts.test.js` 断言两段文本；`test/delegation.test.js` 断言 `wait_children` 路径；技能文档同步。

### 8.6 验收与权限治理（P0-B，P1/P2 执行）

本阶段先建立并验证冻结机制与权限边界，不等于提前冻结 0.5.0 的最终验收资产。**每一轮的最终 baseline/diff 与验收资产必须在实现和 review 完成后再冻结**；冻结后 verifier 才只读验收。实现前只能冻结“起始基线”和“权限/入口边界”，不能用它代替最终验收。

**冻结资产**

新增 `scripts/acceptance-freeze.mjs` 与 `docs/ACCEPTANCE.md`，冻结：

- baseline commit SHA（或未提交 diff + 未跟踪文件内容哈希）；
- 源码树哈希、测试文件哈希、验收脚本哈希；
- 公共入口（`npm test`、`npm run check`、`node scripts/...`）及版本；
- 运行环境（Node、DSH Desktop、OS）；
- 预期 pass 信号与失败处理；
- 冻结时间、冻结人、round id。

输出 `reports/acceptance/<round>/manifest.json`，不写源码目录。

**独立 verifier**

- 实现和 review 完成后才冻结；verifier 在冻结后只读运行 `verify`/验收命令。
- verifier 使用 fresh agent，无写任务，不给 `writeScope`；它不应修改源码、测试、验收脚本、manifest。
- verifier 报告每个命令的退出码、失败测试名、必要尾部日志、diff 哈希。
- 验收期间任何源码、测试或验收脚本变化（包括未跟踪文件）都使本轮作废；必须重新冻结、重新验收。
- 实现者不得独立修改公共验收入口；需要改验收资产时，先停止，由根/用户决定，另开 round。
- worktree 是 checkout 隔离，不是权限边界；verifier 仍在 `workspace-write` sandbox 中，不能宣称 OS 级只读。用 hash 前后对比、`git status --porcelain`、`git diff --check` 和独立 evidence 目录来证明未改。

**命令草案**

```text
node scripts/acceptance-freeze.mjs --round 0.5.0-p0a --out reports/acceptance/0.5.0-p0a
node scripts/verify-round.mjs --manifest reports/acceptance/0.5.0-p0a/manifest.json
```

`verify-round.mjs` 必须：

1. 校验 manifest 哈希与当前树一致；
2. 逐条执行命令，保存 stdout/stderr 到 round 目录；
3. 结束后再次校验哈希；
4. 任何变化返回非零并标 `round_invalid`；
5. 不修改源码、不自动修复、不跳过失败。

**权限回归**

- worker 不可提权、不可 approval、外部 CLI 阻断；
- verifier 只读是契约 + hash 证明，不是 OS 权限；
- root 不把验收权限交给实现者；
- 验收失败保留失败证据，不重跑到过为止。

### 8.7 诊断与可观察性（P2）

新增最小诊断，不引入 token/价格指标：

- 当前 Host 能力：workingDirectory、subagents、sandboxPolicy、preset overlay、工具注册状态；
- cwd 解析结果：Session workspace 来源、是否 `WORKSPACE_UNKNOWN`；
- `delegate_many`/`wait_children` 批次状态：started/rejected/unscheduled/pending；
- sandbox 状态：guard 是否安装、worker 是否 workspace-write、外部 CLI 是否阻断；
- pruner overlay 状态：精确禁用了哪一行、是否还有未知压缩（只报告，不承诺不存在）；
- handoff 触发信号：阈值、轮次、阶段、预算；用量不可得时明确 `unknown`。
- 版本一致性：`package.json`、`index.js` 运行时版本、CHANGELOG、COMPAT 与计划版本必须同源；禁止继续保留硬编码旧版本字面量。

诊断输出用于排障和验收，不作为“已通过”的替代；不记录 prompt 全文、密钥或用户隐私。

## 9. 分阶段实施（要求 H）

阶段顺序不可跳过。P0-A 修复错误路径，P0-B 建立并验证验收冻结机制与权限边界；每一轮 P1/P2 的最终验收资产在实现和 review 完成后才冻结。没有 P0-B 的机制，P1/P2 的“通过”不可信；没有每轮的事后冻结，也不能宣称验收。

### P0-A：工具 cwd 修复与回归

| 项 | 内容 |
| --- | --- |
| 改动范围 | `src/tools/probe-verify.js`、`index.js`（注册/wiring）、新增 `src/session-workspace.js`（如采用）、`test/probe-verify.test.js`、新增 `test/probe-verify.integration.test.js`、`test/host-core.test.js` |
| 接口影响 | 工具入参不变；相对路径改为 Session workspace 解析；新增 `WORKSPACE_UNKNOWN`；目录 read 从提示变为一层列表 |
| 回滚 | 回滚上述文件和测试；保留旧测试注入；未通过不得进入 P0-B |
| 可观察验收 | Host cwd ≠ Session cwd 集成测试通过；`pwd` 输出 Session workspace；目录 read 有列表和 truncated；无 `process.cwd()` 兜底；`npm test` 全绿 |
| 证据 | 测试名、退出码、临时目录路径、失败时尾部日志 |

### P0-B：冻结机制与权限边界

| 项 | 内容 |
| --- | --- |
| 改动范围 | `scripts/acceptance-freeze.mjs`、`scripts/verify-round.mjs`、`docs/ACCEPTANCE.md`、`test/package.test.js`/新增验收测试；不改业务源码 |
| 接口影响 | 新增内部脚本和文档；公共 `npm test`/`npm run check` 不变；manifest 格式固定 |
| 回滚 | 删除新增脚本/文档和测试；不影响运行时；但 0.5.0 不得在无冻结资产的情况下宣称验收 |
| 可观察验收 | 冻结脚本 exit 0；manifest 哈希可复算；篡改一个源文件后 verify 返回 `round_invalid` 非零；未跟踪文件也纳入哈希；该机制与“每轮实现/review 后才冻结最终资产”的流程一并演练 |
| 证据 | manifest、两次哈希、失败输出、round 目录 |

### P1-A：文档制品、拓扑路由与提示词

| 项 | 内容 |
| --- | --- |
| 改动范围 | `AGENTS.md`、`docs/plans/0.5.0/plan.md`、`progress.md`（或约定位置）、`skills/delegation/SKILL.md`、新增 `skills/context-discipline/SKILL.md`（上下文/文档/handoff/漂移）、`src/prompts.js`、`test/prompts.test.js`、`index.js` 的版本字段、`scripts/check-version.mjs`、`docs/COMPAT.md`/`README.md` 必要更新 |
| 接口影响 | 只改提示词/技能/文档；不新增模型工具；现有字符预算若调整需记录旧/新值 |
| 回滚 | 恢复旧 prompt/skill/docs；新文档可删除；不影响工具契约 |
| 可观察验收 | `plan.md`/`progress.md`/`AGENTS.md` 模板字段齐全；skill frontmatter 可懒加载；prompt 不重复大段文档；`check:docs` 通过；测试覆盖等待语义和文档索引；版本门禁同时覆盖 `index.js` 运行时版本 |
| 证据 | 文件路径、字段检查、prompt 测试退出码、`check:docs` 退出码 |

### P1-B：`delegate_many` 真实覆盖与 read-only 语义

| 项 | 内容 |
| --- | --- |
| 改动范围 | `src/tools/delegation.js`、`src/prompts.js`、`skills/delegation/SKILL.md`、`test/delegation.test.js`、`test/prompts.test.js`、必要的 `docs/COMPAT.md` |
| 接口影响 | 不改变参数形状；明确单任务兼容/路由、`writeScope` 省略=read-only、`[]` 非法；`wait_children` 完整回传不变 |
| 回滚 | 恢复旧 description/prompt/测试；read-only 语义回退为旧的可选写域说明（但不建议） |
| 可观察验收 | 单任务兼容测试、read-only 共享证据测试、部分失败/大结果/超时测试通过；真实 Desktop 两任务批次与 `wait_children` 场景执行并留证，未执行写 `not_run` |
| 证据 | 测试名、真实会话 ID/时间戳/结果路径（执行后）、失败日志 |

### P2：诊断与技能沉淀

| 项 | 内容 |
| --- | --- |
| 改动范围 | 诊断模块/脚本、`skills/drift-recovery/SKILL.md`、`skills/context-discipline/SKILL.md` 补充、`docs/`、`test/host-capabilities.test.js`/新增测试 |
| 接口影响 | 只读诊断输出；不新增压缩、不新增黑板、不改权限 |
| 回滚 | 删除诊断/技能；不影响核心工具 |
| 可观察验收 | 诊断能报告 cwd 来源、sandbox、批次状态、pruner overlay、handoff 信号；无 token/价格字段；技能可在需要时加载；测试覆盖 `unknown`/缺失能力 |
| 证据 | 诊断输出样例、测试退出码、技能加载记录 |

### 阶段门禁

- P0-A 未通过：不进入 P0-B；不得用“本地测试大部分过”替代。
- P0-B 未建立冻结机制：P1/P2 的验收结果只能算临时检查，不能算 0.5.0 验收。
- P1-A 未完成：不进入 P1-B 的提示词/技能改动，避免同一文件反复冲突。
- P1-B 未完成：不做 P2 的真实 Host 综合验收。
- 任何阶段发现需要改共享接口、公共验收脚本或权限边界：停止并回报 `BLOCKED`，先由根裁决。

## 10. 功能验收矩阵

状态说明：`baseline_pass` 表示 0.4.0 当前工作树已有测试证据；`not_run` 表示 0.5.0 尚未执行；`planned` 表示待实现。`baseline_pass` 不能替代 0.5.0 验收。

| ID | 要求 | 检查/命令 | 通过信号 | 当前状态 |
| --- | --- | --- | --- | --- |
| A1 | 不安装/不依赖运行时压缩插件 | 静态 grep `billion-context`、`dsh-ops`、新增依赖；人工审 `package.json`/`index.js`/prompt | 无新增依赖、无默认启用、无安装建议 | not_run |
| A2 | 只精确禁用 `tool-result-pruner` | `node --test test/preset-compaction-overlay.test.js` | 只改目标 row；其它 row/字段/顺序保留；失败启动拒绝 | baseline_pass（0.4.0） |
| A3 | 不运行中裁剪/摘要注入 | 代码审 + 测试：不存在新裁剪/摘要路径 | 无新增压缩实现；完整 spill 路径保留 | not_run |
| A4 | 原始证据保留 | 测试 `code_probe`/`verify` spill；worker 结果完整 | 完整日志/结果可追溯 | baseline_pass（部分，0.4.0） |
| A5 | 晚压缩只在边界 | 文档/技能审；handoff 模板 | 运行中不压缩；阶段边界才写摘要 | planned |
| B1 | 大任务有 `plan.md` | 模板字段检查 + 样例任务 | 目标/非目标/拆解/波次/验收/基线/决策齐全 | planned |
| B2 | `progress.md` 只写已验证状态 | 模板 + 样例 | 状态词合法；每项有证据指针；无流水账 | planned |
| B3 | `AGENTS.md` 稳定 | 行数/字段审；无动态状态 | 命令/边界/索引/限制齐全 | planned |
| B4 | 重复流程进 skill | 新 skill frontmatter、懒加载测试 | 不在稳定 prompt 膨胀；能按需加载 | planned |
| B5 | 文档 owner/写域/新鲜度 | 文档审 + 过期演练 | baseline/diff 变化即过期并重计划 | planned |
| B6 | 不自动注入大文档 | prompt 审 + 测试 | 只给索引/路径；无整篇注入 | planned |
| C1 | handoff 触发阈值 | 诊断/测试：阈值、压缩次数、阶段、预算 | 满足即写；用量不可得写 `unknown` | planned |
| C2 | handoff 内容完整 | 模板字段检查 | 目标/已验收/证据/diff/未决/排除/下一步/工件齐全 | planned |
| C3 | 新会话先读工件 | 演练/真实会话 | 读取顺序正确；基线不一致即 BLOCKED | not_run |
| C4 | 插件不创建根 Session | 代码审/诊断 | 无自动创建/自动切换；不宣称自动成功 | planned |
| D1 | 跑偏检测 | 故障注入/演练：目标偏移/越域/重复/失败 | 停止当前线并记录证据 | planned |
| D2 | 不原地改历史 | 代码审/流程审 | 旧会话只读；无 rewrite/删除 | planned |
| D3 | 原生分叉恢复 | 真实 Desktop 演练 | 从跑偏前检查点新会话；旧会话保留 | not_run |
| D4 | 工作区恢复安全 | 演练：备份、受控反向 diff、授权 | 破坏性回滚需显式授权；备份路径记录 | planned |
| D5 | 不依赖 `dsh-chat-rewind` | 静态 grep + 文档审 | 无依赖、无方案引用 | planned |
| E1 | 拓扑选择 | 样例矩阵测试/评审 | 单/专项/pipeline/fan-out/verifier 各有条件 | planned |
| E2 | 角色权限分离 | 测试/评审 | 实现、综合、验证、对抗分离；根终审 | planned |
| E3 | 单 artifact 单写者 | 冲突测试 | 写域重叠拒绝；只读可共享 | baseline_pass（部分） |
| E4 | reviewer 复用/独立 | `node --test test/reviewers.test.js` | 同域低/中风险 continuable；高风险/争议 fresh | baseline_pass（0.4.0） |
| E5 | 黑板能力门控 | 能力检测 + 代码审 | 无 ready→notify→claim 不实现 | planned |
| E6 | 无自由群聊 | 拓扑/工具审 | 无无中心自由群聊 | planned |
| F1 | probe/verify Session cwd | `node --test test/probe-verify.integration.test.js` | `pwd`=Session workspace；无 Host cwd 回落 | not_run |
| F2 | 目录 read 明确 | `node --test test/probe-verify.test.js` | 一层列表 + truncated；无静默空 | not_run |
| F3 | Host cwd≠Session cwd 集成 | 同上 | 同名文件读到 Session 版本；无 workspace 报错 | not_run |
| F4 | `delegate_many` ≥2 优先 | prompt/skill/测试 | 单任务路由到原生；兼容路径明确 | planned |
| F5 | `wait_children` 完整 | `node --test test/delegation.test.js` | >12 任务、大输出、无截断 | baseline_pass（0.4.0） |
| F6 | 部分失败保留成功 | 同上 | started/rejected/unscheduled 清楚；成功结果不丢 | baseline_pass（0.4.0） |
| F7 | read-only 语义 | 同 F4 测试 | 省略=read-only；`[]` 非法；prompt 禁止写 | planned |
| F8 | 等待语义 | `node --test test/prompts.test.js` | 原生结束回合；caller 用 wait_children；不轮询 | baseline_pass（0.4.0） |
| G1 | 先实现/review 后冻结 | 流程审 + manifest | 冻结前完成实现和 review | planned |
| G2 | 验收资产冻结 | `node scripts/acceptance-freeze.mjs` | manifest 哈希可复算 | planned |
| G3 | verifier 只读 | 验收演练 | 无源码/测试/脚本改动；只读证据 | planned |
| G4 | 任何变化作废 | 篡改测试 | verify 返回 `round_invalid` 非零 | planned |
| G5 | 实现者不改公共入口 | 权限/流程测试 | 只有 verifier/根可运行冻结入口 | planned |
| G6 | worktree 非权限边界 | 测试/文档审 | 不宣称权限隔离；sandbox 仍 workspace-write | baseline_pass（文档部分） |
| H1 | P0-A | 阶段门禁 | cwd/目录/集成测试通过 | not_run |
| H2 | P0-B | 阶段门禁 | 冻结/权限回归通过 | not_run |
| H3 | P1-A | 阶段门禁 | 文档/skill/prompt 检查通过 | not_run |
| H4 | P1-B | 阶段门禁 | delegation 覆盖通过 | not_run |
| H5 | P2 | 阶段门禁 | 诊断/技能测试通过 | not_run |
| H6 | 真实 Desktop 重载 | §11 | 插件加载/诊断/工具可见 | not_run |
| H7 | 实际模型会话 | §11 | 真实会话完成指定场景 | not_run |
| H8 | 完整 `mountPreset` | §11 | 适用时 preset 正常加载；否则记录不适用 | not_run |
| I1 | 非目标未违反 | 静态审 + 发布检查 | 无 token/价格实验、无自动重试/轮换/黑板/安装/记忆改动 | planned |

矩阵规则：

- 每个 `pass` 必须能指向证据；`not_run` 不能因为“看起来会通过”改成 pass。
- 新增测试必须在矩阵中有一行；删除或跳过测试必须说明理由并经根同意。
- 任何源码/测试/验收脚本变化使相关行回到 `not_run`，重新冻结后再验。

## 11. 真实 Host 验收

本节全部是**待执行**，当前状态一律 `not_run`。本地测试、mock、源码审读都不能替代。

### 11.1 前置条件

1. 0.5.0 代码完成，P0/P1/P2 阶段门禁通过；`npm test` 全绿。
2. P0-B 已冻结 manifest，且验收期间没有源码/测试/验收脚本变化。
3. 记录 DSH Desktop 版本、插件版本、Node 版本、OS、profile 路径。
4. 备份当前 profile/设置；准备回滚步骤。
5. 真实模型会话使用实际可用模型；不在本节做 token/价格实验。

### 11.2 Desktop 重载

1. 在 Desktop 插件管理中安装/启用 0.5.0（或本地开发包）。
2. 重载 Desktop；确认插件无启动错误。
3. 打开诊断：工具注册、worker sandbox、`preset-compaction-overlay`、workingDirectory 能力。
4. 记录日志路径、截图/文本证据、版本号。
5. 失败时保留日志并停止，不通过“重启几次”掩盖。

### 11.3 真实模型会话场景

| 场景 | 操作 | 通过信号 | 状态 |
| --- | --- | --- | --- |
| S1 `verify` cwd | 在 Session workspace 放一个相对路径脚本，模型调用 `verify` 执行 `pwd` | 输出 Session workspace，不是 Host cwd | not_run |
| S2 `code_probe` read | 模型读取相对路径文件；Host cwd 放同名不同内容文件 | 读到 Session 版本 | not_run |
| S3 目录 read | 模型对目录调用 `code_probe` read | 一层列表/明确结果，不静默空 | not_run |
| S4 `delegate_many` | 两个独立任务（至少一个写任务 + 一个只读证据任务） | `started` 完整；写域无冲突；只读不被迫填 `writeScope` | not_run |
| S5 `wait_children` | 等待 S4，包含大输出/部分失败 | 完整结果、无截断、成功结果保留 | not_run |
| S6 单任务路由 | 让根处理一个任务 | 走原生 subagent 或根直接做，不硬套 `delegate_many` | not_run |
| S7 handoff | 达到阈值/阶段切换，写 `handoff.md` | 字段完整；新会话先读工件；无自动创建根 Session | not_run |
| S8 跑偏分叉 | 构造目标偏移，使用原生分叉从跑偏前重开 | 旧会话只读；新会话提示含跑偏点/约束；重跑验收 | not_run |
| S9 read-only 边界 | read-only worker 尝试写文件 | 契约/提示阻止；根能发现；不宣称 OS 只读 | not_run |
| S10 外部 CLI/提权 | worker 尝试外部 CLI/提权 | 被服务边界/ sandbox 阻断 | not_run |

### 11.4 完整 `mountPreset`（若适用）

- 只在 Host 实际提供 preset/mount 机制时执行；不适用就写 `not_applicable` 和原因，不写 pass。
- 检查：preset 能加载；`preset-compaction-overlay` 只关闭目标 pruner；其它 row/字段/顺序未变；启动/卸载可回滚；诊断可见。
- 如果无法在真实 Desktop 复现完整 mountPreset，写 `not_run`，不得用单元测试替代。

### 11.5 证据与回滚

每个场景记录：

```text
timestamp / DSH version / plugin version / session id
command or action
exit code or observable result
artifact path (log/screenshot/diff/manifest)
pass | fail | not_run
```

回滚：禁用/卸载 0.5.0，恢复 profile 备份；保留验收日志；不自动删除用户数据。失败场景保留失败证据，不重跑到“看起来通过”。

## 12. 风险与开放问题

### 12.1 风险

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| Host 的 workingDirectory 投影在 rc.5 后变化 | cwd 解析错误 | 能力检测 + 显式 `WORKSPACE_UNKNOWN`；不猜、不回落 process cwd |
| 上下文用量不可得 | handoff 阈值无法精确 | 用轮次/阶段/预算触发；显示 `unknown`；不做 token 实验 |
| read-only 无法在 OS 层强制 | worker 仍可能写 | 契约 + prompt + 根 diff/status 审核 + hash；文档不宣称只读权限 |
| worktree 不是权限边界 | worker 可写主 checkout | 保持 worker sandbox；文档明确；验收看 diff |
| pruner overlay 只覆盖已识别实例 | 其它压缩仍可能存在 | 只声称精确关闭目标；诊断报告未知；完整 mountPreset `not_run` |
| 当前工作树 dirty | 基线漂移、验收不可复现 | P0-B 冻结 diff/未跟踪哈希；先提交或固定快照 |
| `plan.md` 与历史 `PLAN.md` 在大小写不敏感文件系统冲突 | 文档覆盖/混乱 | 先由根决定归档/改名；未决定前用 `docs/plans/0.5.0/plan.md` 并在索引写唯一入口 |
| 验收资产包含未跟踪文件 | 漏检 | manifest 同时哈希 tracked diff 与 untracked 内容 |
| 原生分叉语义未验证 | 跑偏恢复失败 | 真实 Desktop 演练；无能力时 BLOCKED，不假装自动恢复 |
| 文档/技能膨胀 | prompt 变长、重复 | 稳定层 + skill 懒加载；检查重复；字符预算测试 |

### 12.2 本轮已决的接口选择

1. **单任务路由**：不硬拒绝单任务，保持兼容；description/prompt/skill 明确要求单任务走原生 `subagent` 或根直接做。未来若硬拒绝，另起 breaking change。
2. **read-only 表示法**：省略 `writeScope` 即 read-only；`writeScope: []` 继续非法；两者不并存，不为只读任务编造虚假写路径。
3. **handoff 默认值与权限**：新增用户可改的 `handoffAtTokens`，默认 `500000`；由根写 `handoff.md`，插件只检测/提示，不自动创建根 Session。若提供 draft 草稿，必须明确 `draft` 并经用户确认，不得当成已交接。

## 13. 0.5.0 完成定义

0.5.0 只有同时满足以下条件才算完成。任何一条未满足，状态只能写 `in_progress` 或 `not_run`，不能写“已完成”。

### 13.1 功能与工程

1. P0-A：`code_probe`/`verify` 使用 `exec.agent` 的 Session `workingDirectory` 解析绝对路径；无 `process.cwd()` 回落；目录 read 有明确的一层列表行为；Host cwd ≠ Session cwd 的真实集成测试通过。
2. P0-B：验收冻结脚本、manifest、独立 verifier 流程可用；篡改源码/测试/验收脚本会使本轮作废；worker sandbox/外部 CLI/权限回归通过；worktree 非权限边界写清楚。
3. P1-A：`plan.md`、`progress.md`、`AGENTS.md`、handoff/skill 协议落地；文档有 owner、写域、更新时机、过期规则；大文档不自动整篇注入；提示词无无意义重复。
4. P1-B：`delegate_many` ≥2 独立任务的路由明确；单任务兼容路径清楚；`wait_children` 完整回传、部分失败保留成功、超时不丢弃；read-only 采用“省略 `writeScope`”并全链路一致；等待语义有测试。
5. P2：诊断能报告 cwd 来源、sandbox、批次状态、pruner overlay、handoff 信号；技能可懒加载；无 token/价格指标；无运行时压缩。
6. 所有非目标未被违反：无 token/价格实验、无自动重试/自动根轮换/新黑板 DB、无自动安装、无自动改记忆、无运行时压缩、无历史重写。

### 13.2 验收

7. `npm test` exit 0，0 fail、0 skipped（除非有经根同意的显式 skip，并在 progress 记录原因）。
8. `npm run check` exit 0（语法、测试、文档、版本、client 构建/体积）；由于 `check` 会写 `dist/`，只能在允许写该目录的验收轮执行，执行后确认 diff 只含预期构建产物。
9. P0-B manifest 的每个验收命令 exit 0，或失败项有明确的 `not_run`/`blocked` 说明；没有把失败写成 pass。
10. 独立 verifier 报告：实现者未修改冻结资产；验收期间无源码/测试/脚本变化；证据路径完整。
11. 功能验收矩阵（§10）每行有状态；`pass` 有证据；`not_run` 有原因；没有空白行。

### 13.3 真实 Host

12. 真实 Desktop 重载成功，插件诊断显示工具注册、worker sandbox、pruner overlay、workingDirectory 能力；有日志/截图/版本号。
13. 实际模型会话完成 §11.3 的 S1–S10；未执行的场景写 `not_run`，不能写“应该可以”。
14. 完整 `mountPreset` 若适用则完成并留证；不适用写 `not_applicable` + 原因；不能把未执行写成 pass。
15. 真实 Host 失败场景保留失败证据，不用本地测试替代。

### 13.4 交付与裁决

16. `handoff.md` 或 `progress.md` 汇总：目标、已验收、证据、未决、排除方向、下一步、工件路径。
17. 根完成最终裁决；实现者不能自己宣布 0.5.0 通过。
18. 发布说明区分“本地候选”与“真实 Host 已验收”；未执行真实 Host 时，0.5.0 只能标为 local candidate，不得标为 fully accepted。

### 13.5 一句话完成定义

只有当 P0-A、P0-B、P1-A、P1-B、P2 全部通过，功能验收矩阵与真实 Host 验收均有可复核证据，且非目标零违反时，0.5.0 才算完成；`plan.md` 写完、代码合并或本地测试全绿都只是中间状态，不是完成。
