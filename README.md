# dsh-multiagent-orchestrator

为 DeepSeek Harness 提供**便携的主/子 Agent 路由设置、Session 级 route lock、worker 默认 effort，以及稳定的编排提示词**。

**版本 0.5.0 · experimental · local candidate · 目标 DSH `0.2.2-rc.5`**

> **0.5.0（local candidate，实现与根本地检查完成）**：运行时版本改为从 `package.json` 读取（`src/version.js` → `index.js`），`check:version` 同时校验 package / 运行时 / CHANGELOG / COMPAT 并拒绝 `index.js` 硬编码版本；提示词稳定层保持 root ≤1500 / worker ≤1000 字符（实际 1500 / 715），只放索引、按需读取、证据与角色权限规则，不注入 plan/progress/AGENTS/handoff 全文。P0-A 的 Session cwd / 目录 read 修复按 `docs/plans/0.5.0/plan.md` 记录为 verified；P0-A/P0-B/P1-A/P1-B/P2 已实现，根执行 `npm test` 532/532、0 fail、0 skipped、0 todo，`npm run check` exit 0（client raw 65,502 B / gzip 20,604 B，预算 65,536 B），`git diff --check` exit 0。**独立 review 已完成、发现已闭环；最终新轮冻结与 fresh verifier、真实 Desktop 与真实模型会话仍为 `not_run`**，0.5.0 只能称 local candidate，不能称已验收。P2 的 `skills/drift-recovery/SKILL.md` 补充跑偏停止、检查点、Harness 原生分叉与恢复验收边界，`skills/context-discipline/SKILL.md` 同步 handoff 触发/模板/读取顺序与 drift 索引；`handoffAtTokens` 是公开 Config（阈值，默认 `500000`，用户可改），usage 不可得写 `unknown` 的口径已写入 `docs/COMPAT.md`。真实 Host 诊断、原生分叉与 `mountPreset` 仍为 `not_run`。

> **0.4.0（三组修复定稿，本地验收通过）**：worker sandbox 为不可配置的硬边界（无 Config 开关、无 false 旁路；`modelTools=false` 也不能关闭；apply 无条件安装，失败必 throw）——所有本地 `origin=subagent` 在模型与工具调用前加 guard，并获得持久 `workspace-write`；root 不变；缺 policy/root、模式被加宽或 escalation 一律 fail-closed；worker 外部 CLI 由 `subagents.startActivation` 服务边界按 parent origin/provider capability 封堵，覆盖任意 toolName；root/local 不受影响；in-process 后代按 parent origin 继承；`subagent_claude_code` / `subagent_codex` 的 guard 仅作纵深；OS bash/pwsh 走 `workspace-write`。`wait_children` 完整回传所有 task 的 `structured` / `outputFallback` / `error` / `description`，无插件字符或条数截断；`delegate_many` 不设插件 task 上限，容量由 Host 显式报错。根 patch + 后挂载 preset overlay + 主路径用 `ctx.reflect.store` 扫描 active `impl.value` 并 patch `pruneSession`（不是 loader；`internal/config` 覆盖未来 preset；strict/index 失败即拒绝；真实 detached store 测试；`dispose` 恢复原方法）；保留其它 compaction。完整 mountPreset 与 GUI 未做。初始专业/证据面细拆不设固定数；下一波综合 worker 只建议，root 终审。本地 `npm run check` **exit 0（472/472 tests、0 fail）**；`npm pack --dry-run --json` **`42 files`、tarball `190011 B`**。**真实 GUI / 模型会话冒烟仍 `not_run`，不写已生效。** 卸载只移除 guard，不宣称持久 `workspace-write` 记录仍被强制。

