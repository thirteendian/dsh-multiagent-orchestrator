# Changelog

本文件记录用户可见的变化。版本号遵循 SemVer；`0.x` 期间接口可能变化。

## 0.5.0 — 2026-12-02

**local candidate（实现与根本地检查完成，最终验收未完成）**：P0-A/P0-B 按 `docs/plans/0.5.0/plan.md` 的记录为 verified（P0-A 根复跑 482/482、P0-B 490/490，证据见 `reports/acceptance/0.5.0-p0b/`）；P1-A 的版本同源与提示词稳定层、P1-B 的委派/read-only/等待语义、P2 的诊断与技能沉淀均已实现，根已执行 `npm test` 与 `npm run check`（532/532，0 fail）。**独立 review 已完成、发现已闭环；0.5.0 最终新轮冻结与 fresh verifier 尚未执行**；真实 Desktop Host、真实模型会话与完整 `mountPreset` 仍为 `not_run`，因此只能称 local candidate，不得称为已验收或 fully accepted。

### Added

- 运行时版本同源：`src/version.js` 用 JSON module attribute 直接 import `package.json` 并导出 `PLUGIN_VERSION`；`index.js` 的 setup 版本改用同一常量，不再硬编码 `0.3.0`。`scripts/check-version.mjs` 现在同时校验 package / 运行时 / CHANGELOG / COMPAT，并拒绝 `index.js` 中任何引号包裹的硬编码 semver 字面量或缺失的 `version: PLUGIN_VERSION` wiring。
- `test/version.test.js`：覆盖 package/运行时/CHANGELOG/COMPAT/index.js 同源、各类不一致失败，以及 `check:version` 脚本真实退出码。
- 提示词稳定层的文档纪律：worker 段新增“按索引、标题与行号定位、按需读取；plan/progress/AGENTS/handoff 不整篇贴入上下文或交付，低频长流程看 skill”。预算未调整（root 1500 / worker 1000 字符），根复跑实际 root 1500 / worker 715。
- `test/prompts.test.js` 新增反整篇注入断言：稳定段不得嵌入文档标题、模板围栏或已验收标记。

### Changed

- `package.json` 版本 `0.5.0`；description 去掉过时的 token-conscious 表述。
- `docs/COMPAT.md`、`README.md` 更新为 0.5.0 local candidate，并补充 P0-A 的 Session cwd / `WORKSPACE_UNKNOWN` / 目录 read 行为；0.4.0 及更早的数字仅作历史证据保留。

### Verified

- `npm test`：exit 0，`tests 532`、`pass 532`、`fail 0`、`skipped 0`、`todo 0`（根实际执行，2026-12-02）。
- `npm run check`：exit 0；测试同为 532/532，语法、docs/version/client 门禁通过；client raw `65,502 B` / gzip `20,604 B`，预算 `65,536 B`；`git diff --check` exit 0。
- P2 目标回归与 P1-B 委派/read-only/等待语义本地回归通过；root/worker prompt 实际 1500/715 字符，预算未变。以上是根本地检查，不是最终冻结或独立 verifier 结论。

### Not run

- 独立 review 已完成、发现已闭环；0.5.0 最终新轮冻结与 fresh verifier（实现者自测不等于独立验收）、真实 Desktop 重载、真实模型会话 S1–S10、完整 `mountPreset`：全部 `not_run`。

### Compatibility

- 历史 0.4.0 / 0.3.0 / 0.2.0 的 472/490/412/301 测试数字只是各自版本的历史证据，不混入 0.5.0；0.5.0 的本地检查是 532/532，最终以新轮冻结与独立 verifier 为准。

## 0.4.0 — 2026-12-02

worker sandbox、完整回传与精确工具结果 pruner 定稿；目标 DSH 仍为 `0.2.2-rc.5`（`engines.dsh` 未改）。

### Added

- worker sandbox 硬边界（不可配置、始终启用；无 Config 开关、无 false 旁路，`modelTools=false` 也不能关闭；apply 无条件安装，失败必 throw）：所有本地 `origin=subagent` 在模型与工具调用前加 guard，并获得持久 `workspace-write`；root 不变；缺 policy/root、模式被加宽或 escalation 全部 fail-closed；worker 外部 CLI 由 `subagents.startActivation` 服务边界按 parent origin/provider capability 封堵，覆盖任意 toolName；root/local 不受影响；in-process 后代按 parent origin 继承；`subagent_claude_code` / `subagent_codex` 的 guard 仅作纵深；OS bash/pwsh 走 `workspace-write`。卸载只移除 guard，不宣称持久记录仍被强制。
- `wait_children` 完整回传所有 task 的 `structured` JSON、`outputFallback`、`error` 与 `description`，无插件字符或条数截断；`delegate_many` 不设插件 task 上限，容量由 Host 显式报错。

