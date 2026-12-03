# AGENTS.md

本文件只记录长期稳定的项目事实、命令、写域与文档索引。随任务变化的状态放在根独占的 `progress.md` 与 `handoff.md`，不要复制到这里。

## 项目目标与不变量

- 目标：为 DeepSeek Harness 提供可移植的协调者/工作者编排插件，覆盖稳定提示词、Session 级路由、委派、验收与恢复流程。
- 不实现运行时上下文压缩，不裁剪工具输出后只给摘要，不自动生成摘要注入后续轮次；摘要只是索引，原始工件、日志、diff、测试输出与 worker 原文必须保留。
- 工具相对路径按 Session `workingDirectory` 解析；不得回落 Host `process.cwd()`；未知 workspace 显式报 `WORKSPACE_UNKNOWN`。
- `read-only` 契约与 worktree 都不是 OS 权限边界；worker sandbox 始终为 `workspace-write`，缺策略、加宽或提权时 fail-closed。
- 同一 artifact 单写者；实现、综合、验证与对抗评审权限分离；根保留最终裁决。
- 不自动安装/启用/升级/卸载插件，不自动修改 profile、模型路由、记忆或长期设置，不做历史重写。
- 版本号以 `package.json` 为唯一源，运行时、`CHANGELOG.md`、`docs/COMPAT.md` 由 `check:version` 同源约束。

## 安装、构建、测试与检查

```bash
npm ci                          # 安装锁定依赖
npm run build:client            # 构建 client.js
npm test                        # 全量单元/契约测试
npm run check:docs              # 文档与包契约门禁
npm run check:version           # 版本同源门禁
npm run check                   # 语法→测试→文档→版本→构建→体积
node --check scripts/check-docs.mjs
node --test test/docs-0-5.test.js
npm pack --dry-run --ignore-scripts
```

- `npm run check` 会写 `dist/`；只在允许写构建产物的轮次执行，并确认 diff 只含预期产物。
- 任何检查失败都保留原始退出码、失败测试名与必要尾部日志；不得跳过、放宽或重跑到通过。

## 写域、公共验收入口与权限

- 根独占写：`docs/plans/0.5.0/plan.md`、`progress.md`、`handoff.md`。worker 只读，通过消息回报，不直接编辑。
- 稳定文档 owner：仓库 owner/tech lead 维护 `AGENTS.md`；各领域 owner 维护 `skills/<name>/SKILL.md`；文档与源码按任务 brief 的写域执行。
- 公共验收入口：`npm test`、`npm run check`、`scripts/check-*.mjs`、`scripts/acceptance-freeze.mjs`、`scripts/verify-round.mjs`。实现者不得在验收轮修改这些入口或冻结资产；需要修改时停止并交根决定。
- 同一 artifact 多写者必须串行或交同一 worker；worktree 只是 checkout 隔离，不是权限边界。
- 越域、改共享接口、改测试标准或需要提权时停止并回报 `BLOCKED`，不得先改后说。

## 文档索引与读取方式

- 需求权威：`NEXT-REFACTOR-PLAN.md`。
- 计划唯一入口：`docs/plans/0.5.0/plan.md`；历史 `PLAN.md` 只是旧归档，不是当前计划入口。
- `progress.md`：可验收状态、证据指针、失败与下一步；根独占写。
- `handoff.md`：阶段/预算/漂移交接；根独占写。
- `docs/TESTING.md`：命令、隔离环境、证据与 `not_run` 口径；`docs/COMPAT.md`：兼容范围与限制；`docs/ACCEPTANCE.md`：验收冻结与独立 verifier 流程。
- 懒加载技能：`skills/context-discipline/SKILL.md` 负责上下文、文档与 handoff；`skills/delegation/SKILL.md` 负责委派、等待与交接；`skills/drift-recovery/SKILL.md` 负责跑偏后的停止、检查点、原生分叉与安全恢复。
- 新会话读取顺序：`AGENTS.md` → `docs/plans/0.5.0/plan.md` → `progress.md` → `handoff.md` → handoff 指向的原始证据。
- 本插件不会在提示词里自动整篇注入这些文档；只给索引与按需读取路径，需要原文时定点读取。`AGENTS.md` 是否作为工作区说明被宿主读取，由宿主决定。

## 已知限制与 not_run 口径

- 真实 Desktop 重载、真实模型会话、完整 `mountPreset`、原生分叉恢复未在本仓库自动验收前一律标 `not_run`；本地测试通过只是 local candidate，不能写成 fully accepted。
- `preset-compaction-overlay` 只精确禁用 `tool-result-pruner`；其它 Host compaction、截断、输出上限或未来版本行为未知或未验证，不承诺“所有压缩都不存在”。
- `read-only` 与 worktree 不是 OS 只读；验证靠契约、prompt、`git status`/diff 与 hash，不是权限声明。
- 上下文用量可能不可得；handoff 以轮次、步骤、阶段、预算或用户手动信号触发，未知时写 `unknown`，不假装精确。
- 不能把 `plan.md` 写完、工具注册完或本地测试通过当成交付完成；完成定义见 `NEXT-REFACTOR-PLAN.md` §13。

## 需要根决策的边界

- 权限、sandbox、approval、提权与真实 Host 操作。
- 安装/启用/升级/卸载插件、修改 profile 或长期设置、发布与版本裁决。
- 修改公共接口、测试标准、验收脚本或冻结资产；放宽任何门禁。
- 破坏性 git 操作、历史重写、创建或切换根 Session、从检查点分叉重开。
- 超出 brief 写域、缺关键信息或同一验收连续两轮失败时，停止并回报 `BLOCKED`，由根决定。

## 统一文档导航

- 分组导航（契约、计划、研究、历史计划、运行时根文档、懒加载技能、证据区）见 `docs/README.md`。
- 该页只做索引，不改变权威来源、物理位置或验收范围；权威入口仍以本文件第「文档索引与读取方式」节为准。