> 0.2.0 新增 worker 默认 `reasoningEffort`，并用 `@deepseek-ai/schemastery`（`~3.19.0`）声明公开的 volatile Config；提示词按真实 Session 的 174 次根工具调用重写。独立质量验收 `npm run check` **exit 0**：**301/301 tests**、31 项语法检查、Client **65,502 B raw / 20,604 B gzip**。真实 Desktop 的 `set_plugin` disable/enable 均 **applied**，link 的 `package.json` 版本为 `0.2.0`。**真实 worker effort 与 live settings 已验证**（V02：HTTP high→low→high apply 均 200、apply 后 alive、最终 readback high），**V03 是最新 prompt 的真实回归**：6/6 accepted，A2→B 总体每接受交付根四桶中位数 122,770→199,007（**B/A2 1.621**），只有 multi-module 为 0.803，整体更差，**不证明节省**。**0.2.0 的新 GUI 与桌面新 Session 路由仍为 `not_run`**；V03 setup 脚本 `not_run`（复用 V02 证据）。旧 0.1.0 headless 路由与 A/A2/B pilot 只作历史证据。新增模型工具为 **0**；不修改 `maxDepth` 或 `maxActiveSubagents`。

> **0.3.0（refactor，已实现并本地验收）**：四个 root-scope 模型工具 `code_probe` / `verify` / `delegate_many` / `wait_children`、默认只 log 的 Host watchdog（30s 间隔 / 5min stall，显式 `watchdogNotify` 才提示根）、shared 默认沿用调用方 cwd、opt-in `worktree` 隔离与 continuable reviewer 均已实现。本地 `npm run check` **exit 0（412/412 tests、0 fail）**，含真实临时 Git fixture 的 `test/worktrees.real.test.js`（在同一个 base commit 上隔离两个 worktree 且不触碰主 checkout，约 8.8s）；`npm pack --dry-run --json` 40 files、tarball 175,186 B。**真实 Desktop Host 的升级/安装启用、模型会话冒烟与 GUI 仍为 `not_run`**；0.3.0 不再做 token/价格实验；V02/V03 只作 0.2.0 历史证据保留。

## 0.3.0 变更状态（2026-12-01）

| 变更 | 状态 |
|---|---|
| 四个 root-scope 模型工具 `code_probe` / `verify` / `delegate_many` / `wait_children` | **已实现并本地验收**：只在 root Agent 注册（`origin: 'subagent'` 跳过），`modelTools=false` 可整体关闭；本地注册/契约测试通过，真实 Desktop Host 升级/模型会话冒烟 `not_run` |
| Host watchdog | **已实现并本地验收**：默认只 log（`watchdogNotify=false`），显式开启才提示根，不自动 interrupt 或杀长 build；本地故障注入测试通过 |
| 共享 cwd 默认 | **已实现并本地验收**：shared 批次沿用调用方 cwd，并拒绝重叠 `writeScope`；本地测试通过 |
| opt-in worktree 隔离 | **已实现并本地验收**：仅 POSIX（Windows 显式拒绝 `unsupported-platform`），要求 ≥2 worker 且每项 `name`/`writeScope`/`acceptance`，不自动合并或清理；真实临时 Git fixture 通过，不承诺沙箱写隔离 |
| continuable reviewer | **已实现并本地验收**：同 `key`+`domain` 的低/中风险审查复用同一 reviewer（`send_message` 续跑），高风险、`fresh` 或不同 domain 新开独立 reviewer；实现者不能审自己的变更（`self` 拒绝）；插件 `dispose` 会 interrupt 在飞 reviewer 的当前 turn（本地测试断言），空闲 reviewer 不重复中断 |
| Config 新开关 | **已冻结**：`modelTools`（true）、`watchdog`（true）、`watchdogIntervalMs`（30000）、`watchdogStallMs`（300000）、`watchdogNotify`（false），与原有 `prompts`、`defaultWorkerReasoningEffort` 同属 volatile Config |
| 测试方向 | 412/412 tests 通过（含真实 worktree fixture）；从 token/价格对比转向功能、质量、wall-clock 与故障注入，token 实验不再扩展 |

## 它做什么