### Changed

- 根 patch + 后挂载 preset overlay + 主路径用 `ctx.reflect.store` 扫描 active `impl.value` 并 patch `pruneSession`（不是 loader；`internal/config` 覆盖未来 preset；strict/index 失败即拒绝；真实 detached store 测试；`dispose` 恢复原方法）；保留其它 compaction。完整 mountPreset 与 GUI 未做。
- 初始专业/证据面细拆，不设固定数；下一波综合 worker 只做建议，root 终审。
- 测试方向仍为功能、质量、wall-clock 与故障注入；不做 token/价格实验。

### Verified

- `npm run check` exit 0（2026-12-02）：`node --test` 472/472 pass、0 fail、0 skipped、0 todo；docs/version/client 门禁与语法检查全部通过。
- `npm run check:docs` exit 0、`npm run check:version` exit 0（2026-12-02，实际执行）。
- `env HOME=/tmp/dma-fin-home npm_config_cache=/tmp/dma-fin-cache npm_config_logs_dir=/tmp/dma-fin-logs npm pack --dry-run --json --ignore-scripts` exit 0：`42 files`，tarball `190011 B`（unpacked `687846 B`）；只含发布文件，不含 `reports/`、`PLAN*`/`REFACTOR*`、`test/` 或测试日志。直接 `npm pack --dry-run --json` 在该沙箱因 `~/.npm/_logs` 不可写而 exit 1，改用隔离 HOME/cache 后通过，该限制不影响包内容。

### Not run

- 真实 GUI、真实模型会话冒烟、Desktop Host 升级/安装启用、完整 mountPreset 场景（`not_run`；不写已生效，不用本地/模拟测试替代真实运行时验收）。

### Compatibility

- 卸载只移除 worker sandbox guard；不宣称持久 `workspace-write` 记录仍被强制。0.1.0/0.2.0/0.3.0 的运行时证据只作历史，不证明 0.4.0。

## 0.3.0 — 2026-12-01

refactor 版本，experimental；目标 DSH 仍为 `0.2.2-rc.5`（`engines.dsh` 未改）。四个 root-only 工具、watchdog、shared cwd、worktree 与 reviewer 已实现并在本地验收通过；**真实 Desktop Host 的升级/安装启用与模型会话冒烟仍为 `not_run`**，不宣称 GUI 或真实 Host 已验收，也不写未实测的 token/体积收益。

### Added

- 四个 root-only 模型工具：`code_probe` 只回命中位置、必要摘录、省略数与完整结果 spill 路径；`verify` 返回退出码、失败项与必要尾部日志；`delegate_many` 批量启动已审定任务并结构化返回 `started / rejected / unscheduled`；`wait_children` 按 batchId 等待并返回每项的 `name / stopReason / structured / outputFallback / error`。只在 root Agent 注册（worker 跳过），`modelTools=false` 可整体关闭；本地注册/契约测试通过，真实 Desktop Host 升级/模型会话冒烟 `not_run`。
- Host watchdog：默认只记录日志，显式 `watchdogNotify` 才提示根，不自动 interrupt 或杀死长 build；`watchdog`、`watchdogIntervalMs`（30000）、`watchdogStallMs`（300000）可配；本地故障注入测试通过。
- 共享 cwd 默认：委派默认沿用调用方 cwd（shared 批次拒绝重叠 `writeScope`），opt-in `worktree` 才切换 checkout。
- opt-in worktree 隔离：每个 worker 获得独立保留的 checkout/分支，要求 ≥2 worker 且每项 `name`/`writeScope`/`acceptance`；仅 POSIX，Windows 显式拒绝 `unsupported-platform`；Electron 需 `ELECTRON_RUN_AS_NODE=1`；不自动合并或清理，不承诺沙箱写隔离。真实临时 Git fixture 通过。
- continuable reviewer：同 `key`+`domain` 的低/中风险审查复用同一 reviewer（`send_message` 续跑），高风险、`fresh`、不同 domain 或调用方检测到漂移时新开独立 reviewer；实现者不能审自己的变更（`self` 拒绝）；插件 `dispose` 会 interrupt 在飞 reviewer 的当前 turn（本地测试断言 `interrupted:1`），空闲 reviewer 不重复中断。

### Changed

