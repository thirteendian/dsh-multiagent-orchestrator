# 测试与验收

本文给出可执行命令、隔离环境、人工验收与证据格式。**未运行或未通过的项必须保留 `not_run` / `fail`，不得在 README 或发布说明中改写成“已验证”。** `pending` 只表示“另一任务尚未交付”，同样不算通过。

## 0.5.0 文档与技能验收（P1-A）

本仓库新增稳定文档与懒加载技能后，必须同时通过以下结构检查：

```bash
node --check scripts/check-docs.mjs
node --test test/docs-0-5.test.js
npm run check:docs
```

- `AGENTS.md`：只允许稳定事实、命令、写域、文档索引与 `not_run` 口径；不得出现任务进度、日期、分支、临时 TODO、token 统计或会话 ID。
- `docs/plans/0.5.0/plan.md`：0.5.0 唯一计划入口；`progress.md`、`handoff.md` 由根独占写，状态词固定为 `not_started | in_progress | verified | blocked | not_run`，只有带证据指针的项才能写 `verified`。
- `skills/context-discipline/SKILL.md`：按需加载，覆盖不运行时压缩、原始证据/JIT、文档新鲜度、handoff 模板与新会话读取顺序；摘要不能替代原文。

以上只是本地文档结构验收；真实 Desktop 重载、真实模型会话、完整 `mountPreset` 与原生分叉恢复仍为 `not_run`，不能用本地通过替代真实 Host 证据。

## 0.5.0 P2 漂移恢复与诊断（本地结构验收）

P2 的恢复技能与文档口径由独立契约测试和文档门禁覆盖；本地通过只证明结构与条款存在，不证明真实 Host 诊断或原生分叉可用：

```bash
node --test test/drift-recovery.test.js test/docs-0-5.test.js
npm run check:docs
git diff --check
```

- `skills/drift-recovery/SKILL.md`：懒加载恢复技能，覆盖目标偏移/越域/无新证据重复/验收持续失败/假完成/上下文污染、停止编辑并保留 dirty diff、progress 记录、最后可信检查点、旧会话只读、Harness 原生分叉、无能力 `BLOCKED`、工作区备份、破坏性回滚显式授权、恢复后重跑与独立 verifier；不依赖 `dsh-chat-rewind`，不重写历史。
- `skills/context-discipline/SKILL.md`：同步 drift skill 索引，并与 handoff 触发条件、完整模板、新会话读取顺序保持一致；不自动注入摘要、不自动创建根 Session。
- 真实 Host 的诊断输出（Host 能力、cwd 来源、sandbox、pruner overlay、handoff 信号）、原生分叉与完整 `mountPreset`：**not_run**。没有真实诊断输出或分叉记录时，不写成已生效。

## 0.4.0 当前验收状态（2026-12-02）

0.4.0 在 0.3.0 基础上定稿三组修复：worker sandbox guard、完整回传与精确工具结果 pruner。本地全量 `npm run check` 通过（472/472 pass、0 fail、0 skipped、0 todo）；真实 GUI、模型会话冒烟与 Desktop Host 升级/安装启用仍 `not_run`，不写已生效。