- **便携 setup**：从当前 `llm` 目录选择协调者与 worker 路由，设置 worker 默认 effort；一个主按钮两次点击完成预览与确认写入，Host 在 apply 内回读。
- **Session 级 route lock**：按父 Session 实际继承的 `subagentModelSelectionPolicy` 归一化子 Agent 的缺省/越权路由，不读取进程级全局设置，也不维护第二份 allowlist。
- **worker 默认 effort**：可选；显式允许请求自带的 effort 优先，缺省时补默认，fallback 时强制默认或清除继承 effort。
- **稳定提示词**：插件启用后，对之后创建的 Agent 按 `root` / 非 `root` 注入固定 section（root ≤1500 字符、worker ≤1000 字符）；不需要 Scenario/Wave 触发。
- **失败即停**：策略缺失、版本不识别、backend 不支持或 preflight 失败时显式报错，不静默回退父 Kimi。
- **单页设置与诊断**：路由、preview、写入结果、能力缺失、根/worker token、Scenario/Wave 测量标签在同一页；Scenario/Wave 默认折叠在实验诊断中。

**不做**：不新建持久任务台账/DAG、通知队列、费用估算、自动重试或自定义 Session 事件；不降低根模型档位或 reasoning effort；不修改 `maxDepth`/`maxActiveSubagents`；不开发 worker token 计量或价格对比。0.2.0 的历史状态是「新增模型工具为 0」；0.3.0 的四个 root-only 工具只在 root Agent 注册，本地验收通过，真实 Desktop Host 升级/模型会话冒烟仍为 `not_run`。0.4.0 的 worker sandbox 是不可配置的硬边界（无 Config 开关、无 false 旁路），只约束本地 `origin=subagent` 的模型/工具调用与 `workspace-write`，root 不变；apply 无条件安装，`modelTools=false` 也不能关闭，失败必 throw；缺 policy/root、模式加宽或 escalation 均 fail-closed。卸载只移除 guard，不宣称持久 `workspace-write` 记录仍被强制；真实 GUI / 模型会话冒烟仍为 `not_run`。

## 环境要求

| 项 | 要求 |
|---|---|
| DeepSeek Harness | `>=0.2.2-rc.5 <0.3.0-0`（当前只以 rc.5 为目标） |
| Node.js | `>=22.15.0` |
| 后端 | 支持 `capabilities.agentOptions` 的模型后端；不支持时明确报错，不假装已纳管 |

模型从当前环境注册的 `llm` 目录枚举，并用 `resolveCallConfig` 校验，不硬编码 Kimi/Flash 的 provider ID。任何可解析的 `provider/model` 都可选；`reasoningEffort` 可留空。

## 安装

使用 workspace bundle 与 `plugin_manager`，**不要手改 profile 的 YAML/JSON**。

1. 若本地链接安装且根目录还没有 `client.js`，先构建客户端产物：

   ```bash
   npm run build:client
   ```

2. 让 Agent 在本会话调用 `plugin_manager`：
   - `install_bundle`，target 指向本仓库目录（或 `npm pack` 后的 `.tgz`）；
   - 必要时用 `set_bundle` / `set_plugin` 启用；如返回 `failed`、`overridden` 或 `restart-required`，先按提示处理，不要把“已安装”当成“已生效”。
3. 打开该 bundle 的**设置与诊断**单页，完成首次 setup。

安装不会自动改写路由设置，也不会替你卸载或禁用旧插件。**插件启用后，对之后创建的 Agent 注入 prompts；已存在的 Agent 不会追溯注入。**不需要先创建 Scenario/Wave。

**0.2.0 可移植安装已验证**：在临时 `DSH_HOME=/tmp/dma-portable-install.kGOOSV` 执行

```bash
DSH_HOME=/tmp/dma-portable-install.kGOOSV \
  dsh plugin --profile portable add \
  /Users/yuxuan/Project/dsh-multiagent-orchestrator/dist/local-dsh-multiagent-orchestrator-0.2.0.tgz
```

exit 0；临时 profile 同时包含本包 `0.2.0` 与 `@deepseek-ai/schemastery@3.19.0`，`--dump-config` exit 0 且含 `multiagent-orchestrator`，Host import smoke exit 0（`Config`、apply 等导出存在）。这说明 installer 会安装依赖，而不是只解包。

限制：本次 pnpm store 命中 `reused=4/downloaded=0`，**冷机器联网安装未测**；没有启动真实 web；profile manifest 保存的是绝对 `file:tgz` 路径，移动 tgz 会影响后续重装。GUI 仍未验收。