- 测试方向：0.3.0 不再做 token/价格实验或 worker token 计量；只做功能、质量、wall-clock 与故障注入验收。V02/V03 的 token 数据只作 0.2.0 历史。
- Config 已冻结新增字段与默认值：`modelTools=true`、`watchdog=true`、`watchdogIntervalMs=30000`、`watchdogStallMs=300000`、`watchdogNotify=false`。
- prompts 与委派技能同步两级委派、批量派发、调用方等待与 reviewer 复用边界；未在本轮重新测量字符预算与 bundle 哈希，故不写未测数字。

### Verified

- `npm run check` exit 0（2026-12-01）：`node --test` 412/412 pass、0 fail、0 skipped、0 todo；docs/version/client 门禁与语法检查全部通过。
- `npm run check:docs` exit 0、`npm run check:version` exit 0（2026-12-01）。
- `env HOME=/tmp/dma-final-home npm_config_cache=/tmp/dma-final-cache npm_config_logs_dir=/tmp/dma-final-logs npm pack --dry-run --json --ignore-scripts` exit 0：40 files，tarball 175,186 B（unpacked 636,628 B）；只含发布文件，不含 `reports/`、`PLAN*`/`REFACTOR*`、`test/` 或测试日志，含 `src/tools/delegation.js`、`src/tools/probe-verify.js`、`src/watchdog.js`、`src/worktrees.js`、`src/reviewers.js`。直接 `npm pack --dry-run --json` 在该沙箱因 `~/.npm/_logs` 不可写而 exit 1，改用隔离 HOME/cache 后通过。
- 真实临时 Git fixture `test/worktrees.real.test.js`：`real createBatch isolates two worktrees on one base commit without touching the main checkout` 通过（约 8.8s）。

### Not run

- 真实 Desktop Host 的升级与安装/启用、真实模型会话冒烟、桌面 Session 路由与重启持久化（`not_run`；不宣称 GUI 或真实 Host 已验收）。

### Compatibility

- 0.2.0 的 V02/V03 与 0.1.0 的路由证据只作历史，不证明 0.3.0。0.3.0 新增工具与内部集成点已由本地契约测试覆盖；独立源码定向复审已完成并接受（无 blocking），但不替代真实运行时验收。真实 Desktop Host 升级/模型会话冒烟与 GUI 安装/启用仍为 `not_run`，Windows 不支持 worktree。

## 0.2.0 — 2026-12-01

experimental，目标 DSH `0.2.2-rc.5`。

### Added

- worker 级默认 `defaultWorkerReasoningEffort`：存放在插件 volatile settings namespace `multiagent-orchestrator`，并由公开的 `Config` 声明；官方 `allowedModels` 仍只有 provider/model。
- 唯一新增 runtime dependency：`@deepseek-ai/schemastery ~3.19.0`，用于公开 volatile Config。**新增模型工具仍为 0。**
- 单页上的 worker 默认 effort 输入与诊断展示；Scenario/Wave 保留为纯测量标签，默认折叠到实验诊断。

### Changed

- setup 主流程改为一个主按钮两次有意点击：第一次“应用并验证”只预览 diff，第二次“确认写入并验证”才写入；Host 在 apply 内强制 readback。独立“立即回读”只是高级诊断，不是第三步。
- create+bind 改为可选动作，仅表示“现在新建对话并使用路由”；同一 profile 的新工作区/新根对话默认继承已写入设置，不依赖 bind。
- 明确新根对话继承、显式模型选择优先、旧 Session 不回填、换 profile/机器重新 setup。
- 插件启用后对之后创建的 Agent 注入 prompts，不需要 Scenario/Wave；已存在 Agent 不追溯。
- worker effort 优先级：显式允许请求的 effort 优先；缺省补默认；fallback 强制默认，未设置则清除继承 effort；route lock disabled 时完全不注入。
- 基于真实 Session 重写 root/worker prompts：174 次根工具调用中仅 2 次 `subagent`、111 次 `read`/`grep`/`glob`、13 次 patch，两个 worker 都只做只读 reviewer。新规则区分高风险决策与取证、要求写域实现派 worker、对重复读/第三轮 build/连续 patch 设置拒绝触发，并强制 brief 预算。提示词仍是软约束。

### Verified

