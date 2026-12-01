# 隔离 headless 路由 E2E 报告

- 日期：2026-12-01
- 结论：**pass（范围受限）**——在隔离 `DSH_HOME` 的真实 headless 请求中，根/child/grandchild/fork/workflow 的模型路由与 Session policy 符合预期，并额外覆盖修复后 child 与关闭策略的负对照；真实 Desktop 的安装/卸载/旧插件切换已另行由 `plugin_manager` 执行并 `applied`；桌面 GUI、桌面新 Session 路由与重启持久化未验证。A/A2/B 另见 [`AB-E2E.md`](AB-E2E.md)。
- 插件版本：0.1.0（experimental）；目标 DSH `0.2.2-rc.5`。

## 结果摘要

| 项目 | 结果 | 关键证据 |
|---|---|---|
| 根 Session 路由 | pass | `moonshotai-cn/kimi-k3.1-pro`，effort `max`，`adapterDefaultEffort=false` |
| 普通 child | pass | `18c2dc57-cf77-4902-a77e-7e3dada2ed93`，Flash/`high`，depth 1 |
| 递归 child | pass | `131fb248-2710-4f8d-823c-e02df9f8bc65`，Flash/`high`，depth 1 |
| grandchild | pass | `5dc01103-5576-4bd6-8ee7-5f915299d1c6`、`1195aba3-45ad-4351-9faf-5c52d7af9a48`，Flash/`high`，depth 2 |
| fork | pass | `2807e5ef-56a8-4228-a26e-fd68f95ba521`，Flash/`high`，depth 1 |
| workflow | pass | `120ca48b-338e-4296-bd89-d8c3d2d0bc6a`，Flash/`high`，depth 1 |
| 修复后 child | pass | `fc8a3f97-9d94-429f-9350-e1ac5e006b69`，Flash/`high`，depth 1，no-parent-effort |
| 负对照（settings disabled） | pass | root `session-1861a038…` → child `73e20f00…`，真实继承 Kimi/`max` |
| Session policy | pass | 启用 route lock 的 Session 中，`allowedModels` 仅 `deepseek-account/deepseek-flash`，`invalidEntries=0` |
| policy emitter | pass | bundle patch 加载官方 `subagent-model-selection-settings`，Session 中实际出现 policy 记录 |
| 缺 policy fail closed | pass（单次观察） | 一次根 Session 委派被拒绝，未回填；新建后通过 |
| 新增模型工具 | 0 | 真实工具 24 个，全部为 DSH 原生；根/子 schema SHA-256 一致 |
| `maxDepth`/`maxActiveSubagents` | 未被插件修改 | 插件无写入；测试 profile 显式设 2/20 仅为允许 grandchild |

## 环境