## 首次 setup：一个主按钮，两次有意点击

1. 选择协调者路由（`provider/model`，effort 可留空），按顺序添加 worker 路由；**第一项是缺省 worker**，后续项只是显式允许的路由，不会自动创建 reviewer。
2. 点击主按钮**“应用并验证”**：这一步只生成 preview 并展示 diff、来源层、能力检查与冲突提示，**不写入**。
3. 核对 diff 后，点击同一区域变为**“确认写入并验证”**：这次才是确认写入。Host 在 apply 内部强制 readback 并返回 `confirmed`/`readback`；**没有第三个“再点一次回读”的步骤**。
4. 页面上的“立即回读”只是**高级诊断**，用于手动检查当前值，不是完成 setup 的必经步骤。

apply 成功即对**同一 profile 之后创建的新根对话/新工作区默认生效**，不依赖 create+bind。页面上的“新建对话并使用路由”/create+bind 是**可选动作**，只是“现在新建一个对话并使用该路由”的快捷方式，不是全局生效条件。

**旧 Session 不回填。** 已运行的 Session 保留创建时的策略；没有 policy 记录的 Session 会报 `ROUTE_POLICY_MISSING_NEW_SESSION_REQUIRED`，不会补写历史。显式模型选择优先于默认设置。换 profile 或换机器必须重新 setup，不要复制 profile 文件。

### 三个概念不要混

| 概念 | 作用范围 | 说明 |
|---|---|---|
| 全局设置 | 之后创建的根对话/新工作区 | `agent-default-model`、子 Agent 设置项与本插件 worker 默认 effort |
| Session policy | 单个 Session 的实际权限与默认顺序 | `subagentModelSelectionPolicy`，由父 Session 继承 |
| route lock | 归一化子 Agent 的缺省/越权路由 | 失败即停，不回退 |

## worker 默认 effort 与路由

- worker 默认 `defaultWorkerReasoningEffort` 存在插件自己的 **volatile settings namespace `multiagent-orchestrator`**，同时由公开的 `Config` 声明；官方 `subagent-model-selection-settings.allowedModels` **仍只存 provider/model**，不把 effort 写进 allowlist。
- 请求了完整、显式且被允许的 `provider/model`：保留该路由；**显式 effort 优先**，只有 effort 缺省时才补 worker 默认。
- 缺省、残缺或越权路由：回落到 `allowedModels[0]`；设置了 worker 默认就**强制使用默认**，否则以 own-property 清除继承的 `reasoningEffort`。
- **route lock 显式 disabled 时完全不注入**：wrapper 直接 skip，不补 effort、不改路由，也不做 fallback。
- 最终路由仍须通过 `resolveCallConfig`；失败记录 `preflight_failed` 并 fail closed。
- projection `stateVersion`/返回值形状不识别时 fail closed，提示升级或重新 setup。
- 默认 **enforce** 模式在父 Session 无 policy 时直接报错；只有显式 **audit** 模式才放行并告警一次。

0.2.0 的 `Config` 是 `Schema.object(...).volatile()`，worker 默认 effort 也会从插件 settings namespace 读取。**真实 worker effort 与 live settings 已由 V02 实测**：所有 B root 为 `moonshotai-cn/kimi-k3.1-pro@max`，所有 B worker 为 `deepseek-account/deepseek-flash@high`（普通缺省 child）；隔离 profile 上 HTTP high→low→high 的 apply 均 200、apply 后 HTTP 仍 alive、最终 readback 为 high；`medium` 被 `ROUTE_PREFLIGHT_FAILED` 拒绝（该 Flash 支持 low/high/max）。注意 B 臂的 high 来自 profile patch，不是该 HTTP 写入。**live settings 的 GUI 内点击/视觉仍为 `not_run`**，但 HTTP 写入与 readback 已通过。

## 提示词为什么这样改

对真实 Session 的审计显示：174 次根工具调用里只有 **2 次 `subagent`**，却有 **111 次 `read`/`grep`/`glob`**、**13 次 patch**；两个 worker 都只做了只读 reviewer。也就是说，根把取证和机械迭代留给了自己，委派没有覆盖真正耗时的部分。