| 项目 | 状态 | 证据 |
|---|---|---|
| 0.4.0 单元/契约测试 | **pass（472/472）** | `npm run check` 内 `node --test`：472/472 pass / 0 fail / 0 skipped / 0 todo（2026-12-02） |
| 文档与版本门禁 | **pass** | `npm run check:docs` → `exit 0`；`npm run check:version` → `exit 0`（2026-12-02 实际执行） |
| 打包 | **pass** | `npm pack --dry-run --json` `42 files`，tarball `190011 B` / unpacked `687846 B`；不含 reports/plans/tests/logs |
| `wait_children` 完整回传 | **pass（本地）** | 所有 task 的 `structured` JSON、`outputFallback`、`error`、`description` 完整，无插件字符或条数截断 |
| `delegate_many` 容量 | **pass（本地）** | 无插件 tasks 上限；Host 容量以显式错误返回 |
| 工具结果 pruner | **pass（本地）** | root patch + 后挂载 preset overlay + 主路径用 `ctx.reflect.store` 扫描 active `impl.value` 并 patch `pruneSession`（不是 loader；`internal/config` 覆盖未来 preset；strict/index 失败即拒绝；真实 detached store 测试；`dispose` 恢复原方法）；保留其它 compaction |
| worker sandbox 硬边界 | **pass（本地）** | 始终启用（不可配置、无 false 旁路；`modelTools=false` 也不能关闭；apply 无条件安装，失败必 throw）；本地 `origin=subagent` 模型/工具前 guard + 持久 `workspace-write`；root 不变；缺 policy/root、加宽模式、escalation fail-closed |
| worker 外部 CLI 封堵与 shell | **pass（本地）** | `subagents.startActivation` 服务边界按 parent origin/provider capability 封堵任意 toolName，in-process 后代继承；root/local 不受影响；两个知名工具 guard 仅纵深；OS bash/pwsh `workspace-write` |
| 初始专业/证据面细拆 | **pass（提示词契约）** | 不设固定数；下一波综合 worker 只建议，root 终审 |
| 0.4.0 GUI / 真实模型会话冒烟 | `not_run` | 未升级/安装启用 profile，未做真实模型调用；完整 mountPreset 场景亦未做 |
| 卸载语义 | **pass（本地）** | 卸载只移除 guard；不宣称持久 `workspace-write` 记录仍被强制 |

本轮实际执行（2026-12-02）：

- `npm run check` → `exit 0`；`node --test` 472/472 pass、0 fail、0 skipped、0 todo。
- `env HOME=/tmp/dma-fin-home npm_config_cache=/tmp/dma-fin-cache npm_config_logs_dir=/tmp/dma-fin-logs npm pack --dry-run --json --ignore-scripts` → `exit 0`：`42 files`，tarball `190011 B` / unpacked `687846 B`；不含 `reports/`、`PLAN*`/`REFACTOR*`、`test/` 或测试日志。直接 `npm pack --dry-run --json` 在该沙箱因 `~/.npm/_logs` 不可写而失败，改用隔离 HOME/cache 后通过；该限制不影响包内容。
- `npm run check:docs` → `exit 0`；`npm run check:version` → `exit 0`。
- 未安装或启用 profile，未做真实 GUI/模型会话冒烟。

## 0.3.0 历史验收状态（2026-12-01，保留）

0.3.0 是 refactor 版本；**本地全量 `npm run check` 已通过**（2026-12-01，412/412 tests、0 fail、0 skipped），包含真实临时 Git fixture 的 `test/worktrees.real.test.js`。本轮未安装/启用 profile，未做 token/价格实验，也不宣称真实 Desktop Host 升级/模型会话冒烟或 GUI 已验收。

| 项目 | 状态 | 证据 |
|---|---|---|
| 文档与版本门禁 | **pass** | `npm run check:docs` → `exit 0`；`npm run check:version` → `exit 0`（2026-12-01 实际执行） |
| 0.3.0 单元/契约测试 | **pass（412/412）** | `npm run check` 内 `node --test`：412 pass / 0 fail / 0 skipped / 0 todo（2026-12-01） |
| 四个 root-only 工具（`code_probe` / `verify` / `delegate_many` / `wait_children`） | **pass（本地）** | 只在 root Agent 注册；本地注册/契约测试通过；`npm pack` 含 `src/tools/delegation.js`、`src/tools/probe-verify.js`；真实 Desktop Host 升级/模型会话冒烟 `not_run` |
| watchdog（默认只 log） | **pass（本地）** | 默认 log-only、显式 `watchdogNotify` 才提示根；本地故障注入测试通过；真实 Host `not_run` |
| 共享 cwd 默认 | **pass（本地）** | shared 批次沿用调用方 cwd 并拒绝重叠 `writeScope`；本地测试通过 |
| opt-in worktree 隔离 | **pass（本地 + 真实 fixture）** | `test/worktrees.real.test.js` 的 `real createBatch isolates two worktrees on one base commit without touching the main checkout` 通过（约 8.8s）；仅 POSIX，Windows 显式拒绝 `unsupported-platform`；不自动合并/清理 |
| continuable reviewer | **pass（本地）** | 同 `key`+`domain` 低/中风险复用同一 reviewer，高风险/`fresh`/不同 domain 新开；`self` 自审拒绝；插件 `dispose` 会 interrupt 在飞 reviewer（本地断言 `interrupted:1`），空闲 reviewer 不重复中断 |
| Config 新开关字段 | **pass（已冻结）** | `modelTools=true`、`watchdog=true`、`watchdogIntervalMs=30000`、`watchdogStallMs=300000`、`watchdogNotify=false` |
| 0.3.0 GUI | `not_run` | 沿用 0.2.0 的 `authentication required` 限制，未做视觉/交互验收 |
| 真实 Desktop Host 升级/模型会话冒烟 | `not_run` | 未升级/安装启用 profile，未做真实模型调用、桌面 Session 路由与重启持久化 |
| 新增模型工具计数 | 0.2.0 为 0；0.3.0 为 4（root-only） | 0.2.0 为历史事实；0.3.0 本地注册 4 个，真实 Desktop Host 升级/模型会话冒烟 `not_run` |