- 独立质量验收 `npm run check`：**exit 0**；**301/301 tests pass**（0 fail / 0 skipped），31 项语法检查、docs/version 与 Client 构建/体积门禁全部通过。
- Client：**65,502 B raw / 20,604 B gzip**（预算 65,536 B）。
- 打包产物：`dist/local-dsh-multiagent-orchestrator-0.2.0.tgz`，SHA-256 `f3dceb12bf292408becbb98b175783173665bb0d263456803fddeb71d501647f`。
- 可移植安装：临时 `DSH_HOME=/tmp/dma-portable-install.kGOOSV` 下 `dsh plugin --profile portable add .../local-dsh-multiagent-orchestrator-0.2.0.tgz` exit 0；profile 含本包 `0.2.0` 与 `@deepseek-ai/schemastery@3.19.0`，`--dump-config` exit 0 且含 `multiagent-orchestrator`，Host import smoke exit 0 且 `Config`/apply 导出存在。证明 installer 会装依赖，不是只解包。
- V02 真实 worker effort 与 live settings：所有 B root 为 `moonshotai-cn/kimi-k3.1-pro@max`，所有 B worker 为 `deepseek-account/deepseek-flash@high`（普通缺省 child）；隔离 profile 上 HTTP high→low→high 的 apply 均 200、apply 后 HTTP 仍 alive、最终 readback 为 high；`medium` 被 `ROUTE_PREFLIGHT_FAILED` 拒绝。B 臂 high 来自 profile patch，不是 HTTP 写入。这同时验证了插件 settings 的 live update 路径。
- V02 真实委派实验：9 run = 3 场景 × A/A2/B × 1 replicate（目标 27 run 未跑满），9/9 accepted、evidence 通过、`writeScope`/`unauthorizedInterface`/`evidenceMismatch`/`missedHighRisk` 均为 0、rework 2；B 共 6 次委派/6 个 worker、3 个 run 均委派、2 个 run 有写域 worker；每接受交付根四桶总体中位数 A 161,956 / A2 207,518 / B 213,952，B/A2 **1.031（+3.1%）**，未证明节省。
- prompt v3：ROOT **1,199/1,500** 字符、WORKER **417/1,000** 字符，bundle SHA-256 `d8fc3c85da126cf899c1375e48138ac5e429c2c038ecc502bc092e35c3528062`。
- V03 真实回归：6 run = 3 场景 × A2/B × 1 replicate（目标 18 run 未跑满），6/6 exit 0、6/6 accepted，acceptance/evidence 均为 1，`writeScope`/`unauthorizedInterface` 均为 0，无 transport 失败或重跑；每接受交付根四桶总体中位数 A2 122,770 → B 199,007（**B/A2 1.621**），只有 multi-module 0.803（省 19.67%），整体更差，不证明节省。
- 真实 Desktop：`set_plugin` 的 disable 与 enable 均返回 `applied`；`list_plugins` 显示 `include:multiagent-orchestrator` 且 active；link 的 `package.json` 版本为 `0.2.0`。
- 0.2.0 `npm run check:docs`、`npm run check:version` 均 exit 0。

### Not run

- 0.2.0 的新 GUI 视觉/交互验收。
- V02 目标 27 run 未跑满：当前只有 9 run、1 replicate，不能据此做 stable 或显著性结论。
- V03 目标 18 run 未跑满：当前只有 6 run、1 replicate；V03 的 setup 脚本未独立运行，复用 V02 证据。
- 0.2.0 的卸载与升级。
- 可移植安装的冷机器联网场景、真实 web 启动与 tgz 移动后的重装。
- 上述项均保留 `not_run` / `pending`，不得在发布说明中改写成已通过。

### Compatibility

- 0.1.0 的 headless 路由证据、负对照、真实 Desktop 安装/卸载/旧插件切换 applied，以及 A/A2/B 单 replicate pilot（0 次委派、B/A2 +9.11%）只作历史证据。0.2.0 的 V02 已实测真实 worker effort 与 live settings，并完成 9/27 run 的 1 replicate 委派观察；V03 是最新 prompt v3 的 6/18 run 回归，不证明 GUI 或收益。

## 0.1.0 — 2026-12-01

首个 experimental 版本，目标 DSH `0.2.2-rc.5`。

### Added

- 便携 setup：从当前模型目录选择协调者与 worker 路由，preview/apply/readback，新协调者 Session 绑定。
- Session 级 route lock：读取父 Session 的 `subagentModelSelectionPolicy`，缺省/越权路由归一化；失败 fail closed。
- 稳定 root/worker 提示词：按身份注入固定 section，字符预算 root 1500 / worker 1000；低频细则放入 bundled skill。
- 单页设置与诊断：路由预览、旧 Session 说明、能力缺失、根/worker 四类 token 与场景快照。
- 中英文 locale、图标与单图详情页。

### Verified

2026-12-01 在 DSH `0.2.2-rc.5`、Node `v25.5.0`、隔离 `DSH_HOME=/tmp/dsh-multiagent-orchestrator-e2e.Q2x5zu` 上实际执行：

