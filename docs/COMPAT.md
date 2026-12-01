# 兼容性

插件版本：`0.3.0`（experimental，refactor）。目标环境：DeepSeek Harness Desktop `@deepseek-ai/dsh@0.2.2-rc.5`。本文区分**本地验收**与**真实 Host 运行时验收**：0.2.0 的完整 `npm run check`、真实 Desktop `set_plugin` disable/enable、真实 worker effort/live settings 与 V02/V03 均有历史记录；0.3.0 的四个 root-only 工具、watchdog、shared cwd、opt-in worktree、continuable reviewer 与新增内部集成点已在本地 `npm run check`（412/412）和打包检查中验收（reviewer 队列 `dispose` 会 interrupt 在飞 reviewer 的当前 turn），**真实 Desktop Host 的升级/安装启用、模型会话冒烟与 GUI 仍为 `not_run`**，不得把本地通过当作真实 Host 已兼容。0.1.0 运行时证据见 [`reports/E2E.md`](../reports/E2E.md)，不得当作 0.2.0 或 0.3.0 已兼容。

## 版本矩阵

| DSH 版本 | 状态 | 说明 |
|---|---|---|
| `0.2.2-rc.5` | 目标版本 | `engines.dsh` 允许；0.2.0 `npm run check` exit 0（301/301 tests、31 项语法、Client 65,502 B raw / 20,604 B gzip），真实 Desktop `set_plugin` disable/enable `applied`；worker effort/live settings 与 V03 6/18 run 已实测；新 GUI、桌面新 Session 路由、V03 setup 脚本、卸载/升级仍 `not_run` |
| `0.2.x` 其他版本 | 未知 | 未验证；`startActivation`、projection `stateVersion` 与 settings schema 均可能不同 |
| `<0.2.2-rc.5` | 不支持 | `engines.dsh` 拒绝安装 |
| `>=0.3.0` | 不支持 | `engines.dsh` 上界为 `<0.3.0-0`，需先完成升级评审 |
| `0.2.2-rc.5` + 插件 `0.3.0` | **本地通过（真实 Host `not_run`）** | `npm run check` exit 0（412/412），`npm pack` 40 files / 175,186 B 含四个工具与 worktree/reviewer/watchdog；真实 Desktop Host 升级/安装启用与模型会话冒烟未执行 |

Node.js 要求 `>=22.15.0`。模型后端必须支持 `capabilities.agentOptions`；否则路由包装会明确报错，不声称已纳管。0.2.0 唯一新增 runtime dependency 为 `@deepseek-ai/schemastery ~3.19.0`，用于公开的 volatile `Config`；0.2.0 的历史状态是「新增模型工具为 0」。**0.3.0 已新增四个 root-only 模型工具（`code_probe` / `verify` / `delegate_many` / `wait_children`），只在 root Agent 注册，`modelTools=false` 可整体关闭；本地注册/契约测试通过，真实 Desktop Host 升级/模型会话冒烟 `not_run`。** Config 默认值为 `modelTools=true`、`watchdog=true`、`watchdogIntervalMs=30000`、`watchdogStallMs=300000`、`watchdogNotify=false`。

## 设计期核对的接口（rc.5）

以下是设计时在已安装 rc.5 源码中核对过的位置，用于固定实现假设；该表不替代运行时验收，实际 e2e 结果见 [`reports/E2E.md`](../reports/E2E.md)。

| 能力 | 位置 | 本插件的用法 |
|---|---|---|
| 子 Agent 模型请求判定 | `dsh-tool-subagent/src/model-selection.ts:107` | 完全缺省的显式模型请求会落到工具配置或父路由，因此需要 route lock |
| 根模型选择 | `dsh-agent-default-model/src/index.ts:67-94` | `currentSelection()` 读、`saveSelection()` 作为公开备选 |
| 设置读写 | `dsh-settings/src/index.ts:302-360` | `describe()` / `update()` / `replace()`，`update()` 带 expected revision |
| 旧的全局读取 | `model-selection-settings.ts:82` | `current()` 为 private，且读取进程级当前值；新实现**不再使用** |
| Session policy projection | `model-selection-policy.ts` | 复写同 key/stateVersion/schema，按父 Session 实际策略读取 |
| 插件公开 Config | `@deepseek-ai/schemastery` | `prompts` 与 `defaultWorkerReasoningEffort` 的 volatile Config；0.2.0 不注册模型工具；0.3.0 注册四个 root-only 工具并新增 `modelTools` / `watchdog` 等配置（本地验收通过，真实 Desktop Host `not_run`） |

## 0.3.0 新增内部集成点（本地契约测试通过，真实 Desktop Host `not_run`）