本轮实际执行（2026-12-01）：

- `npm run check` → `exit 0`；`node --test` 412/412 pass、0 fail、0 skipped、0 todo，含真实临时 Git fixture（约 8.8s）。
- `npm run check:docs` → `exit 0`；`npm run check:version` → `exit 0`。
- `env HOME=/tmp/dma-final-home npm_config_cache=/tmp/dma-final-cache npm_config_logs_dir=/tmp/dma-final-logs npm pack --dry-run --json --ignore-scripts` → `exit 0`：40 files，tarball 175,186 B / unpacked 636,628 B；只含发布文件，不含 `reports/`、`PLAN*`/`REFACTOR*`、`test/` 或测试日志；含 `src/tools/delegation.js`、`src/tools/probe-verify.js`、`src/watchdog.js`、`src/worktrees.js`、`src/reviewers.js`。直接 `npm pack --dry-run --json` 在该沙箱因 `~/.npm/_logs` 不可写而失败，改用隔离 HOME/cache 后通过；该限制只影响日志目录，不影响包内容。
- 未安装或启用 profile，未运行 token/价格实验，未做真实 Desktop Host 升级/模型会话冒烟。

## 0.2.0 历史验收状态（2026-12-01，保留）

以下为 0.2.0 的验收记录，**不证明 0.3.0**；0.3.0 当前状态见上表。

环境：DSH `0.2.2-rc.5`、Node `v25.5.0`、macOS 26.5.2 arm64。0.2.0 实现了新的 Config、prompts、setup 交互与 worker effort 读取；真实 Desktop 已执行 `set_plugin` disable/enable，但**没有在真实 GUI 上执行新验收**。

| 项目 | 状态 | 证据 |
|---|---|---|
| 0.2.0 单元/契约测试 | **pass**（301/301） | `npm run check` 内 `node --test`，0 fail / 0 skipped |
| 语法/文档/版本/构建门禁 | **pass**（`npm run check` exit 0） | 31 项语法检查、docs、version、Client build 与体积门禁全部通过；独立质量验收 |
| Client 体积 | **pass**（65,502 B raw / 20,604 B gzip） | 预算 65,536 B |
| 新增模型工具 | **pass（静态）** | 源码仍无模型工具注册；**新增模型工具为 0** |
| 不修改 `maxDepth`/`maxActiveSubagents` | **pass（静态）** | 插件无写入 |
| 0.2.0 新 GUI 视觉/交互 | `not_run` | 右侧后台浏览器仍 `authentication required`；未做视觉/键盘/窄栏验收 |
| 插件自身 settings live update | **pass（V02）** | 隔离真实 web 上 HTTP high→low→high apply 均 200、apply 后 alive、readback high；medium 被 `ROUTE_PREFLIGHT_FAILED` 拒绝 |
| 真实 worker effort | **pass（V02/V03）** | B worker 为 Flash@high 且是普通缺省 child；V03 所有 root Kimi@max、worker Flash@high |
| V03 真实回归（prompt v3） | **experimental（6/18 run）** | 3 场景 × A2/B × 1 replicate；6/6 accepted；总体 B/A2 1.621，仅 multi-module 0.803，未证明节省 |
| V02 真实委派 A/A2/B | **experimental（9/27 run，历史）** | 3 场景 × A/A2/B × 1 replicate；9/9 accepted；B 6 次委派/6 worker；总体 B/A2 +3.1% |
| 0.2.0 安装与 enable/disable | **pass（applied）** | 真实 Desktop link 的 `package.json` 为 `0.2.0`；`set_plugin` disable/enable 均 `applied`；`list_plugins` active |
| 0.2.0 可移植安装（临时 DSH_HOME） | **pass** | `dsh plugin --profile portable add` tgz exit 0；profile 含本包与 schemastery 依赖；dump-config 含插件；Host import smoke 通过 |
| 0.2.0 卸载/升级 | `not_run` | 未执行 0.2.0 的卸载或升级 |