**当前 prompt v3**：ROOT **1,199/1,500** 字符、WORKER **417/1,000** 字符，bundle SHA-256 为 `d8fc3c85da126cf899c1375e48138ac5e429c2c038ecc502bc092e35c3528062`。V03 的 6 个单元显示：委派确实增加了写域覆盖，`duplicateRootReads` 从 A2 的 8 降到 B 的 3，`duplicateBuild` 从 5 降到 2；但小任务上的协调/等待成本更高，因此**不能把委派次数当作节省**。

0.2.0 的 root/worker 提示词据此区分：

- **高风险决策、契约、共享接口、迁移、安全**由根决定或终审；**源码/日志/命令等高风险取证**交 worker，根只复核证据位置与退出码。
- **写域独立实现**应派 worker，不只派 reviewer；只读调查可并行，同写域串行或回原 worker。
- 同一文件第二次完整读、同一验收命令第三轮、单文件连续两次 patch 被拒绝时，必须把剩余机械工作交给 worker，或写一句不委派理由。
- 每个 brief 必须含**时间或步骤预算**、写范围、非目标、验收条件、停止条件和返回格式；worker 只回状态、证据、退出码与风险。
- 返工回原 worker；独立 reviewer 只用于中高风险或证据冲突。

这些是**软约束**，不保证模型一定照做。V03 的 6-run 真实回归已出现 B 臂 7 次委派、3/3 run 有写域 worker，但 1 个 replicate 仍不足以确认行为或收益。

## 原生能力优先

| 场景 | 选择 |
|---|---|
| 独立、边界明确的任务 | `subagent` |
| 必须沿用当前对话上下文 | `subagent_fork` |
| 同构批量任务 | `workflow` |
| 需要长期共享状态 | Team |
| 递归 | 仅当出现至少两个独立可验收子问题时 |

根一次规划并派发，等待期间不轮询；worker 不发例行 progress，只在完成、BLOCKED、越界或预算耗尽时联系根。返工回原 worker。

## token 口径（0.2.0 历史；0.3.0 起不再做 token/价格实验）

> 0.3.0 已取消 token/价格实验与 worker token 计量；以下为 0.2.0 的历史口径与结果，保留用于对照，不再扩展。

根 Session 分别记录 `uncachedInput`、`cacheRead`、`cacheWrite`、`output`，并给出四者总和；主指标是**每接受交付的根四类 token 总和**，另报 `uncachedInput + output` 作为不可缓存工作 proxy。同时记录 worker/total token、根请求数、原始结果读取次数、重派率与质量门槛。口径见 [`docs/TOKEN-METRICS.md`](docs/TOKEN-METRICS.md)。

**V03 真实回归（0.2.0，prompt v3，`experimental`）**：6 run = 3 场景 × A2/B × 1 replicate，目标 18 run 未跑满。6/6 exit 0、6/6 accepted，acceptance/evidence 均为 1，`writeScope`/`unauthorizedInterface` 均为 0，无 transport 失败或重跑。每接受交付根四类 token 中位数：

| 场景 | A2 | B | B/A2 |
|---|---:|---:|---:|
| multi-module | 190,344 | 152,900 | 0.803（省 19.67%） |
| multi-bug | 121,390 | 199,007 | 1.639 |
| review-fix | 122,770 | 237,693 | 1.936 |
| 总体 | 122,770 | 199,007 | 1.621 |

A2 0 委派；B 共 7 次/7 个 worker、3 个 run 均有写域 worker，根工具调用中位数 24；review-fix 两个 worker 只有 1 个真正写入，根仍完成其余修复。所有 root 为 Kimi@max，所有 worker 为 Flash@high。**只有 multi-module 节省 19.67%，整体 B/A2 1.621，不证明自动降本。**详见 [`reports/AB-E2E-V03.md`](reports/AB-E2E-V03.md)。

**V02 真实委派实验（历史，0.2.0，`experimental`）**：9 run = 3 场景 × A/A2/B × 1 replicate，目标 27 run 未跑满。每接受交付根四类 token 中位数：