| 集成点 | 设计期假设 | 0.3.0 状态 |
|---|---|---|
| `tools.register` | 注册 `code_probe` / `verify` / `delegate_many` / `wait_children` 四个 root-only 工具；参数、render 上限、错误状态与 signal/timeout 由插件自设 | 本地注册/契约测试通过；真实 Desktop Host `not_run` |
| `startActivation` 的 `activation.result` | 由插件持有每个 activation 的 `{ output, structured, stopReason }`，供 `wait_children` 回收；schema 缺失或校验失败必须显式报错 | 本地契约测试通过；真实 Host `not_run` |
| `subagent/start` 与 `subagent/end` | Host 侧事件用于 watchdog 状态表与异常检测 | 本地契约测试通过；真实 Host `not_run` |
| `session/event` | Host 侧事件流用于重复/循环检测与 handoff 信号 | 本地契约测试通过；真实 Host `not_run` |
| worktree 边界 | 仅 Git checkout 隔离；要求 ≥2 worker 且每项 `name`/`writeScope`/`acceptance`；仅 POSIX（Windows 拒绝 `unsupported-platform`）；沙箱写边界来自 Session workspace root，不随 cwd 自动收窄 | 真实临时 Git fixture 与本地契约测试通过；真实 Host `not_run` |

以上均为内部契约，不是公开稳定 API；本地契约测试与真实 Desktop Host 冒烟必须分开记录，不得把本地通过写成真实 Host 已通过。reviewer 队列的 `dispose` 会通过 `subagents.interrupt(childId, { kind: 'ancestor' })` 中断在飞 reviewer 的当前 turn（本地测试断言 `interrupted:1`），空闲 reviewer 不重复中断。`maxDepth` / `maxActiveSubagents` 仍不修改；超过 `maxActiveSubagents` 会抛错而非排队，批量工具必须自行分批并保留未派发项。

## 能力探测与降级

setup preview 与启动诊断都会探测；缺失能力时显式报错，不静默禁用保护。

| 能力 | 缺失时的行为 |
|---|---|
| `llm` 模型目录与 `resolveCallConfig` | 拒绝 preview；允许手工输入后重新解析，不展示伪造列表；取消返回 `ROUTE_PREFLIGHT_ABORTED` 且不写配置 |
| `settings.describe/update/replace` | setup 不可用并报错；不退回私有字段写入 |
| `agent.model.select/current` | `bindCoordinator` 失败并报错；不声称新 Session 已绑定 |
| 共享 `subagentModelSelectionPolicy` projection | 启动诊断失败；route lock fail closed，不继承父 Kimi |
| `subagents.startActivation` | 明确报“route lock 不可用”；不静默放行 |
| 外部后端的 `capabilities.agentOptions` | 明确报错；不声称已纳管 |
| 插件 settings namespace `multiagent-orchestrator` | worker 默认 effort 回落到 Config/空；不编造已写入值 |
| token/timing/model 观测投影 | 相关字段标 `not_run`；不估算、不新建通用 Remote |

## 隔离 headless 实测（2026-12-01，0.1.0 历史证据）

在临时 `DSH_HOME=/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu` 的 `dma-e2e` profile 上，用真实 `headless` 请求核对 Session 日志（不是模型自述）：

- 根 Session：`moonshotai-cn/kimi-k3.1-pro`，effort `max`（`adapterDefaultEffort=false`），工具 24 个。
- 普通 child、递归 child + 两个 grandchild、fork、workflow：全部 `deepseek-account/deepseek-flash`，effort `high` 且 `adapterDefaults.reasoningEffort=true`，即采用 adapter 默认而非继承根的 `max`；工具同为 24 个，schema SHA-256 一致。
- 修复后 child `fc8a3f97…`（root `session-70a205a4…`）：Flash、depth 1、`--expect-no-parent-effort` 全部通过。
- 负对照：`subagent-model-selection-settings.enabled=false` 时，root `session-1861a038…` → child `73e20f00…` 真实继承 `moonshotai-cn/kimi-k3.1-pro` + `max`，断言通过；随后已恢复 Flash 设置。
- Session policy：`allowedModels` 仅 `deepseek-account/deepseek-flash`，`invalidEntries=0`；官方 `subagent-model-selection-settings` 由 bundle patch 加载。
- fail closed：一次缺少 policy 的根 Session 委派被明确拒绝，未回填；新建 Session 后通过（单次观察，未覆盖全部矩阵）。
- 递归测试的 profile 显式设置 `maxDepth: 2`、`maxActiveSubagents: 20`；这是测试环境配置，不是本插件写入，也不是默认值。

以上是 0.1.0 的证据，不证明 0.2.0。0.2.0 未覆盖/未运行：新 GUI 视觉与交互、桌面新 Session 路由、V03 的 setup 脚本（复用 V02 证据）、V03 目标 18 run 未跑满、卸载/升级、其他 provider/后端、重启持久化。真实 worker effort 与 live settings 已由 V02 验证；V03 是最新 prompt v3 的 6/18 run 回归（总体 B/A2 1.621，仅 multi-module 0.803，未证明节省），V02 的 9/27 run、+3.1% 保留为历史。

## 真实 Desktop 切换（2026-12-01，0.1.0 历史证据，非 headless 证据）

真实 Desktop profile 已通过 `plugin_manager` 完成一次切换，返回均为 `application=applied`：

- 旧 `@local/dsh-subagent-route-lock` 与 `@wjj865-code/dsh-orchestrator` 已 `remove`；
- 新 `@local/dsh-multiagent-orchestrator@0.1.0` 已 `install` 且 `enabled=true`；
- `list_plugins` 显示 `include:multiagent-orchestrator`、`fiberPhase=active`；
- Desktop `package.json` 的 dependencies/bundles 已包含新包，不再包含两个旧包。