可移植安装证据：临时 `DSH_HOME=/tmp/dma-portable-install.kGOOSV`，命令
`DSH_HOME=... dsh plugin --profile portable add /Users/yuxuan/Project/dsh-multiagent-orchestrator/dist/local-dsh-multiagent-orchestrator-0.2.0.tgz`
exit 0；临时 profile 同时出现本包 `0.2.0` 与 `@deepseek-ai/schemastery@3.19.0`，`--dump-config` exit 0 且含 `multiagent-orchestrator`，Host import smoke exit 0 且 `Config`/apply 导出存在。它证明 installer 会安装依赖，不是只解包。

限制：pnpm store 命中 `reused=4/downloaded=0`，**冷机器联网安装未测**；没有启动真实 web；profile manifest 保存绝对 `file:tgz` 路径，移动 tgz 会影响后续重装。GUI 仍为 `not_run`；V03 只有 6/18 run、1 replicate，仍为 `experimental`。

## 0.1.0 历史证据（不作为 0.2.0 验收）

| 项目 | 状态 | 证据 |
|---|---|---|
| headless child/grandchild/fork/workflow 路由 | **pass（0.1.0）** | `18c2dc57…`、`131fb248…`、`5dc01103…`、`1195aba3…`、`2807e5ef…`、`120ca48b…`：Flash/high，24 工具 |
| 修复后 child / 关闭策略负对照 | **pass（0.1.0）** | `fc8a3f97…` 通过；`73e20f00…` 在 settings disabled 时继承 Kimi/max，随后恢复 Flash |
| 缺 policy fail closed | **pass（单次观察）** | 缺 policy 的根 Session 委派被拒绝，未回填；新建后通过 |
| 0 新增模型工具 | **pass（0.1.0）** | 真实请求 24 个原生工具，根/子 schema 一致 |
| 真实 Desktop 安装/卸载/旧插件切换 | **pass（applied，0.1.0）** | 两旧包 `remove`、新 `0.1.0` `install`/`enabled`；均 `application=applied` |
| 切换前旧 Session 继续委派 | **fail（预期）** | `cannot get required service "subagentModelSelection" in inactive context`；只能新建 |
| 桌面 GUI / 桌面新 Session 路由 | `not_run` | 仍 `authentication required`；不能用 headless 替代 |
| A/A2/B 五场景 × 3 臂 × 1 replicate | **experimental（0.1.0）** | 15/15 run、54/54 acceptance、24/24 evidence；中位数 A 31,348 / A2 25,010 / B 27,288，B/A2 **+9.11%**；0 次委派；见 [`reports/AB-E2E.md`](../reports/AB-E2E.md) |

详细会话 ID、请求字段与限制见 [`reports/E2E.md`](../reports/E2E.md)；A/A2/B 的指标与限制见 [`reports/AB-E2E.md`](../reports/AB-E2E.md)。