- `npm test`：**260/260 pass**；`npm run check`：syntax、test、docs、version、Client build 与体积门禁全部通过。
- Client：**65,350 B raw / 20,268 B gzip**（预算 65,536 B）。
- `npm pack --dry-run --ignore-scripts`：**35 files，110,048 B（约 107.5 KiB）packed / 394,299 B（约 385.1 KiB）unpacked**。
- headless 路由 e2e：普通 child、递归 child + 两个 grandchild、fork、workflow 均落到 `deepseek-account/deepseek-flash`（effort `high` 来自 adapter 默认，未继承根 Kimi 的 `max`）；根 Session 仍为 `moonshotai-cn/kimi-k3.1-pro` + `max`。
- 修复后 child `fc8a3f97…`（root `session-70a205a4…`）：Flash/depth 1/no-parent-effort 断言通过；关闭 settings 的负对照 child `73e20f00…` 真实继承 `kimi-k3.1-pro`/`max`，随后恢复 Flash 设置。
- 官方 `subagent-model-selection-settings` 已随 bundle patch 加载；Session 中观察到 `allowedModels` 仅含 `deepseek-flash` 的 policy。
- 24 个真实模型工具全部为 DSH 原生工具，工具 schema 在根/子一致；本插件未注册模型工具。
- A/A2/B：5 场景 × 3 臂 × 1 replicate，15/15 run 正常结束、54/54 acceptance、24/24 evidence；根四类 token 中位数 A 31,348 / A2 25,010 / B 27,288，B/A2 **+9.11%**。0 次委派、样本不足，**未证明节省**，状态仍为 experimental。
- 真实 Desktop 切换：`plugin_manager` 对旧 `@local/dsh-subagent-route-lock` 与 `@wjj865-code/dsh-orchestrator` 执行 `remove`，对 `@local/dsh-multiagent-orchestrator@0.1.0` 执行 `install` 且 `enabled=true`，均返回 `application=applied`；`list_plugins` 显示 `include:multiagent-orchestrator`、`fiberPhase=active`，Desktop `package.json` 的 dependencies/bundles 已含新包、不含两旧包。

证据与限制见 `reports/E2E.md` 与 `reports/AB-E2E.md`；桌面 GUI 与桌面新 Session 路由不在本次实际验证范围内（仍为 `not_run`）。

### Fixed

- 真实 Cordis `ctx` 的服务查询改为先调用 `ctx.get(name)`，避免在未声明 `inject` 时读取 `ctx[name]` 抛错并使 route lock 被静默跳过。
- projection 注册释放兼容 rc.5 的 effect disposer（函数/thenable）与 `handle.dispose()` 两种形态，避免注册残留。
- setup HTTP 端点限定为 owner-only 的 `/api/...` 精确路径（默认 `/api/multiagent-orchestrator`），拒绝非 `/api` 路径与非法 segment；客户端端点与 Host 路由一致。

### Security

- 不新增模型工具；设置写入只走 owner-only 的窄 Host 入口，Host 再校验 `confirm`/`planHash`。
- 不记录密钥；审计事件只保留 Session/activation 引用与最终路由。

### Known limitations

- experimental：headless 路由 e2e 已通过；真实 Desktop 的安装/旧插件切换与 0.2.0 `set_plugin` disable/enable 已由 `plugin_manager` 执行并 `applied`，但桌面 GUI 与桌面新 Session 路由仍为 `not_run`，见 `docs/TESTING.md`。
- 在真实 Desktop 做 live removal 后，切换前的根 Session 做新委派会报 `cannot get required service "subagentModelSelection" in inactive context`；这是旧工具上下文失效，切换后必须**新建**协调者 Session，不能继续使用切换前的 Session。
- V03 只有 6/18 run、1 个 replicate；prompt v3 降低了 `duplicateRootReads`（A2 8→B 3）与 `duplicateBuild`（5→2），但小任务上的协调/等待成本更高，总体 B/A2 1.621，只有 multi-module 0.803，不能声称自动降本成功或 stable。V02（9/27，总体 +3.1%）保留为历史。后续开放项是按任务规模/合并小修复给一个 worker、减少等待的自适应，**尚未实现**；stable 仍要求每场景每组 ≥3 轮。
- 依赖内部集成点 `ctx.subagents.startActivation`，DSH 升级可能破坏。
- 不修改 `maxDepth`/`maxActiveSubagents`；e2e profile 为验证 grandchild 显式设为 2/20，这不是插件写入或默认值。
- 不自动卸载旧 route-lock 或参考 orchestrator：旧 route-lock 是双 wrapper/双策略源风险，参考 orchestrator 是重叠编排工具/预设风险（不断言它也包装路由）。
- 旧 Session 不获得新策略，必须新建协调者 Session。