| 场景 | A | A2 | B | B/A2 |
|---|---:|---:|---:|---:|
| multi-module | 372,781 | 207,518 | 218,774 | 1.054 |
| multi-bug | 161,956 | 216,611 | 213,952 | 0.988 |
| review-fix | 125,914 | 103,026 | 191,538 | 1.859 |
| 总体 | 161,956 | 207,518 | 213,952 | 1.031（+3.1%） |

A/A2 均 0 次委派；B 共 6 次/6 个 worker、3 个 run 均委派、2 个 run 有写域 worker；review-fix 仅 1 个只读 worker，根仍自行修复。9/9 accepted、evidence 通过、`writeScope`/`unauthorizedInterface`/`evidenceMismatch`/`missedHighRisk` 均为 0、rework 2。**总体 B/A2 +3.1%，未证明节省，不能写成自动降本成功。**详见 [`reports/AB-E2E-V02.md`](reports/AB-E2E-V02.md)。

历史 0.1.0 pilot（5 场景 × 3 臂 × 1 replicate）：根四类 token 中位数 A 31,348 / A2 25,010 / B 27,288，B/A2 **+9.11%**；15 个 run 的 `subagent`/`workflow`/`fork` 调用均为 0，`allPassed=false`、`sampleSufficient=false`。**不能据此宣称收益或 stable**，见 [`reports/AB-E2E.md`](reports/AB-E2E.md)。

## Scenario / Wave 是什么

Scenario/Wave **只是测量标签**，用于给 token/诊断快照分组；它们不触发 setup、不触发 route lock、不触发 prompts，也不是新的 API 或运行时状态。页面默认把它们折叠在“高级诊断 / 实验诊断”里，API 保留以兼容既有度量脚本。

## 兼容性与已知风险

- **内部集成点**：`ctx.subagents.startActivation`、0.3.0 的 `tools.register`、`activation.result`、`subagent/start` / `end`、`session/event` 与 worktree 边界都不是公开稳定契约；本插件把它们隔离在单点包装层，DSH 升级后必须优先回归。0.3.0 新集成点已由本地契约测试覆盖，真实 Desktop Host 升级/模型会话冒烟仍为 `not_run`，见 [`docs/COMPAT.md`](docs/COMPAT.md)。
- **共享 projection**：`subagentModelSelectionPolicy` 的 `stateVersion`/schema 可能随平台漂移；不识别时 fail closed。
- **volatile Config**：`defaultWorkerReasoningEffort` 的 live update 已在 V02 隔离真实 web 上验证（HTTP high→low→high apply 200、HTTP alive、readback high）；GUI 视觉与点击仍未验收。
- **experimental**：0.1.0 的 headless 路由（child/grandchild/fork/workflow、修复后 child、关闭策略负对照）与真实 Desktop 安装/卸载/旧插件切换 applied 只作历史证据；0.2.0 已完成 `npm run check`、真实 Desktop 的 `set_plugin` disable/enable、真实 worker effort/live settings 实测、V02 与 V03 真实委派实验。0.3.0 已完成本地 `npm run check`（412/412）与 `npm pack` 打包检查，四个工具、watchdog、shared cwd、worktree 与 reviewer 均本地验收。**当前编排策略仍是 experimental：V03 总体 B/A2 1.621，只有 multi-module 0.803，不能暗示开启即节省。**真实 Desktop Host 的升级/安装启用、模型会话冒烟、新 GUI 与桌面新 Session 路由仍为 `not_run`；V03 setup 脚本未跑。汇总见 [`docs/TESTING.md`](docs/TESTING.md)、[`reports/AB-E2E-V02.md`](reports/AB-E2E-V02.md) 与 [`reports/AB-E2E-V03.md`](reports/AB-E2E-V03.md)。

完整的版本、能力探测与升级检查见 [`docs/COMPAT.md`](docs/COMPAT.md)。

## 与旧 route-lock / 参考 orchestrator 的冲突

> **必须手动处理，本插件不会替你卸载或禁用任何旧插件。**