真实 Desktop 的切换不是 GUI 验收：`plugin_manager` 全部返回 `application=applied`，但右侧后台浏览器/桌面 GUI 仍停在 `authentication required`，因此不能把“安装/卸载 applied”写成“GUI 已验证”。也不能把 `dsh --profile desktop headless` 当作替代路径：本机明确拒绝 `profile desktop is managed exclusively by Electron application`。

## 命令

```bash
# 全部单元/契约测试
npm test

# 文档与版本门禁（本轮要求）
npm run check:docs
npm run check:version

# 语法、测试、文档、版本、Client 构建与体积门禁
npm run check

# 检查实际打包内容（不发布；跳过 prepack 以便读取精确 JSON 体积）
npm pack --dry-run --ignore-scripts
```

`npm run check` 覆盖 `scripts/check-syntax.mjs`、`check-docs.mjs`、`check-version.mjs`、`build-client.mjs`、`check-client-size.mjs`；任何一环失败都必须修到通过，不得跳过并宣称通过。0.2.0 已由独立质量验收执行完整 `npm run check`（exit 0，301/301 tests、31 项语法检查、Client 65,502 B raw / 20,604 B gzip）。

0.2.0 打包产物为 `dist/local-dsh-multiagent-orchestrator-0.2.0.tgz`，SHA-256 `f3dceb12bf292408becbb98b175783173665bb0d263456803fddeb71d501647f`；产物存在不代表 GUI 或桌面路由已验收。

### 真实 Session 断言

```bash
node scripts/e2e-session-assert.mjs \
  --file "$DSH_HOME/sessions/<cwd-slug>/<session-id>/session.v4.jsonl.zstd" \
  --expect-origin subagent \
  --expect-depth 1 \
  --expect-parent <parent-session-id> \
  --expect-route deepseek-account/deepseek-flash \
  --expect-no-parent-effort
```

`--expect-no-parent-effort` 要求每个 `request/header` 都标 `adapterDefaults.reasoningEffort=true` 或没有 effort，即 effort 来自 worker/adapter 默认，而不是显式继承根的 `max`。脚本只读日志，不联网、不改 Session。

### headless 复现（测试环境）

```bash
DSH_HOME=/tmp/<isolated-home> \
  dsh --profile dma-e2e \
      --permission-mode workspace-write \
      --approval-policy never \
      --json "只回复 CHILD_OK，不要调用其他工具。" \
  > root.jsonl 2> root.stderr
```