这不是 GUI 验收，也不能用 headless 代替桌面路径：

- 切换前已打开的根 Session 做新委派会报 `cannot get required service "subagentModelSelection" in inactive context`；这是 live removal 后旧工具上下文失效，**必须新建协调者 Session**，不能继续用切换前 Session。
- `dsh --profile desktop headless` 被本机拒绝：`profile desktop is managed exclusively by Electron application`，因此不是可用验收路径。
- 右侧后台浏览器/桌面 GUI 仍为 `authentication required`；GUI 视觉与桌面新 Session 路由仍 `not_run`。

## 路由兼容语义

1. 显式、完整且在 allowlist 内的 `provider/model` 保留；显式 effort 保留。
2. 缺省、残缺或越权路由取 `allowedModels[0]`；配置了 worker 默认 effort 时强制使用默认，否则用 own-property `reasoningEffort: undefined` 清除继承 effort。
3. 显式允许的请求保留其显式 effort；只有 effort 缺省时才补 worker 默认。官方 `allowedModels` 仍只存 provider/model，effort 在插件 `multiagent-orchestrator` namespace 与 Config 中。
4. route lock 显式 `enabled=false` 时完全不注入：skip 归一化、skip 默认 effort，也不做 fallback。
5. 包装层在归一化后再次执行 `resolveCallConfig`；失败记录 `preflight_failed`，不回退父路由。
6. projection `stateVersion`/返回值形状不识别：fail closed，提示升级或重新 setup。
7. 父 Session 无 policy（旧 Session、null、冷恢复异常）：enforce 模式报 `ROUTE_POLICY_MISSING_NEW_SESSION_REQUIRED`；只有显式 audit 模式才放行并告警一次。
8. Session policy 缺失不等于“无限制”，也不等于“已锁定”。

## rc.5 集成修正（已回归）

- Cordis 服务查询先走 `ctx.get(name)`：真实 Host 在未声明 `inject` 时读取 `ctx[name]` 会抛错，之前会让 route lock 被静默跳过。
- projection 注册释放同时兼容 rc.5 的 effect disposer（函数/thenable）与 `handle.dispose()`；避免升级后注册残留。
- setup HTTP 只接受 owner-only 的 `/api/...` 精确路径，默认 `/api/multiagent-orchestrator`；非 `/api` 或含非法 segment 的路径直接拒绝。

对应回归在 `npm test`（260/260）中覆盖；桌面进程内的真实 Host 回归仍归入 GUI 验收 `not_run`。

## 旧 route-lock 与参考 orchestrator

旧部署中可能同时存在 `dsh-subagent-route-lock` 与参考 `@wjj865-code/dsh-orchestrator`，风险不同；若你的 profile 仍同时启用它们，按下面的顺序处理：

- 旧 `dsh-subagent-route-lock` 也包装子 Agent 的路由入口；与本插件叠加会产生**双 wrapper/双策略源**，最终路由取决于加载顺序。
- 参考 `@wjj865-code/dsh-orchestrator` 是**重叠的编排工具/预设**，风险是提示词、worker 默认与编排行为重叠；本插件**不断言**它也包装路由。
- setup preview 只提示冲突，不自动处理；
- **本插件不自动卸载、禁用或迁移旧插件**；
- 切换必须由用户手动完成，并新建 Session 验证只有一个 wrapper 生效；
- 本仓库在真实 Desktop 上执行过一次上述切换（两旧包 remove、新包 install/enable，均 `application=applied`，见上）；这是本仓库的验收记录，不改变默认行为，也不保证其他环境可复现。

## 升级 DSH 时优先回归

1. `ctx.subagents.startActivation` 的签名、返回值与清理语义。
2. 共享 projection 的 key、`stateVersion`、schema 与首事件语义。
3. `subagent-model-selection-settings` 的字段与 volatile 行为；0.2.0 插件 `multiagent-orchestrator` namespace 与公开 Config schema。
4. `settings.describe/update/replace` 的错误码、revision 与来源层。
5. Agent identity（`root` 与非 root）与 `agent/created` 的触发顺序。
6. token/timing/model 投影的字段与可用性。
7. root/worker prompt 字符预算、去重与身份选择；`agent/created` 注入时机。
8. `@deepseek-ai/schemastery` 与 Host settings live update 的兼容性：V02 隔离真实 web 已验证 write/readback，GUI 内仍未验收。
9. `engines.dsh` 上下界；升级后重新运行 `npm run check`。
10. 0.3.0 新增：`tools.register`、`activation.result`、`subagent/start` / `end`、`session/event` 与 worktree 边界（本地契约测试通过，真实 Desktop Host `not_run`）。
11. 0.3.0 的 shared cwd 默认、watchdog 只 log 行为（30s 间隔 / 5min stall）与 opt-in worktree 选择条件（仅 POSIX；Windows 显式拒绝），以及 continuable reviewer 的复用/新开与 dispose interrupt 边界。