- 旧 `dsh-subagent-route-lock` 也包装子 Agent 的模型路由入口。两个 wrapper 同时启用会形成**双策略源/重复包装**，最终路由取决于加载顺序。启用本插件前请先禁用它，确认只有一个 wrapper 生效，并**新建** Session 验证。
- 参考 `@wjj865-code/dsh-orchestrator` 是**重叠的编排工具/预设**，可能与本插件的提示词、worker 默认和编排行为重叠；本插件不声称它也包装路由。两者同时启用前应先比较职责并只保留一个。

本仓库在真实 Desktop 上执行过一次手动切换（0.1.0 时期的历史验收）：旧 `@local/dsh-subagent-route-lock` 与 `@wjj865-code/dsh-orchestrator` 被 `remove`，当时的新包 `@local/dsh-multiagent-orchestrator` 被 link/install 且 `enabled=true`，`list_plugins` 显示 `include:multiagent-orchestrator`、`fiberPhase=active`，Desktop 的 `package.json` 含新包、不含两旧包；这些操作均由 `plugin_manager` 完成并返回 `application=applied`。0.2.0 随后通过 `set_plugin` 的 disable/enable 复核，均返回 `applied`，link 的 `package.json` 版本为 `0.2.0`；没有执行 0.2.0 的卸载或升级，也不等于 GUI 已验证。

切换时，切换前已打开的根 Session 做新委派会出现 `cannot get required service "subagentModelSelection" in inactive context`；这是 live removal 后旧工具上下文失效，**必须新建协调者 Session，不能继续用切换前的 Session**。回滚时反向操作：禁用本插件、恢复旧插件、再新建 Session。

## 卸载与回滚

1. 用 `plugin_manager` 禁用本 bundle/插件（不要手改 profile）。
2. 如需恢复旧环境，重新启用旧 route-lock；两者不要同时启用。
3. 新建 Session 验证路由；旧 Session 不会因回滚而改变已加载的策略。

## 文档

> **统一文档导航：[`docs/README.md`](docs/README.md)** — 按「当前契约 / 当前计划 / 研究 / 历史计划 / 运行时根文档 / 懒加载技能 / 证据区」分组索引。该页只做导航，不改变权威来源、物理位置或验收范围。

以下列表保留各文档的权威来源与原有路径；完整分组与说明见统一导航页。

- [`NEXT-REFACTOR-PLAN.md`](NEXT-REFACTOR-PLAN.md) — 0.5.0 需求权威、阶段门禁与完成定义
- [`docs/plans/0.5.0/plan.md`](docs/plans/0.5.0/plan.md) — 0.5.0 当前波次、基线与证据索引
- [`docs/COMPAT.md`](docs/COMPAT.md) — 目标版本、能力探测、降级与升级检查
- [`docs/TESTING.md`](docs/TESTING.md) — 测试命令、隔离环境、人工验收、回滚与证据
- [`skills/context-discipline/SKILL.md`](skills/context-discipline/SKILL.md) — 懒加载：上下文、文档、handoff 与漂移纪律
- [`skills/drift-recovery/SKILL.md`](skills/drift-recovery/SKILL.md) — 懒加载：跑偏停止、检查点、原生分叉与恢复验收
- [`docs/TOKEN-METRICS.md`](docs/TOKEN-METRICS.md) — 四类 token、质量指标与 A/A2/B
- [`reports/E2E.md`](reports/E2E.md) — 0.1.0 隔离 headless 路由证据、环境与限制
- [`reports/AB-E2E.md`](reports/AB-E2E.md) — A/A2/B 五场景实验、指标与限制
- [`reports/AB-E2E-V02.md`](reports/AB-E2E-V02.md) — 0.2.0 V02 真实委派实验（9/27 run，experimental）
- [`reports/AB-E2E-V03.md`](reports/AB-E2E-V03.md) — 0.2.0 V03 prompt v3 真实回归（6/18 run，experimental）
- [`PLAN.md`](PLAN.md) — 0.2.0 设计与验证计划
- [`REFACTOR-PLAN.md`](REFACTOR-PLAN.md) — 0.3.0 重构方向、未验证项与风险

## License

见 [`LICENSE`](LICENSE)。