profile 需包含 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-headless` 与本插件 bundle，并配置根模型、worker policy 与（仅递归测试）`maxDepth: 2`。不要复用真实 Desktop profile。

## 隔离环境

端到端与 HTTP 验收必须在隔离环境执行，**不污染真实 Desktop profile**：

1. 使用临时 `DSH_HOME`，不要写 `~/.dsh/profiles/desktop`。
2. profile 通过 bundle 依赖指向本仓库（e2e 用的是 `link:`），或先用 `plugin_manager` 安装到该临时 profile。
3. 只在该隔离环境安装、启用、禁用与回滚。
4. 测试结束后删除临时目录；真实 profile 的设置、Session 与旧插件保持不变。

0.1.0 的 e2e `dma-e2e` profile 由 shipped `headless` 派生，根模型固定为 `moonshotai-cn/kimi-k3.1-pro` + `max`，`subagent-model-selection-settings.allowedModels` 仅 `deepseek-account/deepseek-flash`，并把 `subagent.maxDepth` 设为 2、`maxActiveSubagents` 设为 20 以允许 grandchild。**这两项是测试 profile 的显式配置，不是插件写入，也不是默认值。**

该 profile 由 `link:` 直接加载 bundle，因此**本报告的 headless 结果不能替代 `plugin_manager` 安装路径的验收**。真实 Desktop 的安装/卸载/旧插件切换已另行通过 `plugin_manager` 执行并 `applied`（见状态表），但桌面 GUI 与桌面新 Session 路由仍未验收。临时目录与凭据不进入仓库。

不接受“在本机真实 profile 上装一下试试”作为证据。

## 0.1.0 端到端矩阵（历史）

| # | 场景 | 期望 | 本次状态 |
|---|---|---|---|
| 1 | 空配置 setup：模型解析 → 第一次点击 preview → 第二次点击确认写入（Host 内部 readback）；create+bind 可选 | 设置持久化；之后的新根对话默认继承 | `not_run`（GUI 未验收） |
| 2 | 新协调者 Session 首次真实请求 | `agent.model.select` 生效，根路由正确 | **pass**：四个旧根 Session 与 `session-70a205a4…`、`session-1861a038…` 均为 Kimi/max |
| 3 | child / grandchild / fork / workflow | 各自实际路由符合 Session policy | **pass**：全部 Flash/high，effort 为 adapter 默认；修复后 `fc8a3f97…` 通过 |
| 4 | workflow/API 发显式允许路由 | 保留 provider/model/effort | 单元 pass；e2e `not_run` |
| 5 | 缺省 / 残缺 / 越权路由 | 归一化为 `allowedModels[0]`，清除继承 effort | 单元 pass；e2e `not_run` |
| 6 | 外部后端不支持 `agentOptions` | 明确报错，无静默父 Kimi 回退 | `not_run` |
| 7 | 旧 Session（无 policy） | `ROUTE_POLICY_MISSING_NEW_SESSION_REQUIRED`，不回填 | **pass（单次观察）** |
| 8 | 重启隔离 Host | 设置持久化；新 Session policy 正确 | `not_run` |
| 9 | 旧 route-lock / 参考 orchestrator 与新插件 | 旧包移除、新包启用；**不断言路由已验证** | **pass（applied，仅切换）**：真实 Desktop 已 remove 两旧包、install/enable 新包；均 `application=applied`；GUI/新 Session 路由另列 `not_run` |
| 10 | setup 并发/部分失败 | `planHash` 失效、CAS 冲突、逆序恢复并报告缺口 | 单元 pass；e2e `not_run` |
| 11 | 未确认、无 `planHash`、Agent 直接调用、任意 settings 字段 | 全部拒绝 | 单元 pass；e2e `not_run` |
| 12 | 根工具清单 | 不出现任何新模型工具名 | **pass**：24 个原生工具，schema 一致 |
| 13 | settings `enabled=false` 负对照 | 不启用 route lock，child 真实继承根 Kimi/max | **pass**：root `session-1861a038…` → child `73e20f00…`，effort/max 断言通过；随后恢复 Flash |
| 14 | 修复后的 Cordis 服务查询、注册释放与 `/api` 路径 | 真实 Host 不再跳过 route lock；旧 disposer 形态可释放；非 `/api` 路径被拒绝 | 单元/契约 pass（含 `host-core`、`setup-http`）；桌面进程内回归随 GUI 验收仍 `not_run` |
| 15 | 真实 Desktop 切换后旧 Session 继续委派 | 明确失败并提示新建；不回填 | **fail（预期）**：报 `cannot get required service "subagentModelSelection" in inactive context`；只能新建 |
| 16 | 真实 Desktop 切换后新建协调者 Session | 根路由正确、单页可用 | `not_run`（GUI 仍 `authentication required`） |

## V03 真实回归（0.2.0，prompt v3，experimental）

来源：[`reports/AB-E2E-V03.md`](../reports/AB-E2E-V03.md)、`reports/ab-e2e-v03-{runs,summary}.json`、`scripts/run-ab-e2e-v03*.mjs`。共 **6 run = 3 场景 × A2/B × 1 replicate**，目标 18 run，**未跑满**。prompt v3：ROOT 1,199/1,500、WORKER 417/1,000 字符，bundle SHA-256 `d8fc3c85da126cf899c1375e48138ac5e429c2c038ecc502bc092e35c3528062`。

| 场景 | A2 | B | B/A2 |
|---|---:|---:|---:|
| multi-module | 190,344 | 152,900 | 0.803（省 19.67%） |
| multi-bug | 121,390 | 199,007 | 1.639 |
| review-fix | 122,770 | 237,693 | 1.936 |
| 总体 | 122,770 | 199,007 | 1.621 |

| 指标 | 结果 |
|---|---|
| 结束 / 验收 | 6/6 exit 0、6/6 accepted；acceptance/evidence 均为 1；无 transport 失败或重跑 |
| 质量 | `writeScope=0`、`unauthorizedInterface=0` |
| 委派 | A2 0；B 7 次/7 worker，3/3 run 有写域 worker；根工具中位数 24 |
| 重复工作 | `duplicateRootReads` A2 8 → B 3；`duplicateBuild` A2 5 → B 2 |
| 路由 | 所有 root Kimi@max，所有 worker Flash@high |

review-fix 的两个 worker 只有 1 个真正写入，根仍完成其余修复。**V03 只在 multi-module 省 19.67%，整体 B/A2 1.621，不能把委派次数当成节省。**V03 的 setup 脚本未独立运行，复用 V02 证据。后续开放项是按任务规模/合并小修复给一个 worker、减少等待，尚未实现。

## V02 真实委派实验（历史，0.2.0，experimental）

来源：[`reports/AB-E2E-V02.md`](../reports/AB-E2E-V02.md)、`reports/ab-e2e-v02-{runs,summary,setup}.json`、`scripts/run-ab-e2e-v02*.mjs`。共 **9 run = 3 场景 × A/A2/B × 1 replicate**，目标是 27 run，**未跑满**；这只是一次 factor probe，不是 stable/显著性结论。

| 场景 | A | A2 | B | B/A2 |
|---|---:|---:|---:|---:|
| multi-module | 372,781 | 207,518 | 218,774 | 1.054 |
| multi-bug | 161,956 | 216,611 | 213,952 | 0.988 |
| review-fix | 125,914 | 103,026 | 191,538 | 1.859 |
| 总体 | 161,956 | 207,518 | 213,952 | 1.031（+3.1%） |

| 指标 | 结果 |
|---|---|
| 验收 / 证据 | 9/9 accepted、evidence 1、`evidenceMismatch=0`、`writeScope=0`、`unauthorizedInterface=0`、`missedHighRisk=0` |
| 返工 | 2 |
| 委派 | A/A2 均 0；B 共 6 次/6 worker，3/3 run 均委派，2 run 有写域 worker；review-fix 仅 1 个只读 worker，根仍自行修复 |
| 路由 | 所有 B root Kimi@max；所有 B worker Flash@high（普通缺省 child） |
| 发布状态 | `experimental`；目标 27 run 未跑满，不能声称自动降本成功或 stable |

worker effort 的真实 HTTP 侧证据：隔离 `dma-v02web` profile 上 high→low→high apply 均 200，apply 后 HTTP 仍 alive，最终 readback 为 high；`medium` 被 `ROUTE_PREFLIGHT_FAILED` 拒绝（该 Flash 当前支持 low/high/max）。B 臂 high 来自 profile patch，不是 HTTP 写入。

后续正根据 V02 继续减少根重复读取和只派 reviewer；**不把 V02 当作最终优化**。详细限制见报告。

## 0.1.0 A/A2/B pilot（历史，experimental）

本次按 [`reports/AB-E2E.md`](../reports/AB-E2E.md) 的 arm、场景与原始记录执行 **5 场景 × 3 臂 × 1 replicate**：

| 项目 | 结果 |
|---|---|
| 运行 | 15/15 正常结束，15/15 accepted delivery |
| 脚本验收 | 54/54 pass |
| 证据检查 | 24/24 pass，`evidenceMismatches=0`，写域违规 0 |
| 每交付根四类 token 中位数 | A 31,348 / A2 25,010 / B 27,288 |
| B vs A2 | **+9.11%**（方向为变差，超出 5% noise band） |
| 委派 | `subagent`/`workflow`/`fork` 调用均为 **0** |
| 发布门禁 | `releaseStatus=experimental`，`allPassed=false`；`sampleSufficient=false` |

**结论：没有证明节省，也不能声称 stable。** 只有 1 个 replicate，且 15 个 run 完全没有触发委派，B/A2 的 +9.11% 不能归因于编排能力。按 [`docs/TOKEN-METRICS.md`](TOKEN-METRICS.md)，1 轮 pilot 只能作为观察；要进入 stable 讨论，需每个场景每组至少 3 轮并加入真实委派场景。

以上数字全部是 **0.1.0 的历史 pilot**；不得把本节的 1 轮观察写成 0.2.0 的收益或回归结论。0.2.0 的 V02 见上一节。

## 人工验收（无法自动化的部分）

- 单页的明暗主题、窄栏（390 px）、长模型名、空态与错误边界。
- 键盘操作、焦点归还、`aria-live="polite"`。
- 图标与详情页在 Plugin Manager 中正确解码、无元数据诊断、无 README 误回退。
- 面板失败时保留旧数据并显示错误；隐藏页不轮询。

以上均未执行，保持 `not_run`。人工项通过截图、操作步骤与观察结论记录。

## 影响 profile 与回滚

- 安装/启用会改变当前 profile 的 bundle 与插件列表；setup 会写 `agent-default-model` 与子 Agent 设置项，并可能新增用户偏好层。
- 回滚顺序：禁用本插件 → 恢复旧 route-lock → 新建 Session 验证。不要用回滚把旧 Session 强行改成新策略。
- 旧插件目录不得原地改写；如需恢复，使用原目录与保存的设置描述符。
- 旧 route-lock 是双 wrapper/双策略源风险；参考 orchestrator 是重叠编排工具/预设风险。本仓库已在真实 Desktop 执行过一次旧插件 remove + 新插件 install/enable，均由 `plugin_manager` 返回 `applied`；这能证明该次切换生效，但不能替代 GUI 验收，也不能保证其他环境可复现。
- 真实 Desktop 的 live removal 会让切换前根 Session 的旧工具上下文失效：新委派报 `cannot get required service "subagentModelSelection" in inactive context`。**切换后必须新建协调者 Session**，不要继续使用切换前 Session。

## 证据格式

每条验收至少记录：

```text
日期 / DSH 版本 / 隔离 profile 路径
命令或操作步骤
退出码与关键输出（失败测试名、必要尾部日志）
实际 provider/model/effort（可用时）
结论：pass / fail / not_run / pending
```

实际证据示例：

```text
2026-12-01 / DSH 0.2.2-rc.5 / DSH_HOME=/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu
node scripts/e2e-session-assert.mjs --file .../18c2dc57.../session.v4.jsonl.zstd \
  --expect-origin subagent --expect-depth 1 \
  --expect-parent session-0dfff117-a218-402f-b696-fc130539a4c5 \
  --expect-route deepseek-account/deepseek-flash --expect-no-parent-effort