| 项 | 值 |
|---|---|
| DSH | `0.2.2-rc.5`（`dsh --version`） |
| Node | `v25.5.0` |
| OS | macOS 26.5.2 arm64 |
| 隔离 `DSH_HOME` | `/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu` |
| profile | `dma-e2e`，由 shipped `headless` 派生 |
| 插件加载 | profile 依赖 `"@local/dsh-multiagent-orchestrator": "link:/Users/yuxuan/Project/dsh-multiagent-orchestrator"`，bundle 列表含 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-headless` 与本插件 |
| 真实 Desktop profile | 本报告的 headless 部分未使用、未写入；该 profile 的插件切换另见下文“真实 Desktop 切换（报告外证据）” |

测试 profile 的覆盖项（`profiles/dma-e2e/cordis.patch.yml`）：

- `agent-default-model`：`moonshotai-cn/kimi-k3.1-pro`，`reasoningEffort: max`。
- `subagent-model-selection-settings`：`enabled: true`，`allowedModels` 仅 `deepseek-account/deepseek-flash`。
- `subagent`：`maxDepth: 2`、`maxActiveSubagents: 20`（**仅测试配置**，用于允许 grandchild；不是插件写入或默认值）。

该 profile 用 `link:` 直接加载 bundle，**没有经过 `plugin_manager` 安装**；因此本报告的 headless 结果不验证安装器、升级、卸载或启用顺序。真实 Desktop 的安装/卸载/旧插件切换已另行执行并 `applied`（见下），但那不是本报告的 headless 证据。

## 真实 Desktop 切换（报告外证据）

2026-12-01 在真实 Desktop profile 上由 `plugin_manager` 完成一次切换，所有操作返回 `application=applied`：

- 旧 `@local/dsh-subagent-route-lock` 与 `@wjj865-code/dsh-orchestrator` 已 `remove`；
- 新 `@local/dsh-multiagent-orchestrator@0.1.0` 已 `install`，`enabled=true`；
- `list_plugins` 显示 `include:multiagent-orchestrator`、`fiberPhase=active`；
- Desktop `package.json` 的 dependencies/bundles 含新包，不含两旧包。

该次切换暴露并确认了一个 Session 边界：切换前已打开的根 Session 再做新委派会报 `cannot get required service "subagentModelSelection" in inactive context`。这是 live removal 后旧工具上下文失效，不是可回填的 policy 缺失；**切换后必须新建协调者 Session**，不能继续使用切换前 Session。

桌面路径仍未验收：

- `dsh --profile desktop headless` 被本机拒绝：`profile desktop is managed exclusively by Electron application`；不能拿它绕过 GUI 验收。
- 右侧后台浏览器/桌面 GUI 仍处于 `authentication required`；GUI 视觉、单页交互与切换后桌面新 Session 路由均 `not_run`。

因此“安装/卸载/旧插件切换 applied”与“桌面 GUI/新 Session 路由通过”是两件事，报告不合并声称。

## 请求与断言方法

证据来自 DSH 持久化的 `session.v4.jsonl.zstd`，不是模型自述。`scripts/e2e-session-assert.mjs` 通过本机 `zstd -dc` 流式解压，只读取：

- Session 元数据：`sessionId`、`parentSession`、`origin`、`delegationDepth`、`cwd`。
- 每个 `request/header`：`provider`、`model`、`config.reasoningEffort`、`maxTokens`、`adapterDefaults`。
- `model-selection-policy` 投影：`allowedModels`、`invalidEntries`。
- 工具 schema 摘要：数量、名字、参数数、必填数、字节数与 SHA-256。

关键判据：`--expect-no-parent-effort` 要求每个请求都标 `adapterDefaults.reasoningEffort=true` 或没有 effort，排除“显式继承根 Kimi 的 `max`”。根请求则必须 `adapterDefaultEffort=false` 且 effort=`max`。

## 根 Session

| 用途 | Session ID | 路由 | effort 来源 | 工具 | policy |
|---|---|---|---|---|---|
| 普通 child 的根 | `session-0dfff117-a218-402f-b696-fc130539a4c5` | `moonshotai-cn/kimi-k3.1-pro` | 显式 `max`（`adapterDefaultEffort=false`） | 24 | allowed 仅 Flash |
| 递归 child 的根 | `session-d8f64a1d-84a8-4542-b3ec-d4431af89040` | 同上 | 同上 | 24 | 同上 |
| fork 的根 | `session-ad873b0f-7f3d-47ef-9d5d-0cc69a5f5724` | 同上 | 同上 | 24 | 同上 |
| workflow 的根 | `session-c5f78075-088c-43e1-ae6d-4ffa42c5d0d3` | 同上 | 同上 | 24 | 同上 |
| 修复后 child 的根 | `session-70a205a4-c427-4b27-93b2-ce96466de29e` | 同上 | 同上 | 24 | allowed 仅 Flash |
| 负对照的根（settings 关闭） | `session-1861a038-80a8-43d7-92df-59508804c1b1` | 同上 | 同上 | 24 | 实验时 `enabled=false`；随后恢复 Flash |

根请求 `maxTokens=131072`（Kimi 模型配置）；每个根 Session 只有 1 条 `request/header`，断言 `depth=0`、`route`、`effort=max` 均通过（根 Session 的 `origin` 为 `null`，不适用子 Agent 的 origin 断言）。新增两个根 `session-70a205a4…` 与 `session-1861a038…` 也已用 `e2e-session-assert.mjs` 复核。

## 子 Agent

除负对照外，所有子 Session 均为 `origin: subagent`，每个 `request/header` 一致：

```text
provider=deepseek-account model=deepseek-flash
config.reasoningEffort=high
adapterDefaults.reasoningEffort=true
adapterDefaults.maxTokens=true
maxTokens=256000
toolCount=24
toolSchemaSha256=63b500e88314ea62b57cae67202ab4d11d9478febcf69cef5e1104d18f74b1f7
```

| 角色 | Session ID | depth | parent | 断言 |
|---|---|---|---|---|
| 普通 child | `18c2dc57-cf77-4902-a77e-7e3dada2ed93` | 1 | `session-0dfff117…` | origin/depth/route/no_parent_effort 全 ok |
| 递归 child | `131fb248-2710-4f8d-823c-e02df9f8bc65` | 1 | `session-d8f64a1d…` | origin/route/no_parent_effort 全 ok |
| grandchild A | `5dc01103-5576-4bd6-8ee7-5f915299d1c6` | 2 | `131fb248…` | origin/route/no_parent_effort 全 ok |
| grandchild B | `1195aba3-45ad-4351-9faf-5c52d7af9a48` | 2 | `131fb248…` | origin/route/no_parent_effort 全 ok |
| fork child | `2807e5ef-56a8-4228-a26e-fd68f95ba521` | 1 | `session-ad873b0f…` | origin/depth/route/no_parent_effort 全 ok |
| workflow child | `120ca48b-338e-4296-bd89-d8c3d2d0bc6a` | 1 | `session-c5f78075…` | origin/depth/route/no_parent_effort 全 ok |
| 修复后 child | `fc8a3f97-9d94-429f-9350-e1ac5e006b69` | 1 | `session-70a205a4…` | origin/depth/parent/route/no_parent_effort 全 ok |
| 负对照 child | `73e20f00-c8f6-43da-a878-87ea5027f5db` | 1 | `session-1861a038…` | origin/depth/parent/route/effort=max 全 ok |

对应断言 JSON（隔离 home 根目录）：`route-e2e-child-2.assert.json`、`131fb248-….assert.json`、`5dc01103-….assert.json`、`1195aba3-….assert.json`、`fork-e2e-child.assert.json`、`workflow-e2e-child.assert.json`、`final-route.assert.json`、`negative-control.assert.json`；均为 `ok: true`、`failures: []`。

### 工具清单（24 个原生工具）

```text
bash, create_goal, edit, get_goal, glob, grep, job_kill, job_list, job_output,
list_agents, read, read_image, send_message, skill, subagent, subagent_fork,
todo_write, update_goal, wait_agent, web_fetch, web_search, workflow,
working_directory, write
```

参数 59、必填 29、schema 20,085 B。源码中未出现 `defineTool` / `registerTool` 等模型工具注册；根与子请求的 schema 摘要相同，因此“0 新增模型工具”有**运行时**证据，而不只是文档声明。

## fail closed 观察

2026-12-01 16:13 的一次根运行（`session-44cc3704-b1b3-4ba6-9a2b-d725c761d418`）在委派时返回：

```text
Error: route lock: this Session has no recorded subagent model-selection policy;
create a new coordinator Session before delegating
```

该次委派没有产生子 Agent 结果，也没有回填策略；随后新建根 Session（`session-0dfff117…`）再委派即通过。这支持“缺 policy 时显式拒绝、旧 Session 需新建”，但**仅一次观察**，不等同于覆盖缺省/残缺/越权/冷恢复的全部矩阵。

## 修复后回归与负对照

本轮修复了三个真实 Host 问题：服务查询改为先走 Cordis `ctx.get(name)`（不依赖 `inject`）、projection 注册释放兼容 rc.5 的 effect disposer 与 `handle.dispose()`、setup HTTP 限定 `/api/...` 精确路径。`npm test` 为 **260/260**，其中包含对应契约回归。

- 修复后 child `fc8a3f97…`（root `session-70a205a4…`）：`origin=subagent`、depth 1、parent 正确、Flash、`no_parent_effort` 全 ok；请求 `maxTokens=256000`，effort 来自 adapter 默认。
- 负对照：将 `subagent-model-selection-settings.enabled` 设为 `false` 后，root `session-1861a038…` → child `73e20f00…` 实际为 `moonshotai-cn/kimi-k3.1-pro` + `max`，`effort=max` 断言通过；这说明关闭策略时确实 fail open 到继承路由，而不是测试夹具伪造。随后已恢复 `allowedModels=deepseek-account/deepseek-flash`。

负对照只证明“关闭时继承”，不能替代启用时的 route lock 断言；两者是互补证据。

## 包与 Client 体积

同一版本（2026-12-01）在本仓库实测：

```text
npm test           260 tests, 260 pass, 0 fail, 0 skipped
npm run check      pass（syntax → test → docs → version → build:client → check:client）
client.js          65,350 B raw / 20,268 B gzip（预算 65,536 B）
npm pack --dry-run --ignore-scripts 35 files，110,048 B / 394,299 B
```

## 不验证 / 限制

1. **桌面 GUI**：单页布局、明暗主题、窄栏、键盘、图标解码与元数据诊断均未看。
2. **安装器**：本报告未执行 `plugin_manager` 的 `install_bundle`、升级、`restart-required` 路径，也未采集其日志；真实 Desktop 的 install/remove/enable 已在报告外另行执行并 `applied`，但升级与重启仍未覆盖。
3. **旧插件切换**：本报告的 headless profile 未做旧插件并存对比；真实 Desktop 的 remove/install/enable 已在报告外完成，`list_plugins` 与 Desktop `package.json` 已核对。该次 applied 不等于 GUI 或桌面新 Session 路由通过。
4. **provider 覆盖**：只测 `moonshotai-cn/kimi-k3.1-pro` 根 + `deepseek-account/deepseek-flash` worker；其他 provider、后端 `agentOptions` 缺失、`resolveCallConfig` 失败路径未做真实 e2e。
5. **路由矩阵**：显式允许路由、越权归一化、残缺条目、冷恢复异常、并发 setup 只由单元/契约测试覆盖，未全部做真实 Session 验证。
6. **持久化**：未重启隔离 Host 验证设置与 policy 的重新加载。
7. **A/A2/B**：不在本报告范围，见 [`AB-E2E.md`](AB-E2E.md)。该实验只有 5 场景 × 3 臂 × 1 replicate，15/15 验收通过但 0 次委派，B/A2 为 +9.11%，不能据此声称节省或 stable。
8. **测试配置差异**：`maxDepth: 2`、`maxActiveSubagents: 20` 是 profile 显式设置，用于构造 grandchild；不能据此说插件改动了这两个值。

## 复现与证据保留

- 断言脚本：`scripts/e2e-session-assert.mjs`（只读、无网络）。
- headless 启动模式：`DSH_HOME=<isolated> dsh --profile dma-e2e --permission-mode workspace-write --approval-policy never --json "<task>"`。
- 临时 home 与凭据可能被清理，不应长期依赖 `/tmp` 路径；仓库只保留本报告与断言方法，不提交 Session 日志、账号或密钥。
- 复跑时先确认 profile 的根模型、`allowedModels` 与（仅递归测试）`maxDepth` 配置，再运行断言；任何 `ok: false` 必须原样记录，不得改写为通过。