exit 0; assertions: origin/depth/route/no_parent_effort 全 ok; failures: []
```

## 发布前最低门槛

- JS 语法、`node --test`、包内容、文档同源、版本、Client 体积全部通过。
- 路由硬测试与 fail closed 路径全部通过。
- 质量门槛不因短回报、省 token 或重派而退步。
- 样本不足时只发布为 experimental，并保留所有 `not_run` / `pending`。

当前状态：0.2.0 的历史验收（`npm run check` exit 0、301/301 tests、Client 65,502 B raw / 20,604 B gzip、真实 Desktop `applied`、V02/V03）**不证明 0.3.0**。0.3.0 已完成本地 `npm run check` exit 0（412/412 tests、0 fail、0 skipped，含真实 worktree fixture）与 `npm pack` 打包检查（40 files，不含 reports/plans/tests/logs）；四个 root-only 工具、watchdog、shared cwd、opt-in worktree、continuable reviewer 与新内部集成点本地验收通过。**真实 Desktop Host 升级/安装启用、模型会话冒烟、GUI 与桌面 Session 路由仍为 `not_run`**，因此 0.3.0 只能保持 `experimental`；发布前仍必须在真实 Desktop Host 上补做升级/启用与模型会话冒烟，不能沿用 0.2.0 数字或把本地通过当作真实 Host 已通过。
